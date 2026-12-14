//! The resource scheduler registers approved sources, after redirects, CSP,
//! credentials and CORS checks. A resolver never falls back to the filesystem
//! or performs synchronous network work on the document thread.
use super::{Vm, classic};
use crate::contract::*;
use domport_core::dom::Document;
use rquickjs::{
    CatchResultExt, Ctx, Error, Exception, JsLifetime, Module, Promise, Result as JsResult,
    Runtime,
    loader::{ImportAttributes, Loader, Resolver},
    module::Declared,
};
use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap},
    rc::Rc,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};
use url::Url;

fn approved(url: Url) -> PortResult<Url> {
    if !matches!(url.scheme(), "https" | "http")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        Err(PortError::Denied)
    } else {
        Ok(url)
    }
}
fn absolute(text: &str) -> PortResult<Url> {
    approved(Url::parse(text).map_err(|_| PortError::Syntax)?)
}

#[cfg(feature = "framework-fixtures")]
type FixtureSource = dyn Fn(&str) -> PortResult<Arc<str>> + Send + Sync;

#[derive(Default, Clone)]
pub(super) struct Graph {
    #[cfg(feature = "framework-fixtures")]
    fixture: Option<Arc<FixtureSource>>,
    pub base: Option<Url>,
    pub code: HashMap<String, Arc<str>>,
    workers: HashMap<String, Arc<str>>,
    imports: HashMap<String, String>,
    maps: crate::scripts::maps::ImportMap,
    metadata: HashMap<String, String>,
}

impl Graph {
    fn resolve(&mut self, base: &str, name: &str) -> PortResult<String> {
        // Module::import from a host turn already holds a normalized key.
        // Only actual importer requests participate in import map resolution.
        let base = self.metadata.get(base).map_or(base, String::as_str);
        let importer = if base.is_empty() {
            None
        } else {
            absolute(base).ok().or_else(|| self.base.clone())
        };
        let target = self.lookup(importer.as_ref(), name)?;
        if let Some(importer) = importer {
            self.maps.record(&importer, name);
        }
        Ok(target)
    }

    fn lookup(&self, importer: Option<&Url>, name: &str) -> PortResult<String> {
        if let Some(importer) = importer
            && let Some(url) = self.maps.resolve(importer, name)?
        {
            return Ok(url);
        }
        if let Some(url) = self.imports.get(name) {
            return Ok(url.clone());
        }
        if let Some((prefix, root)) = self
            .imports
            .iter()
            .filter(|(key, _)| key.ends_with('/') && name.starts_with(key.as_str()))
            .max_by_key(|(key, _)| key.len())
        {
            let mapped = absolute(root)?
                .join(&name[prefix.len()..])
                .map_err(|_| PortError::Syntax)?;
            if !mapped.as_str().starts_with(root) {
                return Err(PortError::Denied);
            }
            return Ok(approved(mapped)?.into());
        }
        if name.starts_with('/') || name.starts_with("./") || name.starts_with("../") {
            let base = importer.or(self.base.as_ref()).ok_or(PortError::Syntax)?;
            return Ok(approved(base.join(name).map_err(|_| PortError::Syntax)?)?.into());
        }
        Ok(absolute(name)?.into())
    }

    pub(super) fn worker(&self, name: &str) -> PortResult<(String, Arc<str>)> {
        let base = self.base.as_ref().ok_or(PortError::Denied)?;
        let url = approved(base.join(name).map_err(|_| PortError::Syntax)?)?;
        if url.origin() != base.origin() {
            return Err(PortError::Denied);
        }
        let source = self
            .workers
            .get(url.as_str())
            .ok_or(PortError::Denied)?
            .clone();
        Ok((url.into(), source))
    }

    fn add(&mut self, url: String, source: &str, worker: bool) -> PortResult<()> {
        let files = if worker {
            &mut self.workers
        } else {
            &mut self.code
        };
        if let Some(existing) = files.get(&url) {
            return if existing.as_ref() == source {
                Ok(())
            } else {
                Err(PortError::Incompatible)
            };
        }
        files.insert(url, Arc::from(source));
        Ok(())
    }
}

#[derive(Clone, Default)]
pub(super) struct Sources(pub(super) Rc<RefCell<Graph>>);

impl Sources {
    pub(super) fn install(&self, runtime: &Runtime) {
        runtime.set_loader(self.clone(), self.clone())
    }
}

impl Resolver for Sources {
    fn resolve<'js>(
        &mut self,
        _: &Ctx<'js>,
        base: &str,
        name: &str,
        attrs: Option<ImportAttributes<'js>>,
    ) -> JsResult<String> {
        if attrs.is_some_and(|attrs| attrs.keys().next().is_some()) {
            return Err(Error::new_resolving_message(
                base,
                name,
                "Unsupported module attributes",
            ));
        }
        self.0
            .borrow_mut()
            .resolve(base, name)
            .map_err(|_| Error::new_resolving(base, name))
    }
}

impl Loader for Sources {
    fn load<'js>(
        &mut self,
        ctx: &Ctx<'js>,
        name: &str,
        _: Option<ImportAttributes<'js>>,
    ) -> JsResult<Module<'js, Declared>> {
        let text = self
            .0
            .borrow()
            .code
            .get(name)
            .cloned()
            .ok_or_else(|| Error::new_loading(name))?;
        #[cfg(feature = "framework-fixtures")]
        if let Some(provider) = &self.0.borrow().fixture {
            let source = provider(name).map_err(|_| Error::new_loading(name))?;
            if text != source {
                return Err(Error::new_loading_message(name, "Fixture source changed"));
            }
        }
        let module = Module::declare(ctx.clone(), name, text.as_bytes())?;
        let registry = self.0.borrow();
        module.meta()?.set(
            "url",
            registry.metadata.get(name).map_or(name, String::as_str),
        )?;
        Ok(module)
    }
}

#[derive(Default, JsLifetime)]
struct Evaluations<'js> {
    pending: RefCell<BTreeMap<RequestId, Promise<'js>>>,
}

pub(super) fn install(ctx: &Ctx<'_>) -> JsResult<()> {
    ctx.store_userdata(Evaluations::default())
        .map_err(|_| Exception::throw_message(ctx, "Busy module registry"))?;
    Ok(())
}

impl<D: DocumentPort + 'static> Vm<D> {
    #[cfg(feature = "framework-fixtures")]
    pub(crate) fn fixture_source(&self, resolver: Arc<FixtureSource>) {
        self.web.modules.0.borrow_mut().fixture = Some(resolver);
    }

    pub(crate) fn install_script_map(
        &self,
        map: crate::scripts::maps::ImportMap,
    ) -> PortResult<()> {
        self.with_document(|_| Ok(()))?;
        self.web.modules.0.borrow_mut().maps.merge(map);
        Ok(())
    }
    pub(crate) fn module_integrity(&self, url: &str) -> Option<String> {
        self.web
            .modules
            .0
            .borrow()
            .maps
            .integrity(url)
            .map(str::to_owned)
    }
    /// Keep module map identity at the original request URL. Its final URL
    /// determines both import.meta.url and the base for child dependencies.
    pub(crate) fn register_script_module(
        &self,
        key: &str,
        final_url: &str,
        source: &str,
    ) -> PortResult<()> {
        let key = absolute(key)?.to_string();
        let url = absolute(final_url)?.to_string();
        self.register_module(&key, source)?;
        let mut graph = self.web.modules.0.borrow_mut();
        if let Some(prior) = graph.metadata.get(&key)
            && *prior != url
        {
            return Err(PortError::Incompatible);
        }
        graph.metadata.insert(key, url);
        Ok(())
    }
    pub fn set_script_base(&self, url: &str) -> PortResult<()> {
        self.with_document(|_| Ok(()))?;
        let next = absolute(url)?;
        let mut graph = self.web.modules.0.borrow_mut();
        if graph.base.as_ref().is_some_and(|url| url != &next) {
            return Err(PortError::Denied);
        }
        graph.base = Some(next);
        Ok(())
    }
    pub fn register_module(&self, url: &str, source: &str) -> PortResult<()> {
        self.with_document(|_| Ok(()))?;
        self.web
            .modules
            .0
            .borrow_mut()
            .add(absolute(url)?.into(), source, false)
    }
    pub fn register_worker(&self, url: &str, source: &str) -> PortResult<()> {
        self.with_document(|_| Ok(()))?;
        let url = absolute(url)?;
        let mut graph = self.web.modules.0.borrow_mut();
        if graph
            .base
            .as_ref()
            .is_none_or(|base| base.origin() != url.origin())
        {
            return Err(PortError::Denied);
        }
        graph.add(url.into(), source, true)
    }
    /// Import map entries are normalized against their source document by
    /// the script scheduler. Prefix mappings must preserve the slash.
    pub fn map_import(&self, name: &str, target: &str) -> PortResult<()> {
        self.with_document(|_| Ok(()))?;
        let entry = absolute(target)?;
        if name.is_empty() || name.ends_with('/') != entry.as_str().ends_with('/') {
            return Err(PortError::Invalid);
        }
        let mut graph = self.web.modules.0.borrow_mut();
        graph
            .imports
            .entry(name.into())
            .or_insert_with(|| entry.into());
        Ok(())
    }
    pub fn resolve_module(&self, base: &str, name: &str) -> PortResult<String> {
        self.with_document(|_| Ok(()))?;
        self.web.modules.0.borrow_mut().resolve(base, name)
    }
    pub fn execute_module(&self, url: &str, source: &str) -> PortResult<Evaluation> {
        let url = absolute(url)?;
        self.register_module(url.as_str(), source)?;
        self.evaluate_registered_module(url.as_str())
    }
    pub(crate) fn evaluate_registered_module(&self, key: &str) -> PortResult<Evaluation> {
        let url = absolute(key)?;
        let ticket = self.turn(|ctx| {
            let promise = Module::import(ctx, url.as_str())?;
            let table = ctx.userdata::<Evaluations>().unwrap();
            // Never reuse a pending handle across navigations or VMs.
            static NEXT: AtomicU64 = AtomicU64::new(1);
            let id = NEXT
                .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |v| v.checked_add(1))
                .map_err(|_| Exception::throw_range(ctx, "No module tickets"))?;
            table.pending.borrow_mut().insert(id, promise);
            Ok(id)
        });
        match ticket {
            Ok(id) => self.poll_module(id),
            Err(PortError::Exception(e)) => Ok(Evaluation::Exception(e)),
            Err(other) => Err(other),
        }
    }
    /// Observe top-level await without blocking the document thread. Only a
    /// pending ticket can be polled again, and only in its owning VM.
    pub fn poll_module(&self, id: RequestId) -> PortResult<Evaluation> {
        self.turn(|ctx| {
            let promise = ctx
                .userdata::<Evaluations>()
                .unwrap()
                .pending
                .borrow()
                .get(&id)
                .cloned();
            let Some(promise) = promise else {
                return Ok(None);
            };
            let Some(result) = promise.result::<()>() else {
                return Ok(Some(Evaluation::Awaiting(id)));
            };
            ctx.userdata::<Evaluations>()
                .unwrap()
                .pending
                .borrow_mut()
                .remove(&id);
            Ok(Some(match result.catch(ctx) {
                Ok(()) => Evaluation::Complete,
                Err(error) => Evaluation::Exception(error.to_string()),
            }))
        })?
        .ok_or(PortError::Stale)
    }
}

pub struct Execution {
    vm: Rc<Vm<Document>>,
}

impl Execution {
    pub fn new(vm: Rc<Vm<Document>>) -> Self {
        Self { vm }
    }
    fn check(&self, id: DocumentId) -> PortResult<()> {
        if id == self.vm.identity() {
            Ok(())
        } else {
            Err(PortError::Stale)
        }
    }
    pub fn vm(&self) -> &Rc<Vm<Document>> {
        &self.vm
    }
}

impl ExecutionPort for Execution {
    fn execute(&mut self, script: Script) -> PortResult<Evaluation> {
        self.check(script.document)?;
        if script.module {
            return self.vm.execute_module(&script.base, &script.source);
        }
        let node = script.node;
        if node != 0 {
            self.vm.with_document(|d| d.node(node))?;
        }
        let result = self.vm.turn(|ctx| {
            let result = classic(ctx, node, &script.source, &script.base).catch(ctx);
            Ok(match result {
                Ok(()) => Evaluation::Complete,
                Err(e) => Evaluation::Exception(e.to_string()),
            })
        });
        match result {
            Err(PortError::Exception(e)) => Ok(Evaluation::Exception(e)),
            other => other,
        }
    }
    fn resolve_module(&self, base: &str, name: &str) -> PortResult<String> {
        self.vm.resolve_module(base, name)
    }
    fn microtasks(&mut self, doc: DocumentId) -> PortResult<usize> {
        self.check(doc)?;
        self.vm.microtask_checkpoint()
    }
    fn frame(&mut self, doc: DocumentId, ns: u64) -> PortResult<()> {
        self.check(doc)?;
        self.vm.animation_frame(ns).map(|_| ())
    }
    fn close(&mut self, doc: DocumentId) {
        if self.check(doc).is_ok() {
            self.vm.revoke();
        }
    }
}
