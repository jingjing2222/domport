//! Native-only app registration. A renderer cannot construct these calls
//! or select its own trust roots, keys, permissions or store directory.
use crate::{
    abi::*,
    buffers,
    surface::{bytes, check_out, guard, guarded_status, with_surface, write_out},
};
use domport_runtime::{
    contract::{LaunchSignal, PortError},
    sources::Application,
};

/// # Safety
/// The native JSON input must remain immutable and readable for this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_register_app(handle: DpHandle, config: DpBytes) -> DpStatus {
    guard(|| {
        with_surface(handle, |surface| {
            if config.len > 128 * 1024 {
                return Err(PortError::Quota);
            }
            let app = Application::from_json(
                unsafe { bytes(config)? },
                cfg!(feature = "remote-test-ca"),
            )?;
            // Both registries have one owner. Registration rejects an existing
            // ID before installing a second observer or replacing its gate.
            let id = app.app_id().to_owned();
            let gate = app.recovery()?;
            crate::recovery::attach(handle, &id, gate)?;
            surface.register_app(app)
        })
    })
}

/// # Safety
/// The app identifier must be readable UTF-8. The result is written only
/// on success to distinct, aligned, writable storage.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_open_app(handle: DpHandle, app: DpBytes, out: *mut u64) -> DpStatus {
    guard(|| {
        check_out(out)?;
        let request = with_surface(handle, |surface| {
            if app.len == 0 || app.len > 128 {
                return Err(PortError::Invalid);
            }
            let id = std::str::from_utf8(unsafe { bytes(app)? }).map_err(|_| PortError::Invalid)?;
            surface.open_app(id)
        })?;
        unsafe { write_out(out, request) }
    })
}
/// # Safety
/// Pass distinct, aligned, writable storage for one DpBuffer. A DP_OK
/// result owns its token until the host calls dp_release_buffer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_app_extension_owner(
    handle: DpHandle,
    generation: u64,
    out: *mut DpBuffer,
) -> DpStatus {
    guarded_status(|| {
        check_out(out)?;
        let owner = with_surface(handle, |surface| surface.app_extension_owner(generation))?;
        let (status, result) = match owner {
            Some(id) => (DP_OK, buffers::retain(id.into_bytes())?),
            None => (DP_EMPTY, DpBuffer::default()),
        };
        unsafe { write_out(out, result)? };
        Ok(status as DpStatus)
    })
}
const _: unsafe extern "C" fn(DpHandle, u64, *mut DpBuffer) -> DpStatus =
    crate::abi::dp_app_extension_owner;

fn signal(handle: DpHandle, generation: u64, signal: LaunchSignal, body: bool) -> DpStatus {
    guarded_status(|| {
        with_surface(handle, |s| {
            Ok(if s.app_signal(generation, signal, body)? {
                DP_OK
            } else {
                DP_EMPTY
            } as DpStatus)
        })
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn dp_app_presented(
    handle: DpHandle,
    generation: u64,
    revision: u64,
    monotonic_ns: u64,
    meaningful_body: u8,
) -> DpStatus {
    if meaningful_body > 1 {
        return DP_INVALID;
    }
    signal(
        handle,
        generation,
        LaunchSignal::Presented {
            revision,
            monotonic_ns,
        },
        meaningful_body == 1,
    )
}
#[unsafe(no_mangle)]
pub extern "C" fn dp_app_background(handle: DpHandle, generation: u64) -> DpStatus {
    signal(handle, generation, LaunchSignal::Background, false)
}

const _: unsafe extern "C" fn(DpHandle, DpBytes) -> DpStatus = crate::abi::dp_register_app;
const _: unsafe extern "C" fn(DpHandle, DpBytes, *mut u64) -> DpStatus = crate::abi::dp_open_app;
const _: unsafe extern "C" fn(DpHandle, u64, u64, u64, u8) -> DpStatus =
    crate::abi::dp_app_presented;
const _: unsafe extern "C" fn(DpHandle, u64) -> DpStatus = crate::abi::dp_app_background;
