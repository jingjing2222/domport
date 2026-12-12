use crate::{
    abi::*,
    buffers,
    surface::{check_out, guard, guarded_status, with_surface, write_out},
};
use domport_core::{accessibility::Request, contract::*};

/// # Safety
/// The output must be aligned and writable for one DpBuffer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_accessibility_plan(
    handle: DpHandle,
    generation: u64,
    out: *mut DpBuffer,
) -> DpStatus {
    guarded_status(|| {
        check_out(out)?;
        with_surface(handle, |surface| {
            if surface.generation() != Some(generation) {
                return Err(PortError::Stale);
            }
            let value = surface.vm()?.accessibility_plan(buffers::retain)?;
            let status = if value.is_some() { DP_OK } else { DP_EMPTY };
            unsafe { write_out(out, value.unwrap_or_default())? }
            Ok(status as DpStatus)
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn dp_accessibility_action(
    handle: DpHandle,
    request: DpAccessibilityAction,
) -> DpStatus {
    guard(|| {
        with_surface(handle, |surface| {
            if surface.generation() != Some(request.generation) {
                return Err(PortError::Stale);
            }
            surface.vm()?.accessibility_action(Request {
                document: DocumentId {
                    surface: request.surface_id,
                    generation: request.generation,
                },
                revision: request.revision,
                sequence: request.sequence,
                node: request.node_id,
                action: request.action,
                monotonic_ns: request.monotonic_ns,
            })
        })
    })
}

const _: unsafe extern "C" fn(DpHandle, DpAccessibilityAction) -> DpStatus =
    crate::abi::dp_accessibility_action;
const _: unsafe extern "C" fn(DpHandle, u64, *mut DpBuffer) -> DpStatus =
    crate::abi::dp_accessibility_plan;

#[cfg(test)]
#[path = "../../../../tests/accessibility/ffi.rs"]
mod tests;
