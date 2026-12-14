//! Synchronous text callbacks. A borrowed, stack-local sink avoids handing
//! allocator ownership or persistent Rust pointers to the platform.
use crate::{
    abi::*,
    surface::{bytes, guard, with_surface},
};
use domport_core::{
    contract::{PortError, PortResult},
    text::NativeTextBackend,
};
use domport_runtime::{lifecycle::AssetHandlers, resources::Asset};
use std::{ffi::c_void, rc::Rc};

#[derive(Default)]
struct Sink {
    reply: Option<Vec<u8>>,
    invalid: bool,
}

unsafe extern "C" fn deliver(sink: *mut c_void, reply: DpBytes) -> DpStatus {
    guard(|| {
        let sink = sink.cast::<Sink>();
        if sink.is_null() || !sink.is_aligned() {
            return Err(PortError::Invalid);
        }
        // SAFETY: measure must synchronously pass the same pointer it received.
        let sink = unsafe { &mut *sink };
        if sink.reply.is_some() || sink.invalid || reply.len > 64 << 20 {
            sink.invalid = true;
            return Err(PortError::Invalid);
        }
        sink.invalid = true;
        let data = unsafe { bytes(reply)? };
        sink.reply = Some(data.to_vec());
        sink.invalid = false;
        Ok(())
    })
}

fn callback(backend: DpTextBackend, input: &[u8]) -> PortResult<Vec<u8>> {
    let measure = backend.measure.ok_or(PortError::Unsupported)?;
    let mut sink = Sink::default();
    let request = DpBytes {
        data: input.as_ptr(),
        len: input.len(),
    };
    // SAFETY: registration requires a live callback and context for the
    // duration of the call. The sink and request remain live until return.
    let result = unsafe {
        measure(
            backend.context,
            request,
            (&mut sink as *mut Sink).cast(),
            Some(deliver),
        )
    };
    match result {
        n if n == DP_OK as i32 && !sink.invalid => sink.reply.ok_or(PortError::Invalid),
        DP_UNSUPPORTED => Err(PortError::Unsupported),
        DP_CLOSED => Err(PortError::Closed),
        DP_STALE => Err(PortError::Stale),
        DP_BUSY => Err(PortError::Busy),
        DP_DENIED => Err(PortError::Denied),
        DP_INCOMPATIBLE => Err(PortError::Incompatible),
        DP_WRONG_THREAD => Err(PortError::WrongThread),
        DP_IO => Err(PortError::Io),
        _ => Err(PortError::Invalid),
    }
}

/// # Safety
/// The caller guarantees the callback and its context have the lifetimes
/// specified by domport_text.h and do not retain either borrowed argument.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_set_text_backend(handle: DpHandle, backend: DpTextBackend) -> DpStatus {
    register(handle, backend, false)
}

/// # Safety
/// Same context lifetime and synchronous delivery as dp_set_text_backend.
/// The callback must accept DPT2 requests.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_set_text_backend_v2(
    handle: DpHandle,
    backend: DpTextBackend,
) -> DpStatus {
    register(handle, backend, true)
}
const _: unsafe extern "C" fn(DpHandle, DpTextBackend) -> DpStatus =
    crate::abi::dp_set_text_backend_v2;

fn register(handle: DpHandle, backend: DpTextBackend, typography: bool) -> DpStatus {
    guard(|| {
        with_surface(handle, |surface| {
            if backend.measure.is_none() && !backend.context.is_null() {
                return Err(PortError::Invalid);
            }
            let port = backend.measure.map(|_| {
                let measure = move |data: &[u8]| callback(backend, data);
                if typography {
                    NativeTextBackend::with_typography(measure)
                } else {
                    NativeTextBackend::new(measure)
                }
            });
            surface.set_text_backend(port)
        })
    })
}
const _: unsafe extern "C" fn(DpHandle, DpTextBackend) -> DpStatus =
    crate::abi::dp_set_text_backend;
const _: unsafe extern "C" fn(DpHandle, DpTextBackend) -> DpStatus = dp_set_text_backend;

/// # Safety
/// Both callbacks and the host context must remain live until dp_close
/// returns. Input pointers are synchronous borrows, per domport_text.h.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_set_web_fonts(handle: DpHandle, backend: DpWebFonts) -> DpStatus {
    guard(|| {
        with_surface(handle, |surface| {
            let install = backend.install.ok_or(PortError::Invalid)?;
            let release = backend.release.ok_or(PortError::Invalid)?;
            let slice = |data: &[u8]| DpBytes {
                data: data.as_ptr(),
                len: data.len(),
            };
            surface.set_asset_backend(AssetHandlers {
                install: Rc::new(move |_, scope, asset, data| {
                    let Asset::Font(face) = asset else {
                        return Err(PortError::Unsupported);
                    };
                    // SAFETY: the registered callbacks cannot outlive the surface.
                    // UTF-8 and SFNT buffers are borrowed for this call only.
                    let result = unsafe {
                        install(
                            backend.context,
                            scope,
                            slice(face.family.as_bytes()),
                            slice(data),
                        )
                    };
                    if result == DP_OK as DpStatus {
                        Ok(())
                    } else {
                        Err(PortError::Invalid)
                    }
                }),
                release: Rc::new(move |scope| unsafe { release(backend.context, scope) }),
            })
        })
    })
}
const _: unsafe extern "C" fn(DpHandle, DpWebFonts) -> DpStatus = crate::abi::dp_set_web_fonts;

#[cfg(test)]
#[path = "../../../../tests/text/ffi.rs"]
mod tests;
