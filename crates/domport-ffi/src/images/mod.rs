//! Capability negotiation and generation-checked image leases.
use crate::{
    abi::*,
    buffers,
    surface::{guard, with_surface, write_out},
};
use domport_core::{
    contract::PortError,
    layout::{ImageBackend, ImageSize},
};

/// # Safety
/// The host must keep inspect and context valid on the document thread
/// through close and honor the synchronous borrowing rules in domport_images.h.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_enable_layout(handle: DpHandle, backend: DpImageBackend) -> DpStatus {
    guard(|| {
        with_surface(handle, |surface| {
            let inspect = backend.inspect.ok_or(PortError::Invalid)?;
            surface.set_image_backend(ImageBackend::new(move |bytes| {
                let mut size = DpImageSize::default();
                let input = DpBytes {
                    data: bytes.as_ptr(),
                    len: bytes.len(),
                };
                // SAFETY: The registration contract covers the callback lifetime.
                // The reply and input remain live until the callback returns.
                let result = unsafe { inspect(backend.context, input, &mut size) };
                match result {
                    r if r == DP_OK as i32 => ImageSize::checked(size.width, size.height),
                    DP_UNSUPPORTED => Err(PortError::Unsupported),
                    DP_BUSY => Err(PortError::Busy),
                    _ => Err(PortError::Invalid),
                }
            }))
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn dp_enable_clipping(handle: DpHandle) -> DpStatus {
    guard(|| with_surface(handle, |surface| surface.enable_clipping()))
}
const _: unsafe extern "C" fn(DpHandle) -> DpStatus = crate::abi::dp_enable_clipping;

/// # Safety
/// The caller supplies an aligned, exclusive writable output as in domport.h.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_image_bytes(
    handle: DpHandle,
    generation: u64,
    key: u64,
    out: *mut DpBuffer,
) -> DpStatus {
    guard(|| {
        unsafe { write_out(out, DpBuffer::default())? }
        if key == 0 || key > i64::MAX as u64 || generation == 0 {
            return Err(PortError::Invalid);
        }
        with_surface(handle, |surface| {
            if !surface.layout_enabled() {
                return Err(PortError::Unsupported);
            }
            if surface.generation() != Some(generation) {
                return Err(PortError::Stale);
            }
            let image = surface.vm()?.with_document(|d| d.image_bytes(key))?;
            let buffer = buffers::retain(image.to_vec())?;
            unsafe { write_out(out, buffer) }
        })
    })
}
const _: unsafe extern "C" fn(DpHandle, DpImageBackend) -> DpStatus = crate::abi::dp_enable_layout;
const _: unsafe extern "C" fn(DpHandle, u64, u64, *mut DpBuffer) -> DpStatus =
    crate::abi::dp_image_bytes;

#[cfg(test)]
#[path = "../../../../tests/layout/ffi.rs"]
mod tests;
