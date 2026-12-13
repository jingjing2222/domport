//! Fetch is driven by the document thread. Only owned HTTP messages cross
//! the I/O boundary. Dropping a request, replacing the page or retiring the
//! policy invalidates all queued response parts before they reach the VM.
mod bindings;
mod cache;
mod cookies;
mod exchange;
mod security;
mod service;
mod transport;

use crate::{
    contract::{Headers, PortError, PortResult, RequestId, Resource, ResourcePort, ResponsePart},
    policy::{DocumentPolicy, Realm, network_url},
    storage::{Areas, Database, scope},
};
pub(crate) use bindings::Queue;
pub(crate) use cache::{allows_reuse, can_share_request};
use cookies::Jar;
use exchange::Exchange;
pub(crate) use exchange::Variant;
use std::{
    cell::{Cell, RefCell},
    collections::VecDeque,
    rc::Rc,
};
use url::Url;

#[derive(Clone, Debug)]
pub struct Options {
    pub nonce: String,
    pub referrer_policy: String,
    pub cache: String,
    pub redirect: String,
    pub parser_inserted: bool,
    pub duplicate_attributes: bool,
    pub form: bool,
}
impl Default for Options {
    fn default() -> Self {
        Self {
            nonce: String::new(),
            referrer_policy: String::new(),
            cache: "default".into(),
            redirect: "follow".into(),
            parser_inserted: true,
            duplicate_attributes: false,
            form: false,
        }
    }
}

#[derive(Clone)]
pub struct Profile {
    db: Database,
    http: reqwest::Client,
    tab: String,
    offline: Rc<Cell<bool>>,
}
impl Profile {
    pub fn new(db: Database, tab: &str) -> PortResult<Self> {
        if tab.is_empty() || tab.len() > 1024 {
            return Err(PortError::Invalid);
        }
        Ok(Self {
            db,
            http: transport::client(None)?,
            tab: tab.into(),
            offline: Rc::new(Cell::new(false)),
        })
    }
    /// Only the native embedder holds the Profile. A web response or script
    /// cannot add a trust root or disable certificate or hostname checks.
    pub fn with_root(mut self, certificate_pem: &[u8]) -> PortResult<Self> {
        self.http = transport::client(Some(certificate_pem))?;
        Ok(self)
    }
    pub fn offline(&self, value: bool) {
        self.offline.set(value)
    }
    pub fn connect(
        &self,
        policy: DocumentPolicy,
        final_url: &str,
        headers: Headers,
    ) -> PortResult<Client> {
        let origin = &policy.principal().origin;
        let opaque = origin == "null" && policy.realm() == Realm::Child;
        let source = if opaque && final_url.starts_with("data:text/html") {
            Url::parse(final_url).map_err(|_| PortError::Invalid)?
        } else {
            network_url(final_url)?
        };
        policy.require_live()?;
        if !opaque && *origin != source.origin().ascii_serialization() {
            return Err(PortError::Denied);
        }
        let (areas, namespace) = if opaque {
            (None, String::new())
        } else {
            let areas = self.db.document(&policy, &self.tab)?;
            let p = policy.storage()?;
            let namespace = scope(&[
                &p.account,
                p.app.as_deref().unwrap_or(""),
                p.channel.as_deref().unwrap_or(""),
            ]);
            (Some(areas), namespace)
        };
        let web = bindings::State::new(policy.id(), source.clone());
        Ok(Client {
            installed: None,
            frame_lease: None,
            web: Rc::new(web),
            service: service::Manager::default(),
            policy,
            profile: self.clone(),
            source,
            srcdoc_base: None,
            ancestors: vec![],
            headers,
            areas,
            namespace,
            next: Cell::new(1),
            pending: RefCell::new(VecDeque::new()),
        })
    }
}

/// Provenance travels with this response, never in HTTP headers. A network
/// redirect, a service worker, or an inline document cannot manufacture it.
pub(crate) struct FrameSource {
    parent: crate::contract::DocumentId,
    url: Url,
    lease: crate::versions::Lease,
}

pub(crate) struct Delivery {
    pub received: std::time::Instant,
    pub id: RequestId,
    pub part: ResponsePart,
    pub frame: Option<Box<FrameSource>>,
}

/// A child can navigate its own frame. Keep only immutable request inputs,
/// never a reference to the retiring realm, its queue, or its storage.
pub(crate) struct FrameInitiator {
    source: Url,
    origin: String,
    headers: Headers,
    form: bool,
}

pub struct Client {
    pub(crate) installed: Option<Rc<crate::sources::Bound>>,
    // A child can read signed assets, but never receives the parent's
    // Bound, extension session, installed principal, or app storage key.
    frame_lease: Option<crate::versions::Lease>,
    web: Rc<bindings::State>,
    service: service::Manager,
    profile: Profile,
    policy: DocumentPolicy,
    source: Url,
    // An inline document resolves relative URLs using its container's
    // effective base. That base never grants a network or storage identity.
    pub(crate) srcdoc_base: Option<Url>,
    ancestors: Vec<Url>,
    headers: Headers,
    areas: Option<Areas>,
    namespace: String,
    next: Cell<RequestId>,
    pending: RefCell<VecDeque<Exchange>>,
}
impl Client {
    pub fn new(policy: DocumentPolicy, final_url: &str, headers: Headers) -> PortResult<Self> {
        Profile::new(Database::memory()?, "default")?.connect(policy, final_url, headers)
    }
    pub fn fork(
        &self,
        policy: DocumentPolicy,
        final_url: &str,
        headers: Headers,
    ) -> PortResult<Self> {
        self.policy.require_live()?;
        if self.policy.principal().account != policy.principal().account {
            return Err(PortError::Denied);
        }
        let mut client = self.profile.connect(policy, final_url, headers)?;
        if client.policy.realm() == Realm::Child {
            client.ancestors = self.ancestors.clone();
            client.ancestors.push(self.source.clone());
        }
        Ok(client)
    }
    pub(crate) fn fork_frame(
        &self,
        policy: DocumentPolicy,
        final_url: &str,
        headers: Headers,
        local: Option<&FrameSource>,
    ) -> PortResult<Self> {
        let mut child = self.fork(policy, final_url, headers)?;
        if let Some(source) = local {
            if source.parent != self.policy.id()
                || source.url != child.source
                || child.policy.realm() != Realm::Child
                || child.policy.principal().app.is_some()
                || source.lease.manifest().origin != child.source.origin().ascii_serialization()
            {
                return Err(PortError::Denied);
            }
            child.frame_lease = Some(source.lease.clone());
        }
        Ok(child)
    }
    fn static_asset(
        &self,
        url: &Url,
        request: &Resource,
    ) -> PortResult<Option<(crate::versions::Lease, crate::versions::Asset)>> {
        if let Some(app) = &self.installed {
            let asset = app.resolve(url, request)?;
            if let Some((lease, _)) = &asset {
                self.policy.check_lease(&lease.identity())?;
            }
            return Ok(asset);
        }
        let Some(lease) = &self.frame_lease else {
            return Ok(None);
        };
        self.policy.require_live()?;
        if self.policy.id() != request.request.document {
            return Err(PortError::Stale);
        }
        let Some(file) = crate::sources::static_asset(lease, url, request)? else {
            return Ok(None);
        };
        // An opaque sandbox cannot read a signed asset or silently get its
        // network counterpart. Dynamic requests retain ordinary Fetch rules.
        if self.policy.principal().origin != lease.manifest().origin {
            return Err(PortError::Denied);
        }
        Ok(Some((lease.clone(), file)))
    }
    pub(crate) fn frame_initiator(
        &self,
        policy: &DocumentPolicy,
        form: bool,
    ) -> PortResult<Box<FrameInitiator>> {
        self.check_policy(policy)?;
        if self.policy.realm() != Realm::Child {
            return Err(PortError::Denied);
        }
        Ok(Box::new(FrameInitiator {
            source: self.document_url()?,
            origin: self.policy.principal().origin.clone(),
            headers: self
                .headers
                .iter()
                .filter(|(name, _)| {
                    name.eq_ignore_ascii_case("content-security-policy")
                        || name.eq_ignore_ascii_case("referrer-policy")
                })
                .cloned()
                .collect(),
            form,
        }))
    }
    pub fn check_policy(&self, policy: &DocumentPolicy) -> PortResult<()> {
        self.policy.callback().check(policy)
    }
    pub fn storage(&self) -> PortResult<&Areas> {
        self.policy.require_live()?;
        self.areas.as_ref().ok_or(PortError::Denied)
    }
    fn jar(&self, url: &Url) -> PortResult<Jar> {
        self.storage()?;
        Ok(Jar::for_url(&self.profile, &self.namespace, url))
    }
    fn same_site(&self, url: &Url) -> bool {
        cookies::same_site(&self.source, url)
            && self.ancestors.iter().all(|a| cookies::same_site(a, url))
    }
    pub fn cookie(&self) -> PortResult<String> {
        let url = self.document_url()?;
        self.jar(&url)?
            .header(&url, true, self.same_site(&url), false)
    }
    pub fn set_cookie(&self, value: &str) -> PortResult<()> {
        let url = self.document_url()?;
        self.jar(&url)?.set(&url, value, true, self.same_site(&url))
    }
    pub(crate) fn module_preload_matches_import(&self) -> bool {
        security::module_preload_matches_import(&self.headers)
    }
    pub fn check_inline(
        &self,
        destination: &str,
        nonce: &str,
        source: &str,
        duplicate_attributes: bool,
        parser_inserted: bool,
    ) -> PortResult<()> {
        self.policy.require_live()?;
        security::inline(
            &self.headers,
            destination,
            nonce,
            source,
            duplicate_attributes,
            parser_inserted,
        )
    }
    pub fn start(&self, r: Resource) -> PortResult<RequestId> {
        self.start_with(r, Options::default())
    }
    pub fn start_with(&self, r: Resource, options: Options) -> PortResult<RequestId> {
        self.enqueue_exchange(r, options, None, |_| ())
            .map(|(id, ())| id)
    }
    pub(crate) fn start_resource(
        &self,
        r: Resource,
        options: Options,
        initiator: Option<Box<FrameInitiator>>,
    ) -> PortResult<(RequestId, Rc<Variant>)> {
        self.enqueue_exchange(r, options, initiator, |exchange| exchange.variant(self))
    }
    fn enqueue_exchange<T>(
        &self,
        mut r: Resource,
        options: Options,
        initiator: Option<Box<FrameInitiator>>,
        snapshot: impl FnOnce(&mut Exchange) -> T,
    ) -> PortResult<(RequestId, T)> {
        self.policy.require_live()?;
        if r.request.document != self.policy.id() {
            return Err(PortError::Stale);
        }
        if let Some(lease) = &r.request.lease {
            self.policy.check_lease(lease)?
        }
        let mut queue = self.pending.try_borrow_mut().map_err(|_| PortError::Busy)?;
        if r.request.id == 0 {
            loop {
                let current = self.next.get();
                self.next
                    .set(current.checked_add(1).ok_or(PortError::Quota)?);
                if !queue.iter().any(|x| x.id() == current) {
                    r.request.id = current;
                    break;
                }
            }
        } else if queue.iter().any(|x| x.id() == r.request.id) {
            return Err(PortError::Busy);
        }
        let id = r.request.id;
        let mut exchange = Exchange::new(self, r, options, initiator)?;
        let context = snapshot(&mut exchange);
        queue.push_back(exchange);
        Ok((id, context))
    }
    /// Snapshot on the accepted Head, before End removes the exchange. The
    /// original action survives, while body, authorization and method reflect
    /// every redirect since the provisional request was created.
    pub fn effective_navigation(
        &self,
        id: RequestId,
        action: crate::navigation::Action,
    ) -> PortResult<crate::navigation::Navigation> {
        self.policy.require_live()?;
        self.pending
            .try_borrow()
            .map_err(|_| PortError::Busy)?
            .iter()
            .find(|item| item.id() == id)
            .ok_or(PortError::Stale)?
            .navigation(action)
    }
    pub fn cancel(&self, id: RequestId) {
        self.pending.borrow_mut().retain(|v| v.id() != id)
    }
    pub fn cancel_all(&self) {
        self.pending.borrow_mut().clear();
        self.web.clear();
        self.service.clear()
    }
    #[cfg(test)]
    pub(crate) fn finished_transports(&self) -> usize {
        self.pending
            .borrow()
            .iter()
            .filter(|item| item.transport_finished())
            .count()
    }
    pub fn pending(&self) -> usize {
        self.pending.borrow().len()
    }
    // Head delivery leaves the exchange queued through the terminal part.
    // Keep source metadata out of web-visible response headers.
    pub(crate) fn locally_served(&self, id: RequestId) -> bool {
        self.pending
            .borrow()
            .iter()
            .any(|item| item.id() == id && item.locally_served())
    }
    pub fn poll(&self) -> PortResult<Option<(RequestId, ResponsePart)>> {
        self.poll_matching(|id| !self.web.owns(id))
    }
    pub(crate) fn poll_resource(
        &self,
        mut owns: impl FnMut(RequestId) -> bool,
    ) -> PortResult<Option<Delivery>> {
        self.poll_delivery(|id| !self.web.owns(id) && owns(id))
    }
    fn poll_matching(
        &self,
        include: impl FnMut(RequestId) -> bool,
    ) -> PortResult<Option<(RequestId, ResponsePart)>> {
        Ok(self
            .poll_delivery(include)?
            .map(|item| (item.id, item.part)))
    }
    fn poll_delivery(
        &self,
        mut include: impl FnMut(RequestId) -> bool,
    ) -> PortResult<Option<Delivery>> {
        let mut queue = self.pending.try_borrow_mut().map_err(|_| PortError::Busy)?;
        if let Err(error) = self.policy.require_live() {
            queue.clear();
            return Err(error);
        }
        self.service.advance_background();
        for _ in 0..queue.len() {
            let Some(mut item) = queue.pop_front() else {
                break;
            };
            let id = item.id();
            if include(id)
                && let Some(part) = item.next(self)
            {
                let received = item.received(&part);
                let frame = if matches!(part, ResponsePart::Head { .. }) {
                    item.frame.take()
                } else {
                    None
                };
                if !matches!(
                    part,
                    ResponsePart::End | ResponsePart::Cancelled | ResponsePart::Failed(_)
                ) {
                    queue.push_back(item)
                }
                return Ok(Some(Delivery {
                    id,
                    part,
                    frame,
                    received,
                }));
            }
            queue.push_back(item)
        }
        Ok(None)
    }
}
impl ResourcePort for Client {
    fn discover(&mut self, resource: Resource) -> PortResult<RequestId> {
        self.start(resource)
    }
}
