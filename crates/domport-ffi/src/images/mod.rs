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

// Native metadata APIs can accept a PNG with a damaged IDAT. Reject such
// resources while the element can still receive an error, before allocating
// any image key for the mount transaction. The native codec checks the pixels.
fn valid_png_envelope(bytes: &[u8]) -> bool {
    let Some(mut rest) = bytes.strip_prefix(b"\x89PNG\r\n\x1a\n") else {
        return true;
    };
    let mut header = false;
    let mut data = false;
    while let Some((len, body)) = rest.split_first_chunk::<4>() {
        // The encoded resource has already passed MAX_IMAGE_BYTES. Check
        // the untrusted chunk length before offset arithmetic, even on 32-bit.
        let n = u32::from_be_bytes(*len) as usize;
        if body.len() < 8 || n > body.len() - 8 {
            return false;
        }
        let (chunk, tail) = body.split_at(n + 4);
        if crc32fast::hash(chunk).to_be_bytes() != tail[..4] {
            return false;
        }
        rest = &tail[4..];
        match &chunk[..4] {
            b"IHDR" if !header && n == 13 => header = true,
            b"IHDR" => return false,
            _ if !header => return false,
            b"IDAT" => data |= n > 0,
            b"IEND" => return n == 0 && data && rest.is_empty(),
            _ => {}
        }
    }
    false
}

/// # Safety
/// The host must keep inspect and context valid on the document thread
/// through close and honor the synchronous borrowing rules in domport_images.h.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_enable_layout(handle: DpHandle, backend: DpImageBackend) -> DpStatus {
    guard(|| {
        with_surface(handle, |surface| {
            let inspect = backend.inspect.ok_or(PortError::Invalid)?;
            surface.set_image_backend(ImageBackend::new(move |bytes| {
                if !valid_png_envelope(bytes) {
                    return Err(PortError::Invalid);
                }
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

#[test]
fn png_boundaries_and_checksums_precede_native_metadata() {
    let bytes = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x04\0\0\0\xb5\x1c\x0c\x02\0\0\0\x0bIDAT\x78\xda\x63\xfc\xff\x1f\0\x03\x03\x02\0\xef\xa2\xa7\x5b\0\0\0\0IEND\xae\x42\x60\x82";
    assert!(valid_png_envelope(bytes));
    for index in 8..bytes.len() {
        let mut changed = *bytes;
        changed[index] ^= 0x80;
        assert!(!valid_png_envelope(&changed));
        assert!(!valid_png_envelope(&bytes[..index]));
    }
    assert!(!valid_png_envelope(
        b"\x89PNG\r\n\x1a\n\xff\xff\xff\xffIDAT"
    ));
    assert!(valid_png_envelope(b"GIF89a"));
}
