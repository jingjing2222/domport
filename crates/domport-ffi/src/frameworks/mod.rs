//! Optional fixture-only ABI, absent from production host libraries.
use crate::{
    abi::*,
    buffers,
    surface::{bytes, check_out, guard, with_surface, write_out},
};
use domport_runtime::contract::PortError;

/// # Safety
/// Input is borrowed for this call. The separate generation output must
/// point to aligned writable storage as required by domport.h.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_framework_load(
    handle: DpHandle,
    fixture: DpBytes,
    generation: *mut u64,
) -> DpStatus {
    guard(|| {
        check_out(generation)?;
        let input = unsafe { bytes(fixture)? };
        let next = with_surface(handle, |s| s.load_framework_fixture(input))?;
        unsafe { write_out(generation, next) }
    })
}

/// # Safety
/// Borrow the input bytes only during this call. The caller must return the
/// immutable output lease once, using dp_release_buffer from domport.h.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_framework_inspect(
    handle: DpHandle,
    generation: u64,
    editor: DpBytes,
    out: *mut DpBuffer,
) -> DpStatus {
    guard(|| {
        check_out(out)?;
        let text =
            std::str::from_utf8(unsafe { bytes(editor)? }).map_err(|_| PortError::Invalid)?;
        let snapshot = with_surface(handle, |s| s.inspect_framework_fixture(generation, text))?;
        unsafe { write_out(out, buffers::retain(snapshot)?) }
    })
}
