//! Native work is outside QuickJS's heap. Account it explicitly until its
//! response buffer, request or worker is dropped, including error paths.
use crate::contract::{PortError, PortResult};
use std::{cell::Cell, rc::Rc};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Resource {
    ResponseBytes,
    PendingRequests,
    DecodedPixels,
    Workers,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Quotas {
    pub bytes: u64,
    pub requests: u64,
    pub pixels: u64,
    pub workers: u64,
}
impl Default for Quotas {
    fn default() -> Self {
        Self {
            bytes: 64 << 20,
            requests: 128,
            pixels: 32_000_000,
            workers: 8,
        }
    }
}
impl Quotas {
    fn get(&mut self, resource: Resource) -> &mut u64 {
        match resource {
            Resource::ResponseBytes => &mut self.bytes,
            Resource::PendingRequests => &mut self.requests,
            Resource::DecodedPixels => &mut self.pixels,
            Resource::Workers => &mut self.workers,
        }
    }
}

struct Ledger {
    maximum: Quotas,
    remaining: Cell<Quotas>,
    closed: Cell<bool>,
}
#[derive(Clone)]
pub struct Budget(Rc<Ledger>);
#[must_use = "hold this reservation until the resource is released"]
pub struct Reservation {
    ledger: Rc<Ledger>,
    resource: Resource,
    amount: u64,
}
impl Budget {
    pub fn new(limits: Quotas) -> Self {
        Self(Rc::new(Ledger {
            maximum: limits,
            remaining: Cell::new(limits),
            closed: Cell::new(false),
        }))
    }
    pub fn limits(&self) -> Quotas {
        self.0.maximum
    }
    pub fn available(&self) -> Quotas {
        self.0.remaining.get()
    }
    pub fn reserve(&self, resource: Resource, amount: u64) -> PortResult<Reservation> {
        if self.0.closed.get() {
            return Err(PortError::Stale);
        }
        let mut remaining = self.0.remaining.get();
        let slot = remaining.get(resource);
        *slot = slot.checked_sub(amount).ok_or(PortError::Quota)?;
        self.0.remaining.set(remaining);
        Ok(Reservation {
            ledger: self.0.clone(),
            resource,
            amount,
        })
    }
    pub(super) fn close(&self) {
        self.0.closed.set(true)
    }
}
impl Drop for Reservation {
    fn drop(&mut self) {
        let mut remaining = self.ledger.remaining.get();
        *remaining.get(self.resource) += self.amount;
        self.ledger.remaining.set(remaining);
    }
}
