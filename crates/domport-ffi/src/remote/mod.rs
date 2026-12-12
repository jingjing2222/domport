//! All APIs run on the surface owner thread. No native callback, DOM
//! pointer, JS value or database handle is retained by a network task.
use crate::{
    abi::*,
    buffers,
    surface::{Surface, bytes, check_out, guard, with_surface, write_out},
};
use domport_runtime::{
    contract::{PortError, PortResult, RequestId},
    network::Profile,
    remote::Settings,
    storage::Database,
};
use serde::Deserialize;
use std::{
    path::PathBuf,
    sync::OnceLock,
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Configuration {
    directory: PathBuf,
    account: String,
    #[serde(rename = "testRootPEM")]
    certificate: Option<String>,
    scripting: bool,
}
fn profile(handle: DpHandle, config: Configuration) -> PortResult<Settings> {
    static PROCESS: OnceLock<u128> = OnceLock::new();
    let start = PROCESS.get_or_init(|| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    });
    if !config.directory.is_absolute()
        || config.account.len() > 1024
        || config.account.chars().any(char::is_control)
    {
        return Err(PortError::Invalid);
    }
    if config.certificate.is_some() && !cfg!(feature = "remote-test-ca") {
        return Err(PortError::Denied);
    }
    std::fs::create_dir_all(&config.directory).map_err(|_| PortError::Io)?;
    let db = Database::open(config.directory.join("domport-profile.sqlite"))?;
    let tab = format!("{start}-{handle}");
    let p = Profile::new(db, &tab)?;
    let profile = match config.certificate {
        Some(pem) => p.with_root(pem.as_bytes())?,
        None => p,
    };
    Ok(Settings {
        profile,
        account: config.account,
        scripting: config.scripting,
    })
}
/// # Safety
/// json must remain immutable and readable for the duration of this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_configure_remote(handle: DpHandle, json: DpBytes) -> DpStatus {
    guard(|| {
        with_surface(handle, |s| {
            if json.len > 1 << 20 {
                return Err(PortError::Invalid);
            }
            let config =
                serde_json::from_slice(unsafe { bytes(json)? }).map_err(|_| PortError::Invalid)?;
            s.configure_remote(profile(handle, config)?)
        })
    })
}
unsafe fn issue(
    handle: DpHandle,
    out: *mut u64,
    action: impl FnOnce(&mut Surface) -> PortResult<RequestId>,
) -> DpStatus {
    guard(|| {
        check_out(out)?;
        let id = with_surface(handle, action)?;
        unsafe { write_out(out, id) }
    })
}
/// # Safety
/// url must be immutable readable UTF-8, out must be separate aligned writable
/// storage. The input is copied before returning.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_load_url(handle: DpHandle, url: DpBytes, out: *mut u64) -> DpStatus {
    unsafe {
        issue(handle, out, |s| {
            let url = std::str::from_utf8(bytes(url)?).map_err(|_| PortError::Invalid)?;
            s.load_url(url)
        })
    }
}
/// # Safety
/// out must point to aligned writable storage.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_back(handle: DpHandle, out: *mut u64) -> DpStatus {
    unsafe { issue(handle, out, |s| s.traverse(-1)) }
}
/// # Safety
/// out must point to aligned writable storage.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_forward(handle: DpHandle, out: *mut u64) -> DpStatus {
    unsafe { issue(handle, out, |s| s.traverse(1)) }
}
/// # Safety
/// out must point to aligned writable storage.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_retry(handle: DpHandle, out: *mut u64) -> DpStatus {
    unsafe { issue(handle, out, Surface::retry) }
}
#[unsafe(no_mangle)]
pub extern "C" fn dp_cancel(handle: DpHandle, request: u64) -> DpStatus {
    guard(|| with_surface(handle, |s| s.cancel(request)))
}
/// # Safety
/// out must point to aligned writable storage. Copy and release any nonzero
/// URL token once, after synchronizing all readers of the returned bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_remote_step(
    handle: DpHandle,
    ns: u64,
    out: *mut DpRemoteEvent,
) -> DpStatus {
    unsafe { step(handle, ns, out, None) }
}
/// # Safety
/// Pass separate, writable, aligned event and cache output storage and follow
/// dp_remote_step's buffer ownership and owner-thread requirements.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_remote_step_with_cache(
    handle: DpHandle,
    ns: u64,
    out: *mut DpRemoteEvent,
    views: *mut DpCachedViews,
) -> DpStatus {
    unsafe { step(handle, ns, out, Some(views)) }
}
const _: unsafe extern "C" fn(DpHandle, u64, *mut DpRemoteEvent, *mut DpCachedViews) -> DpStatus =
    crate::abi::dp_remote_step_with_cache;
unsafe fn step(
    handle: DpHandle,
    ns: u64,
    out: *mut DpRemoteEvent,
    views: Option<*mut DpCachedViews>,
) -> DpStatus {
    guard(|| {
        check_out(out)?;
        if let Some(ptr) = views {
            check_out(ptr)?;
        }
        let event = with_surface(handle, |s| s.remote_step_with_cache(ns, views.is_some()))?;
        let url = if event.url.is_empty() {
            DpBuffer::default()
        } else {
            buffers::retain(event.url.into_bytes())?
        };
        let result = DpRemoteEvent {
            request: event.request,
            generation: event.generation,
            kind: event.kind as u32,
            http_status: event.http_status,
            active: event.active.into(),
            work: event.work.into(),
            url,
        };
        if let Some(ptr) = views {
            unsafe {
                write_out(
                    ptr,
                    DpCachedViews {
                        park: event.views.park,
                        restore: event.views.restore,
                    },
                )?
            }
        }
        unsafe { write_out(out, result) }
    })
}
const _: unsafe extern "C" fn(DpHandle, DpBytes, *mut u64) -> DpStatus = crate::abi::dp_load_url;
const _: unsafe extern "C" fn(DpHandle, DpBytes, *mut u64) -> DpStatus = dp_load_url;
const _: unsafe extern "C" fn(DpHandle, u64, *mut DpRemoteEvent) -> DpStatus =
    crate::abi::dp_remote_step;
const _: unsafe extern "C" fn(DpHandle, u64, *mut DpRemoteEvent) -> DpStatus = dp_remote_step;
