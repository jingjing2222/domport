//! Host-owned launch policy. Only positive, lease-specific startup evidence
//! changes the catalog. Pages never receive this controller or crash tickets.
pub mod control;
mod journal;

use crate::{
    contract::{DocumentId, LaunchSignal, PortError, PortResult},
    sources::StartupGate,
    versions::{self, Lease, Role, Store},
};
use journal::Journal;
use serde::{Deserialize, Serialize};
use std::{cell::RefCell, collections::HashMap};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Candidate,
    Stable,
    Previous,
    Bundled,
    Initialized,
    BodyPresented,
    Splash,
    Promoted,
    Ready,
    Background,
    Closed,
    StartupFailed,
    CrashConfirmed,
    Quarantined,
    Superseded,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LaunchRecord {
    pub sequence: u64,
    pub surface: u64,
    pub generation: u64,
    pub version: u32,
    pub action: Action,
}
/// Opaque, single-attempt identity for the native process diagnostics service.
/// The ticket alone does not establish a crash.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LaunchTicket(String);
impl LaunchTicket {
    pub fn as_str(&self) -> &str {
        &self.0
    }
    pub fn parse(value: &str) -> PortResult<Self> {
        if !versions::valid_digest(value) {
            return Err(PortError::Invalid);
        }
        Ok(Self(value.into()))
    }
}

fn port(error: versions::Error) -> PortError {
    use versions::Error::*;
    match error {
        Missing => PortError::NotFound,
        Stale => PortError::Stale,
        Busy => PortError::Busy,
        Storage | Incomplete => PortError::Io,
        Quota => PortError::Quota,
        Incompatible => PortError::Incompatible,
        _ => PortError::Denied,
    }
}

#[derive(Clone)]
struct Launch {
    lease: Lease,
    ticket: Option<LaunchTicket>,
    mounted: u64,
    presented: bool,
    initialized: bool,
    settled: bool,
    background: bool,
}

type Observer = dyn Fn(DocumentId, Option<&LaunchTicket>) -> PortResult<()>;

pub struct Recovery {
    observer: RefCell<Option<Box<Observer>>>,
    store: Store,
    live: RefCell<HashMap<DocumentId, Launch>>,
}
impl Recovery {
    /// Process setup replays only persisted, confirmed failures. Unreported
    /// termination, launch, pinning and promotion are separate decisions.
    pub fn new(store: Store) -> PortResult<Self> {
        Journal::open(&store).map_err(port)?;
        Ok(Self {
            store,
            observer: RefCell::new(None),
            live: RefCell::new(HashMap::new()),
        })
    }

    /// Install before registering the host. A candidate receipt is forwarded
    /// synchronously before any script can execute. None retires that receipt.
    pub fn observe(
        &self,
        notify: impl Fn(DocumentId, Option<&LaunchTicket>) -> PortResult<()> + 'static,
    ) -> PortResult<()> {
        let mut observer = self
            .observer
            .try_borrow_mut()
            .map_err(|_| PortError::Busy)?;
        if observer.is_some() || !self.live.borrow().is_empty() {
            return Err(PortError::Busy);
        }
        *observer = Some(Box::new(notify));
        Ok(())
    }
    fn notify(&self, doc: DocumentId, ticket: Option<&LaunchTicket>) -> PortResult<()> {
        if let Some(callback) = self.observer.borrow().as_ref() {
            callback(doc, ticket)?;
        }
        Ok(())
    }
    pub fn ticket(&self, document: DocumentId) -> Option<LaunchTicket> {
        self.live
            .borrow()
            .get(&document)
            .and_then(|live| live.ticket.clone())
    }

    /// Called by the native supervisor only after an independent crash report
    /// identifies this exact startup. Store the intent before any retry.
    pub fn confirm_crash(&self, ticket: &LaunchTicket) -> PortResult<()> {
        let mut journal = Journal::open(&self.store).map_err(port)?;
        journal.fail(ticket, Action::CrashConfirmed).map_err(port)?;
        self.live
            .borrow_mut()
            .retain(|_, v| v.ticket.as_ref() != Some(ticket));
        Ok(())
    }
    pub fn history(&self) -> PortResult<Vec<LaunchRecord>> {
        Ok(Journal::open(&self.store).map_err(port)?.history())
    }
    pub fn history_json(&self) -> PortResult<Vec<u8>> {
        control::snapshot(self, None)
    }
    pub fn close_all(&self) {
        let docs: Vec<_> = self.live.borrow().keys().copied().collect();
        for doc in docs {
            let _ = self.lifecycle(doc, LaunchSignal::Closed);
        }
    }
    pub fn app(&self) -> &str {
        &self.store.registration().app
    }

    /// Native activity lifecycle notifications have no web or RN JS input.
    pub fn lifecycle(&self, document: DocumentId, signal: LaunchSignal) -> PortResult<()> {
        if !matches!(signal, LaunchSignal::Closed | LaunchSignal::Background) {
            return Err(PortError::Denied);
        }
        let lease = self
            .live
            .borrow()
            .get(&document)
            .ok_or(PortError::Stale)?
            .lease
            .clone();
        self.signal(document, &lease, signal, false)
    }

    fn transition(
        &self,
        document: DocumentId,
        launch: &mut Launch,
        signal: LaunchSignal,
        body: bool,
    ) -> versions::Result<bool> {
        if launch.settled && !matches!(signal, LaunchSignal::Background | LaunchSignal::Closed) {
            return Ok(false);
        }
        if let LaunchSignal::Mounted(revision) = signal {
            if revision == 0 || revision < launch.mounted {
                return Err(versions::Error::Stale);
            }
            launch.mounted = revision;
            return Ok(false);
        }
        let version = launch.lease.release().version;
        let mut journal = Journal::open(&self.store)?;
        match signal {
            LaunchSignal::Closed => {
                journal.retire(launch.ticket.as_ref());
                journal.log(document, version, Action::Closed)?;
                journal.save()?;
                return Ok(true);
            }
            LaunchSignal::Background => {
                if launch.background {
                    return Ok(false);
                }
                launch.background = true;
                // The native host reports meaningful presentation once per
                // document. Backgrounding retires crash attribution, but a
                // body already seen remains evidence for this same launch.
                journal.retire(launch.ticket.take().as_ref());
                journal.log(document, version, Action::Background)?;
            }
            LaunchSignal::Mounted(_) => unreachable!("handled before journal access"),
            LaunchSignal::Presented {
                revision,
                monotonic_ns,
            } => {
                if revision == 0 || revision != launch.mounted || monotonic_ns == 0 {
                    return Err(versions::Error::Stale);
                }
                if launch.presented {
                    return Ok(false);
                }
                if body {
                    launch.presented = true;
                    launch.background = false;
                    journal.log(document, version, Action::BodyPresented)?;
                } else {
                    journal.log(document, version, Action::Splash)?;
                }
            }
            LaunchSignal::Initialized => {
                if launch.initialized {
                    return Ok(false);
                }
                launch.initialized = true;
                journal.log(document, version, Action::Initialized)?;
            }
            LaunchSignal::Failed(_) => {
                if launch.lease.role() == Role::Staged {
                    journal.reject(document, launch.lease.release(), launch.ticket.as_ref())?;
                } else {
                    journal.log(document, version, Action::StartupFailed)?;
                    journal.save()?;
                }
                return Ok(true);
            }
        }
        if !launch.settled && launch.initialized && launch.presented {
            let action = if launch.lease.role() == Role::Staged {
                match self.store.promote(&launch.lease) {
                    Ok(()) => Action::Promoted,
                    Err(versions::Error::Stale) => Action::Superseded,
                    Err(error) => return Err(error),
                }
            } else {
                Action::Ready
            };
            journal.retire(launch.ticket.take().as_ref());
            journal.log(document, version, action)?;
            launch.settled = true;
        }
        journal.save()?;
        Ok(false)
    }
}

impl Recovery {
    fn pin_roles(&self, document: DocumentId, roles: &[Role]) -> PortResult<Lease> {
        if document.generation == 0 || document.surface == 0 {
            return Err(PortError::Invalid);
        }
        let mut live = self.live.try_borrow_mut().map_err(|_| PortError::Busy)?;
        if live.contains_key(&document) {
            return Err(PortError::Busy);
        }
        let mut journal = Journal::open(&self.store).map_err(port)?;
        let lease = self.store.pin_first(roles).map_err(|error| match error {
            versions::Error::Missing
            | versions::Error::Incompatible
            | versions::Error::Quarantined
            | versions::Error::Downgrade => PortError::NotFound,
            error => port(error),
        })?;
        let action = match lease.role() {
            Role::Staged => Action::Candidate,
            Role::Stable => Action::Stable,
            Role::Previous => Action::Previous,
            Role::Bundled => Action::Bundled,
        };
        journal
            .log(document, lease.release().version, action)
            .map_err(port)?;
        let ticket = if lease.role() == Role::Staged {
            Some(journal.track(document, lease.release()).map_err(port)?)
        } else {
            None
        };
        journal.save().map_err(port)?;
        drop(journal);
        let marker = ticket.clone();
        live.insert(
            document,
            Launch {
                lease: lease.clone(),
                ticket,
                mounted: 0,
                presented: false,
                initialized: false,
                settled: false,
                background: false,
            },
        );
        drop(live);
        if let Some(ticket) = marker.as_ref()
            && let Err(err) = self.notify(document, Some(ticket))
        {
            self.lifecycle(document, LaunchSignal::Closed)?;
            return Err(err);
        }
        Ok(lease)
    }
}

impl StartupGate for Recovery {
    fn pin(&self, document: DocumentId) -> PortResult<Lease> {
        self.pin_roles(
            document,
            &[Role::Staged, Role::Stable, Role::Previous, Role::Bundled],
        )
    }

    fn pin_fallback(&self, document: DocumentId) -> PortResult<Lease> {
        self.pin_roles(document, &[Role::Stable, Role::Previous, Role::Bundled])
    }

    fn signal(
        &self,
        document: DocumentId,
        lease: &Lease,
        signal: LaunchSignal,
        meaningful_body: bool,
    ) -> PortResult<()> {
        let mut live = self.live.try_borrow_mut().map_err(|_| PortError::Busy)?;
        let active = live.get(&document).ok_or(PortError::Stale)?;
        if active.lease.identity() != lease.identity() {
            return Err(PortError::Stale);
        }
        let tracked = active.ticket.is_some();
        let mut next = active.clone();
        if self
            .transition(document, &mut next, signal, meaningful_body)
            .map_err(port)?
        {
            live.remove(&document);
        } else {
            live.insert(document, next);
        }
        let retired = tracked && live.get(&document).is_none_or(|v| v.ticket.is_none());
        drop(live);
        // A stale marker is harmless once the durable receipt is retired.
        if retired {
            let _ = self.notify(document, None);
        }
        Ok(())
    }
}
