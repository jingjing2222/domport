//! Owner-thread inspection available only in isolated mobile test builds.
use crate::{
    abi::*,
    buffers,
    surface::{bytes, check_out, guard, with_surface, write_out},
};
use domport_runtime::contract::PortError;
use std::sync::atomic::{AtomicU64, Ordering};

pub(crate) static DELIVERIES: AtomicU64 = AtomicU64::new(0);

/// # Safety
/// The request remains readable during the call. The caller owns the result
/// token and releases it through the normal dp_release_buffer function.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_test_observe_remote(
    handle: DpHandle,
    query: DpBytes,
    out: *mut DpBuffer,
) -> DpStatus {
    guard(|| {
        check_out(out)?;
        let query = unsafe { bytes(query)? };
        let data = with_surface(handle, |surface| {
            let address = surface.effective_url().ok_or(PortError::Stale)?;
            let page = surface.remote_page().ok_or(PortError::Stale)?;
            page.observe_remote(&address, query, DELIVERIES.load(Ordering::Relaxed))
        })?;
        unsafe { write_out(out, buffers::retain(data)?) }
    })
}
