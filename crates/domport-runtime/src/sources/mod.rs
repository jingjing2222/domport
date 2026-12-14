//! An app is admitted by its native registration and a verified catalog
//! lease. A URL alone is never sufficient to construct an installed realm.
mod config;
mod package;
mod startup;
use crate::{
    contract::*,
    extensions::{ExtensionSession, Host},
    network::Profile,
    policy::{ApplicationPolicy, DocumentPolicy},
    recovery::Recovery,
    updater,
    versions::{self, InstallMode, Lease, Store},
    vm::Vm,
};
use domport_core::dom::Document;
pub(crate) use package::{Bound, Selection, static_asset};
pub use startup::StartupGate;
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    fs::File,
    path::PathBuf,
    rc::Rc,
    sync::mpsc,
};

fn port(e: versions::Error) -> PortError {
    use versions::Error::*;
    match e {
        Missing => PortError::NotFound,
        Stale => PortError::Stale,
        Busy => PortError::Busy,
        Quota => PortError::Quota,
        Incompatible | Schema => PortError::Incompatible,
        Signature | Integrity | Policy | Downgrade | Quarantined => PortError::Denied,
        Invalid => PortError::Invalid,
        Cancelled | Storage | Incomplete => PortError::Io,
    }
}
pub struct Application {
    store: Store,
    account: String,
    bundle: Option<PathBuf>,
    gate: Rc<dyn StartupGate>,
    native_gate: std::rc::Weak<Recovery>,
    profile: Profile,
    updater: Option<updater::Updater>,
}
impl Application {
    pub fn new(
        store: Store,
        account: String,
        bundle: Option<PathBuf>,
        profile: Profile,
        updater: Option<updater::Updater>,
    ) -> PortResult<Self> {
        let c = store.registration();
        ApplicationPolicy::new(&c.app, &c.channel, &c.origin, &account)?;
        if bundle
            .as_ref()
            .is_some_and(|p| !p.is_absolute() || c.bundle.is_none())
        {
            return Err(PortError::Invalid);
        }
        let gate = Rc::new(Recovery::new(store.clone())?);
        Ok(Self {
            native_gate: Rc::downgrade(&gate),
            gate,
            store,
            account,
            bundle,
            profile,
            updater,
        })
    }
    pub fn store(&self) -> &Store {
        &self.store
    }
    pub fn app_id(&self) -> &str {
        &self.store.registration().app
    }
    /// The same gate that owns document evidence receives native diagnostics.
    /// An explicit custom gate has no implicit second recovery controller.
    pub fn recovery(&self) -> PortResult<Rc<Recovery>> {
        self.native_gate.upgrade().ok_or(PortError::Denied)
    }
    pub fn with_gate(mut self, gate: Rc<dyn StartupGate>) -> Self {
        self.native_gate = std::rc::Weak::new();
        self.gate = gate;
        self
    }
    pub fn prefetch(&self) -> PortResult<updater::Update> {
        self.updater
            .as_ref()
            .ok_or(PortError::NotFound)?
            .prefetch()
            .map_err(|_| PortError::Io)
    }
    pub(crate) fn root(&self) -> String {
        let c = self.store.registration();
        format!("{}{}", c.origin, c.mount)
    }
    fn pin(self: &Rc<Self>, doc: DocumentId) -> PortResult<Selection> {
        let lease = self.gate.pin(doc)?;
        Selection::new(self.clone(), doc, lease)
    }
}
#[derive(Default)]
pub(crate) struct Registry(BTreeMap<String, Rc<Application>>);
impl Registry {
    pub fn register(&mut self, app: Application) -> PortResult<()> {
        if self.0.contains_key(app.app_id()) {
            return Err(PortError::Busy);
        }
        self.0.insert(app.app_id().to_owned(), Rc::new(app));
        Ok(())
    }
    pub fn get(&self, id: &str) -> PortResult<Rc<Application>> {
        self.0.get(id).cloned().ok_or(PortError::NotFound)
    }
}

/// Initial installation is asynchronous. An ordinary warm open touches only
/// the authenticated index and never starts an update check.
enum Initial {
    Ready(Selection),
    Bundled(mpsc::Receiver<PortResult<()>>),
    Download(updater::Update),
}
pub(crate) struct Opening {
    pub request: RequestId,
    pub document: DocumentId,
    pub app: Rc<Application>,
    initial: Initial,
}
impl Opening {
    pub fn new(request: RequestId, document: DocumentId, app: Rc<Application>) -> PortResult<Self> {
        let initial = match app.pin(document) {
            Ok(p) => Initial::Ready(p),
            Err(PortError::NotFound) if app.bundle.is_some() => {
                let store = app.store.clone();
                let path = app.bundle.clone().ok_or(PortError::NotFound)?;
                let (send, receive) = mpsc::sync_channel(1);
                std::thread::Builder::new()
                    .name("domport-install".into())
                    .spawn(move || {
                        let result = File::open(path)
                            .map_err(|_| PortError::Io)
                            .and_then(|f| store.install(f, InstallMode::Bundled).map_err(port))
                            .map(|_| ());
                        let _ = send.send(result);
                    })
                    .map_err(|_| PortError::Io)?;
                Initial::Bundled(receive)
            }
            Err(PortError::NotFound) => Initial::Download(app.prefetch()?),
            Err(e) => return Err(e),
        };
        Ok(Self {
            request,
            document,
            app,
            initial,
        })
    }
    pub fn downloading(&self) -> bool {
        matches!(self.initial, Initial::Download(_))
    }
    pub fn poll(&self) -> PortResult<Option<Selection>> {
        match &self.initial {
            Initial::Ready(selection) => return Ok(Some(selection.clone())),
            Initial::Bundled(recv) => match recv.try_recv() {
                Ok(v) => v?,
                Err(mpsc::TryRecvError::Empty) => return Ok(None),
                Err(_) => return Err(PortError::Io),
            },
            Initial::Download(job) => match job.result() {
                None => return Ok(None),
                Some(Ok(_)) => (),
                Some(Err(updater::Error::Store(e))) => return Err(port(e)),
                Some(Err(_)) => return Err(PortError::Io),
            },
        }
        self.app.pin(self.document).map(Some)
    }
}
