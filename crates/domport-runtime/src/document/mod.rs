//! Each replacement is staged in its own VM. Failure closes the candidate
//! and leaves the current document and its outstanding ACK intact.
use crate::{
    contract::*,
    loader::HtmlLoader,
    navigation::Navigation,
    policy::{DocumentPolicy, Resource},
    remote::{Controller, Kind, Observation, Page, Settings},
    vm::Vm,
};
use domport_core::{dom::Document, layout::ImageBackend, text::NativeTextBackend};
use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    rc::Rc,
};

struct Active {
    policy: DocumentPolicy,
    vm: Rc<Vm<Document>>,
    loader: Option<HtmlLoader>,
    dispose: Vec<Box<dyn FnOnce()>>,
    #[cfg(feature = "framework-fixtures")]
    fixture: Option<crate::web_integration::Session>,
}

impl Drop for Active {
    fn drop(&mut self) {
        self.vm.mark_revoked();
        self.policy.retire_with_owner();
        // A host cleanup failure must neither revive an old realm nor
        // prevent other registrations releasing their persistent JS values.
        for dispose in self.dispose.drain(..).rev() {
            let _ = catch_unwind(AssertUnwindSafe(dispose));
        }
        if let Some(loader) = self.loader.as_mut() {
            loader.cancel(self.vm.identity());
        }
        self.vm.revoke();
    }
}

pub struct Surface {
    id: SurfaceId,
    viewport: Viewport,
    remote: std::cell::RefCell<Controller>,
    current: Option<Active>,
    text: Option<NativeTextBackend>,
    images: Option<ImageBackend>,
    clipping: bool,
}

impl Surface {
    pub fn new(id: SurfaceId, viewport: Viewport) -> PortResult<Self> {
        if id == 0 || !viewport.valid() {
            return Err(PortError::Invalid);
        }
        Ok(Self {
            id,
            viewport,
            remote: std::cell::RefCell::new(Controller::new(id)),
            current: None,
            text: None,
            images: None,
            clipping: false,
        })
    }
    pub fn id(&self) -> SurfaceId {
        self.id
    }
    pub fn viewport(&self) -> Viewport {
        self.viewport
    }
    /// Request IDs belong to the surface, independently of which navigation commits.
    pub fn request_id(&mut self) -> PortResult<RequestId> {
        self.remote.get_mut().request_id()
    }
    pub fn generation(&self) -> Option<Generation> {
        self.current
            .as_ref()
            .map(|d| d.vm.identity().generation)
            .or_else(|| self.remote.borrow().page().map(Page::presentation))
    }
    pub fn policy(&self) -> PortResult<DocumentPolicy> {
        let policy = if let Some(doc) = &self.current {
            doc.policy.clone()
        } else {
            self.remote
                .borrow()
                .page()
                .ok_or(PortError::Closed)?
                .policy()
                .clone()
        };
        policy.require_live()?;
        Ok(policy)
    }
    pub fn vm(&self) -> PortResult<Rc<Vm<Document>>> {
        if let Some(c) = &self.current {
            Ok(c.vm.clone())
        } else {
            self.remote.borrow().vm()
        }
    }
    pub fn on_dispose(&mut self, callback: impl FnOnce() + 'static) -> PortResult<()> {
        if let Some(c) = &mut self.current {
            c.dispose.push(Box::new(callback));
            Ok(())
        } else {
            self.remote.get_mut().on_dispose(callback)
        }
    }
    pub fn register_app(&mut self, app: crate::sources::Application) -> PortResult<()> {
        self.remote.get_mut().apps.register(app)
    }
    pub fn open_app(&mut self, id: &str) -> PortResult<RequestId> {
        self.remote.get_mut().open_app(id)
    }
    pub fn app_extensions(&self) -> Option<Rc<crate::extensions::ExtensionSession>> {
        self.remote.borrow().installed()?.extensions()
    }
    /// Bind provider lookup to the live signed lease and VM. A URL, an
    /// in-flight app request or a previous registration cannot grant access.
    pub fn app_extension_owner(&self, generation: Generation) -> PortResult<Option<String>> {
        if self.generation() != Some(generation) {
            return Err(PortError::Stale);
        }
        let Some(session) = self.app_extensions() else {
            return Ok(None);
        };
        if session.identity() != self.vm()?.identity() {
            return Err(PortError::Stale);
        }
        Ok(Some(self.app_lease().ok_or(PortError::Stale)?.app))
    }
    pub fn app_lease(&self) -> Option<ReleaseLease> {
        self.remote
            .borrow()
            .installed()
            .map(|b| b.package.lease.identity())
    }
    pub fn app_signal(
        &self,
        generation: Generation,
        signal: LaunchSignal,
        meaningful_body: bool,
    ) -> PortResult<bool> {
        if self.generation() != Some(generation) {
            return Err(PortError::Stale);
        }
        let remote = self.remote.borrow();
        let Some(binding) = remote.installed() else {
            return Ok(false);
        };
        binding.signal(signal, meaningful_body)?;
        Ok(true)
    }
    pub fn configure_remote(&mut self, settings: Settings) -> PortResult<()> {
        self.remote.get_mut().configure(settings)
    }
    pub fn load_url(&mut self, url: &str) -> PortResult<RequestId> {
        self.remote.get_mut().start(Navigation::get(url)?, false)
    }
    pub fn traverse(&mut self, delta: i32) -> PortResult<RequestId> {
        self.remote.get_mut().traverse(delta)
    }
    pub fn retry(&mut self) -> PortResult<RequestId> {
        self.remote.get_mut().retry()
    }
    pub fn cancel(&mut self, request: RequestId) -> PortResult<()> {
        self.remote.get_mut().cancel(request)
    }
    pub fn effective_url(&self) -> Option<String> {
        self.remote.borrow().url()
    }
    pub fn remote_page(&self) -> Option<std::cell::Ref<'_, Page>> {
        std::cell::Ref::filter_map(self.remote.borrow(), Controller::page).ok()
    }
    pub fn remote_page_mut(&mut self) -> Option<&mut Page> {
        self.remote.get_mut().page_mut()
    }
    pub fn remote_step(&mut self, now: u64) -> PortResult<Observation> {
        self.remote_step_with_cache(now, false)
    }
    pub fn remote_step_with_cache(&mut self, now: u64, cache: bool) -> PortResult<Observation> {
        let remote = self.remote.get_mut();
        if remote.cache_enabled && !cache {
            return Err(PortError::Incompatible);
        }
        remote.cache_enabled = cache;
        let event = self
            .remote
            .get_mut()
            .step(now, self.viewport, self.text.as_ref())?;
        if event.kind == Kind::Commit {
            self.current = None
        }
        Ok(event)
    }
    pub fn set_text_backend(&mut self, backend: Option<NativeTextBackend>) -> PortResult<()> {
        if let Some(current) = &self.current {
            current
                .vm
                .with_document(|doc| doc.set_text_backend(backend.as_ref()))?;
        }
        if let Some(p) = self.remote.get_mut().page() {
            p.vm()?
                .with_document(|d| d.set_text_backend(backend.as_ref()))?
        }
        self.text = backend;
        Ok(())
    }
    pub fn set_image_backend(&mut self, backend: ImageBackend) -> PortResult<()> {
        if self.images.is_some() || self.generation().is_some() {
            return Err(PortError::Busy);
        }
        self.remote.get_mut().images = Some(backend.clone());
        self.images = Some(backend);
        Ok(())
    }
    pub fn set_asset_backend(
        &mut self,
        backend: crate::lifecycle::AssetHandlers,
    ) -> PortResult<()> {
        if self.generation().is_some() || self.remote.get_mut().assets.is_some() {
            return Err(PortError::Busy);
        }
        self.remote.get_mut().assets = Some(backend);
        Ok(())
    }
    pub fn layout_enabled(&self) -> bool {
        self.images.is_some()
    }
    pub fn enable_clipping(&mut self) -> PortResult<()> {
        if !self.layout_enabled() {
            return Err(PortError::Invalid);
        }
        if self.clipping || self.remote.get_mut().has_allocated_generation() {
            return Err(PortError::Busy);
        }
        self.clipping = true;
        Ok(())
    }
    pub fn clipping_enabled(&self) -> bool {
        self.clipping
    }
    pub fn resize(&mut self, viewport: Viewport) -> PortResult<()> {
        if !viewport.valid() {
            return Err(PortError::Invalid);
        }
        if let Some(active) = &self.current {
            active.vm.with_document(|d| d.resize(viewport))?;
        }
        if let Some(p) = self.remote.get_mut().page_mut() {
            p.resize(viewport)?
        }
        self.viewport = viewport;
        Ok(())
    }
    fn stage(
        &mut self,
        create: fn(DocumentId, Viewport) -> PortResult<Document>,
        admit: impl FnOnce(DocumentId) -> PortResult<DocumentPolicy>,
        prepare: impl FnOnce(&mut Active) -> PortResult<()>,
    ) -> PortResult<Generation> {
        // Never recycle the ID of an unsuccessful candidate. Pending tasks
        // from its initial script may already refer to it.
        let generation = self.remote.get_mut().generation_id()?;
        let mut document = create(
            DocumentId {
                surface: self.id,
                generation,
            },
            self.viewport,
        )?;
        if let Some(text) = &self.text {
            document.set_text_backend(Some(text))?;
        }
        if let Some(images) = &self.images {
            document.set_image_backend(Some(images))?;
        }
        let policy = admit(document.identity())?;
        let vm = Rc::new(Vm::with_budget(
            document,
            Default::default(),
            policy.budget().clone(),
        )?);
        policy.attach(&vm)?;
        let mut candidate = Active {
            policy,
            vm,
            loader: None,
            dispose: Vec::new(),
            #[cfg(feature = "framework-fixtures")]
            fixture: None,
        };
        prepare(&mut candidate)?;
        candidate.policy.require_live()?;
        self.remote.get_mut().retire();
        self.current = Some(candidate);
        Ok(generation)
    }
    /// Admit a fresh native-selected realm before any JS or provider can run.
    /// Failed preparation revokes the candidate and preserves the live realm.
    pub fn replace_with_policy(
        &mut self,
        admit: impl FnOnce(DocumentId) -> PortResult<DocumentPolicy>,
        prepare: impl FnOnce(&Rc<Vm<Document>>, &DocumentPolicy) -> PortResult<()>,
    ) -> PortResult<Generation> {
        self.stage(Document::new, admit, |candidate| {
            prepare(&candidate.vm, &candidate.policy)
        })
    }

    /// Trusted host initializer. A script needs no extension or native grants.
    pub fn replace_with(
        &mut self,
        source: impl FnOnce(&Rc<Vm<Document>>) -> PortResult<()>,
    ) -> PortResult<Generation> {
        self.stage(Document::new, DocumentPolicy::local, |candidate| {
            source(&candidate.vm)
        })
    }
    pub fn load_script(&mut self, source: &str, url: &str) -> PortResult<Generation> {
        let filename = if url.is_empty() { "document.js" } else { url };
        if filename.contains('\0') {
            return Err(PortError::Invalid);
        }
        self.stage(Document::new, DocumentPolicy::local, |candidate| {
            let _bytes = candidate
                .policy
                .budget()
                .reserve(Resource::ResponseBytes, source.len() as u64)?;
            candidate.vm.eval_at(source, filename)
        })
    }
    pub fn load_html(&mut self, bytes: &[u8], url: &str) -> PortResult<Generation> {
        self.stage(Document::empty, DocumentPolicy::local, |candidate| {
            let _bytes = candidate
                .policy
                .budget()
                .reserve(Resource::ResponseBytes, bytes.len() as u64)?;
            let mut loader = HtmlLoader::new(candidate.vm.clone(), url, None)?;
            loader.load_local(bytes)?;
            candidate.loader = Some(loader);
            Ok(())
        })
    }
    #[cfg(feature = "framework-fixtures")]
    pub fn load_framework_fixture(&mut self, input: &[u8]) -> PortResult<Generation> {
        self.stage(Document::empty, DocumentPolicy::local, |candidate| {
            let _bytes = candidate
                .policy
                .budget()
                .reserve(Resource::ResponseBytes, input.len() as u64)?;
            let (loader, fixture) = crate::web_integration::Session::stage(&candidate.vm, input)?;
            candidate.loader = Some(loader);
            candidate.fixture = Some(fixture);
            Ok(())
        })
    }

    #[cfg(feature = "framework-fixtures")]
    pub fn inspect_framework_fixture(
        &mut self,
        generation: Generation,
        text: &str,
    ) -> PortResult<Vec<u8>> {
        let active = self.current.as_mut().ok_or(PortError::Closed)?;
        if active.vm.identity().generation != generation {
            return Err(PortError::Stale);
        }
        let fixture = active.fixture.as_mut().ok_or(PortError::Denied)?;
        if !text.is_empty() {
            fixture.release_entry(&active.vm, text)?;
        }
        fixture.snapshot(&active.vm)
    }

    pub fn input_plan<T>(
        &self,
        transfer: impl FnOnce(Vec<u8>) -> PortResult<T>,
    ) -> PortResult<Option<T>> {
        if let Some(page) = self.remote.borrow_mut().page_mut() {
            return page.input_plan(transfer);
        }
        self.vm()?.input_plan(transfer)
    }
    pub fn native_scroll(&self, position: Tap, sequence: u64, finished: bool) -> PortResult<()> {
        if let Some(page) = self.remote.borrow_mut().page_mut() {
            return page.native_scroll(position, sequence, finished);
        }
        self.vm()?.native_scroll(position, sequence, finished)
    }
    pub fn pointer(&self, sample: domport_core::pointer::Sample) -> PortResult<bool> {
        if let Some(page) = self.remote.borrow_mut().page_mut() {
            return page.pointer(sample);
        }
        self.vm()?.pointer(sample)
    }
    pub fn click(&self, tap: Tap) -> PortResult<bool> {
        if self.remote.borrow().installed().is_some_and(|b| b.failed()) {
            return Err(PortError::Stale);
        }
        if let Some(page) = self.remote.borrow_mut().page_mut() {
            return page.click(tap);
        }
        let vm = self.vm()?;
        let accepted = vm.click(tap)?;
        #[cfg(feature = "framework-fixtures")]
        if let Some(fixture) = self.current.as_ref().and_then(|a| a.fixture.as_ref()) {
            fixture.advance(&vm)?;
        }
        Ok(accepted)
    }
    /// A local DPM2 host receives unscoped system fonts. Network and signed
    /// documents already use the per-document font registry and render path.
    pub fn flush_with_typography(&self) -> PortResult<Option<MountBatch>> {
        if let Some(active) = &self.current {
            return active.vm.with_document(Document::flush_with_typography);
        }
        self.flush()
    }
    pub fn flush(&self) -> PortResult<Option<MountBatch>> {
        let Some(active) = &self.current else {
            let mut remote = self.remote.borrow_mut();
            if remote.installed().is_some_and(|b| b.failed()) {
                return Ok(None);
            }
            let now = remote.now;
            return match remote.page_mut() {
                Some(page) => page.render(now),
                None => Ok(None),
            };
        };
        active.vm.with_document(DocumentPort::flush)
    }
    pub fn ack(&self, generation: Generation, revision: Revision, applied: bool) -> PortResult<()> {
        let mut remote = self.remote.borrow_mut();
        if let Some(page) = remote.page_mut() {
            page.ack(generation, revision, applied)?;
            if applied
                && let Some(binding) = remote.installed()
                && !binding.failed()
            {
                binding.signal(LaunchSignal::Mounted(revision), false)?
            }
            return Ok(());
        }
        drop(remote);
        self.vm()?
            .with_document(|doc| doc.ack(generation, revision, applied))
    }
}
