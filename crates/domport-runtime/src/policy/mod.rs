//! Authority belongs to an admitted top-level document, never a URL, script
//! filename, JS global or package manifest. No dynamic method dispatch here.
mod budget;
pub use budget::{Budget, Quotas, Reservation, Resource};

use crate::{
    contract::{DocumentId, Method, PolicyPort, PortError, PortResult, Principal, ReleaseLease},
    extensions::{Host, MethodKey, generated},
    vm::Vm,
};
use domport_core::dom::Document;
use sha2::{Digest, Sha256};
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet},
    rc::{Rc, Weak},
};
use url::Url;

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub struct Partition {
    pub origin: String,
    pub account: String,
    pub app: Option<String>,
    pub channel: Option<String>,
}
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub struct CachePartition {
    pub data: Partition,
    pub release: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Realm {
    Local,
    Web,
    Child,
    Installed,
    TrustedFixture,
}

fn valid_id(id: DocumentId) -> bool {
    id.surface != 0 && id.generation != 0
}
fn field(value: &str, empty: bool) -> PortResult<()> {
    if (empty || !value.trim().is_empty())
        && value.len() <= 1024
        && !value.chars().any(char::is_control)
    {
        Ok(())
    } else {
        Err(PortError::Invalid)
    }
}
/// The web URL parser performs IDNA conversion, port folding and IPv6
/// serialization. Credentials and non-network origins never become app IDs.
pub fn network_url(value: &str) -> PortResult<Url> {
    if value.len() > 65536 || value.chars().any(char::is_control) {
        return Err(PortError::Invalid);
    }
    let url = Url::parse(value).map_err(|_| PortError::Invalid)?;
    if !matches!(url.scheme(), "https" | "http")
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(PortError::Denied);
    }
    Ok(url)
}
fn canonical_app_origin(value: &str) -> PortResult<()> {
    let url = network_url(value)?;
    if url.scheme() != "https" || url.origin().ascii_serialization() != value {
        return Err(PortError::Denied);
    }
    Ok(())
}

/// Native application allowlist. The package verifier supplies a separate
/// live lease, which is matched to this registration at each new admission.
pub struct ApplicationPolicy {
    app: String,
    channel: String,
    origin: String,
    account: String,
    methods: HashSet<MethodKey>,
    code: HashMap<Url, [u8; 32]>,
}

impl ApplicationPolicy {
    pub fn new(app: &str, channel: &str, origin: &str, account: &str) -> PortResult<Self> {
        field(app, false)?;
        field(channel, false)?;
        field(account, true)?;
        canonical_app_origin(origin)?;
        Ok(Self {
            app: app.into(),
            channel: channel.into(),
            origin: origin.into(),
            account: account.into(),
            methods: HashSet::new(),
            code: HashMap::new(),
        })
    }

    pub fn permit(&mut self, key: MethodKey) -> PortResult<()> {
        let spec = generated::METHODS
            .iter()
            .find(|s| s.key == key)
            .ok_or(PortError::Unsupported)?;
        if spec.test_only {
            return Err(PortError::Denied);
        }
        self.methods.insert(key);
        Ok(())
    }

    /// A pinned external script runs with the *whole* realm's privileges.
    /// This is an additional host condition, not a replacement for the web
    /// fetcher's CSP, integrity, CORS and redirect checks.
    pub fn pin_script(&mut self, final_url: &str, digest: [u8; 32]) -> PortResult<()> {
        let mut url = network_url(final_url)?;
        if url.scheme() != "https" {
            return Err(PortError::Denied);
        }
        url.set_fragment(None);
        if self.code.contains_key(&url) {
            return Err(PortError::Invalid);
        }
        self.code.insert(url, digest);
        Ok(())
    }

    /// Called only with a lease held by the native source selected by O02/O04.
    /// The verifier must check the signature and keep the lease alive.
    pub fn admit(
        &self,
        id: DocumentId,
        lease: &ReleaseLease,
        current_account: &str,
    ) -> PortResult<DocumentPolicy> {
        if lease.app != self.app
            || lease.origin != self.origin
            || lease.channel != self.channel
            || lease.token == 0
            || current_account != self.account
        {
            return Err(PortError::Denied);
        }
        field(&lease.release, false)?;
        DocumentPolicy::new(
            id,
            Realm::Installed,
            Principal {
                app: Some(self.app.clone()),
                account: self.account.clone(),
                origin: self.origin.clone(),
                top_level: true,
            },
            Some(lease.clone()),
            self.methods.clone(),
            self.code.clone(),
        )
    }
}

struct Authority {
    id: DocumentId,
    realm: Realm,
    principal: Principal,
    lease: Option<ReleaseLease>,
    live: Cell<bool>,
    attached: RefCell<Option<Weak<Vm<Document>>>>,
    bound: Cell<bool>,
    depth: Cell<u8>,
    children: RefCell<Vec<Weak<Authority>>>,
    enabled: RefCell<HashSet<MethodKey>>,
    code: HashMap<Url, [u8; 32]>,
    budget: Budget,
}
/// Shares revocation with the current document, including outstanding callbacks.
#[derive(Clone)]
pub struct DocumentPolicy(Rc<Authority>);

/// A callback keeps no realm alive. Equal numeric IDs from a newly created
/// surface are insufficient to revive a previously issued callback.
#[derive(Clone)]
pub struct Callback(Weak<Authority>);
impl Callback {
    pub fn check(&self, current: &DocumentPolicy) -> PortResult<()> {
        let owner = self.0.upgrade().ok_or(PortError::Stale)?;
        if !owner.live.get() || !Rc::ptr_eq(&owner, &current.0) {
            return Err(PortError::Stale);
        }
        Ok(())
    }
}

impl DocumentPolicy {
    fn new(
        id: DocumentId,
        realm: Realm,
        principal: Principal,
        lease: Option<ReleaseLease>,
        enabled: HashSet<MethodKey>,
        code: HashMap<Url, [u8; 32]>,
    ) -> PortResult<Self> {
        if !valid_id(id) {
            return Err(PortError::Invalid);
        }
        field(&principal.account, true)?;
        Ok(Self(Rc::new(Authority {
            id,
            realm,
            principal,
            lease,
            enabled: RefCell::new(enabled),
            live: Cell::new(true),
            attached: RefCell::new(None),
            bound: Cell::new(false),
            depth: Cell::new(0),
            children: RefCell::new(Vec::new()),
            code,
            budget: Budget::new(Quotas::default()),
        })))
    }
    pub fn local(id: DocumentId) -> PortResult<Self> {
        Self::new(
            id,
            Realm::Local,
            Principal {
                origin: "null".into(),
                account: String::new(),
                app: None,
                top_level: true,
            },
            None,
            HashSet::new(),
            HashMap::new(),
        )
    }
    pub fn web(id: DocumentId, final_url: &str, account: &str) -> PortResult<Self> {
        Self::ordinary(id, final_url, account, true)
    }
    pub fn child(&self, id: DocumentId, final_url: &str) -> PortResult<Self> {
        self.new_child(id, Some(final_url))
    }
    /// A data URL or sandboxed frame is an opaque origin. "null" is only
    /// its serialized origin and must never become a shared storage key.
    pub fn opaque_child(&self, id: DocumentId) -> PortResult<Self> {
        self.new_child(id, None)
    }
    fn new_child(&self, id: DocumentId, source: Option<&str>) -> PortResult<Self> {
        self.require_live()?;
        if self.id() == id {
            return Err(PortError::Invalid);
        }
        let mut children = self.0.children.borrow_mut();
        children.retain(|child| child.upgrade().is_some_and(|c| c.live.get()));
        if self.0.depth.get() >= 32 || children.len() >= 128 {
            return Err(PortError::Quota);
        }
        let mut child = match source {
            Some(url) => Self::ordinary(id, url, &self.0.principal.account, false)?,
            None => Self::new(
                id,
                Realm::Child,
                Principal {
                    origin: "null".into(),
                    account: self.0.principal.account.clone(),
                    app: None,
                    top_level: false,
                },
                None,
                HashSet::new(),
                HashMap::new(),
            )?,
        };
        let child_state = Rc::get_mut(&mut child.0).ok_or(PortError::Busy)?;
        child_state.budget = self.0.budget.child()?;
        child_state.depth.set(self.0.depth.get() + 1);
        children.push(Rc::downgrade(&child.0));
        Ok(child)
    }
    fn ordinary(
        id: DocumentId,
        final_url: &str,
        account: &str,
        top_level: bool,
    ) -> PortResult<Self> {
        let origin = network_url(final_url)?.origin().ascii_serialization();
        Self::new(
            id,
            if top_level { Realm::Web } else { Realm::Child },
            Principal {
                origin,
                account: account.into(),
                app: None,
                top_level,
            },
            None,
            HashSet::new(),
            HashMap::new(),
        )
    }
    /// C ABI test entry. No page, subframe, URL or OTA entry uses this path.
    pub fn trusted_fixture(id: DocumentId, host: &Host) -> PortResult<Self> {
        let p = &host.principal;
        if !p.top_level {
            return Err(PortError::Denied);
        }
        field(p.app.as_deref().ok_or(PortError::Denied)?, false).map_err(|_| PortError::Denied)?;
        canonical_app_origin(&p.origin)?;
        let enabled = host
            .registrations
            .iter()
            .filter_map(|reg| {
                let spec = generated::METHODS.iter().find(|s| s.key == reg.key)?;
                (spec.major == reg.major && (!spec.test_only || host.allow_test_probes))
                    .then_some(reg.key)
            })
            .collect();
        Self::new(
            id,
            Realm::TrustedFixture,
            p.clone(),
            None,
            enabled,
            HashMap::new(),
        )
    }
    pub fn id(&self) -> DocumentId {
        self.0.id
    }
    pub fn realm(&self) -> Realm {
        self.0.realm
    }
    pub fn principal(&self) -> &Principal {
        &self.0.principal
    }
    pub fn callback(&self) -> Callback {
        Callback(Rc::downgrade(&self.0))
    }
    pub fn budget(&self) -> &Budget {
        &self.0.budget
    }
    pub fn require_live(&self) -> PortResult<()> {
        if self.0.live.get() {
            Ok(())
        } else {
            Err(PortError::Stale)
        }
    }
    pub(crate) fn attach(&self, vm: &Rc<Vm<Document>>) -> PortResult<()> {
        self.require_live()?;
        let mut slot = self.0.attached.borrow_mut();
        if vm.identity() != self.id() || slot.is_some() {
            return Err(PortError::Stale);
        }
        *slot = Some(Rc::downgrade(vm));
        Ok(())
    }
    /// Active retains the VM through its disposal handlers and loader cleanup.
    /// Descendant realms still retire synchronously when this policy closes.
    pub(crate) fn retire_with_owner(&self) {
        self.0.attached.borrow_mut().take();
        self.close();
    }
    pub fn close(&self) {
        self.0.close();
    }
    /// Narrow permissions immediately. A new admission is required to widen
    /// this allowlist. OS authorization is checked separately by the adapter.
    pub fn deny(&self, key: MethodKey) {
        self.0.enabled.borrow_mut().remove(&key);
    }
    pub fn storage(&self) -> PortResult<Partition> {
        self.require_live()?;
        if self.principal().origin == "null"
            || matches!(self.realm(), Realm::Local | Realm::TrustedFixture)
        {
            return Err(PortError::Denied);
        }
        let p = self.principal();
        Ok(Partition {
            origin: p.origin.clone(),
            account: p.account.clone(),
            app: p.app.clone(),
            channel: self.0.lease.as_ref().map(|l| l.channel.clone()),
        })
    }
    pub fn cache(&self) -> PortResult<CachePartition> {
        Ok(CachePartition {
            data: self.storage()?,
            release: self.0.lease.as_ref().map(|l| l.release.clone()),
        })
    }
    pub fn check_lease(&self, lease: &ReleaseLease) -> PortResult<()> {
        self.require_live()?;
        if self.0.lease.as_ref() == Some(lease) {
            Ok(())
        } else {
            Err(PortError::Denied)
        }
    }
    pub fn check_script(&self, final_url: &str, bytes: &[u8]) -> PortResult<()> {
        self.require_live()?;
        let mut url = network_url(final_url)?;
        if (self.principal().origin == "null" || self.principal().origin.starts_with("https://"))
            && url.scheme() != "https"
        {
            return Err(PortError::Denied);
        }
        if matches!(self.realm(), Realm::Web | Realm::Child) {
            return Ok(());
        }
        url.set_fragment(None);
        if self
            .0
            .code
            .get(&url)
            .is_some_and(|hash| Sha256::digest(bytes).as_slice() == hash)
        {
            Ok(())
        } else {
            Err(PortError::Denied)
        }
    }
    /// Attach a fresh registry to an admitted realm without accepting a
    /// package-provided principal or a remote request for a host operation.
    pub fn bind(&self, host: &mut Host) -> PortResult<()> {
        self.require_live()?;
        if !matches!(self.realm(), Realm::Installed | Realm::TrustedFixture)
            || self.principal() != &host.principal
            || host.policy.is_some()
            || (host.allow_test_probes && self.realm() != Realm::TrustedFixture)
        {
            return Err(PortError::Denied);
        }
        if self.0.bound.replace(true) {
            return Err(PortError::Denied);
        }
        host.policy = Some(Rc::new(RefCell::new(self.clone())));
        Ok(())
    }
}

impl PolicyPort for DocumentPolicy {
    fn allows(&self, doc: DocumentId, principal: &Principal, method: &Method) -> bool {
        if doc != self.id()
            || principal != self.principal()
            || !self.0.live.get()
            || !principal.top_level
            || principal.app.is_none()
        {
            return false;
        }
        generated::lookup(&method.capability, method.major, method.method).is_some_and(|s| {
            s.scope == method.scope
                && method.min_minor >= s.minor
                && self
                    .0
                    .enabled
                    .try_borrow()
                    .is_ok_and(|keys| keys.contains(&s.key))
        })
    }
    fn revoke(&mut self, doc: DocumentId) {
        if self.id() == doc {
            self.close();
        }
    }
}

impl Authority {
    fn close(&self) {
        if !self.live.replace(false) {
            return;
        }
        self.budget.close();
        if let Some(vm) = self
            .attached
            .borrow_mut()
            .take()
            .and_then(|owner| owner.upgrade())
        {
            vm.revoke();
        }
        self.enabled.borrow_mut().clear();
        for child in self
            .children
            .borrow_mut()
            .drain(..)
            .filter_map(|c| c.upgrade())
        {
            child.close();
        }
    }
}
impl Drop for Authority {
    fn drop(&mut self) {
        self.close();
    }
}
