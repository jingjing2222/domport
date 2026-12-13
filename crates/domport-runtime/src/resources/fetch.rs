//! Per-document fetch fan-out. W11 owns HTTP caching and validation. We only
//! share concurrent identical requests and the first use of a matching preload.
use crate::{
    contract::*,
    policy::{DocumentPolicy, Reservation, Resource as Charge, network_url},
};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    rc::Rc,
    time::Instant,
};

pub type Ticket = u64;
const MAX_PENDING: usize = 16_384;
const TRACE_CAP: usize = 8192;

#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct Options {
    pub parser_inserted: bool,
    pub duplicate_attributes: bool,
    pub nonce: String,
    pub referrer_policy: String,
    pub cache: String,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Failure {
    Network(String),
    Policy(PortError),
    Cancelled,
    Status(u16),
    Mime,
    Decode,
    Cycle,
}
impl From<PortError> for Failure {
    fn from(error: PortError) -> Self {
        Self::Policy(error)
    }
}

pub struct Response {
    pub(crate) frame: Option<Box<crate::network::FrameSource>>,
    pub url: String,
    pub status: u16,
    pub headers: Headers,
    bytes: Vec<u8>,
    charges: Vec<Reservation>,
    reserved: usize,
}
impl Response {
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
    pub fn mime(&self) -> &str {
        self.header("content-type")
            .unwrap_or_default()
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
    }
    fn push(&mut self, policy: &DocumentPolicy, data: &[u8]) -> PortResult<()> {
        let size = self
            .bytes
            .len()
            .checked_add(data.len())
            .ok_or(PortError::Quota)?;
        if size > self.reserved {
            let missing = size - self.reserved;
            // Rate-limit ledger entries even if a peer sends single bytes.
            let amount = missing
                .next_multiple_of(16384)
                .min(policy.budget().available().bytes as usize);
            if amount < missing {
                return Err(PortError::Quota);
            }
            let charge = policy
                .budget()
                .reserve(Charge::ResponseBytes, amount as u64)?;
            self.reserved += amount;
            self.bytes
                .try_reserve_exact(self.reserved - self.bytes.len())
                .map_err(|_| PortError::Quota)?;
            self.charges.push(charge);
        }
        self.bytes.extend_from_slice(data);
        Ok(())
    }
}
pub type Outcome = Result<Rc<Response>, Failure>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Trace {
    pub document: DocumentId,
    pub request: Option<RequestId>,
    pub element: Option<NodeId>,
    pub monotonic_ns: u64,
    pub sequence: u64,
    pub ticket: Ticket,
    pub url: String,
    pub destination: String,
    pub phase: Phase,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Phase {
    Discovered { speculative: bool },
    Requested(RequestId),
    Reused { from: Ticket, preload: bool },
    Received { status: u16, final_url: String },
    Failed(Failure),
    Applied,
    Cancelled,
}
#[derive(Debug)]
pub enum Command {
    Start {
        job: Ticket,
        resource: Box<Resource>,
        options: Options,
    },
    Cancel(RequestId),
}

#[derive(Clone, Eq, Hash, PartialEq)]
struct Key {
    url: String,
    destination: String,
    mode: String,
    credentials: String,
    integrity: String,
    headers: Headers,
    options: Options,
    epoch: u64,
    lease: Option<u64>,
}
struct User {
    node: Option<NodeId>,
    job: Ticket,
    speculative: bool,
    blockers: Blockers,
    url: String,
    destination: String,
}
struct Job {
    key: Key,
    variant: Option<Rc<crate::network::Variant>>,
    initiator: Option<Box<crate::network::FrameInitiator>>,
    request: Option<RequestId>,
    finished_request: Option<RequestId>,
    consumers: usize,
    preload: Option<Ticket>,
    body: Option<Response>,
    result: Option<Outcome>,
}

pub(super) struct Fetches {
    pub policy: DocumentPolicy,
    born: Instant,
    sequence: u64,
    epoch: u64,
    pub(super) reuse_module_preloads: bool,
    next: u64,
    jobs: HashMap<Ticket, Job>,
    matching: HashMap<Key, Ticket>,
    by_request: HashMap<RequestId, Ticket>,
    users: BTreeMap<Ticket, User>,
    commands: VecDeque<Command>,
    trace: VecDeque<Trace>,
    traced_bytes: usize,
}
impl Fetches {
    pub fn new(policy: DocumentPolicy) -> Self {
        Self {
            policy,
            born: Instant::now(),
            sequence: 0,
            epoch: 0,
            reuse_module_preloads: false,
            next: 0,
            jobs: HashMap::new(),
            matching: HashMap::new(),
            by_request: HashMap::new(),
            users: BTreeMap::new(),
            commands: VecDeque::new(),
            trace: VecDeque::new(),
            traced_bytes: 0,
        }
    }
    pub fn change_context(&mut self) -> PortResult<()> {
        self.policy.require_live()?;
        self.epoch = self.epoch.checked_add(1).ok_or(PortError::Quota)?;
        self.matching.clear();
        self.reuse_module_preloads = false;
        Ok(())
    }
    pub fn trace(&self) -> impl Iterator<Item = &Trace> {
        self.trace.iter()
    }
    pub fn drain_trace(&mut self) -> impl Iterator<Item = Trace> + '_ {
        self.traced_bytes = 0;
        self.trace.drain(..)
    }
    pub fn associate(&mut self, ticket: Ticket, node: NodeId) {
        if let Some(user) = self.users.get_mut(&ticket) {
            user.node = Some(node);
            for event in self
                .trace
                .iter_mut()
                .rev()
                .take_while(|t| t.ticket == ticket)
            {
                event.element = Some(node)
            }
        }
    }
    pub fn record(&mut self, ticket: Ticket, phase: Phase) {
        // A preload may have been removed while another consumer still owns
        // the request. Preserve the transport's terminal record in that case.
        let user = self.users.get(&ticket);
        let job = self.jobs.get(&user.map_or(ticket, |u| u.job));
        let (url, destination) = if let Some(u) = user {
            (&u.url, &u.destination)
        } else if let Some(job) = job {
            (&job.key.url, &job.key.destination)
        } else {
            return;
        };
        let size = |event: &Trace| {
            event.url.len()
                + event.destination.len()
                + match &event.phase {
                    Phase::Received { final_url, .. } => final_url.len(),
                    Phase::Failed(Failure::Network(reason)) => reason.len(),
                    _ => 0,
                }
        };
        self.sequence += 1;
        let event = Trace {
            document: self.policy.id(),
            request: job.and_then(|job| job.request.or(job.finished_request)),
            element: user.and_then(|u| u.node),
            monotonic_ns: self.born.elapsed().as_nanos().min(u64::MAX as u128) as u64,
            sequence: self.sequence,
            ticket,
            url: url.clone(),
            destination: destination.clone(),
            phase,
        };
        self.traced_bytes += size(&event);
        self.trace.push_back(event);
        while self.trace.len() > TRACE_CAP || self.traced_bytes > (2 << 20) {
            let old = self.trace.pop_front().unwrap();
            self.traced_bytes -= size(&old);
        }
    }
    pub fn reusable(&self, ticket: Ticket) -> bool {
        self.users
            .get(&ticket)
            .and_then(|user| self.jobs.get(&user.job))
            .is_some_and(|job| {
                job.preload == Some(ticket) && self.matching.get(&job.key) == Some(&ticket)
            })
    }
    pub fn local_frame(
        &mut self,
        url: String,
        mime: String,
        bytes: Vec<u8>,
        load: bool,
    ) -> PortResult<Ticket> {
        self.policy.require_live()?;
        let charge = self
            .policy
            .budget()
            .reserve(Charge::ResponseBytes, bytes.len() as u64)?;
        let trace_url = if url.starts_with("data:") {
            "data:text/html,…"
        } else {
            "about:srcdoc"
        };
        let resource = Resource {
            request: Request {
                id: 0,
                document: self.policy.id(),
                url: trace_url.into(),
                method: "GET".into(),
                headers: vec![],
                body: vec![],
                lease: None,
            },
            base: String::new(),
            destination: "iframe".into(),
            mode: "navigate".into(),
            credentials: "omit".into(),
            integrity: String::new(),
            speculative: false,
            blockers: Blockers {
                load,
                ..Default::default()
            },
        };
        let response = Response {
            frame: None,
            url,
            status: 200,
            headers: vec![("content-type".into(), mime)],
            reserved: bytes.len(),
            bytes,
            charges: vec![charge],
        };
        self.enqueue(
            resource,
            Options {
                cache: "no-store".into(),
                ..Default::default()
            },
            Some(response),
        )
    }
    pub fn discover(&mut self, res: Resource, options: Options) -> PortResult<Ticket> {
        if res.request.method != "GET" || !res.request.body.is_empty() {
            return Err(PortError::Invalid);
        }
        self.network_request(res, options)
    }
    pub(super) fn navigate_frame(
        &mut self,
        res: Resource,
        options: Options,
        initiator: Box<crate::network::FrameInitiator>,
    ) -> PortResult<Ticket> {
        if res.destination != "iframe"
            || res.mode != "navigate"
            || options.cache != "no-store"
            || !matches!(res.request.method.as_str(), "GET" | "POST")
            || (res.request.method == "GET" && !res.request.body.is_empty())
        {
            return Err(PortError::Invalid);
        }
        // A no-store navigation has a private job. Cancelling it before
        // dispatch drops the snapshot together with the job.
        let ticket = self.network_request(res, options)?;
        self.jobs
            .get_mut(&ticket)
            .ok_or(PortError::Stale)?
            .initiator = Some(initiator);
        Ok(ticket)
    }
    pub(super) fn take_initiator(
        &mut self,
        job: Ticket,
    ) -> Option<Box<crate::network::FrameInitiator>> {
        self.jobs.get_mut(&job)?.initiator.take()
    }
    fn network_request(&mut self, mut res: Resource, options: Options) -> PortResult<Ticket> {
        self.policy.require_live()?;
        if res.request.document != self.policy.id() {
            return Err(PortError::Stale);
        }
        if let Some(lease) = &res.request.lease {
            self.policy.check_lease(lease)?;
        }
        let mut url = network_url(&res.request.url)?;
        url.set_fragment(None);
        res.request.url = url.to_string();
        if self.policy.principal().origin == "null" {
            res.credentials = "omit".to_owned();
        }
        self.enqueue(res, options, None)
    }
    fn matching_job(&self, key: &Key, speculative: bool) -> Option<Ticket> {
        if let Some(&ticket) = self.matching.get(key) {
            return Some(ticket);
        }
        // The network client checks the parser-created preload itself. A
        // matching import can consume that one preload, never the reverse.
        // Keep the real parser flag on network requests, even on a miss.
        if !self.reuse_module_preloads
            || speculative
            || key.destination != "module"
            || key.options.parser_inserted
        {
            return None;
        }
        let mut preload = key.clone();
        preload.options.parser_inserted = true;
        let &ticket = self.matching.get(&preload)?;
        self.jobs.get(&ticket)?.preload?;
        Some(ticket)
    }
    fn enqueue(
        &mut self,
        mut res: Resource,
        options: Options,
        local: Option<Response>,
    ) -> PortResult<Ticket> {
        if self.users.len() >= MAX_PENDING {
            return Err(PortError::Quota);
        }
        let key = Key {
            url: res.request.url.clone(),
            destination: res.destination.clone(),
            mode: res.mode.clone(),
            credentials: res.credentials.clone(),
            integrity: res.integrity.clone(),
            headers: res.request.headers.clone(),
            options: options.clone(),
            epoch: self.epoch,
            lease: res.request.lease.as_ref().map(|l| l.token),
        };
        let ticket = self.next.checked_add(1).ok_or(PortError::Quota)?;
        self.next = ticket;
        let share = !matches!(options.cache.as_str(), "reload" | "no-store" | "no-cache")
            && crate::network::can_share_request(&res.request.headers);
        let job = if share {
            self.matching_job(&key, res.speculative)
                .filter(|job| {
                    self.jobs.get(job).is_some_and(|entry| {
                        entry
                            .variant
                            .as_ref()
                            .is_none_or(|variant| variant.current())
                    })
                })
                .unwrap_or(ticket)
        } else {
            ticket
        };
        let speculative = res.speculative;
        self.users.insert(
            ticket,
            User {
                node: None,
                job,
                speculative,
                blockers: if speculative {
                    Blockers::default()
                } else {
                    res.blockers
                },
                url: key.url.clone(),
                destination: key.destination.clone(),
            },
        );
        self.record(ticket, Phase::Discovered { speculative });
        if let Some(existing) = self.jobs.get_mut(&job) {
            existing.consumers += 1;
            let preload = existing.preload.is_some();
            let from = existing.preload.unwrap_or(job);
            if !speculative {
                existing.preload = None;
                if existing.result.is_some() {
                    self.matching.remove(&existing.key);
                }
            }
            self.record(ticket, Phase::Reused { from, preload });
        } else {
            if share {
                self.matching.insert(key.clone(), ticket);
            }
            self.jobs.insert(
                ticket,
                Job {
                    key,
                    variant: None,
                    initiator: None,
                    request: None,
                    finished_request: None,
                    consumers: 1,
                    preload: speculative.then_some(ticket),
                    body: None,
                    result: None,
                },
            );
            // A use ticket and a transport request have independent lifetimes.
            if let Some(response) = local {
                self.complete(ticket, Ok(Rc::new(response)));
                return Ok(ticket);
            }
            res.request.id = 0;
            self.commands.push_back(Command::Start {
                job,
                resource: Box::new(res),
                options,
            });
        }
        Ok(ticket)
    }
    pub fn next_command(&mut self) -> Option<Command> {
        while let Some(cmd) = self.commands.pop_front() {
            if let Command::Start { job, .. } = &cmd
                && !self.jobs.contains_key(job)
            {
                continue;
            }
            return Some(cmd);
        }
        None
    }
    pub(super) fn bind_variant(&mut self, job: Ticket, variant: Rc<crate::network::Variant>) {
        if let Some(data) = self.jobs.get_mut(&job) {
            data.variant = Some(variant);
        }
    }
    pub fn started(&mut self, job: Ticket, id: PortResult<RequestId>) -> PortResult<()> {
        let Some(data) = self.jobs.get_mut(&job) else {
            if let Ok(id) = id {
                self.commands.push_back(Command::Cancel(id));
            }
            return Err(PortError::Stale);
        };
        if data.request.is_some() || data.result.is_some() {
            return Err(PortError::Stale);
        }
        match id {
            Ok(id) if id != 0 && !self.by_request.contains_key(&id) => {
                data.request = Some(id);
                self.by_request.insert(id, job);
                self.record(job, Phase::Requested(id));
            }
            Ok(_) => {
                self.complete(job, Err(PortError::Invalid.into()));
                return Err(PortError::Invalid);
            }
            Err(error) => self.complete(job, Err(error.into())),
        }
        Ok(())
    }
    pub fn receive(
        &mut self,
        document: DocumentId,
        id: RequestId,
        part: ResponsePart,
    ) -> PortResult<()> {
        self.deliver(document, id, part, None)
    }
    pub(super) fn deliver(
        &mut self,
        document: DocumentId,
        id: RequestId,
        part: ResponsePart,
        frame: Option<Box<crate::network::FrameSource>>,
    ) -> PortResult<()> {
        self.policy.require_live()?;
        if document != self.policy.id() {
            return Err(PortError::Stale);
        }
        let job = *self.by_request.get(&id).ok_or(PortError::Stale)?;
        let data = self.jobs.get_mut(&job).ok_or(PortError::Stale)?;
        // An iframe navigation can display an HTTP error document. Failed
        // scripts, styles and images still reject and discard their bodies.
        let is_frame = data.key.destination == "iframe";
        let failure = match part {
            ResponsePart::Head {
                status,
                final_url,
                headers,
            } if data.body.is_none() => match network_url(&final_url) {
                Ok(url) => {
                    data.body = Some(Response {
                        frame,
                        url: url.to_string(),
                        status,
                        headers,
                        bytes: Vec::new(),
                        charges: Vec::new(),
                        reserved: 0,
                    });
                    return Ok(());
                }
                Err(error) => error.into(),
            },
            ResponsePart::Bytes(bytes) if data.body.is_some() => {
                if !is_frame
                    && !matches!(data.body.as_ref().map(|body| body.status), Some(200..=299))
                {
                    return Ok(());
                }
                match data.body.as_mut().unwrap().push(&self.policy, &bytes) {
                    Ok(()) => return Ok(()),
                    Err(error) => error.into(),
                }
            }
            ResponsePart::End => {
                let result = data.body.take().ok_or(Failure::Decode).and_then(|body| {
                    if is_frame || (200..=299).contains(&body.status) {
                        Ok(Rc::new(body))
                    } else {
                        Err(Failure::Status(body.status))
                    }
                });
                self.complete(job, result);
                return Ok(());
            }
            ResponsePart::Cancelled => {
                self.complete(job, Err(Failure::Cancelled));
                return Ok(());
            }
            ResponsePart::Failed(reason) => {
                self.complete(job, Err(Failure::Network(reason)));
                return Ok(());
            }
            _ => Failure::Decode,
        };
        self.commands.push_back(Command::Cancel(id));
        self.complete(job, Err(failure));
        Ok(())
    }
    pub fn accepts(&self, id: RequestId) -> bool {
        self.by_request.contains_key(&id)
    }
    fn complete(&mut self, job: Ticket, result: Outcome) {
        let Some(data) = self.jobs.get_mut(&job) else {
            return;
        };
        if let Some(id) = data.request.take() {
            data.finished_request = Some(id);
            self.by_request.remove(&id);
        }
        let no_store = result
            .as_ref()
            .is_ok_and(|r| !crate::network::allows_reuse(&r.headers));
        if (result.is_err() || data.preload.is_none() || no_store)
            && self.matching.get(&data.key) == Some(&job)
        {
            self.matching.remove(&data.key);
        }
        data.body.take();
        let phase = match &result {
            Ok(response) => Phase::Received {
                status: response.status,
                final_url: if response.url.starts_with("data:") {
                    "data:text/html,…".into()
                } else {
                    response.url.clone()
                },
            },
            Err(error) => Phase::Failed(error.clone()),
        };
        data.result = Some(result);
        self.record(job, phase);
    }
    pub fn outcome(&self, ticket: Ticket) -> Option<Outcome> {
        let data = self.jobs.get(&self.users.get(&ticket)?.job)?;
        if self.policy.require_live().is_err() {
            return Some(Err(PortError::Stale.into()));
        }
        data.result.clone()
    }
    /// Borrow authenticated frame bytes without cloning a growing response.
    /// Other resource kinds, failed status codes and pending SRI checks must
    /// not expose a partial body to the element.
    pub(super) fn frame_progress(&self, ticket: Ticket) -> PortResult<(&Response, bool)> {
        self.policy.require_live()?;
        let user = self.users.get(&ticket).ok_or(PortError::Stale)?;
        let job = self.jobs.get(&user.job).ok_or(PortError::Stale)?;
        if user.destination != "iframe" {
            return Err(PortError::Invalid);
        }
        if let Some(done) = job.result.as_ref() {
            return done
                .as_ref()
                .map(|r| (r.as_ref(), true))
                .map_err(|_| PortError::Io);
        }
        let head = job.body.as_ref().ok_or(PortError::Busy)?;
        if !job.key.integrity.is_empty() || !(200..=299).contains(&head.status) {
            return Err(PortError::Busy);
        }
        Ok((head, false))
    }
    pub fn blockers(&self) -> impl Iterator<Item = Blockers> + '_ {
        self.users
            .values()
            .filter(|u| !u.speculative)
            .map(|u| u.blockers)
    }
    pub fn release(&mut self, ticket: Ticket, phase: Option<Phase>) {
        if let Some(p) = phase {
            self.record(ticket, p)
        }
        let Some(user) = self.users.remove(&ticket) else {
            return;
        };
        let Some(job) = self.jobs.get_mut(&user.job) else {
            return;
        };
        job.consumers -= 1;
        if job.preload == Some(ticket) {
            job.preload = None;
            if job.result.is_some() && self.matching.get(&job.key) == Some(&user.job) {
                self.matching.remove(&job.key);
            }
        }
        if job.consumers == 0 {
            if self.matching.get(&job.key) == Some(&user.job) {
                self.matching.remove(&job.key);
            }
            if let Some(id) = job.request.take() {
                self.by_request.remove(&id);
                self.commands.push_back(Command::Cancel(id));
            }
            self.jobs.remove(&user.job);
        }
    }
    pub fn close(&mut self) {
        let tickets: Vec<_> = self.users.keys().copied().collect();
        for ticket in tickets {
            self.release(ticket, Some(Phase::Cancelled))
        }
    }
}
