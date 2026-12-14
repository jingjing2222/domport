//! A Page, including all its child browsing contexts, lives on one document
//! thread. Network delivery, script tasks, rendering opportunities and native
//! presentation acknowledgments are four separate entry points.
mod fonts;
mod frames;
mod messages;
mod realm;
mod transport;

/// Let the matched native controls use the same bounded SFNT decoder as pages.
#[cfg(feature = "web-scene")]
pub fn decode_scene_font(bytes: &[u8]) -> PortResult<std::borrow::Cow<'_, [u8]>> {
    fonts::decode(bytes)
}

use crate::network::Client;
use crate::{
    contract::*,
    policy::DocumentPolicy,
    resources::{Asset, Discovery, Failure, Notice, Resources, Ticket},
    scripts::{Scripts, SharedResources, Step},
    streaming::{DocumentStream, Limits},
    vm::Vm,
    web::{self, ReadyState, WebTarget},
};
use domport_core::{
    dom::{Document, DocumentBackends},
    layout::ImageBackend,
    text::NativeTextBackend,
};
use frames::Child;
use messages::Endpoint;
pub use realm::{AssetHandler, AssetHandlers};
use realm::{HostState, Realm};
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, VecDeque},
    rc::Rc,
};
use transport::Requests;

#[cfg(test)]
#[path = "../../../../tests/lifecycle/page.rs"]
mod tests;

/// The native surface owns the actual text and image backends. The page and
/// its descendants retain only weak callback handles. Every provisional and
/// committed document on that surface draws from the same generation counter.
pub struct Host<'a> {
    pub viewport: Viewport,
    pub text: Option<&'a NativeTextBackend>,
    pub images: Option<&'a ImageBackend>,
    pub native_scroll: bool,
    pub generations: Rc<Cell<Generation>>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Event {
    Loading,
    Interactive,
    DomContentLoaded,
    Complete,
    Load,
    PageHide { persisted: bool },
    PageShow { persisted: bool },
    Blocked,
    Submitted(Revision),
    Acknowledged(Revision),
    Replaced,
    Aborted,
    Closed,
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Trace {
    pub sequence: u64,
    pub document: DocumentId,
    pub request: RequestId,
    pub monotonic_ns: u64,
    pub event: Event,
}

#[derive(Default)]
struct Clock {
    previous: Option<u64>,
    elapsed: u64,
    frozen: bool,
}
impl Clock {
    fn advance(&mut self, now: u64) -> PortResult<u64> {
        if let Some(old) = self.previous {
            let delta = now.checked_sub(old).ok_or(PortError::Invalid)?;
            if !self.frozen {
                self.elapsed += delta;
            }
        }
        self.previous = Some(now);
        Ok(self.elapsed)
    }
}

pub struct Page {
    realm: Rc<Realm>,
    stream: DocumentStream,
    graph: SharedResources,
    scripts: Rc<Scripts>,
    requests: Requests,
    children: BTreeMap<NodeId, Child>,
    clock: Clock,
    ready: ReadyState,
    dcl: bool,
    submitted: Option<Revision>,
    blocked: bool,
    displayed: bool,
    aborted: bool,
    fonts_loading: bool,
    closed: bool,
    trace: VecDeque<Trace>,
    sequence: u64,
}

impl Page {
    pub fn new(
        policy: DocumentPolicy,
        client: Rc<Client>,
        final_url: &str,
        headers: Headers,
        request: RequestId,
        host: Host<'_>,
    ) -> PortResult<Self> {
        Self::new_with_scripting(policy, client, final_url, headers, request, host, true)
    }
    pub fn new_with_scripting(
        policy: DocumentPolicy,
        client: Rc<Client>,
        final_url: &str,
        headers: Headers,
        request: RequestId,
        host: Host<'_>,
        scripting: bool,
    ) -> PortResult<Self> {
        policy.require_live()?;
        if host.generations.get() < policy.id().generation || request == 0 || !host.viewport.valid()
        {
            return Err(PortError::Invalid);
        }
        let shared = Rc::new(HostState {
            backends: DocumentBackends::new(host.text, host.images),
            generations: host.generations,
            native_scroll: host.native_scroll,
            assets: Default::default(),
        });
        let realm = Rc::new(Realm {
            time_origin: Default::default(),
            fonts: fonts::Fonts::new()?,
            retired: Default::default(),
            endpoint: Endpoint::new(policy.clone(), None),
            policy,
            client,
            request,
            url: final_url.into(),
            headers,
            host: shared,
            viewport: Cell::new(host.viewport),
            scripting,
            replacement: Default::default(),
            blocked_styles: Default::default(),
        });
        Self::open(realm)
    }
    fn open(realm: Rc<Realm>) -> PortResult<Self> {
        let next = realm.prepare()?;
        let graph = next.resources;
        let scripts = Scripts::new(&next.vm, graph.clone(), next.policy)?;
        let stream = DocumentStream::with_scripts(
            next.vm,
            next.request,
            graph.borrow().base().as_str(),
            &realm.headers,
            Limits::default(),
            scripts.clone(),
        )?;
        let mut page = Self {
            realm,
            stream,
            graph,
            scripts,
            requests: Default::default(),
            children: Default::default(),
            clock: Default::default(),
            ready: ReadyState::Loading,
            dcl: false,
            submitted: None,
            blocked: false,
            displayed: false,
            aborted: false,
            fonts_loading: false,
            closed: false,
            trace: Default::default(),
            sequence: 0,
        };
        page.note(Event::Loading);
        Ok(page)
    }
    /// The synchronous handler returns only after the platform accepted a font
    /// or CSS image. It must copy any data it wants to retain and must not call
    /// back into this page or block waiting for the UI thread.
    /// Scope numbers are unique for the process lifetime. The release callback
    /// runs on this same document thread once per retired scope. Freezing a
    /// cached page does not retire its fonts. Install once before delivery.
    pub fn set_asset_handler(
        &mut self,
        handler: Rc<AssetHandler>,
        release: Rc<dyn Fn(u32)>,
    ) -> PortResult<()> {
        self.check()?;
        if self.realm.host.assets.borrow().is_some() {
            return Err(PortError::Busy);
        }
        self.realm.host.assets.replace(Some(realm::AssetHandlers {
            install: handler,
            release,
        }));
        Ok(())
    }
    pub fn identity(&self) -> DocumentId {
        self.stream.document()
    }
    pub fn request(&self) -> RequestId {
        self.stream.request()
    }
    pub fn policy(&self) -> &DocumentPolicy {
        &self.realm.policy
    }
    pub(crate) fn active_client(&self) -> Rc<Client> {
        self.realm.client.clone()
    }
    pub fn ready_state(&self) -> ReadyState {
        self.ready
    }
    pub fn complete(&self) -> bool {
        self.ready == ReadyState::Complete && !self.closed
    }
    pub fn capacity(&self) -> usize {
        if self.active().is_ok() {
            self.stream.capacity()
        } else {
            0
        }
    }
    pub fn vm(&self) -> PortResult<Rc<Vm<Document>>> {
        self.active()?;
        Ok(self.stream.vm().clone())
    }
    /// Hand pending top-level requests to the surface's navigation owner.
    /// Child requests cannot be mistaken for a top-level history mutation.
    pub fn take_navigation(&self) -> PortResult<Option<crate::navigation::Navigation>> {
        self.active()?;
        self.realm.client.take_navigation()
    }
    pub fn take_trace(&mut self) -> Vec<Trace> {
        self.trace.drain(..).collect()
    }
    pub fn take_resource_trace(&mut self) -> Vec<crate::resources::Trace> {
        self.graph.borrow_mut().drain_trace().collect()
    }
    pub(crate) fn startup_result(&self) -> Option<bool> {
        self.scripts.startup_result()
    }
    pub fn take_script_trace(&self) -> Vec<crate::scripts::Trace> {
        self.scripts.take_trace()
    }
    fn note(&mut self, event: Event) {
        if self.trace.len() >= 8192 {
            self.trace.pop_front();
        }
        self.sequence += 1;
        self.trace.push_back(Trace {
            sequence: self.sequence,
            document: self.identity(),
            request: self.request(),
            monotonic_ns: self.clock.previous.unwrap_or(0),
            event,
        });
    }
    fn check(&self) -> PortResult<()> {
        if self.closed {
            return Err(PortError::Closed);
        }
        self.realm.policy.require_live()
    }
    fn active(&self) -> PortResult<()> {
        self.check()?;
        if self.clock.frozen {
            return Err(PortError::Stale);
        }
        Ok(())
    }
    /// Provide the final response's subsequent parts. Keep and retry the
    /// unaccepted suffix of Bytes after pumping. No JS runs in receive.
    pub fn receive(
        &mut self,
        document: DocumentId,
        request: RequestId,
        part: &ResponsePart,
    ) -> PortResult<usize> {
        self.active()?;
        if self.aborted || self.identity() != document || self.request() != request {
            return Err(PortError::Stale);
        }
        let result = self.stream.receive(document, request, part);
        if matches!(part, ResponsePart::Cancelled | ResponsePart::Failed(_))
            || result == Err(PortError::Quota)
        {
            self.close()
        }
        result
    }
    fn refresh(&mut self) -> PortResult<bool> {
        self.stream
            .vm()
            .with_document(|doc| self.graph.borrow_mut().update(doc, Discovery::Dynamic))?;
        self.requests
            .submit(&self.realm, &mut self.graph.borrow_mut())
    }
    fn replacement(&mut self) -> PortResult<()> {
        let realm = self.realm.replacement.take().ok_or(PortError::Stale)?;
        if realm.policy.id() != self.identity() {
            return Err(PortError::Stale);
        }
        self.children.clear();
        self.realm.retire();
        self.realm = realm;
        self.requests = Default::default();
        self.graph = self.scripts.resources();
        self.ready = ReadyState::Loading;
        self.dcl = false;
        self.blocked = false;
        self.displayed = false;
        self.aborted = false;
        self.fonts_loading = false;
        self.submitted = None;
        self.clock.elapsed = 0;
        self.note(Event::Replaced);
        self.note(Event::Loading);
        Ok(())
    }
    /// Advance at most one parser/script task, one posted task, a bounded
    /// response batch and child work. True means another turn is useful now.
    /// False means wait for an external signal, a timer or a rendering tick.
    pub fn pump(&mut self, monotonic_ns: u64) -> PortResult<bool> {
        self.active()?;
        let time = self.clock.advance(monotonic_ns)?;
        let vm = self.vm()?;
        let mut progress = false;
        if !self.stream.replacement_pending() {
            vm.set_task_clock(monotonic_ns, time)?;
            progress |= self.requests.receive(&self.realm, &self.graph, &vm)?;
            if !self.stream.replacement_pending() {
                progress |= self.realm.client.pump_web(&vm)?;
            }
            if !self.stream.replacement_pending() {
                progress |= vm.run_one_task(time)?;
            }
            if !self.stream.replacement_pending() {
                progress |= self.realm.endpoint.deliver(&vm)?
            }
        }
        let step = self.scripts.step(&mut self.stream)?;
        let can_load = matches!(step, Step::Idle | Step::Waiting);
        match step {
            Step::Yield => progress = true,
            Step::Parsed => {
                self.ready = ReadyState::Interactive;
                vm.set_ready_state(self.ready)?;
                self.note(Event::Interactive);
                self.scripts.begin_deferred()?;
                progress = true;
            }
            Step::DeferredDone => {
                self.dcl = true;
                vm.dispatch_web_event(WebTarget::Document, "DOMContentLoaded")?;
                self.note(Event::DomContentLoaded);
                progress = true;
            }
            Step::Replaced { .. } => {
                self.replacement()?;
                return Ok(true);
            }
            Step::Idle | Step::NeedInput | Step::Waiting => {}
        }
        if self.stream.replacement_pending() {
            return Ok(true);
        }
        progress |= self.refresh()?;
        let loading = self.graph.borrow().fonts_loading();
        if loading != self.fonts_loading {
            self.fonts_loading = loading;
            vm.turn(|ctx| web::call::<()>(ctx, "fontLoading", (loading,)))?;
            progress = true;
        }
        progress |= self.pending_child_navigations()?;
        if self.notice()? {
            return Ok(true);
        }
        progress |= self.advance_children(monotonic_ns)?;
        if self.notice()? {
            return Ok(true);
        }
        // The DOMContentLoaded task may have inserted a new delaying element.
        // Recheck after its checkpoint and deliver element notifications first.
        if can_load
            && self.dcl
            && !self.complete()
            && !self.scripts.delays_load()
            && self.graph.borrow().pending().load == 0
        {
            self.ready = ReadyState::Complete;
            vm.set_ready_state(self.ready)?;
            self.note(Event::Complete);
            if self.stream.replacement_pending() {
                return Ok(true);
            }
            vm.turn(|ctx| web::call::<()>(ctx, "windowLoad", ()))?;
            self.note(Event::Load);
            if !self.stream.replacement_pending() {
                self.transition(true, false)?;
            }
            return Ok(true);
        }
        Ok(progress)
    }
    fn notice(&mut self) -> PortResult<bool> {
        if let Some((_, attribute)) = self.realm.blocked_styles.borrow_mut().pop_front() {
            self.stream
                .vm()
                .turn(|ctx| web::call::<()>(ctx, "styleViolation", (attribute, "inline")))?;
            return Ok(true);
        }
        let Some(notice) = self.graph.borrow_mut().next_notice() else {
            return Ok(false);
        };
        match notice {
            Notice::Element { node, result } => {
                if result.is_err() {
                    self.clear_failed_navigation(node);
                }
                let vm = self.vm()?;
                if matches!(&result,Err(Failure::Network(reason)) if reason.starts_with("CSP:style-src"))
                {
                    let blocked = vm.with_document(|doc| {
                        Ok(doc.attribute(node, "href")?.unwrap_or_default().to_owned())
                    })?;
                    vm.turn(|ctx| web::call::<()>(ctx, "styleViolation", (false, blocked)))?;
                }
                vm.dispatch_web_event(
                    WebTarget::Node(node),
                    if result.is_ok() { "load" } else { "error" },
                )?;
            }
            Notice::Asset { ticket, asset } => {
                let outcome = self
                    .graph
                    .borrow()
                    .outcome(ticket)
                    .ok_or(PortError::Stale)?;
                let result = outcome.and_then(|response| {
                    self.realm
                        .fonts
                        .install(&self.realm, self.stream.vm(), &asset, response.bytes())
                        .map_err(Into::into)
                });
                self.stream.vm().with_document(|doc| {
                    self.graph.borrow_mut().finish_asset(doc, ticket, result)
                })?;
            }
            Notice::Frame { node, ticket } => {
                if let Err(error) = self.open_child(node, ticket) {
                    self.reject_child(node, ticket, error)?
                }
            }
            Notice::FrameDetached { node, document } => self.detach_child(node, document)?,
        }
        Ok(true)
    }
    fn transition(&mut self, show: bool, persisted: bool) -> PortResult<()> {
        let name = if show { "pageshow" } else { "pagehide" };
        self.stream
            .vm()
            .turn(|ctx| web::call::<()>(ctx, "pageTransition", (name, persisted)))?;
        self.note(if show {
            Event::PageShow { persisted }
        } else {
            Event::PageHide { persisted }
        });
        Ok(())
    }
    pub fn hide(&mut self, persisted: bool, monotonic_ns: u64) -> PortResult<()> {
        self.active()?;
        if persisted && !self.cacheable() {
            return Err(PortError::Busy);
        }
        let time = self.clock.advance(monotonic_ns)?;
        self.stream.vm().set_task_clock(monotonic_ns, time)?;
        self.transition(false, persisted)?;
        for child in self.children.values_mut() {
            child.page.hide(persisted, monotonic_ns)?;
        }
        if persisted {
            self.stream.vm().suspend(true)?;
            self.realm.time_origin.freeze(std::time::Instant::now());
            self.clock.frozen = true;
        } else {
            self.close()
        }
        Ok(())
    }
    pub fn cacheable(&self) -> bool {
        !self.aborted
            && self.complete()
            && self.submitted.is_none()
            && self.realm.client.pending() == 0
            && !self.stream.replacement_pending()
            && self.children.values().all(Child::cacheable)
    }
    pub fn restore(&mut self, monotonic_ns: u64) -> PortResult<()> {
        self.restore_into(monotonic_ns, self.realm.viewport.get())
    }
    pub(crate) fn restore_into(&mut self, monotonic_ns: u64, viewport: Viewport) -> PortResult<()> {
        self.check()?;
        if !viewport.valid() {
            return Err(PortError::Invalid);
        }
        if !self.clock.frozen {
            return Err(PortError::Stale);
        }
        let time = self.clock.advance(monotonic_ns)?;
        self.stream.vm().suspend(false)?;
        self.realm.time_origin.resume(std::time::Instant::now());
        self.clock.frozen = false;
        self.stream.vm().set_task_clock(monotonic_ns, time)?;
        // A cached page may have missed a rotation. Make the new viewport
        // visible to synchronous reads in visibilitychange and pageshow.
        let resized = self.set_viewport(viewport)?;
        self.transition(true, true)?;
        for child in self.children.values_mut() {
            child.page.restore(monotonic_ns)?;
        }
        if resized && !self.stream.replacement_pending() {
            self.vm()?.dispatch_web_event(WebTarget::Window, "resize")?;
        }
        Ok(())
    }
    fn set_viewport(&mut self, viewport: Viewport) -> PortResult<bool> {
        let vm = self.vm()?;
        if self.realm.viewport.get() == viewport {
            return Ok(false);
        }
        vm.with_document(|doc| doc.resize(viewport))?;
        self.realm.viewport.set(viewport);
        Ok(true)
    }
    pub fn resize(&mut self, viewport: Viewport) -> PortResult<()> {
        if self.set_viewport(viewport)? {
            self.vm()?.dispatch_web_event(WebTarget::Window, "resize")?;
        }
        Ok(())
    }
    pub fn click(&mut self, mut tap: Tap) -> PortResult<bool> {
        let vm = self.vm()?;
        if let Some((document, node)) = vm.with_document(|doc| doc.frame_target(tap))? {
            let child = self.frame_input(document, &mut tap)?;
            let path = child.with_document(|doc| {
                if !doc.is_connected(node)? {
                    return Err(PortError::Stale);
                }
                doc.event_path(node, "click")
            })?;
            child.click_path(path, tap)
        } else {
            vm.click(tap)
        }
    }
    fn displayable(&mut self, monotonic_ns: u64) -> PortResult<bool> {
        self.active()?;
        let time = self.clock.advance(monotonic_ns)?;
        if self.stream.replacement_pending() {
            return Ok(false);
        }
        let vm = self.vm()?;
        vm.set_task_clock(monotonic_ns, time)?;
        self.refresh()?;
        let has_body = vm.with_document(|doc| match doc.body() {
            Ok(_) => Ok(true),
            Err(PortError::NotFound) => Ok(false),
            Err(e) => Err(e),
        })?;
        if !has_body && !self.displayed {
            return Ok(false);
        }
        if self.graph.borrow().pending().render != 0 {
            if !self.blocked {
                self.note(Event::Blocked);
                self.blocked = true
            }
            return Ok(false);
        }
        self.blocked = false;
        vm.animation_frame(time)?;
        self.refresh()?;
        if self.stream.replacement_pending() || self.graph.borrow().pending().render != 0 {
            return Ok(false);
        }
        let lazy = self.graph.borrow().lazy_nodes();
        if !lazy.is_empty() {
            let viewport = self.realm.viewport.get();
            let mut graph = self.graph.borrow_mut();
            vm.with_document(|doc| {
                for node in lazy {
                    if !doc.is_connected(node)? {
                        continue;
                    }
                    let frame = doc.bounding_rect(node)?;
                    if frame.x < viewport.width
                        && frame.y < viewport.height
                        && frame.x + frame.width >= 0.
                        && frame.y + frame.height >= 0.
                        && doc.computed(node, "display", viewport)? != "none"
                    {
                        graph.activate_lazy(node)?;
                    }
                }
                Ok(())
            })?;
            drop(graph);
            self.refresh()?;
        }
        self.render_children(monotonic_ns)?;
        self.displayed = has_body;
        Ok(true)
    }
    pub fn render(&mut self, monotonic_ns: u64) -> PortResult<Option<MountBatch>> {
        if !self.displayable(monotonic_ns)? {
            return Ok(None);
        }
        let batch = self.stream.vm().with_document(DocumentPort::flush)?;
        if let Some(batch) = &batch {
            self.submitted = Some(batch.revision);
            self.note(Event::Submitted(batch.revision));
        }
        Ok(batch)
    }
    pub fn ack(
        &mut self,
        generation: Generation,
        revision: Revision,
        applied: bool,
    ) -> PortResult<()> {
        self.vm()?
            .with_document(|doc| doc.ack(generation, revision, applied))?;
        self.submitted = None;
        if applied {
            self.note(Event::Acknowledged(revision))
        }
        Ok(())
    }
    /// Stop only the current navigation. Preserve handlers, mounted views,
    /// the acknowledged revision and the VM for subsequent user actions.
    /// End readiness without manufacturing DOMContentLoaded, load or pageshow.
    pub(crate) fn abort_loading(&mut self) -> PortResult<()> {
        let vm = self.vm()?;
        if self.aborted {
            return Ok(());
        }
        self.aborted = true;
        self.stream.abort_input();
        self.requests = Default::default();
        vm.with_document(|doc| self.graph.borrow_mut().abort_loading(doc))?;
        for child in self.children.values_mut() {
            child.abort_loading()?;
        }
        self.scripts.abort_loading()?;
        self.realm.client.abort_loading(&vm)?;
        self.ready = ReadyState::Complete;
        vm.set_ready_state(self.ready)?;
        self.note(Event::Aborted);
        Ok(())
    }
    pub fn close(&mut self) {
        if self.closed {
            return;
        }
        self.closed = true;
        self.children.clear();
        let _ = self.stream.cancel(self.identity(), self.request());
        self.scripts.close();
        self.realm.retire();
        self.note(Event::Closed)
    }
}
impl Drop for Page {
    fn drop(&mut self) {
        self.close()
    }
}
