use super::*;
use crate::surface::{dp_close, dp_create, dp_load};
use std::{ptr, thread};

const APP: &str = include_str!("../../../../examples/web/assets/extensions/app.js");
const MANIFEST: &str =
    include_str!("../../../../examples/web/assets/extensions/domport.requires.json");
const OK: DpStatus = DP_OK as DpStatus;
const EMPTY: DpStatus = DP_EMPTY as DpStatus;

fn input(bytes: &[u8]) -> DpBytes {
    DpBytes {
        data: bytes.as_ptr(),
        len: bytes.len(),
    }
}

fn create() -> DpHandle {
    let mut handle = 0;
    assert_eq!(
        unsafe {
            dp_create(
                42,
                DpViewport {
                    width: 360.,
                    height: 800.,
                    scale: 2.,
                },
                &mut handle,
            )
        },
        OK
    );
    handle
}

fn registration(operation: u32) -> DpExtensionRegistration {
    DpExtensionRegistration {
        operation,
        major: 1,
        minor: 0,
        access: DP_EXT_ALLOWED,
    }
}

fn host(registrations: &[DpExtensionRegistration]) -> DpExtensionHost {
    DpExtensionHost {
        app: input(b"demo"),
        origin: input(b"https://app.example"),
        account: input(b"alice"),
        target: DP_EXT_IOS,
        allow_test_probes: 1,
        registrations: registrations.as_ptr(),
        count: registrations.len(),
    }
}

fn load(handle: DpHandle, operations: &[DpExtensionRegistration]) -> u64 {
    let mut generation = 0;
    let script = format!("{APP}\ncheckExtensions()");
    assert_eq!(
        unsafe {
            dp_load_extension_script(
                handle,
                input(script.as_bytes()),
                input(MANIFEST.as_bytes()),
                host(operations),
                &mut generation,
            )
        },
        OK
    );
    generation
}

fn take(handle: DpHandle, generation: u64) -> DpExtensionCall {
    let mut out = DpExtensionCall::default();
    assert_eq!(
        unsafe { dp_extension_next(handle, generation, &mut out) },
        OK
    );
    assert_eq!(out.surface_id, 42);
    assert_eq!(out.generation, generation);
    assert_ne!(out.grant, 0);
    assert_ne!(out.request_id, 0);
    out
}

fn empty(handle: DpHandle, generation: u64) {
    let mut out = DpExtensionCall {
        grant: 123,
        ..Default::default()
    };
    assert_eq!(
        unsafe { dp_extension_next(handle, generation, &mut out) },
        EMPTY
    );
    assert_eq!(out.grant, 0);
}

fn assert_js(handle: DpHandle, expression: &str) {
    assert!(
        with_surface(handle, |s| s.vm()?.eval::<bool>(expression)).unwrap(),
        "{expression}"
    );
}

fn finish(handle: DpHandle, call: DpExtensionCall, result: u32, payload: &[u8]) -> DpStatus {
    unsafe { dp_extension_complete(handle, call, result, input(payload)) }
}

#[test]
fn full_echo_required_before_single_settlement_and_dispatch_without_frames() {
    let h = create();
    let g = load(
        h,
        &[
            registration(DP_EXT_HAPTICS_SELECTION_CHANGED),
            registration(DP_EXT_IOS_PROBE_PING),
        ],
    );
    assert_eq!(
        unsafe { dp_extension_next(h, g, ptr::null_mut()) },
        DP_INVALID
    );
    let a = take(h, g);
    let b = take(h, g);
    let probe = take(h, g);
    empty(h, g);
    assert_eq!(a.operation, DP_EXT_HAPTICS_SELECTION_CHANGED);
    assert_eq!(a.operation, b.operation);
    assert_eq!(probe.operation, DP_EXT_IOS_PROBE_PING);
    assert_ne!(a.request_id, b.request_id);
    for field in 0..5 {
        let mut forged = a;
        match field {
            0 => forged.surface_id += 1,
            1 => forged.generation += 1,
            2 => forged.request_id = probe.request_id,
            3 => forged.grant = probe.grant,
            _ => forged.operation = probe.operation,
        }
        assert_eq!(finish(h, forged, DP_EXT_RESULT_OK, &[]), DP_STALE);
        assert_eq!(dp_extension_cancel(h, forged), DP_STALE);
    }
    assert_eq!(finish(h, a, 99, &[]), DP_INVALID);
    assert_eq!(finish(h, a, DP_EXT_RESULT_CANCELLED, b"bad"), DP_INVALID);
    assert_eq!(finish(h, probe, DP_EXT_RESULT_OK, b"pong"), OK);
    assert_eq!(dp_extension_cancel(h, b), OK);
    assert_eq!(dp_extension_cancel(h, b), DP_STALE);
    assert_eq!(finish(h, b, DP_EXT_RESULT_OK, &[]), DP_STALE);
    assert_js(h, "typeof extensionResults==='undefined'");
    assert_eq!(finish(h, a, DP_EXT_RESULT_OK, &[]), OK);
    assert_eq!(
        finish(h, a, DP_EXT_RESULT_FAILED, b"haptics.failed"),
        DP_STALE
    );
    assert_js(
        h,
        "extensionResults.h1.status==='ok' && extensionResults.h2.status==='cancelled' && extensionResults.i.value==='pong' && extensionResults.a.reason==='unsupported'",
    );
    assert_eq!(dp_close(h), OK);
    assert_eq!(finish(h, a, DP_EXT_RESULT_OK, &[]), DP_CLOSED);
}

#[test]
fn teardown_is_atomic_and_ordinary_replacement_has_no_grants() {
    let h = create();
    let g = load(h, &[registration(DP_EXT_HAPTICS_SELECTION_CHANGED)]);
    let old = take(h, g);
    let vm = with_surface(h, |s| s.vm()).unwrap();
    let mut out = 0;
    let required = MANIFEST.replace("false", "true");
    assert_eq!(
        unsafe {
            dp_load_extension_script(
                h,
                input(b"throw 1"),
                input(required.as_bytes()),
                host(&[]),
                &mut out,
            )
        },
        DP_INCOMPATIBLE
    );
    assert_eq!(
        unsafe {
            dp_load_extension_script(
                h,
                input(b"throw 1"),
                input(MANIFEST.as_bytes()),
                host(&[]),
                &mut out,
            )
        },
        DP_SCRIPT_ERROR
    );
    assert_eq!(out, 0);
    assert_eq!(finish(h, old, DP_EXT_RESULT_FAILED, b"demo.failed"), OK);
    let late = take(h, g);
    let newer = load(h, &[registration(DP_EXT_HAPTICS_SELECTION_CHANGED)]);
    assert!(newer > g);
    assert_eq!(vm.execute("globalThis.reused=true"), Err(PortError::Closed));
    assert_eq!(finish(h, late, DP_EXT_RESULT_OK, &[]), DP_STALE);
    assert_eq!(
        dp_extension_access(h, g, old.operation, DP_EXT_POLICY_DENIED),
        DP_STALE
    );
    let current = take(h, newer);
    assert_ne!(current.grant, late.grant);
    assert_eq!(
        unsafe {
            dp_load(
                h,
                DP_SCRIPT,
                input(APP.as_bytes()),
                input(b"https://app.example/"),
                &mut out,
            )
        },
        OK
    );
    assert_eq!(finish(h, current, DP_EXT_RESULT_OK, &[]), DP_STALE);
    assert_eq!(
        unsafe { dp_extension_next(h, out, &mut DpExtensionCall::default()) },
        DP_STALE
    );
    assert_js(h, "typeof __dp_domport_haptics_v1_m1==='undefined'");
    with_surface(h, |s| s.vm()?.execute("checkExtensions()")).unwrap();
    assert_js(
        h,
        "Object.values(extensionResults).every(r=>r.reason==='unsupported')",
    );
    SESSIONS.with(|map| assert!(!map.borrow().contains_key(&h)));
    assert_eq!(dp_close(h), OK);
}

#[test]
fn registration_version_policy_and_revocation_are_authoritative() {
    let h = create();
    let mut registration = registration(DP_EXT_HAPTICS_SELECTION_CHANGED);
    for (major, access, reason) in [
        (2, DP_EXT_ALLOWED, "incompatible"),
        (1, DP_EXT_PERMISSION_DENIED, "permission"),
        (1, DP_EXT_POLICY_DENIED, "policy"),
    ] {
        registration.major = major;
        registration.access = access;
        let g = load(h, &[registration]);
        empty(h, g);
        assert_js(
            h,
            &format!(
                "extensionResults.h1.reason==='{reason}' && extensionResults.h2.reason==='{reason}'"
            ),
        );
    }
    registration.access = DP_EXT_ALLOWED;
    let g = load(h, &[registration]);
    let fired = take(h, g);
    assert_eq!(
        dp_extension_access(h, g, fired.operation, DP_EXT_PERMISSION_DENIED),
        OK
    );
    empty(h, g);
    assert_eq!(finish(h, fired, DP_EXT_RESULT_OK, &[]), DP_STALE);
    assert_js(
        h,
        "extensionResults.h1.reason==='permission' && extensionResults.h2.reason==='permission'",
    );
    assert_eq!(dp_extension_access(h, g, 77, DP_EXT_ALLOWED), DP_INVALID);
    assert_eq!(dp_extension_access(h, g, fired.operation, 77), DP_INVALID);
    assert_eq!(
        dp_extension_access(h, g, DP_EXT_IOS_PROBE_PING, DP_EXT_ALLOWED),
        DP_STALE
    );
    assert_eq!(dp_close(h), OK);
}

#[test]
fn malformed_host_and_out_arguments_fail_without_mutating_a_surface() {
    let h = create();
    let mut output = 0;
    let bytes = input(MANIFEST.as_bytes());
    let op = registration(DP_EXT_HAPTICS_SELECTION_CHANGED);
    let regs = [op, op];
    for index in 0..7 {
        let mut config = host(&regs);
        match index {
            0 => config.registrations = ptr::null(),
            1 => config.count = usize::MAX,
            2 => config.target = 0,
            3 => config.app = input(&[0xff]),
            4 => config.account = input(b"a\0b"),
            5 => config.allow_test_probes = 2,
            _ => {} // duplicate registration
        }
        assert_eq!(
            unsafe { dp_load_extension_script(h, input(b""), bytes, config, &mut output) },
            DP_INVALID
        );
    }
    assert_eq!(
        unsafe { dp_load_extension_script(h, input(b""), bytes, host(&[]), ptr::null_mut()) },
        DP_INVALID
    );
    let malformed = DpBytes {
        data: ptr::null(),
        len: 1,
    };
    assert_eq!(
        unsafe { dp_load_extension_script(h, malformed, bytes, host(&[]), &mut output) },
        DP_INVALID
    );
    assert_eq!(output, 0);
    let g = load(h, &[]);
    empty(h, g);
    assert_eq!(dp_close(h), OK);
}

#[test]
fn cross_thread_attempts_do_not_consume_work_and_both_tls_drop_orders_are_safe() {
    for extension_tls_first in [true, false] {
        let h = thread::spawn(move || {
            if extension_tls_first {
                SESSIONS.with(|_| ());
            }
            let h = create();
            let g = load(h, &[registration(DP_EXT_HAPTICS_SELECTION_CHANGED)]);
            let work = take(h, g);
            thread::spawn(move || {
                assert_eq!(dp_extension_cancel(h, work), DP_WRONG_THREAD);
                assert_eq!(finish(h, work, DP_EXT_RESULT_OK, &[]), DP_WRONG_THREAD);
                assert_eq!(
                    unsafe { dp_extension_next(h, g, &mut DpExtensionCall::default()) },
                    DP_WRONG_THREAD
                );
            })
            .join()
            .unwrap();
            assert_eq!(finish(h, work, DP_EXT_RESULT_OK, &[]), OK);
            h // Deliberately abandon the second pending request and live VM.
        })
        .join()
        .unwrap();
        assert_eq!(
            unsafe { dp_extension_next(h, 1, &mut DpExtensionCall::default()) },
            DP_CLOSED
        );
    }
}
