//! Typed host queue for the document thread. Each Surface owns its session
//! through a disposal callback. This TLS index contains only weak references
//! and may already be gone when an abandoned document thread exits.
use crate::{
    abi::*,
    surface::{bytes, check_out, guard, guarded_status, with_surface, write_out},
};
use domport_runtime::{
    contract::{DocumentId, NativeResult, PortError, PortResult, Principal},
    extensions::{
        Access, ExtensionSession, Host, Invocation, MethodKey, Registration, Requirements, Target,
        generated,
    },
    policy::{DocumentPolicy, Resource},
};
use std::{
    cell::RefCell,
    collections::BTreeMap,
    rc::{Rc, Weak},
    str,
};

thread_local! {
    static SESSIONS: RefCell<BTreeMap<DpHandle, Weak<ExtensionSession>>> = const { RefCell::new(BTreeMap::new()) };
}

fn key(operation: u32) -> PortResult<MethodKey> {
    match operation {
        DP_EXT_HAPTICS_SELECTION_CHANGED => Ok(MethodKey::HapticsSelectionChanged),
        DP_EXT_IOS_PROBE_PING => Ok(MethodKey::IosProbePing),
        DP_EXT_ANDROID_PROBE_PING => Ok(MethodKey::AndroidProbePing),
        _ => Err(PortError::Invalid),
    }
}

fn access(value: u32) -> PortResult<Access> {
    match value {
        DP_EXT_ALLOWED => Ok(Access::Allowed),
        DP_EXT_POLICY_DENIED => Ok(Access::PolicyDenied),
        DP_EXT_PERMISSION_DENIED => Ok(Access::PermissionDenied),
        _ => Err(PortError::Invalid),
    }
}

fn encode(work: &Invocation) -> DpExtensionCall {
    DpExtensionCall {
        surface_id: work.call.document.surface,
        generation: work.call.document.generation,
        request_id: work.call.request,
        grant: work.call.handle,
        operation: match work.key {
            MethodKey::HapticsSelectionChanged => DP_EXT_HAPTICS_SELECTION_CHANGED,
            MethodKey::IosProbePing => DP_EXT_IOS_PROBE_PING,
            MethodKey::AndroidProbePing => DP_EXT_ANDROID_PROBE_PING,
        },
    }
}

fn original(session: &ExtensionSession, call: DpExtensionCall) -> PortResult<Invocation> {
    let doc = DocumentId {
        surface: call.surface_id,
        generation: call.generation,
    };
    let work = session.dispatched(doc, call.request_id)?;
    if call.grant != work.call.handle || call.operation != encode(&work).operation {
        return Err(PortError::Stale);
    }
    Ok(work)
}

fn with_session<T>(
    handle: DpHandle,
    generation: u64,
    run: impl FnOnce(&ExtensionSession) -> PortResult<T>,
) -> PortResult<T> {
    with_surface(handle, |surface| {
        if surface.generation() != Some(generation) {
            return Err(PortError::Stale);
        }
        let session = match surface.app_extensions() {
            Some(session) => session,
            None => SESSIONS
                .try_with(|map| map.borrow().get(&handle).and_then(Weak::upgrade))
                .map_err(|_| PortError::Closed)?
                .ok_or(PortError::Stale)?,
        };
        if session.identity() != surface.vm()?.identity() {
            return Err(PortError::Stale);
        }
        run(&session)
    })
}

unsafe fn principal_field(field: DpBytes) -> PortResult<String> {
    if field.len > 1024 {
        return Err(PortError::Quota);
    }
    let value = str::from_utf8(unsafe { bytes(field)? }).map_err(|_| PortError::Invalid)?;
    if value.contains('\0') {
        return Err(PortError::Invalid);
    }
    Ok(value.into())
}

/// # Safety
/// The host supplies borrowed UTF-8 principal fields and one aligned array of
/// initialized registrations valid and immutable for this call.
unsafe fn decode_host(host: DpExtensionHost) -> PortResult<Host> {
    let target = match host.target {
        DP_EXT_IOS if !cfg!(target_os = "android") => Target::Ios,
        DP_EXT_ANDROID if !cfg!(target_os = "ios") => Target::Android,
        DP_EXT_IOS | DP_EXT_ANDROID => return Err(PortError::Denied),
        _ => return Err(PortError::Invalid),
    };
    if host.allow_test_probes > 1 || host.count > generated::METHODS.len() {
        return Err(PortError::Invalid);
    }
    let mut registrations = Vec::with_capacity(host.count);
    if host.count != 0 {
        let ptr = host.registrations;
        if ptr.is_null()
            || !ptr.is_aligned()
            || ptr
                .addr()
                .checked_add(host.count * size_of::<DpExtensionRegistration>())
                .is_none()
        {
            return Err(PortError::Invalid);
        }
        for r in unsafe { std::slice::from_raw_parts(ptr, host.count) } {
            registrations.push(Registration {
                key: key(r.operation)?,
                major: r.major,
                minor: r.minor,
                access: access(r.access)?,
            });
        }
    }
    Ok(Host {
        principal: Principal {
            app: Some(unsafe { principal_field(host.app)? }),
            origin: unsafe { principal_field(host.origin)? },
            account: unsafe { principal_field(host.account)? },
            top_level: true,
        },
        target,
        allow_test_probes: host.allow_test_probes == 1,
        registrations,
        policy: None,
    })
}

/// # Safety
/// Inputs must be immutable valid buffers, including the registration array.
/// The generation output must be writable and disjoint from all inputs.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_load_extension_script(
    handle: DpHandle,
    script: DpBytes,
    requirements: DpBytes,
    host: DpExtensionHost,
    generation: *mut u64,
) -> DpStatus {
    guard(|| {
        check_out(generation)?;
        with_surface(handle, |surface| {
            if requirements.len > 1 << 20 || script.len > 64 << 20 {
                return Err(PortError::Quota);
            }
            let script =
                str::from_utf8(unsafe { bytes(script)? }).map_err(|_| PortError::Invalid)?;
            let requirements = Requirements::parse(unsafe { bytes(requirements)? })?;
            let host = unsafe { decode_host(host)? };
            let mut staged = None;
            // The native test host, never a requirement supplied by JS, sets
            // the admission allowlist. Build it for the new generation.
            let candidate = RefCell::new(Some(host));
            let id = surface.replace_with_policy(
                |doc| {
                    DocumentPolicy::trusted_fixture(
                        doc,
                        candidate.borrow().as_ref().ok_or(PortError::Invalid)?,
                    )
                },
                |vm, policy| {
                    let _bytes = policy
                        .budget()
                        .reserve(Resource::ResponseBytes, script.len() as u64)?;
                    let mut host = candidate.take().ok_or(PortError::Closed)?;
                    policy.bind(&mut host)?;
                    staged = Some(Rc::new(ExtensionSession::load(
                        vm,
                        script,
                        host,
                        &requirements,
                    )?));
                    Ok(())
                },
            )?;
            // The previous disposal callback already ran at commit. A failed
            // candidate never changes the active registry or its requests.
            let session = staged.ok_or(PortError::Closed)?;
            SESSIONS
                .try_with(|map| {
                    map.borrow_mut().insert(handle, Rc::downgrade(&session));
                })
                .map_err(|_| PortError::Closed)?;
            surface.on_dispose(move || {
                let _ = SESSIONS.try_with(|map| {
                    map.borrow_mut().remove(&handle);
                });
                session.close();
            })?;
            unsafe { write_out(generation, id) }
        })
    })
}

/// # Safety
/// Pass aligned writable storage for one call. No references are returned.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_extension_next(
    handle: DpHandle,
    generation: u64,
    out: *mut DpExtensionCall,
) -> DpStatus {
    guarded_status(|| {
        check_out(out)?;
        with_session(handle, generation, |session| {
            let Some(work) = session.next()? else {
                unsafe {
                    write_out(out, DpExtensionCall::default())?;
                }
                return Ok(DP_EMPTY as DpStatus);
            };
            unsafe {
                write_out(out, encode(&work))?;
            }
            Ok(DP_OK as DpStatus)
        })
    })
}

/// # Safety
/// Payload data must be readable and immutable until this call returns.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_extension_complete(
    handle: DpHandle,
    call: DpExtensionCall,
    result: u32,
    payload: DpBytes,
) -> DpStatus {
    guard(|| {
        with_session(handle, call.generation, |session| {
            let work = original(session, call)?;
            let data = unsafe { bytes(payload)? };
            let outcome = match result {
                DP_EXT_RESULT_OK => NativeResult::Ok(data.to_vec()),
                DP_EXT_RESULT_FAILED => {
                    NativeResult::Failed(str::from_utf8(data).unwrap_or_default().into())
                }
                _ if !data.is_empty() => return Err(PortError::Invalid),
                DP_EXT_RESULT_UNSUPPORTED => NativeResult::Unsupported,
                DP_EXT_RESULT_INCOMPATIBLE => NativeResult::Incompatible,
                DP_EXT_RESULT_POLICY => NativeResult::PolicyDenied,
                DP_EXT_RESULT_PERMISSION => NativeResult::PermissionDenied,
                DP_EXT_RESULT_CANCELLED => NativeResult::Cancelled,
                _ => return Err(PortError::Invalid),
            };
            session.complete(&work, outcome)
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn dp_extension_cancel(handle: DpHandle, call: DpExtensionCall) -> DpStatus {
    guard(|| {
        with_session(handle, call.generation, |session| {
            session.cancel(&original(session, call)?)
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn dp_extension_access(
    handle: DpHandle,
    generation: u64,
    operation: u32,
    value: u32,
) -> DpStatus {
    guard(|| {
        with_session(handle, generation, |session| {
            session.set_access(session.identity(), key(operation)?, access(value)?)
        })
    })
}

macro_rules! check_abi {
    ($($name:ident ($($arg:ty),*);)*) => {$(
        const _: unsafe extern "C" fn($($arg),*) -> DpStatus = crate::abi::$name;
        const _: unsafe extern "C" fn($($arg),*) -> DpStatus = $name;
    )*};
}
check_abi! {
    dp_load_extension_script(DpHandle, DpBytes, DpBytes, DpExtensionHost, *mut u64);
    dp_extension_next(DpHandle, u64, *mut DpExtensionCall);
    dp_extension_complete(DpHandle, DpExtensionCall, u32, DpBytes);
    dp_extension_cancel(DpHandle, DpExtensionCall);
    dp_extension_access(DpHandle, u64, u32, u32);
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
