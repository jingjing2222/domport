//! The RPC function and delivery hook are lexical, inaccessible to author
//! scripts. They are bound to the installing client and one VM identity.
use super::{Client, Options, exchange::Exchange};
use crate::{
    contract::*,
    navigation::{Action, EntryKey, History, Navigation},
    vm::Vm,
};
use domport_core::dom::Document;
use rquickjs::{Exception, Function, JsLifetime, TypedArray};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::{HashSet, VecDeque},
    rc::{Rc, Weak},
};
use url::Url;

#[derive(JsLifetime)]
struct Hooks<'js>(Function<'js>);
struct QueuedNavigation {
    request: Navigation,
    target: Option<EntryKey>,
}
pub(super) struct State {
    history: RefCell<History>,
    navigations: RefCell<VecDeque<QueuedNavigation>>,
    local_navigation: Cell<bool>,
    vm: RefCell<Weak<Vm<Document>>>,
    requests: RefCell<HashSet<RequestId>>,
    keepalive: Cell<usize>,
}
impl State {
    pub fn new(id: DocumentId, url: Url) -> Self {
        Self {
            history: RefCell::new(History::new(id, url)),
            navigations: RefCell::new(VecDeque::new()),
            local_navigation: Cell::new(false),
            vm: RefCell::new(Weak::new()),
            requests: RefCell::default(),
            keepalive: Cell::new(0),
        }
    }
    pub fn clear(&self) {
        self.requests.borrow_mut().clear();
        self.navigations.borrow_mut().clear();
        self.local_navigation.set(false);
    }
    pub fn owns(&self, id: RequestId) -> bool {
        self.requests.borrow().contains(&id)
    }
}
fn arg<'a>(a: &'a Value, key: &str) -> PortResult<&'a str> {
    a[key].as_str().ok_or(PortError::Invalid)
}
fn parsed_url(data: &Value) -> PortResult<Url> {
    let value = arg(data, "url")?;
    if value.len() > 65536 {
        return Err(PortError::Quota);
    }
    let mut url = if let Some(base) = data["base"].as_str() {
        Url::parse(base).and_then(|u| u.join(value))
    } else {
        Url::parse(value)
    }
    .map_err(|_| PortError::Syntax)?;
    if let Some(key) = data["key"].as_str() {
        let v = arg(data, "value")?;
        let invalid = |_| PortError::Syntax;
        match key {
            "hash" => url.set_fragment((!v.is_empty()).then(|| v.strip_prefix('#').unwrap_or(v))),
            "search" => url.set_query((!v.is_empty()).then(|| v.strip_prefix('?').unwrap_or(v))),
            "pathname" => url.set_path(v),
            "username" => url.set_username(v).map_err(invalid)?,
            "password" => url.set_password(Some(v)).map_err(invalid)?,
            "hostname" => url.set_host(Some(v)).map_err(|_| PortError::Syntax)?,
            "protocol" => url.set_scheme(v.trim_end_matches(':')).map_err(invalid)?,
            "host" => {
                let other = Url::parse(&format!("{}://{v}/", url.scheme()))
                    .map_err(|_| PortError::Syntax)?;
                url.set_host(other.host_str())
                    .map_err(|_| PortError::Syntax)?;
                url.set_port(other.port()).map_err(invalid)?;
            }
            "port" => url
                .set_port(if v.is_empty() {
                    None
                } else {
                    Some(v.parse().map_err(|_| PortError::Syntax)?)
                })
                .map_err(invalid)?,
            _ => return Err(PortError::Invalid),
        }
    }
    Ok(url)
}
fn url_value(url: &Url) -> Value {
    let port = url.port().map(|v| v.to_string()).unwrap_or_default();
    let hostname = url.host_str().unwrap_or("");
    json!({"href":url.as_str(),"protocol":format!("{}:",url.scheme()),"origin":url.origin().ascii_serialization(),
        "hostname":hostname,"host":if port.is_empty(){hostname.to_string()}else{format!("{hostname}:{port}")},
        "port":port,"username":url.username(),"password":url.password().unwrap_or(""),"pathname":url.path(),
        "hash":url.fragment().filter(|s|!s.is_empty()).map(|v|format!("#{v}")).unwrap_or_default(),
        "search":url.query().filter(|s|!s.is_empty()).map(|v|format!("?{v}")).unwrap_or_default()})
}
/// The queue ID survives a move of its owner and never keeps a realm alive.
pub(crate) struct Queue(Weak<State>);

impl Queue {
    pub(crate) fn check(&self, client: &Client) -> PortResult<()> {
        let owner = self.0.upgrade().ok_or(PortError::Stale)?;
        if !Rc::ptr_eq(&owner, &client.web) {
            return Err(PortError::Denied);
        }
        Ok(())
    }

    pub(super) fn at(&self, url: &Url) -> bool {
        self.0.upgrade().is_some_and(|owner| {
            owner
                .history
                .try_borrow()
                .is_ok_and(|history| history.current() == Some(url))
        })
    }
}

impl Client {
    pub(crate) fn queue(&self) -> Queue {
        Queue(Rc::downgrade(&self.web))
    }

    pub(crate) fn document_url(&self) -> PortResult<Url> {
        self.policy.require_live()?;
        self.web
            .history
            .try_borrow()
            .map_err(|_| PortError::Busy)?
            .current()
            .cloned()
            .ok_or(PortError::Closed)
    }
    pub fn history(&self) -> PortResult<History> {
        self.policy.require_live()?;
        Ok(self.web.history.borrow().clone())
    }
    pub fn restore_history(&self, h: History) -> PortResult<()> {
        self.policy.require_live()?;
        if h.current()
            .is_none_or(|v| v.origin() != self.source.origin())
        {
            return Err(PortError::Denied);
        }
        self.web.history.replace(h);
        Ok(())
    }
    // A same-document navigation changes history synchronously. The
    // controller must still supersede older provisional responses. History
    // API state changes intentionally do not set this flag.
    fn navigated_locally(&self) {
        self.web.navigations.borrow_mut().clear();
        self.web.local_navigation.set(true);
    }
    pub(crate) fn take_local_navigation(&self) -> bool {
        self.web.local_navigation.replace(false)
    }
    pub(crate) fn supersede_queued_navigations(&self) {
        self.web.navigations.borrow_mut().clear();
    }
    pub fn take_navigation(&self) -> PortResult<Option<Navigation>> {
        Ok(self.take_pinned_navigation()?.map(|(request, _)| request))
    }
    pub(crate) fn take_pinned_navigation(
        &self,
    ) -> PortResult<Option<(Navigation, Option<EntryKey>)>> {
        self.policy.require_live()?;
        let mut queue = self.web.navigations.borrow_mut();
        while let Some(QueuedNavigation {
            mut request,
            target,
        }) = queue.pop_front()
        {
            if let Some(key) = &target {
                // A synchronous pushState may have moved the cursor, evicted
                // this entry, or truncated Forward before the next host tick.
                let action = match self.web.history.borrow().resolve(key) {
                    Ok(action) => action,
                    Err(PortError::Stale) => continue,
                    Err(error) => return Err(error),
                };
                // Reload never becomes a same-document traversal, even if
                // the current entry moved. Commit uses the original key.
                if request.action != Action::Reload {
                    request.action = action;
                }
            }
            return Ok(Some((request, target)));
        }
        Ok(None)
    }
    fn enqueue(&self, request: Navigation, target: Option<EntryKey>) -> PortResult<()> {
        let mut queue = self.web.navigations.borrow_mut();
        if queue.len() >= 16 {
            return Err(PortError::Quota);
        }
        queue.push_back(QueuedNavigation { request, target });
        Ok(())
    }
    fn history_info(&self) -> Value {
        let h = self.web.history.borrow();
        let current = h.current().unwrap_or(&self.source);
        let href = if self.srcdoc_base.is_some() {
            format!("about:srcdoc{}", &current[url::Position::AfterQuery..])
        } else {
            current.to_string()
        };
        json!({"length":h.len(),"href":href,"state":h.state(),
               "inheritedBase":self.srcdoc_base.as_ref().map(Url::as_str)})
    }
    // Keep the existing network-backed history key private. Only a local
    // fragment can change in an about:srcdoc entry; never fetch that key.
    fn srcdoc_entry(&self, target: &Url) -> Option<Url> {
        self.srcdoc_base.as_ref()?;
        if &target[..url::Position::AfterQuery] != "about:srcdoc" {
            return None;
        }
        let mut entry = self.source.clone();
        entry.set_fragment(target.fragment());
        Some(entry)
    }
    fn rpc(&self, op: &str, data: &Value) -> PortResult<Value> {
        self.policy.require_live()?;
        let doc = self.policy.id();
        match op {
            "url" => Ok(url_value(&parsed_url(data)?)),
            "base" => {
                let url = arg(data, "url")?;
                self.check_reference("base", url)?;
                Ok(json!(url))
            }
            "history" => Ok(self.history_info()),
            "state" => {
                let target = parsed_url(data)?;
                let target = if self.srcdoc_base.is_some() {
                    self.srcdoc_entry(&target).ok_or(PortError::Denied)?
                } else {
                    target
                };
                let state = data["state"].as_str().map(str::to_owned);
                self.web.history.borrow_mut().state_change(
                    doc,
                    target,
                    state,
                    data["replace"] == true,
                )?;
                Ok(self.history_info())
            }
            "go" => {
                let d = data["delta"]
                    .as_i64()
                    .and_then(|n| i32::try_from(n).ok())
                    .ok_or(PortError::Invalid)?;
                let mut h = self.web.history.borrow_mut();
                let Ok(request) = h.traversal(d) else {
                    return Ok(Value::Null);
                };
                if !h.traverse_local(doc, d)? {
                    let target = h.pin(&request.action)?;
                    self.enqueue(request, target)?;
                    return Ok(Value::Null);
                }
                drop(h);
                self.navigated_locally();
                Ok(self.history_info())
            }
            "navigate" => {
                if self.srcdoc_base.is_some()
                    && data["form"] != true
                    && let Some(target) = self.srcdoc_entry(&parsed_url(data)?)
                {
                    let mut history = self.web.history.borrow_mut();
                    let replace = data["replace"] == true || history.current() == Some(&target);
                    history.state_change(doc, target, None, replace)?;
                    drop(history);
                    self.navigated_locally();
                    return Ok(self.history_info());
                }
                let mut nav = Navigation::get(arg(data, "url")?)?;
                if data["replace"] == true {
                    nav.action = Action::Replace
                }
                if data["form"] == true {
                    nav.form = true;
                    if data["method"] == "POST" {
                        nav.method = "POST".into();
                        nav.headers.push((
                            "content-type".into(),
                            "application/x-www-form-urlencoded".into(),
                        ));
                        nav.body = arg(data, "body")?.as_bytes().to_vec();
                        if nav.body.len() > 1 << 20 {
                            return Err(PortError::Quota);
                        }
                    }
                }
                let current = self
                    .web
                    .history
                    .borrow()
                    .current()
                    .cloned()
                    .ok_or(PortError::Closed)?;
                if self.srcdoc_base.is_none() && nav.same_document(&current) {
                    let replace = nav.action == Action::Replace || current == nav.url;
                    self.web
                        .history
                        .borrow_mut()
                        .state_change(doc, nav.url, None, replace)?;
                    self.navigated_locally();
                    return Ok(self.history_info());
                }
                self.enqueue(nav, None)?;
                Ok(Value::Null)
            }
            "online" => Ok(json!(!self.profile.offline.get())),
            "cookie" => Ok(json!(self.cookie()?)),
            "setCookie" => {
                self.set_cookie(arg(data, "value")?)?;
                Ok(Value::Null)
            }
            "beacon" => {
                let text = arg(data, "body")?;
                let n = self.web.keepalive.get().saturating_add(text.len().max(256));
                if n > 65536 {
                    return Ok(json!(false));
                }
                let r = Resource {
                    request: Request {
                        id: 0,
                        document: doc,
                        method: "POST".into(),
                        url: arg(data, "url")?.into(),
                        body: text.as_bytes().to_vec(),
                        headers: vec![("content-type".into(), "text/plain;charset=UTF-8".into())],
                        lease: None,
                    },
                    base: self.source.to_string(),
                    mode: "no-cors".into(),
                    credentials: "include".into(),
                    destination: "beacon".into(),
                    integrity: String::new(),
                    speculative: false,
                    blockers: Blockers::default(),
                };
                let ok = Exchange::new(self, r, Options::default(), None)?.beacon();
                if ok {
                    self.web.keepalive.set(n)
                }
                Ok(json!(ok))
            }
            "register" => {
                let url = arg(data, "url")?;
                let scope = arg(data, "scope")?;
                let id = self.register_service(url, scope)?;
                self.web.requests.borrow_mut().insert(id);
                Ok(json!(id))
            }
            "unregister" => self
                .unregister_service(arg(data, "scope")?)
                .map(|done| json!(done)),
            "registration" => self.service_registration(arg(data, "url")?),
            "kv" => self.storage()?.operation(data),
            "request" => {
                use base64::{Engine, engine::general_purpose::STANDARD};
                let request = Request {
                    id: 0,
                    document: doc,
                    url: arg(data, "url")?.into(),
                    method: arg(data, "method")?.into(),
                    lease: None,
                    headers: serde_json::from_value(data["headers"].clone())
                        .map_err(|_| PortError::Invalid)?,
                    body: STANDARD
                        .decode(arg(data, "body")?)
                        .map_err(|_| PortError::Invalid)?,
                };
                let mode = arg(data, "mode")?;
                if !matches!(mode, "cors" | "same-origin" | "no-cors") {
                    return Err(PortError::Denied);
                }
                let r = Resource {
                    request,
                    base: self.source.to_string(),
                    destination: if data["xhr"] == true { "xhr" } else { "fetch" }.into(),
                    mode: mode.into(),
                    credentials: arg(data, "credentials")?.into(),
                    integrity: arg(data, "integrity")?.into(),
                    speculative: false,
                    blockers: Blockers::default(),
                };
                let opts = Options {
                    cache: arg(data, "cache")?.into(),
                    referrer_policy: arg(data, "referrerPolicy")?.into(),
                    redirect: arg(data, "redirect")?.into(),
                    ..Options::default()
                };
                let id = self.start_with(r, opts)?;
                self.web.requests.borrow_mut().insert(id);
                Ok(json!(id))
            }
            "cancel" => {
                let id = data["id"].as_u64().ok_or(PortError::Invalid)?;
                if self.web.requests.borrow_mut().remove(&id) {
                    self.cancel(id)
                }
                Ok(Value::Null)
            }
            _ => Err(PortError::Unsupported),
        }
    }
    pub fn install(self: &Rc<Self>, vm: &Rc<Vm<Document>>) -> PortResult<()> {
        self.policy.require_live()?;
        if vm.identity() != self.policy.id() {
            return Err(PortError::Stale);
        }
        if self.web.vm.borrow().upgrade().is_some() {
            return Err(PortError::Busy);
        }
        if let Some(installed) = &self.installed {
            installed.install(&self.policy, vm)?;
        }
        vm.turn(|ctx| {
            let port = self.make_port(ctx)?;
            let init: Function = ctx.eval(concat!(
                "(function(){const installURL=",
                include_str!("url.js"),
                ";const installFetch=",
                include_str!("fetch.js"),
                ";const installStorage=",
                include_str!("../storage/web.js"),
                ";return ",
                include_str!("window.js"),
                "})()"
            ))?;
            let activation: Function = ctx.eval(include_str!("../remote/activation.js"))?;
            let dispatch: Function = init.call((
                port,
                self.policy.principal().origin.as_str(),
                crate::web::network_hooks(ctx)?,
                activation,
            ))?;
            ctx.store_userdata(Hooks(dispatch))
                .map_err(|_| Exception::throw_message(ctx, "Network hooks busy"))?;
            Ok(())
        })?;
        *self.web.vm.borrow_mut() = Rc::downgrade(vm);
        Ok(())
    }
    pub(super) fn make_port<'js>(
        self: &Rc<Self>,
        ctx: &rquickjs::Ctx<'js>,
    ) -> rquickjs::Result<Function<'js>> {
        let weak = Rc::downgrade(self);
        Function::new(ctx.clone(), move |op: String, payload: String| {
            let result = weak.upgrade().ok_or(PortError::Stale).and_then(|c| {
                if c.service.bypass.get()
                    && !matches!(op.as_str(), "url" | "request" | "cancel" | "kv" | "online")
                {
                    return Err(PortError::Denied);
                }
                if payload.len() > 32 << 20 {
                    return Err(PortError::Quota);
                }
                let data: Value = serde_json::from_str(&payload).map_err(|_| PortError::Invalid)?;
                c.rpc(&op, &data)
            });
            match result {
                Ok(v) => json!([true, v]),
                Err(e) => json!([
                    false,
                    match e {
                        PortError::Denied => "SecurityError",
                        PortError::Quota => "QuotaExceededError",
                        PortError::Syntax => "SyntaxError",
                        PortError::Stale | PortError::Closed => "InvalidStateError",
                        PortError::Busy => "TransactionInactiveError",
                        _ => "TypeError",
                    }
                ]),
            }
            .to_string()
        })
    }
    pub(super) fn forget_web(&self, id: RequestId) {
        self.web.requests.borrow_mut().remove(&id);
    }
    pub(crate) fn abort_loading(&self, vm: &Rc<Vm<Document>>) -> PortResult<()> {
        self.policy.require_live()?;
        if !self
            .web
            .vm
            .borrow()
            .upgrade()
            .is_some_and(|owner| Rc::ptr_eq(vm, &owner))
        {
            return Err(PortError::Stale);
        }
        let ids = self.web.requests.take();
        self.cancel_all();
        if ids.is_empty() {
            return Ok(());
        }
        vm.turn(|ctx| {
            let hook: Function = ctx
                .userdata::<Hooks>()
                .ok_or_else(|| Exception::throw_message(ctx, "Missing network hooks"))?
                .0
                .clone();
            for id in ids {
                deliver(ctx, hook.clone(), id, ResponsePart::Cancelled)?;
            }
            Ok(())
        })
    }
    pub fn pump_web(&self, vm: &Rc<Vm<Document>>) -> PortResult<bool> {
        if let Err(e) = self.policy.require_live() {
            self.cancel_all();
            return Err(e);
        }
        if !self
            .web
            .vm
            .borrow()
            .upgrade()
            .is_some_and(|v| Rc::ptr_eq(vm, &v))
        {
            return Err(PortError::Stale);
        }
        if let Some((id, result)) = self.step_install()? {
            self.forget_web(id);
            vm.turn(|ctx| {
                let hook: Function = ctx
                    .userdata::<Hooks>()
                    .ok_or_else(|| Exception::throw_message(ctx, "Missing service hooks"))?
                    .0
                    .clone();
                match result {
                    Ok(v) => hook.call::<_, ()>((id, "registered", v.to_string())),
                    Err(_) => hook.call::<_, ()>((id, "error")),
                }
            })?;
            return Ok(true);
        }
        let Some((id, part)) = self.poll_matching(|id| self.web.owns(id))? else {
            return Ok(false);
        };
        let Some(part) = self.registration_part(id, part) else {
            return Ok(true);
        };
        if matches!(
            part,
            ResponsePart::End | ResponsePart::Failed(_) | ResponsePart::Cancelled
        ) {
            self.web.requests.borrow_mut().remove(&id);
        }
        vm.turn(|ctx| {
            let hook: Function = ctx
                .userdata::<Hooks>()
                .ok_or_else(|| Exception::throw_message(ctx, "Missing network hooks"))?
                .0
                .clone();
            deliver(ctx, hook, id, part)
        })?;
        Ok(true)
    }
}

pub(super) fn deliver<'js>(
    ctx: &rquickjs::Ctx<'js>,
    hook: Function<'js>,
    id: RequestId,
    part: ResponsePart,
) -> rquickjs::Result<()> {
    match part {
        ResponsePart::Head {
            status,
            headers,
            final_url,
        } => hook.call::<_, ()>((
            id,
            "head",
            json!({"status":status,"headers":headers,"url":final_url}).to_string(),
        )),
        ResponsePart::Bytes(bytes) => {
            hook.call::<_, ()>((id, "data", TypedArray::<u8>::new(ctx.clone(), bytes)?))
        }
        ResponsePart::End => hook.call::<_, ()>((id, "end")),
        ResponsePart::Cancelled | ResponsePart::Failed(_) => hook.call::<_, ()>((id, "error")),
    }
}
