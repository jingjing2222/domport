//! HTML script preparation and task selection. Network completions only
//! provide bytes to Resources. The document owner explicitly drives step()
//! and crosses the interactive and DOMContentLoaded barriers.
mod bindings;
mod dynamic;
pub(crate) mod maps;
mod modules;
mod policy;
mod scan;

use crate::{
    contract::*,
    policy::{DocumentPolicy, network_url},
    resources::{Attributes, Discovery, Failure, Resources, Response, Ticket},
    streaming::{self, Action, DocumentStream, Progress, ScriptPort},
    vm::Vm,
    web::{self, Execution},
};
pub(crate) use bindings::{Signals, install};
use domport_core::{dom::Document, html::ParserScript};
pub(crate) use dynamic::shutdown;
use modules::Modules;
use policy::attr;
pub use policy::{InlineScript, Kind, ScriptPolicy};
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    rc::{Rc, Weak},
    time::Instant,
};
use url::Url;

pub type SharedResources = Rc<RefCell<Resources>>;

pub struct NewRealm {
    pub vm: Rc<Vm<Document>>,
    pub resources: SharedResources,
    pub request: RequestId,
    pub policy: Rc<dyn ScriptPolicy>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    /// More parser or document work can proceed in another bounded turn.
    Yield,
    NeedInput,
    /// The owner must set interactive, then call begin_deferred.
    Parsed,
    /// All deferred evaluations have started or failed. The lifecycle
    /// owner can dispatch DOMContentLoaded independently of load delays.
    DeferredDone,
    Waiting,
    Idle,
    Replaced {
        document: DocumentId,
        request: RequestId,
    },
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stage {
    Prepared,
    Started,
    Awaiting,
    Finished,
    Exception(String),
    Failed(Failure),
    Skipped,
}
#[derive(Debug, Clone)]
pub struct Trace {
    pub document: DocumentId,
    pub sequence: u64,
    pub monotonic_ns: u64,
    pub node: NodeId,
    pub queue: Queue,
    pub stage: Stage,
}
enum Input {
    Classic(Ticket),
    Inline(String),
    Module(String),
    Failed(Failure),
}
struct Job {
    node: NodeId,
    point: Option<InsertionPoint>,
    queue: Queue,
    attrs: Attributes,
    base: Url,
    input: Input,
    barrier: Vec<NodeId>,
}
impl Job {
    fn external(&self) -> bool {
        self.attrs.contains_key("src")
    }
    fn ready(&self, resources: &Resources, modules: &Modules) -> bool {
        if resources.blocked(&self.barrier) {
            return false;
        }
        match &self.input {
            Input::Classic(ticket) => resources.outcome(*ticket).is_some(),
            Input::Module(key) => modules.ready(key).is_some(),
            _ => true,
        }
    }
}
#[derive(Default)]
struct Queues {
    next: u64,
    jobs: BTreeMap<u64, Job>,
    blocked: Option<InsertionPoint>,
    parsed: bool,
    interactive: bool,
    deferred_done: bool,
    deferred_sheets: Vec<NodeId>,
    evaluating: HashMap<NodeId, bool>,
    promises: BTreeMap<RequestId, (NodeId, Queue)>,
    modules: Modules,
    reports: VecDeque<Report>,
}
enum Report {
    Exception(String),
    Policy(String),
    Element(NodeId, bool),
    Release(NodeId),
}

struct Realm {
    vm: Weak<Vm<Document>>,
    policy: Rc<dyn ScriptPolicy>,
    resources: SharedResources,
    dynamic: dynamic::Requests,
}
pub struct Scripts {
    owner: Weak<Self>,
    realm: RefCell<Realm>,
    queues: RefCell<Queues>,
    trace: RefCell<VecDeque<Trace>>,
    startup: RefCell<HashSet<NodeId>>,
    startup_failed: Cell<bool>,
    serial: Cell<u64>,
    epoch: Instant,
    closed: Cell<bool>,
    request: Cell<RequestId>,
}

impl Scripts {
    pub fn new(
        vm: &Rc<Vm<Document>>,
        resources: SharedResources,
        policy: Rc<dyn ScriptPolicy>,
    ) -> PortResult<Rc<Self>> {
        resources
            .try_borrow_mut()
            .map_err(|_| PortError::Busy)?
            .bind(vm)?;
        let dynamic = dynamic::install(vm)?;
        let scheduler = Rc::new_cyclic(|owner| Self {
            realm: RefCell::new(Realm {
                vm: Rc::downgrade(vm),
                resources,
                policy,
                dynamic,
            }),
            owner: owner.clone(),
            queues: Default::default(),
            trace: Default::default(),
            startup: Default::default(),
            startup_failed: Cell::new(false),
            serial: Cell::new(0),
            epoch: Instant::now(),
            closed: Cell::new(false),
            request: Cell::new(0),
        });
        vm.web.script_signals.bind(Rc::downgrade(&scheduler));
        Ok(scheduler)
    }
    fn vm(&self) -> PortResult<Rc<Vm<Document>>> {
        if self.closed.get() {
            return Err(PortError::Closed);
        }
        self.realm.borrow().vm.upgrade().ok_or(PortError::Closed)
    }
    pub fn resources(&self) -> SharedResources {
        self.realm.borrow().resources.clone()
    }
    pub fn take_trace(&self) -> Vec<Trace> {
        self.trace.borrow_mut().drain(..).collect()
    }
    /// Native initialization waits for the evaluation result of required
    /// modules, including top-level await. HTML load ordering stays unchanged.
    pub(crate) fn startup_result(&self) -> Option<bool> {
        if self.startup_failed.get() {
            Some(false)
        } else {
            self.startup.borrow().is_empty().then_some(true)
        }
    }
    fn note(&self, node: NodeId, queue: Queue, stage: Stage) {
        // Transfer and permission failures do not establish either successful
        // evaluation or a deterministic failure of the signed application.
        let failed = matches!(
            stage,
            Stage::Exception(_)
                | Stage::Failed(
                    Failure::Policy(PortError::Exception(_)) | Failure::Decode | Failure::Mime
                )
        );
        if failed || matches!(stage, Stage::Finished) {
            let tracked = self.startup.borrow_mut().remove(&node);
            if tracked && failed {
                self.startup_failed.set(true);
            }
        }
        let Some(vm) = self.realm.borrow().vm.upgrade() else {
            return;
        };
        let sequence = self.serial.get().saturating_add(1);
        self.serial.set(sequence);
        let mut log = self.trace.borrow_mut();
        if log.len() >= 16384 {
            log.pop_front();
        }
        log.push_back(Trace {
            document: vm.identity(),
            sequence,
            monotonic_ns: self.epoch.elapsed().as_nanos().min(u64::MAX as u128) as u64,
            node,
            queue,
            stage,
        });
    }
    fn report(&self, report: Report) {
        self.queues.borrow_mut().reports.push_back(report)
    }
    fn deliver(&self) -> PortResult<()> {
        let vm = self.vm()?;
        for _ in 0..64 {
            let Some(report) = self.queues.borrow_mut().reports.pop_front() else {
                break;
            };
            match report {
                Report::Exception(message) => bindings::report(&vm, false, &message)?,
                Report::Policy(blocked) => bindings::report(&vm, true, &blocked)?,
                Report::Release(node) => {
                    vm.turn(|ctx| web::call::<()>(ctx, "releaseScript", (node,)))?;
                }
                Report::Element(node, success) => {
                    vm.turn(|ctx| web::call::<()>(ctx, "finishScript", (node, success)))?;
                }
            }
        }
        Ok(())
    }
    fn refresh(&self, source: Discovery) -> PortResult<()> {
        let resources = self.resources();
        self.vm()?.with_document(|doc| {
            resources
                .try_borrow_mut()
                .map_err(|_| PortError::Busy)?
                .update(doc, source)
        })
    }
    /// The lifecycle owner calls this after setting readyState=interactive.
    pub fn begin_deferred(&self) -> PortResult<()> {
        self.vm()?;
        let mut queues = self.queues.borrow_mut();
        if !queues.parsed || queues.interactive {
            return Err(PortError::Stale);
        }
        // At end of parsing, even sheets discovered after a deferred
        // script can hold the list. Share one snapshot for the whole list.
        queues.deferred_sheets = self
            .resources()
            .try_borrow()
            .map_err(|_| PortError::Busy)?
            .script_barrier();
        queues.interactive = true;
        Ok(())
    }
    pub fn deferred_done(&self) -> bool {
        self.queues.borrow().deferred_done
    }
    /// An already-started top-level await or dynamic import does not delay
    /// DOMContentLoaded. Keep servicing pending() after the load event.
    pub fn delays_load(&self) -> bool {
        let q = self.queues.borrow();
        !q.jobs.is_empty() || !q.evaluating.is_empty() || !q.reports.is_empty()
    }
    pub fn pending(&self) -> bool {
        let q = self.queues.borrow();
        self.delays_load()
            || !q.promises.is_empty()
            || !q.modules.imports.is_empty()
            || !self.realm.borrow().dynamic.borrow().is_empty()
    }
    pub(crate) fn abort_loading(&self) -> PortResult<()> {
        let vm = self.vm()?;
        let mut ids = {
            let mut q = self.queues.borrow_mut();
            q.jobs.clear();
            q.deferred_sheets.clear();
            q.blocked = None;
            q.parsed = true;
            q.interactive = true;
            q.deferred_done = true;
            q.evaluating.clear();
            q.promises.clear();
            q.reports.clear();
            q.modules.abort_loading()
        };
        ids.extend(
            self.realm
                .borrow()
                .dynamic
                .borrow_mut()
                .drain(..)
                .map(|(id, _, _)| id),
        );
        // Drop old element roots before any rejection handler can enqueue a new script.
        vm.turn(|ctx| web::call::<()>(ctx, "abortScripts", ()))?;
        // Finishing import() rejects the promise and may run author handlers.
        // Release every queue borrow first and keep the original VM pinned.
        for id in ids {
            dynamic::finish(&vm, id, None)?;
        }
        Ok(())
    }
    pub fn close(&self) {
        if self.closed.replace(true) {
            return;
        }
        self.queues.replace(Queues::default());
        self.resources().borrow_mut().close();
        if let Some(vm) = self.realm.borrow().vm.upgrade() {
            vm.revoke()
        }
    }
    fn permitted(
        &self,
        node: NodeId,
        kind: Kind,
        attrs: &Attributes,
        source: &str,
        duplicate: bool,
        parser_inserted: bool,
    ) -> PortResult<()> {
        let document = self.vm()?.identity();
        let policy = self.realm.borrow().policy.clone();
        policy.check_inline(InlineScript {
            document,
            node,
            kind,
            source,
            nonce: attrs.get("nonce").map(String::as_str),
            duplicate_attributes: duplicate,
            parser_inserted,
        })
    }
    fn track_startup(&self, node: NodeId, source: Option<&Url>) {
        if self.realm.borrow().policy.startup_script(source) {
            self.startup.borrow_mut().insert(node);
        }
    }
    fn skip(&self, node: NodeId) {
        self.note(node, Queue::Blocking, Stage::Skipped)
    }
    fn failed(&self, node: NodeId, queue: Queue, error: Failure, element_error: bool) {
        if element_error {
            self.report(Report::Element(node, false))
        } else if let Failure::Policy(PortError::Exception(ref message)) = error {
            self.report(Report::Exception(message.clone()))
        }
        self.note(node, queue, Stage::Failed(error));
    }
    /// Return source only for a dynamically inserted inline classic which
    /// executes reentrantly in the caller's already-active QuickJS context.
    fn prepare_element(
        &self,
        node: NodeId,
        mut attrs: Attributes,
        source: String,
        point: Option<InsertionPoint>,
        forced: Option<bool>,
        duplicate: bool,
    ) -> PortResult<Prepared> {
        if !self.scripting() {
            self.skip(node);
            return Ok(Prepared::Handled);
        }
        let Some(kind) = policy::classify(&attrs) else {
            self.skip(node);
            return Ok(Prepared::Handled);
        };
        let external = attrs.contains_key("src");
        if external && duplicate {
            attrs.remove("nonce");
        }
        let queue = policy::queue(&attrs, kind, forced);
        if !external && source.is_empty() {
            self.skip(node);
            return Ok(Prepared::Handled);
        }
        let vm = self.vm()?;
        let resources = self.resources();
        let base = resources.borrow().base().clone();
        self.note(node, queue, Stage::Prepared);
        // Record the obligation before an inline policy check can return.
        // Permission denial establishes neither success nor an app failure.
        if point.is_some()
            && kind != Kind::ImportMap
            && matches!(queue, Queue::Blocking | Queue::Deferred)
        {
            if !external {
                self.track_startup(node, None);
            } else if let Ok(url) = base.join(attr(&attrs, "src")) {
                self.track_startup(node, Some(&url));
            }
        }
        if !external
            && let Err(err) =
                self.permitted(node, kind, &attrs, &source, duplicate, point.is_some())
        {
            self.report(Report::Policy("inline".into()));
            self.failed(node, queue, err.into(), false);
            return Ok(Prepared::Handled);
        }
        if kind == Kind::ImportMap {
            if external {
                self.failed(node, queue, Failure::Decode, true)
            } else {
                match maps::ImportMap::parse(&base, &source) {
                    Ok(map) => {
                        vm.install_script_map(map)?;
                        self.note(node, queue, Stage::Finished)
                    }
                    Err(error) => {
                        self.report(Report::Exception("Invalid import map".into()));
                        self.failed(node, queue, error.into(), false)
                    }
                }
            }
            return Ok(Prepared::Handled);
        }
        if forced.is_some() && !external && kind == Kind::Classic {
            self.note(node, queue, Stage::Started);
            return Ok(Prepared::Reentrant {
                source,
                url: self.queues.borrow_mut().modules.classic_referrer(
                    node,
                    base.to_string(),
                    &attrs,
                ),
            });
        }
        let mut resources = resources.try_borrow_mut().map_err(|_| PortError::Busy)?;
        let mut q = self.queues.borrow_mut();
        if q.jobs.len() >= 8192 {
            return Err(PortError::Quota);
        }
        let href = attr(&attrs, "src");
        let input = if external && href.trim().is_empty() {
            Input::Failed(Failure::Decode)
        } else if kind == Kind::Module {
            let key = if external {
                q.modules.request(
                    &vm,
                    &mut resources,
                    &base,
                    href,
                    attrs.clone(),
                    modules::Initiator::Element {
                        parser: point.is_some(),
                    },
                )
            } else {
                q.modules
                    .inline(&vm, &mut resources, &base, &source, attrs.clone())
            };
            key.map(Input::Module).unwrap_or_else(Input::Failed)
        } else if external {
            resources
                .script(&base, href, &attrs, false, queue)
                .map(Input::Classic)
                .unwrap_or_else(|e| Input::Failed(e.into()))
        } else {
            Input::Inline(source)
        };
        match &input {
            Input::Classic(ticket) => resources.associate(*ticket, node),
            Input::Module(key) if external => q.modules.associate(&mut resources, key, node),
            _ => {}
        }
        let barrier = if queue == Queue::Blocking {
            resources.script_barrier()
        } else {
            vec![]
        };
        // An inline module can still dispatch an element error while its
        // dependencies load. Early inline preparation failures have no graph.
        let retain_element = external || matches!(input, Input::Module(_));
        let job = Job {
            node,
            queue,
            point,
            base,
            attrs,
            input,
            barrier,
        };
        let order = q.next.checked_add(1).ok_or(PortError::Quota)?;
        q.next = order;
        q.jobs.insert(order, job);
        Ok(if queue == Queue::Blocking {
            Prepared::Wait
        } else if retain_element {
            Prepared::Pending
        } else {
            Prepared::Handled
        })
    }
    fn take_ready(&self) -> Option<Job> {
        let resources = self.resources();
        let resources = resources.borrow();
        let mut q = self.queues.borrow_mut();
        let mut defer = false;
        let mut ordered = false;
        let order = q.jobs.iter().find_map(|(&order, job)| {
            match job.queue {
                Queue::Blocking if job.point != q.blocked => return None,
                Queue::Deferred
                    if !q.interactive || defer || resources.blocked(&q.deferred_sheets) =>
                {
                    return None;
                }
                Queue::Deferred => defer = true,
                Queue::DynamicOrdered if ordered => return None,
                Queue::DynamicOrdered => ordered = true,
                _ => {}
            }
            job.ready(&resources, &q.modules).then_some(order)
        })?;
        q.jobs.remove(&order)
    }
    fn run(&self, job: Job, stream: &mut DocumentStream) -> PortResult<()> {
        let vm = self.vm()?;
        let external = job.external();
        // Inline roots also dispatch error when fetching their dependency graph fails.
        let module_graph = matches!(&job.input, Input::Module(_));
        let Job {
            node,
            point,
            queue,
            attrs,
            base,
            input,
            ..
        } = job;
        let script = match input {
            Input::Failed(error) => Err(error),
            Input::Classic(ticket) => {
                let resources = self.resources();
                let mut resources = resources.borrow_mut();
                let result = resources
                    .outcome(ticket)
                    .ok_or(PortError::Stale)?
                    .and_then(|r| {
                        let source = policy::source(resources.policy(), &r, &attrs, false)?;
                        Ok((source, r.url.clone()))
                    });
                resources.complete(ticket, result.as_ref().map(|_| ()).map_err(Clone::clone));
                result
            }
            Input::Inline(text) => Ok((text, base.to_string())),
            Input::Module(key) => {
                let ready = self
                    .queues
                    .borrow()
                    .modules
                    .ready(&key)
                    .ok_or(PortError::Stale)?;
                match ready {
                    Err(error) => Err(error),
                    Ok(()) => {
                        self.note(node, queue, Stage::Started);
                        let result = vm.evaluate_registered_module(&key)?;
                        self.observe(node, queue, result);
                        if external {
                            self.report(Report::Element(node, true))
                        } else {
                            self.report(Report::Release(node))
                        }
                        return self.deliver();
                    }
                }
            }
        };
        let script = script.map(|(source, url)| {
            let filename = self
                .queues
                .borrow_mut()
                .modules
                .classic_referrer(node, url, &attrs);
            (source, filename)
        });
        if matches!(&script, Err(Failure::Network(reason)) if reason.starts_with("CSP:")) {
            let blocked = base.join(attr(&attrs, "src")).map_or_else(
                |_| String::new(),
                |url| {
                    if url.origin() == base.origin() {
                        url.to_string()
                    } else {
                        url.origin().ascii_serialization()
                    }
                },
            );
            self.report(Report::Policy(blocked))
        }
        if queue == Queue::Blocking {
            let point = point.ok_or(PortError::Stale)?;
            let action = match script {
                Err(error) => {
                    self.failed(node, queue, error, external);
                    self.deliver()?;
                    Action::Handled
                }
                Ok((source, url)) => {
                    self.queues.borrow_mut().evaluating.insert(node, external);
                    self.note(node, queue, Stage::Started);
                    Action::Classic { source, url }
                }
            };
            self.queues.borrow_mut().blocked = None;
            stream.resolve(point, action)?;
            return Ok(());
        }
        match script {
            Err(error) => self.failed(node, queue, error, external || module_graph),
            Ok((source, base)) => {
                self.note(node, queue, Stage::Started);
                let result = Execution::new(vm.clone()).execute(Script {
                    document: vm.identity(),
                    node,
                    source,
                    base,
                    module: false,
                    queue,
                })?;
                self.observe_classic(node, queue, result);
                if external {
                    self.report(Report::Element(node, true))
                }
            }
        }
        self.deliver()
    }
    fn observe_classic(&self, node: NodeId, queue: Queue, evaluation: Evaluation) {
        if let Evaluation::Exception(message) = evaluation {
            self.note(node, queue, Stage::Exception(message));
        } else {
            self.observe(node, queue, evaluation);
        }
    }
    fn observe(&self, node: NodeId, queue: Queue, evaluation: Evaluation) {
        match evaluation {
            Evaluation::Awaiting(id) => {
                self.queues.borrow_mut().promises.insert(id, (node, queue));
                self.note(node, queue, Stage::Awaiting)
            }
            Evaluation::Complete => self.note(node, queue, Stage::Finished),
            Evaluation::Exception(message) => {
                self.note(node, queue, Stage::Exception(message.clone()));
                self.report(Report::Exception(message))
            }
        }
    }
    fn advance_modules(&self, vm: &Vm<Document>) -> PortResult<bool> {
        let mut settled = vec![];
        {
            let mut q = self.queues.borrow_mut();
            let resources = self.resources();
            let mut resources = resources.try_borrow_mut().map_err(|_| PortError::Busy)?;
            let dynamic = self.realm.borrow().dynamic.clone();
            for (id, base, name) in dynamic.borrow_mut().drain(..) {
                match q.modules.dynamic(vm, &mut resources, &base, &name) {
                    Ok(key) => {
                        q.modules.imports.insert(id, key);
                    }
                    Err(_) => settled.push((id, None)),
                }
            }
            q.modules.advance(vm, &mut resources)?;
            for (&id, key) in &q.modules.imports {
                if let Some(result) = q.modules.ready(key) {
                    settled.push((id, result.ok().map(|_| key.clone())))
                }
            }
            for (id, _) in &settled {
                q.modules.imports.remove(id);
            }
        }
        let mut progress = !settled.is_empty();
        for (id, key) in settled {
            dynamic::finish(vm, id, key.as_deref())?
        }
        let promises: Vec<_> = self.queues.borrow().promises.keys().copied().collect();
        for id in promises {
            let result = vm.poll_module(id)?;
            if result != Evaluation::Awaiting(id) {
                let (node, queue) = self
                    .queues
                    .borrow_mut()
                    .promises
                    .remove(&id)
                    .ok_or(PortError::Stale)?;
                self.observe(node, queue, result);
                progress = true;
            }
        }
        Ok(progress)
    }
    /// One bounded turn. Feed and receive only enqueue bytes. A Waiting or
    /// NeedInput result requires new network, timer or frame activity.
    pub fn step(&self, stream: &mut DocumentStream) -> PortResult<Step> {
        let vm = self.vm()?;
        if stream.document() != vm.identity() {
            return Err(PortError::Stale);
        }
        self.request.set(stream.request());
        // A timer or a load handler can replace a completed document. Check
        // before dispatching any work queued for its old generation.
        if stream.replacement_pending() {
            let Progress::Replaced { document, request } = stream.pump()? else {
                return Err(PortError::Stale);
            };
            return Ok(Step::Replaced { document, request });
        }
        self.refresh(Discovery::Dynamic)?;
        let advanced = self.advance_modules(&vm)?;
        self.deliver()?;
        let may_schedule = self.queues.borrow().evaluating.is_empty();
        if may_schedule && let Some(job) = self.take_ready() {
            self.run(job, stream)?;
            return Ok(Step::Yield);
        }
        {
            let mut q = self.queues.borrow_mut();
            if q.parsed {
                if !q.interactive {
                    return Ok(Step::Waiting);
                }
                if !q.deferred_done && !q.jobs.values().any(|job| job.queue == Queue::Deferred) {
                    q.deferred_sheets.clear();
                    q.deferred_done = true;
                    return Ok(Step::DeferredDone);
                }
                drop(q);
                return Ok(if advanced {
                    Step::Yield
                } else if self.pending() {
                    Step::Waiting
                } else {
                    Step::Idle
                });
            }
            if q.blocked.is_some() {
                return Ok(if advanced { Step::Yield } else { Step::Waiting });
            }
        }
        let progress = stream.pump()?;
        self.refresh(Discovery::Parser)?;
        let step = match progress {
            Progress::Complete => {
                self.queues.borrow_mut().parsed = true;
                Step::Parsed
            }
            Progress::Replaced { document, request } => Step::Replaced { document, request },
            Progress::Yield => Step::Yield,
            Progress::NeedInput => {
                if advanced || self.has_ready_work() {
                    Step::Yield
                } else {
                    Step::NeedInput
                }
            }
            Progress::Suspended(point) => {
                self.queues.borrow_mut().blocked = Some(point);
                Step::Yield
            }
        };
        Ok(step)
    }
    fn has_ready_work(&self) -> bool {
        if !self.realm.borrow().dynamic.borrow().is_empty() {
            return true;
        }
        let q = self.queues.borrow();
        let resources = self.resources();
        let resources = resources.borrow();
        !q.reports.is_empty()
            || q.jobs.values().any(|job| {
                matches!(job.queue, Queue::Async | Queue::DynamicAsync)
                    && job.ready(&resources, &q.modules)
            })
    }
}

enum Prepared {
    Handled,
    Pending,
    Wait,
    Reentrant { source: String, url: String },
}

impl ScriptPort for Scripts {
    fn scripting(&self) -> bool {
        self.realm.borrow().policy.scripting()
    }
    fn prepare(&self, script: &ParserScript, _url: &str) -> PortResult<Action> {
        if self.vm()?.identity() != script.point.document {
            return Err(PortError::Stale);
        }
        self.refresh(Discovery::Parser)?;
        let prepared = self.prepare_element(
            script.point.script,
            script.attributes.clone(),
            script.source.clone(),
            Some(script.point),
            None,
            script.had_duplicate_attributes,
        )?;
        if matches!(prepared, Prepared::Pending)
            || (matches!(prepared, Prepared::Wait) && script.attributes.contains_key("src"))
        {
            self.vm()?
                .turn(|ctx| web::call::<()>(ctx, "holdScript", (script.point.script,)))?;
        }
        self.deliver()?;
        Ok(match prepared {
            Prepared::Wait => Action::Wait,
            Prepared::Pending | Prepared::Handled => Action::Handled,
            Prepared::Reentrant { .. } => return Err(PortError::Invalid),
        })
    }
    fn written_inline(&self, script: &ParserScript) -> PortResult<bool> {
        self.refresh(Discovery::Parser)?;
        if self.resources().borrow().pending().script != 0
            || policy::classify(&script.attributes) != Some(Kind::Classic)
        {
            return Ok(false);
        }
        let ok = self
            .permitted(
                script.point.script,
                Kind::Classic,
                &script.attributes,
                &script.source,
                script.had_duplicate_attributes,
                true,
            )
            .is_ok();
        // A refused script is routed back through prepare_element. Accepted
        // ones instead complete in the writer's active QuickJS context.
        if ok {
            if !script.source.is_empty() {
                self.track_startup(script.point.script, None);
            }
            self.note(script.point.script, Queue::Blocking, Stage::Started)
        }
        Ok(ok)
    }
    fn written_finished(&self, point: InsertionPoint) {
        self.note(point.script, Queue::Blocking, Stage::Finished)
    }
    fn exception(&self, point: InsertionPoint, message: &str) {
        self.observe_classic(
            point.script,
            Queue::Blocking,
            Evaluation::Exception(message.into()),
        )
    }
    fn completed(&self, point: InsertionPoint, successful: bool) -> PortResult<()> {
        let external = self
            .queues
            .borrow_mut()
            .evaluating
            .remove(&point.script)
            .unwrap_or(false);
        if successful {
            self.note(point.script, Queue::Blocking, Stage::Finished)
        }
        if external {
            self.report(Report::Element(point.script, true))
        }
        self.refresh(Discovery::Dynamic)?;
        self.deliver()
    }
    fn cancel(&self, document: DocumentId, _: RequestId) {
        if self.vm().is_ok_and(|vm| vm.identity() == document) {
            self.close()
        }
    }
    fn supports_open(&self) -> bool {
        self.realm.borrow().policy.allow_replacement()
    }
    fn open(&self, old: DocumentId, url: &str) -> PortResult<streaming::Replacement> {
        let policy = self.realm.borrow().policy.clone();
        let NewRealm {
            vm,
            resources,
            request,
            policy,
        } = policy.replace(old, url)?;
        let id = vm.identity();
        if id.surface != old.surface
            || id.generation <= old.generation
            || request == 0
            || request == self.request.get()
        {
            return Err(PortError::Stale);
        }
        resources.borrow_mut().bind(&vm)?;
        let dynamic = dynamic::install(&vm)?;
        vm.web.script_signals.bind(self.owner.clone());
        let prior = self.realm.replace(Realm {
            vm: Rc::downgrade(&vm),
            resources,
            policy,
            dynamic,
        });
        prior.resources.borrow_mut().close();
        self.queues.replace(Queues::default());
        self.startup.borrow_mut().clear();
        self.startup_failed.set(false);
        Ok(streaming::Replacement { vm, request })
    }
}

#[cfg(test)]
#[path = "../../../../tests/script-order/cases.rs"]
mod tests;
