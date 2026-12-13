//! Generated Web IDL, a per-document module graph and the HTML task model.
//! The host supplies monotonic time and rendering opportunities separately.
mod attached;
mod document;
mod modules;
mod timeline;
mod workers;
mod xml;
pub(crate) use workers::Packet;

use crate::{
    contract::*,
    vm::{Vm, builtin::source},
};
use domport_core::dom::Document;
use rquickjs::{
    Ctx, Exception, Function, JsLifetime, Object, Result as JsResult, Runtime, function::IntoArgs,
};
use std::{
    any::Any,
    cell::{Cell, RefCell},
    rc::Rc,
};

pub use modules::Execution;
pub(crate) use timeline::Timeline;

pub(crate) struct State {
    pub(crate) metadata: document::Metadata,
    pub(crate) input: RefCell<crate::pointer::InputState>,
    pub(crate) forms: Rc<RefCell<domport_core::forms::Editors>>,
    pub(crate) accessibility: RefCell<domport_core::accessibility::Tree>,
    pub(crate) resource_signals: crate::resources::bindings::Signals,
    pub(crate) script_signals: crate::scripts::Signals,
    modules: modules::Sources,
    resources: crate::policy::Budget,
    now: Cell<u64>,
    host_offset: Cell<u64>,
    pub(crate) timeline: std::cell::OnceCell<Rc<Timeline>>,
    jobs: Rc<Cell<usize>>,
}

impl State {
    pub(crate) fn new(runtime: &Runtime, resources: crate::policy::Budget) -> Self {
        let modules = modules::Sources::default();
        modules.install(runtime);
        let jobs = Rc::new(Cell::new(0usize));
        let counter = jobs.clone();
        runtime.set_promise_hook(Some(Box::new(move |_, event, _, _| {
            if event == rquickjs::promise::PromiseHookType::Before {
                counter.set(counter.get().saturating_add(1));
            }
        })));
        Self {
            metadata: document::Metadata::default(),
            input: RefCell::default(),
            forms: Rc::default(),
            accessibility: RefCell::default(),
            resource_signals: Default::default(),
            script_signals: Default::default(),
            modules,
            resources,
            now: Cell::new(0),
            host_offset: Cell::new(0),
            timeline: Default::default(),
            jobs,
        }
    }
}

#[derive(JsLifetime)]
struct Hooks<'js>(Object<'js>);

pub(crate) fn install<'js>(
    ctx: &Ctx<'js>,
    state: &State,
    port: Object<'js>,
    dom: Object<'js>,
    doc: Rc<dyn Any>,
) -> JsResult<Function<'js>> {
    if let Ok(doc) = doc.downcast::<RefCell<Document>>() {
        crate::forms::install(ctx, &port, &doc, &state.forms)?;
        crate::scripts::install(ctx, &port, &state.script_signals, doc.clone())?;
        crate::resources::bindings::install(ctx, &port, &state.resource_signals, doc.clone())?;
        attached::install(ctx, &port, doc.clone(), &state.metadata)?;
        document::install(ctx, &port, doc, &state.metadata)?;
    }
    workers::install(ctx, &port, state.modules.clone(), state.resources.clone())?;
    modules::install(ctx)?;
    port.set("parseXML", Function::new(ctx.clone(), xml::decode)?)?;
    for script in [
        source!(include_str!("nodes.js")),
        source!(include_str!("traversal.js")),
        source!(include_str!("elements.js")),
        source!(include_str!("attributes.js")),
        source!(include_str!("documents.js")),
        source!(include_str!("range.js")),
        source!(include_str!("../resources/elements.js")),
        source!(include_str!("style.js")),
        source!(include_str!("mutations.js")),
        source!(include_str!("tasks.js")),
        source!(include_str!("attached.js")),
        source!(include_str!("../scripts/elements.js")),
        source!(include_str!("workers.js")),
        source!(include_str!("../pointer/input.js")),
        source!(include_str!("../forms/editing.js")),
        source!(include_str!("../accessibility/actions.js")),
        source!(include_str!("../lifecycle/linked.js")),
        source!(include_str!("../lifecycle/install.js")),
    ] {
        let install = script.instantiate(ctx)?;
        install.call::<_, ()>((port.clone(), dom.clone()))?;
    }
    let converters: Function = source!(include_str!("idl.js")).instantiate(ctx)?;
    let bind: Function = converters.call((dom.clone(),))?;
    let generated: Function =
        source!(include_str!("../../../../generated/webidl/bindings.js")).instantiate(ctx)?;
    generated.call::<_, ()>((bind,))?;
    dom.get::<_, Function>("finish")?.call::<_, ()>(())?;
    let click = dom.get("click")?;
    ctx.store_userdata(Hooks(dom))
        .map_err(|_| Exception::throw_message(ctx, "Busy Web IDL hooks"))?;
    Ok(click)
}

pub(crate) fn call<'js, T: rquickjs::FromJs<'js>>(
    ctx: &Ctx<'js>,
    name: &str,
    args: impl IntoArgs<'js>,
) -> JsResult<T> {
    // Release the userdata guard before invoking a potentially reentrant hook.
    let hook: Function = ctx
        .userdata::<Hooks>()
        .ok_or_else(|| Exception::throw_message(ctx, "Closed document"))?
        .0
        .get(name)?;
    hook.call(args)
}

pub(crate) fn classic(ctx: &Ctx<'_>, id: NodeId, source: &str, filename: &str) -> JsResult<()> {
    use rquickjs::{CatchResultExt, ThrowResultExt, context::EvalOptions};
    let previous: NodeId = call(ctx, "currentScript", (id,))?;
    let mut options = EvalOptions::default();
    options.strict = false;
    options.filename = Some(filename.into());
    // A nested document.write must restore the outer script even on failure.
    let result = ctx.eval_with_options(source, options).catch(ctx);
    // Report inside the failing script's scope. Even a reporting failure
    // must not strand the nested element as document.currentScript.
    let report = if let Err(error) = &result {
        call::<()>(ctx, "scriptReport", (false, error.to_string(), filename)).catch(ctx)
    } else {
        Ok(())
    };
    call::<()>(ctx, "currentScript", (previous,))?;
    report.throw(ctx)?;
    result.throw(ctx)
}

pub(crate) fn collect(ctx: &Ctx<'_>) -> JsResult<()> {
    call(ctx, "collect", ())
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReadyState {
    Loading,
    Interactive,
    Complete,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WebTarget {
    Window,
    Document,
    Node(NodeId),
}

impl<D: DocumentPort + 'static> Vm<D> {
    /// Drain Promise jobs, queueMicrotask and MutationObserver deliveries,
    /// including work queued by parser and native writes. Do not run timers.
    pub fn microtask_checkpoint(&self) -> PortResult<usize> {
        let before = self.web.jobs.get();
        self.turn(|_| Ok(()))?;
        Ok(self.web.jobs.get().saturating_sub(before))
    }

    fn advance(&self, monotonic_ns: u64) -> PortResult<f64> {
        if monotonic_ns < self.web.now.get() {
            return Err(PortError::Invalid);
        }
        self.web.now.set(monotonic_ns);
        Ok(monotonic_ns as f64 / 1e6)
    }

    /// Parser and network callbacks register timers in document time. Only
    /// host deadlines include the uptime before creation and while frozen.
    /// Updating the clock must never dispatch queued tasks.
    pub(crate) fn set_task_clock(&self, host_ns: u64, elapsed_ns: u64) -> PortResult<()> {
        let offset = host_ns.checked_sub(elapsed_ns).ok_or(PortError::Invalid)?;
        let changed = self.web.now.get() != elapsed_ns;
        let time = self.advance(elapsed_ns)?;
        self.web.host_offset.set(offset);
        if let Some(clock) = self.web.timeline.get() {
            clock.tick(host_ns);
        }
        if !changed {
            return Ok(());
        }
        self.turn(|ctx| call(ctx, "setTaskClock", (time,)))
    }

    /// Native input arrives on the same host uptime clock as frame ticks.
    /// Expose its original sample instant on this realm's paused timeline.
    pub(crate) fn event_timestamp_ms(&self, host_ns: u64) -> f64 {
        if let Some(clock) = self.web.timeline.get() {
            return clock.event_ms(host_ns);
        }
        host_ns.saturating_sub(self.web.host_offset.get()) as f64 / 1e6
    }

    /// A single task and its complete microtask checkpoint. The caller can
    /// interleave other event sources without draining recursive timer chains.
    pub fn run_one_task(&self, monotonic_ns: u64) -> PortResult<bool> {
        let time = self.advance(monotonic_ns)?;
        self.turn(|ctx| call(ctx, "runTask", (time,)))
    }

    /// Bound one pump so an unbounded posted-message chain cannot starve
    /// rendering, cancellation or native input. More work stays queued.
    pub fn run_tasks(&self, monotonic_ns: u64) -> PortResult<usize> {
        let mut count = 0;
        while count < 256 && self.run_one_task(monotonic_ns)? {
            count += 1;
        }
        Ok(count)
    }

    /// Return a deadline on the host's monotonic clock. A restored realm
    /// resumes with its full remaining delay, even after a long suspension.
    pub fn next_timer_ns(&self) -> PortResult<Option<u64>> {
        let due: Option<f64> = self.turn(|ctx| call(ctx, "nextTimer", ()))?;
        Ok(due.map(|ms| {
            self.web
                .host_offset
                .get()
                .saturating_add((ms * 1e6).ceil() as u64)
        }))
    }

    /// Snapshot a rendering opportunity once, then run each still-live
    /// callback with its own checkpoint. New requests wait for the next frame.
    pub fn animation_frame(&self, monotonic_ns: u64) -> PortResult<usize> {
        let time = self.advance(monotonic_ns)?;
        let requests: Vec<u32> = self.turn(|ctx| call(ctx, "beginFrame", (time,)))?;
        let mut delivered = 0;
        for request in requests {
            if self.turn(|ctx| call::<bool>(ctx, "runFrame", (request,)))? {
                delivered += 1;
            }
        }
        Ok(delivered)
    }

    pub fn set_ready_state(&self, state: ReadyState) -> PortResult<bool> {
        let name = match state {
            ReadyState::Loading => "loading",
            ReadyState::Interactive => "interactive",
            ReadyState::Complete => "complete",
        };
        self.turn(|ctx| call(ctx, "ready", (name,)))
    }

    /// The resource and navigation schedulers own the timing of DOMContentLoaded,
    /// load, pageshow and script events. Only the host can send trusted events.
    pub fn dispatch_web_event(&self, target: WebTarget, kind: &str) -> PortResult<bool> {
        let node = match target {
            WebTarget::Window => None,
            WebTarget::Document => Some(0),
            WebTarget::Node(id) if id != 0 => {
                self.with_document(|d| d.node(id))?;
                Some(id)
            }
            _ => return Err(PortError::Invalid),
        };
        self.turn(|ctx| call(ctx, "dispatchHost", (node, kind)))
    }
}

pub(crate) fn network_hooks<'js>(ctx: &Ctx<'js>) -> JsResult<Object<'js>> {
    Ok(ctx
        .userdata::<Hooks>()
        .ok_or_else(|| Exception::throw_message(ctx, "Closed document"))?
        .0
        .clone())
}
impl Vm<Document> {
    pub(crate) fn dispatch_location_change(
        &self,
        old: &str,
        new: &str,
        pop: bool,
    ) -> PortResult<()> {
        self.turn(|ctx| call(ctx, "locationChange", (old, new, pop)))
    }
}
