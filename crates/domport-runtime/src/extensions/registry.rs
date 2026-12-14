use super::{
    Access, Host, Invocation,
    generated::{Handlers, MethodKey, Value},
    host::Grant,
};
use crate::contract::{Call, DocumentId, NativeResult, PortError, PortResult, RequestId};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    sync::atomic::{AtomicU64, Ordering},
};

pub(super) type Outcome = NativeResult<Value>;
pub(super) const MAX_PENDING: usize = 1024;

// Neither token is an address. Never recycle one on reauthentication, failed
// navigation, document replacement or surface recreation in this process.
fn token() -> Result<u64, Outcome> {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
        .map_err(|_| Outcome::Failed("domport.id_exhausted".into()))
}

pub(super) struct Pending {
    pub invocation: Invocation,
    pub dispatched: bool,
}

pub(super) struct Registry {
    pub document: DocumentId,
    pub host: Host,
    pub grants: HashMap<MethodKey, Grant>,
    pub pending: BTreeMap<RequestId, Pending>,
    pub queue: VecDeque<RequestId>,
    pub closed: bool,
}

impl Registry {
    pub fn authorize(&self, key: MethodKey) -> Result<&Grant, Outcome> {
        if self.closed {
            return Err(Outcome::Cancelled);
        }
        let grant = self.grants.get(&key).ok_or(Outcome::Unsupported)?;
        if !grant.compatible {
            return Err(Outcome::Incompatible);
        }
        if let Some(policy) = &self.host.policy
            && !policy
                .try_borrow()
                .is_ok_and(|p| p.allows(self.document, &self.host.principal, &grant.method))
        {
            return Err(Outcome::PolicyDenied);
        }
        match grant.access {
            Access::Allowed => Ok(grant),
            Access::PolicyDenied => Err(Outcome::PolicyDenied),
            Access::PermissionDenied => Err(Outcome::PermissionDenied),
        }
    }

    fn issue(&mut self, key: MethodKey) -> Result<RequestId, Outcome> {
        let grant = self.authorize(key)?;
        if self.pending.len() >= MAX_PENDING {
            return Err(Outcome::Failed("domport.busy".into()));
        }
        let method = grant.method.clone();
        let handle = match grant.handle {
            Some(handle) => handle,
            None => {
                let handle = token()?;
                self.grants
                    .get_mut(&key)
                    .ok_or(Outcome::Unsupported)?
                    .handle = Some(handle);
                handle
            }
        };
        let request = token()?;
        let call = Call {
            document: self.document,
            request,
            handle,
            method,
            payload: vec![],
        };
        self.pending.insert(
            request,
            Pending {
                invocation: Invocation { key, call },
                dispatched: false,
            },
        );
        self.queue.push_back(request);
        Ok(request)
    }

    /// Recheck the original permit on the document thread before dispatch
    /// and delivery. The caller also checks current VM identity.
    pub fn recheck(&self, work: &Invocation) -> Result<(), Outcome> {
        let grant = self.authorize(work.key)?;
        let call = &work.call;
        if call.document != self.document
            || Some(call.handle) != grant.handle
            || call.method != grant.method
            || !call.payload.is_empty()
            || !grant.spec.accepts(&[])
        {
            return Err(Outcome::PolicyDenied);
        }
        Ok(())
    }

    pub fn expected(&self, work: &Invocation) -> PortResult<()> {
        let original = self
            .pending
            .get(&work.call.request)
            .ok_or(PortError::Stale)?;
        if !original.dispatched || original.invocation != *work {
            return Err(PortError::Stale);
        }
        Ok(())
    }

    pub fn revoke(&mut self) {
        if self.closed {
            return;
        }
        self.closed = true;
        self.pending.clear();
        self.queue.clear();
        self.grants.clear();
        if let Some(policy) = &self.host.policy
            && let Ok(mut p) = policy.try_borrow_mut()
        {
            p.revoke(self.document);
        }
    }
}

// Only generated entry points enqueue work. Extending a schema requires an
// explicit wire conversion here and at the native boundary.
impl Handlers for Registry {
    type Output = Result<RequestId, Outcome>;
    fn android_probe_ping(&mut self) -> Self::Output {
        self.issue(MethodKey::AndroidProbePing)
    }
    fn haptics_selection_changed(&mut self) -> Self::Output {
        self.issue(MethodKey::HapticsSelectionChanged)
    }
    fn ios_probe_ping(&mut self) -> Self::Output {
        self.issue(MethodKey::IosProbePing)
    }
}
