//! Native work is outside QuickJS's heap. Account it explicitly until its
//! response buffer, request or worker is dropped, including error paths.
use crate::contract::{PortError, PortResult};
use std::{
    cell::Cell,
    rc::Rc,
    sync::{Arc, Mutex},
};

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
    remaining: Arc<Mutex<Quotas>>,
    frames: Cell<usize>,
}
#[derive(Clone)]
pub struct Budget {
    ledger: Rc<Ledger>,
    closed: Rc<Cell<bool>>,
    frame: bool,
}
#[must_use = "hold this reservation until the resource is released"]
pub struct Reservation {
    remaining: Arc<Mutex<Quotas>>,
    resource: Resource,
    amount: u64,
}
impl Budget {
    pub fn new(limits: Quotas) -> Self {
        Self {
            ledger: Rc::new(Ledger {
                maximum: limits,
                remaining: Arc::new(Mutex::new(limits)),
                frames: Cell::new(0),
            }),
            closed: Rc::new(Cell::new(false)),
            frame: false,
        }
    }
    pub fn limits(&self) -> Quotas {
        self.ledger.maximum
    }
    pub fn available(&self) -> Quotas {
        *self
            .ledger
            .remaining
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }
    pub fn reserve(&self, resource: Resource, amount: u64) -> PortResult<Reservation> {
        if self.closed.get() {
            return Err(PortError::Stale);
        }
        let mut remaining = self
            .ledger
            .remaining
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let slot = remaining.get(resource);
        *slot = slot.checked_sub(amount).ok_or(PortError::Quota)?;
        Ok(Reservation {
            remaining: self.ledger.remaining.clone(),
            resource,
            amount,
        })
    }
    pub(super) fn child(&self) -> PortResult<Self> {
        if self.closed.get() {
            return Err(PortError::Stale);
        }
        let live = self.ledger.frames.get();
        if live >= 128 {
            return Err(PortError::Quota);
        }
        self.ledger.frames.set(live + 1);
        Ok(Self {
            ledger: self.ledger.clone(),
            closed: Rc::new(Cell::new(false)),
            frame: true,
        })
    }
    pub(super) fn close(&self) {
        if !self.closed.replace(true) && self.frame {
            self.ledger.frames.set(self.ledger.frames.get() - 1);
        }
    }
}
impl Drop for Reservation {
    fn drop(&mut self) {
        let mut remaining = self.remaining.lock().unwrap_or_else(|e| e.into_inner());
        *remaining.get(self.resource) += self.amount;
    }
}
