//! Immutable command bytes outlive their originating document. Only this
//! registry owns allocations. No caller pointer is ever freed.
use crate::abi::DpBuffer;
use domport_runtime::contract::{PortError, PortResult};
use std::{
    collections::BTreeMap,
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
};
static NEXT: AtomicU64 = AtomicU64::new(1);
static BUFFERS: Mutex<BTreeMap<u64, Box<[u8]>>> = Mutex::new(BTreeMap::new());

pub(crate) fn retain(bytes: Vec<u8>) -> PortResult<DpBuffer> {
    let token = NEXT
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
        .map_err(|_| PortError::Quota)?;
    let bytes = bytes.into_boxed_slice();
    let result = DpBuffer {
        data: bytes.as_ptr(),
        len: bytes.len(),
        token,
    };
    BUFFERS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(token, bytes);
    Ok(result)
}
pub(crate) fn release(token: u64) -> PortResult<()> {
    if token == 0 {
        return Err(PortError::Invalid);
    }
    let bytes = BUFFERS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&token);
    bytes.map(drop).ok_or(PortError::Stale)
}
