//! Service worker registration is an origin-checked fetch. Each event can
//! restart the installed script in a fresh, bounded, documentless JS realm.
//! Event lifetime promises are driven alongside ordinary network requests.
use super::{Client, Options, bindings, security::one};
use crate::{
    contract::*,
    policy::{Reservation, Resource as Metric, network_url},
    scheduler::{self, TurnBudget},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use rquickjs::{CatchResultExt, Context, Function, JsLifetime, Runtime};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, VecDeque},
    rc::Rc,
    time::{Duration, Instant},
};
use url::Url;

#[derive(Serialize, Deserialize)]
struct Program {
    url: String,
    scope: String,
    headers: Headers,
    script: String,
}
impl Program {
    fn describe(&self) -> Value {
        json!({"scriptURL":self.url,"scope":self.scope})
    }
}
struct Registration {
    program: Program,
    body: Vec<u8>,
    accepted: bool,
}
struct Installing {
    id: RequestId,
    program: Program,
    job: Job,
}
#[derive(Default)]
pub(super) struct Manager {
    pub bypass: Cell<bool>,
    downloads: RefCell<HashMap<RequestId, Registration>>,
    installing: RefCell<VecDeque<Installing>>,
    background: RefCell<VecDeque<Job>>,
}
impl Manager {
    pub fn clear(&self) {
        self.downloads.borrow_mut().clear();
        self.installing.borrow_mut().clear();
        self.background.borrow_mut().clear()
    }
    pub fn retain(&self, job: Job) {
        if job.lifetime.get() {
            self.background.borrow_mut().push_back(job)
        }
    }
    pub fn advance_background(&self) {
        let Some(mut job) = self.background.borrow_mut().pop_front() else {
            return;
        };
        // A lifetime failure cannot retract a response delivered to Fetch.
        // Reuse the event deadline, worker reservation and owner revocation.
        if job.poll().is_ok() {
            self.retain(job)
        }
    }
}
fn trusted(url: &Url) -> bool {
    url.scheme() == "https" || matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
}
fn script_url(value: &str) -> PortResult<Url> {
    let mut url = network_url(value)?;
    url.set_fragment(None);
    if !trusted(&url)
        || ["%2f", "%5c"]
            .iter()
            .any(|v| url.path().to_ascii_lowercase().contains(v))
    {
        return Err(PortError::Denied);
    }
    Ok(url)
}
impl Client {
    pub(super) fn register_service(&self, value: &str, scope: &str) -> PortResult<RequestId> {
        let url = script_url(value)?;
        let scope = script_url(scope)?;
        self.storage()?;
        if self.source.origin() != url.origin()
            || scope.origin() != url.origin()
            || self.service.bypass.get()
        {
            return Err(PortError::Denied);
        }
        if self.service.downloads.borrow().len() + self.service.installing.borrow().len() >= 4 {
            return Err(PortError::Quota);
        }
        let r = Resource {
            request: Request {
                id: 0,
                document: self.policy.id(),
                url: url.to_string(),
                method: "GET".into(),
                headers: vec![],
                body: vec![],
                lease: None,
            },
            base: self.source.to_string(),
            destination: "serviceworker".into(),
            mode: "same-origin".into(),
            credentials: "same-origin".into(),
            integrity: String::new(),
            speculative: false,
            blockers: Blockers::default(),
        };
        let id = self.start_with(
            r,
            Options {
                cache: "no-cache".into(),
                redirect: "error".into(),
                ..Options::default()
            },
        )?;
        let program = Program {
            url: url.to_string(),
            scope: scope.to_string(),
            headers: vec![],
            script: String::new(),
        };
        self.service.downloads.borrow_mut().insert(
            id,
            Registration {
                program,
                body: vec![],
                accepted: false,
            },
        );
        Ok(id)
    }
    pub(super) fn registration_part(
        &self,
        id: RequestId,
        part: ResponsePart,
    ) -> Option<ResponsePart> {
        let Some(mut reg) = self.service.downloads.borrow_mut().remove(&id) else {
            return Some(part);
        };
        let accept = match part {
            ResponsePart::Head {
                status,
                final_url,
                headers,
            } => {
                let allowed = network_url(&reg.program.url).ok().and_then(|url| {
                    url.join(one(&headers, "service-worker-allowed").unwrap_or("./"))
                        .ok()
                });
                reg.accepted = (200..300).contains(&status)
                    && final_url == reg.program.url
                    && allowed.is_some_and(|u| {
                        u.origin() == self.source.origin()
                            && network_url(&reg.program.scope)
                                .is_ok_and(|s| s.path().starts_with(u.path()))
                    });
                reg.program.headers = headers;
                reg.accepted
            }
            ResponsePart::Bytes(data) if reg.accepted && reg.body.len() + data.len() <= 2 << 20 => {
                reg.body.extend(data);
                true
            }
            ResponsePart::End if reg.accepted => {
                reg.program.script = String::from_utf8_lossy(&reg.body).into_owned();
                if let Ok(job) = Job::start(self, &reg.program, None) {
                    self.service.installing.borrow_mut().push_back(Installing {
                        id,
                        program: reg.program,
                        job,
                    });
                    return None;
                }
                false
            }
            _ => false,
        };
        if accept {
            self.service.downloads.borrow_mut().insert(id, reg);
            None
        } else {
            self.cancel(id);
            Some(ResponsePart::Failed("service worker installation".into()))
        }
    }
    pub(super) fn step_install(&self) -> PortResult<Option<(RequestId, PortResult<Value>)>> {
        let Some(mut item) = self.service.installing.borrow_mut().pop_front() else {
            return Ok(None);
        };
        let outcome = match item.job.poll() {
            Ok(None) => {
                self.service.installing.borrow_mut().push_back(item);
                return Ok(None);
            }
            Ok(Some(Outcome::Installed)) => {
                let data = serde_json::to_vec(&item.program).map_err(|_| PortError::Invalid)?;
                self.storage()?
                    .save_registration(&item.program.scope, Some(data))
                    .map(|_| item.program.describe())
            }
            _ => Err(PortError::Denied),
        };
        Ok(Some((item.id, outcome)))
    }
    pub(super) fn unregister_service(&self, scope: &str) -> PortResult<bool> {
        if script_url(scope)?.origin() != self.source.origin() {
            return Err(PortError::Denied);
        }
        let storage = self.storage()?;
        let existed = storage.registration(scope)?.is_some();
        if existed {
            storage.save_registration(scope, None)?
        }
        Ok(existed)
    }
    fn find_worker(&self, url: &Url) -> PortResult<Option<Program>> {
        if !trusted(url) || url.origin() != self.source.origin() || self.service.bypass.get() {
            return Ok(None);
        }
        let Some(storage) = &self.areas else {
            return Ok(None);
        };
        let scope = storage
            .scopes()?
            .into_iter()
            .filter(|s| url.as_str().starts_with(s))
            .max_by_key(String::len);
        let Some(scope) = scope else { return Ok(None) };
        let Some(bytes) = storage.registration(&scope)? else {
            return Ok(None);
        };
        let program: Program = serde_json::from_slice(&bytes).map_err(|_| PortError::Io)?;
        if scope != program.scope || script_url(&program.url)?.origin() != self.source.origin() {
            return Err(PortError::Denied);
        }
        Ok(Some(program))
    }
    pub(super) fn service_registration(&self, url: &str) -> PortResult<Value> {
        Ok(self
            .find_worker(&network_url(url)?)?
            .map(|p| p.describe())
            .unwrap_or(Value::Null))
    }
    pub(super) fn intercept(&self, url: &Url, r: &Resource) -> PortResult<Option<Job>> {
        // Installer script requests, other origins and immutable package
        // assets can never be supplied by a service worker.
        if r.request.method != "GET"
            || r.destination == "serviceworker"
            || r.request.lease.is_some()
            || self.source.origin() != url.origin()
            || self.service.bypass.get()
        {
            return Ok(None);
        }
        let scope = if r.mode == "navigate" {
            url
        } else {
            &self.source
        };
        let Some(program) = self.find_worker(scope)? else {
            return Ok(None);
        };
        let request = json!({"url":url.as_str(),"headers":r.request.headers,"credentials":r.credentials,
            "destination":r.destination,"mode":r.mode});
        Job::start(self, &program, Some(request)).map(Some)
    }
}
pub(super) enum Outcome {
    Installed,
    Fallback,
    Respond(u16, Headers, Vec<u8>),
}
#[derive(JsLifetime)]
struct Delivery<'js>(Function<'js>);
pub(super) struct Job {
    context: Context,
    _runtime: Runtime,
    budget: TurnBudget,
    client: Rc<Client>,
    result: Rc<RefCell<Option<String>>>,
    lifetime: Rc<Cell<bool>>,
    deadline: Instant,
    _slot: Reservation,
}
fn exception(error: impl std::fmt::Display) -> PortError {
    PortError::Exception(error.to_string())
}
impl Job {
    fn start(c: &Client, p: &Program, request: Option<Value>) -> PortResult<Self> {
        let slot = c.policy.budget().reserve(Metric::Workers, 1)?;
        let http = Rc::new(
            c.profile
                .connect(c.policy.clone(), &p.url, p.headers.clone())?,
        );
        http.service.bypass.set(true);
        let runtime = Runtime::new().map_err(exception)?;
        runtime.set_memory_limit(32 << 20);
        runtime.set_max_stack_size(384 << 10);
        let budget = TurnBudget::install(&runtime, Duration::from_secs(2));
        let context = Context::full(&runtime).map_err(exception)?;
        let result = Rc::new(RefCell::new(None));
        let writer = result.clone();
        let lifetime = Rc::new(Cell::new(false));
        let flag = lifetime.clone();
        context.with(|ctx| -> PortResult<()> {
            let _turn = budget.enter();
            let port = http.make_port(&ctx).map_err(exception)?;
            let send = Function::new(ctx.clone(), move |out: String| {
                if writer.borrow().is_none() {
                    *writer.borrow_mut() = Some(out)
                }
            })
            .map_err(exception)?;
            let init: Function = ctx
                .eval(concat!(
                    "(function(){const installURL=",
                    include_str!("url.js"),
                    ";const installFetch=",
                    include_str!("fetch.js"),
                    ";const installStorage=",
                    include_str!("../storage/web.js"),
                    ";return ",
                    include_str!("worker.js"),
                    "})()"
                ))
                .catch(&ctx)
                .map_err(exception)?;
            let started = Instant::now();
            let now = Function::new(ctx.clone(), move || started.elapsed().as_secs_f64() * 1000.)
                .map_err(exception)?;
            let active =
                Function::new(ctx.clone(), move |v: bool| flag.set(v)).map_err(exception)?;
            let event: Function = init
                .call((port, send, p.url.as_str(), p.scope.as_str(), now, active))
                .catch(&ctx)
                .map_err(exception)?;
            ctx.eval::<(), _>(p.script.as_bytes())
                .catch(&ctx)
                .map_err(exception)?;
            let deliver: Function = event
                .call((request.map(|r| r.to_string()),))
                .catch(&ctx)
                .map_err(exception)?;
            ctx.store_userdata(Delivery(deliver))
                .map_err(|_| PortError::Busy)?;
            scheduler::checkpoint(&ctx)
        })?;
        Ok(Self {
            context,
            _runtime: runtime,
            budget,
            client: http,
            result,
            lifetime,
            deadline: Instant::now() + Duration::from_secs(30),
            _slot: slot,
        })
    }
    pub fn poll(&mut self) -> PortResult<Option<Outcome>> {
        self.client.policy.require_live()?;
        if Instant::now() > self.deadline {
            return Err(PortError::Io);
        }
        if self.result.borrow().is_none() {
            let message = self.client.poll_matching(|_| true)?;
            self.context.with(|ctx| {
                let _turn = self.budget.enter();
                let hook = ctx
                    .userdata::<Delivery>()
                    .ok_or(PortError::Closed)?
                    .0
                    .clone();
                if let Some((id, part)) = message {
                    if matches!(
                        part,
                        ResponsePart::End | ResponsePart::Failed(_) | ResponsePart::Cancelled
                    ) {
                        self.client.forget_web(id)
                    }
                    bindings::deliver(&ctx, hook.clone(), id, part)
                        .catch(&ctx)
                        .map_err(exception)?;
                    scheduler::checkpoint(&ctx)?;
                }
                if self.result.borrow().is_none() {
                    // Zero is reserved. Request IDs start at one.
                    hook.call::<_, ()>((0,)).catch(&ctx).map_err(exception)?;
                    scheduler::checkpoint(&ctx)?;
                }
                Ok::<_, PortError>(())
            })?;
        }
        let Some(result) = self.result.borrow_mut().take() else {
            return Ok(None);
        };
        let data: Value = serde_json::from_str(&result).map_err(|_| PortError::Invalid)?;
        let outcome = match data["type"].as_str() {
            Some("installed") => Outcome::Installed,
            Some("fallback") => Outcome::Fallback,
            Some("response") => {
                let status = data["status"]
                    .as_u64()
                    .and_then(|n| u16::try_from(n).ok())
                    .filter(|v| (200..600).contains(v))
                    .ok_or(PortError::Invalid)?;
                let mut headers: Headers = serde_json::from_value(data["headers"].clone())
                    .map_err(|_| PortError::Invalid)?;
                headers.retain(|(k, _)| {
                    !matches!(
                        k.to_ascii_lowercase().as_str(),
                        "set-cookie"
                            | "set-cookie2"
                            | "content-length"
                            | "transfer-encoding"
                            | "content-encoding"
                    )
                });
                let bytes = STANDARD
                    .decode(data["bytes"].as_str().ok_or(PortError::Invalid)?)
                    .map_err(|_| PortError::Invalid)?;
                Outcome::Respond(status, headers, bytes)
            }
            _ => return Err(PortError::Io),
        };
        Ok(Some(outcome))
    }
}
