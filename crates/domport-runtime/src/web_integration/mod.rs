//! Framework fixture transport and inspections. This entire module is
//! omitted from host libraries unless explicitly built for framework tests.
#![cfg(feature = "framework-fixtures")]
#[cfg(any(target_os = "ios", target_os = "android"))]
pub mod stack;
mod transport;

use crate::{
    bindings::bridge,
    contract::*,
    loader::HtmlLoader,
    vm::Vm,
    web::{Execution, ReadyState, WebTarget},
};
use domport_core::dom::Document;
use rquickjs::{Ctx, Function, Object, function::This};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    cell::Cell,
    collections::BTreeMap,
    rc::Rc,
    sync::{Arc, Mutex},
};
use transport::{Transport, digest};
use url::Url;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    name: String,
    #[serde(rename = "holdEntry")]
    hold_entry: bool,
    files: BTreeMap<String, String>,
}

pub(crate) struct Session {
    name: String,
    digest: String,
    pending: Option<Script>,
    clock: Cell<u64>,
    resources: Arc<Mutex<Transport>>,
}

impl Session {
    pub(crate) fn stage(vm: &Rc<Vm<Document>>, bytes: &[u8]) -> PortResult<(HtmlLoader, Self)> {
        if bytes.len() > 2 * 1024 * 1024 {
            return Err(PortError::Quota);
        }
        let input: Input = serde_json::from_slice(bytes).map_err(|_| PortError::Invalid)?;
        if input.name.is_empty()
            || input.name.len() > 80
            || !input
                .name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
            || !input.files.keys().map(String::as_str).eq([
                "action.mjs",
                "app.mjs",
                "entry.mjs",
                "index.html",
            ])
        {
            return Err(PortError::Invalid);
        }
        let base = Url::parse(&format!("https://frameworks.invalid/{}/", input.name))
            .map_err(|_| PortError::Invalid)?;
        let mut loader = HtmlLoader::new(vm.clone(), base.as_str(), Some("utf-8"))?;
        for name in ["app.mjs", "action.mjs"] {
            let url = base.join(name).map_err(|_| PortError::Invalid)?;
            vm.register_module(url.as_str(), &input.files[name])?;
        }
        let mut resources = Transport::new(vm.identity(), base.clone(), input.files);
        let html = resources.read("index.html", "GET", b"")?;
        let mut state = loader.feed(vm.identity(), html.as_bytes(), true)?;
        let mut pending = None;
        while let ParserState::Suspended(point) = state {
            let script = loader.script(point)?;
            if pending.is_some()
                || !script.source.trim().is_empty()
                || script.attributes.get("type").map(String::as_str) != Some("module")
                || script.attributes.get("src").map(String::as_str) != Some("./entry.mjs")
            {
                return Err(PortError::Denied);
            }
            let url = base
                .join(&script.attributes["src"])
                .map_err(|_| PortError::Syntax)?;
            pending = Some(Script {
                document: vm.identity(),
                node: point.script,
                source: resources.files_entry()?.to_owned(),
                base: url.into(),
                module: true,
                queue: Queue::Deferred,
            });
            state = loader.resume(point)?;
        }
        if state != ParserState::Complete || pending.is_none() {
            return Err(PortError::Invalid);
        }
        vm.set_ready_state(ReadyState::Interactive)?;
        let resources = Arc::new(Mutex::new(resources));
        let provider = resources.clone();
        vm.fixture_source(Arc::new(move |url| {
            provider
                .lock()
                .map_err(|_| PortError::Closed)?
                .read(url, "GET", b"")
                .map(Arc::from)
        }));
        let actions = resources.clone();
        vm.turn(|ctx| {
            let request = Function::new(
                ctx.clone(),
                move |cx: Ctx<'_>, url: String, method: String, body: String| {
                    let text = actions
                        .lock()
                        .map_err(|_| PortError::Closed)
                        .and_then(|mut port| port.read(&url, &method, body.as_bytes()));
                    bridge(&cx, text)
                },
            )?;
            let install: Function = ctx.eval(include_str!("transport.js"))?;
            install.call::<_, ()>((request,))
        })?;
        let mut session = Self {
            name: input.name,
            digest: digest(bytes),
            resources,
            pending,
            clock: Cell::new(0),
        };
        if !input.hold_entry {
            session.launch(vm)?;
        }
        Ok((loader, session))
    }

    fn launch(&mut self, vm: &Rc<Vm<Document>>) -> PortResult<()> {
        let entry = self.pending.take().ok_or(PortError::Stale)?;
        match Execution::new(vm.clone()).execute(entry)? {
            Evaluation::Exception(e) => return Err(PortError::Exception(e)),
            Evaluation::Awaiting(_) => return Err(PortError::Busy),
            Evaluation::Complete => {}
        }
        vm.dispatch_web_event(WebTarget::Document, "DOMContentLoaded")?;
        vm.set_ready_state(ReadyState::Complete)?;
        vm.dispatch_web_event(WebTarget::Window, "load")?;
        self.advance(vm)
    }

    pub(crate) fn release_entry(&mut self, vm: &Rc<Vm<Document>>, text: &str) -> PortResult<()> {
        if self.pending.is_none() {
            return Err(PortError::Stale);
        }
        if text.len() > 1024 {
            return Err(PortError::Quota);
        }
        let node = vm.with_document(|d| d.get_element_by_id("note")?.ok_or(PortError::NotFound))?;
        // Copy the editor state observed by the native test host into the
        // same live server control before the deferred module is released.
        vm.turn(|ctx| {
            let document: Object = ctx.globals().get("document")?;
            let get: Function = document.get("getElementById")?;
            let element: Object = get.call((This(document), "note"))?;
            element.set("value", text)?;
            element
                .get::<_, Function>("focus")?
                .call::<_, ()>((This(element),))?;
            Ok(())
        })?;
        vm.dispatch_web_event(WebTarget::Node(node), "input")?;
        self.launch(vm)
    }

    pub(crate) fn advance(&self, vm: &Vm<Document>) -> PortResult<()> {
        let now = self
            .clock
            .get()
            .checked_add(16_000_000)
            .ok_or(PortError::Quota)?;
        self.clock.set(now);
        vm.run_tasks(now)?;
        vm.animation_frame(now)?;
        vm.run_tasks(now)?;
        Ok(())
    }

    pub(crate) fn snapshot(&self, vm: &Vm<Document>) -> PortResult<Vec<u8>> {
        let report = if self.pending.is_some() {
            Value::Null
        } else {
            let result: String =
                vm.turn(|ctx| ctx.globals().get::<_, Function>("frameworkState")?.call(()))?;
            serde_json::from_str(&result).map_err(|_| PortError::Invalid)?
        };
        let nodes = vm.with_document(|doc| {
            let mut nodes = BTreeMap::new();
            for name in ["action", "note", "hint"] {
                let id = doc.get_element_by_id(name)?.ok_or(PortError::NotFound)?;
                nodes.insert(
                    name,
                    json!({"id":id, "frame":doc.frame(id)?, "text":doc.text_content(id)?}),
                );
            }
            Ok(nodes)
        })?;
        let trace = self
            .resources
            .lock()
            .map_err(|_| PortError::Closed)?
            .trace
            .clone();
        let snapshot = json!({
            "name":self.name, "digest":self.digest, "generation":vm.identity().generation,
            "nodes":nodes, "requests":trace, "report":report, "diagnostics":vm.take_diagnostics(),
        });
        serde_json::to_vec(&snapshot).map_err(|_| PortError::Invalid)
    }
}
