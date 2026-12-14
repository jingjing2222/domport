//! Per-document native extensions for a trusted app entry. All methods run
//! on the document thread. Only owned data crosses the queue to a UI thread.
mod bridge;
mod host;
mod registry;

#[rustfmt::skip]
#[path = "../../../../generated/extensions/rust/mod.rs"]
pub mod generated;

pub use generated::MethodKey;
pub use host::{Access, Host, Registration, Requirement, Requirements, Target};

use crate::{contract::*, vm::Vm};
use domport_core::dom::Document;
use registry::{Outcome, Registry};
use std::{
    cell::RefCell,
    collections::{BTreeMap, VecDeque},
    rc::{Rc, Weak},
};

/// Echo every field when completing a call. The method key selects a fixed
/// generated UI handler, never an arbitrary class name or string operation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invocation {
    pub key: MethodKey,
    pub call: Call,
}

pub struct ExtensionSession {
    vm: Weak<Vm<Document>>,
    registry: Rc<RefCell<Registry>>,
}

impl ExtensionSession {
    /// Call only from a trusted app loader with a fresh document realm.
    /// The host supplies the authenticated principal and registration table.
    /// An untrusted URL or subframe never goes through this entry point.
    pub fn load(
        vm: &Rc<Vm<Document>>,
        script: &str,
        host: Host,
        requirements: &Requirements,
    ) -> PortResult<Self> {
        Self::start(vm, Some(script), host, requirements)
    }

    /// An admitted package executes ordinary scripts and modules at lifecycle
    /// checkpoints. Bind its generated methods before the first author turn.
    pub(crate) fn install(
        vm: &Rc<Vm<Document>>,
        host: Host,
        requirements: &Requirements,
    ) -> PortResult<Self> {
        Self::start(vm, None, host, requirements)
    }

    fn start(
        vm: &Rc<Vm<Document>>,
        script: Option<&str>,
        host: Host,
        requirements: &Requirements,
    ) -> PortResult<Self> {
        let grants = host.grants(requirements)?;
        let registry = Rc::new(RefCell::new(Registry {
            document: vm.identity(),
            host,
            grants,
            pending: BTreeMap::new(),
            queue: VecDeque::new(),
            closed: false,
        }));
        let mut entered = false;
        let entry = vm.first_turn(|ctx| {
            entered = true;
            match script {
                Some(source) => bridge::run(ctx, &registry, source),
                None => bridge::install(ctx, &registry),
            }
        });
        if let Err(error) = entry {
            // Only a script that actually entered this realm may clean it up.
            // Rejection for reuse must leave the original session untouched.
            if entered {
                registry.borrow_mut().revoke();
                let _ = vm.turn(bridge::clear);
            }
            return Err(error);
        }
        Ok(Self {
            vm: Rc::downgrade(vm),
            registry,
        })
    }

    pub fn identity(&self) -> DocumentId {
        self.registry.borrow().document
    }

    fn active(&self) -> PortResult<Rc<Vm<Document>>> {
        if self.registry.borrow().closed {
            return Err(PortError::Closed);
        }
        let vm = self.vm.upgrade().ok_or(PortError::Closed)?;
        vm.with_document(|_| Ok(()))?;
        Ok(vm)
    }

    /// Pull one UI job without waiting for layout or frame presentation.
    /// A permission change detected here settles the Promise locally.
    pub fn next(&self) -> PortResult<Option<Invocation>> {
        self.active()?;
        loop {
            let (work, denial) = {
                let mut registry = self.registry.borrow_mut();
                let Some(id) = registry.queue.pop_front() else {
                    return Ok(None);
                };
                let pending = registry.pending.get_mut(&id).ok_or(PortError::Stale)?;
                pending.dispatched = true;
                let work = pending.invocation.clone();
                let denial = registry.recheck(&work).err();
                (work, denial)
            };
            if let Some(reason) = denial {
                self.settle(work.call.request, reason)?;
            } else {
                return Ok(Some(work));
            }
        }
    }

    /// Adapter for a host which accepts P00 ExtensionPort messages. A failed
    /// queue submission is terminal and must not retry a possible OS action.
    pub fn submit_next(&self, ui: &mut dyn ExtensionPort) -> PortResult<bool> {
        let Some(work) = self.next()? else {
            return Ok(false);
        };
        if let Err(error) = ui.submit(work.call.clone()) {
            self.complete(&work, NativeResult::Failed("domport.submit".into()))?;
            return Err(error);
        }
        Ok(true)
    }

    /// Recover the exact call for a typed native response. The transport must
    /// compare every echoed field before calling complete or cancel.
    pub fn dispatched(&self, document: DocumentId, request: RequestId) -> PortResult<Invocation> {
        self.active()?;
        let registry = self.registry.borrow();
        let pending = registry.pending.get(&request).ok_or(PortError::Stale)?;
        if document != registry.document || !pending.dispatched {
            return Err(PortError::Stale);
        }
        Ok(pending.invocation.clone())
    }

    pub fn complete(&self, work: &Invocation, result: NativeResult<Vec<u8>>) -> PortResult<()> {
        self.active()?;
        let outcome = {
            let registry = self.registry.borrow();
            registry.expected(work)?;
            match registry.recheck(work) {
                Err(denial) => denial,
                Ok(()) => bridge::decode(&registry.grants[&work.key].spec.result, result),
            }
        };
        self.settle(work.call.request, outcome)
    }

    pub fn cancel(&self, work: &Invocation) -> PortResult<()> {
        self.active()?;
        self.registry.borrow().expected(work)?;
        self.settle(work.call.request, Outcome::Cancelled)
    }

    /// The trusted host can also cancel a queued request before dispatch.
    pub fn cancel_request(&self, document: DocumentId, request: RequestId) -> PortResult<()> {
        if document != self.identity() {
            return Err(PortError::Stale);
        }
        self.settle(request, Outcome::Cancelled)
    }

    /// Invalidate the permit before settling previously authorized work.
    /// A later grant receives a new token, even within the same document.
    pub fn set_access(
        &self,
        document: DocumentId,
        key: MethodKey,
        access: Access,
    ) -> PortResult<()> {
        self.active()?;
        if document != self.identity() {
            return Err(PortError::Stale);
        }
        let requests: Vec<_> = {
            let mut registry = self.registry.borrow_mut();
            let grant = registry.grants.get_mut(&key).ok_or(PortError::NotFound)?;
            grant.access = access;
            if access == Access::Allowed {
                return Ok(());
            }
            grant.handle = None;
            registry
                .pending
                .iter()
                .filter_map(|(id, p)| (p.invocation.key == key).then_some(*id))
                .collect()
        };
        for request in requests {
            self.settle(
                request,
                if access == Access::PolicyDenied {
                    Outcome::PolicyDenied
                } else {
                    Outcome::PermissionDenied
                },
            )?;
        }
        Ok(())
    }

    fn settle(&self, request: RequestId, result: Outcome) -> PortResult<()> {
        let vm = self.active()?;
        {
            let mut registry = self.registry.borrow_mut();
            let pending = registry.pending.remove(&request).ok_or(PortError::Stale)?;
            if !pending.dispatched {
                registry.queue.retain(|id| *id != request);
            }
        }
        // Both tables are cleared before resolving. A microtask may invoke
        // another method or synchronously access the same DOM.
        vm.turn(|ctx| bridge::resolve(ctx, request, result))
    }

    pub fn close(&self) {
        if self.registry.borrow().closed {
            return;
        }
        self.registry.borrow_mut().revoke();
        if let Some(vm) = self.vm.upgrade() {
            // A revoked or already dropped VM releases its own userdata.
            let _ = vm.turn(bridge::clear);
        }
    }
}

impl Drop for ExtensionSession {
    fn drop(&mut self) {
        self.close();
    }
}
