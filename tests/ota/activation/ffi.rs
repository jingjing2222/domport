mod store;

use domport::{
    abi::{
        DP_CLOSED, DP_EMPTY, DP_OK, DP_STALE, DP_WRONG_THREAD, DpBuffer, DpBytes, DpLaunchTicket,
        DpRecoveryObserver, DpStatus, DpViewport,
    },
    recovery::*,
    surface::{dp_close, dp_create, dp_release_buffer},
};
use domport_runtime::{contract::DocumentId, recovery::Recovery, sources::StartupGate};
use std::{ffi::c_void, path::Path, process::Command, rc::Rc};

fn input(bytes: &[u8]) -> DpBytes {
    DpBytes {
        data: bytes.as_ptr(),
        len: bytes.len(),
    }
}
const OK: i32 = DP_OK as i32;
#[derive(Default)]
struct Markers {
    records: Vec<(u64, u64, Vec<u8>, Vec<u8>)>,
    released: bool,
}
unsafe extern "C" fn record(
    ctx: *mut c_void,
    surface: u64,
    generation: u64,
    app: DpBytes,
    ticket: DpBytes,
) -> DpStatus {
    let read =
        |input: DpBytes| unsafe { std::slice::from_raw_parts(input.data, input.len) }.to_vec();
    unsafe { &mut *ctx.cast::<Markers>() }.records.push((
        surface,
        generation,
        read(app),
        read(ticket),
    ));
    OK
}
unsafe extern "C" fn release(ctx: *mut c_void) {
    unsafe { &mut *ctx.cast::<Markers>() }.released = true;
}
#[test]
fn observer_precedes_execution_and_retires_exactly_once() {
    let tmp = tempfile::tempdir().unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/ota/store/generate.mjs");
    assert!(
        Command::new("node")
            .arg(script)
            .arg(tmp.path())
            .status()
            .unwrap()
            .success()
    );
    let gate = Rc::new(Recovery::new(store::setup(tmp.path(), "abi")).unwrap());
    let mut handle = 0;
    let mut markers = Markers::default();
    let app = input(b"catalog");
    let mut ticket = DpLaunchTicket::default();
    let first = DocumentId {
        surface: 21,
        generation: 1,
    };
    let second = DocumentId {
        surface: 21,
        generation: 2,
    };
    // SAFETY: the test keeps input slices and its observation context alive
    // across the entire registration, through the final release callback.
    unsafe {
        assert_eq!(
            dp_create(
                21,
                DpViewport {
                    width: 390.,
                    height: 844.,
                    scale: 3.
                },
                &mut handle
            ),
            OK
        );
        let observer = DpRecoveryObserver {
            context: (&raw mut markers).cast(),
            notify: Some(record),
            release: Some(release),
        };
        assert_eq!(dp_recovery_observe(handle, observer), OK);
        attach(handle, "catalog", gate.clone()).unwrap();
        assert_eq!(
            dp_recovery_ticket(handle, app, 1, &mut ticket),
            DP_EMPTY as i32
        );
        let first_lease = gate.pin(first).unwrap();
        assert_eq!(first_lease.release().version, 3);
        assert_eq!(dp_recovery_ticket(handle, app, 1, &mut ticket), OK);
        assert_eq!(
            markers.records,
            vec![(21, 1, b"catalog".to_vec(), ticket.bytes.to_vec())]
        );
        assert_eq!(
            std::thread::spawn(move || dp_recovery_background(handle, 1))
                .join()
                .unwrap(),
            DP_WRONG_THREAD
        );
        assert_eq!(dp_recovery_background(handle, 1), OK);
        assert!(markers.records[1].3.is_empty());
        assert_eq!(
            dp_recovery_crash(handle, app, input(&ticket.bytes)),
            DP_STALE
        );
        assert_eq!(dp_recovery_closed(handle, 1), OK);
        let _next = gate.pin(second).unwrap();
        assert_eq!(markers.records.len(), 3);
        assert_ne!(markers.records[2].3, ticket.bytes);
        let mut buffer = DpBuffer::default();
        assert_eq!(dp_recovery_history(handle, app, &mut buffer), OK);
        let log = std::str::from_utf8(std::slice::from_raw_parts(buffer.data, buffer.len)).unwrap();
        assert!(log.contains("background") && log.contains("closed"));
        assert!(!log.contains(std::str::from_utf8(&ticket.bytes).unwrap()));
        assert_eq!(dp_release_buffer(buffer.token), OK);
        assert_eq!(dp_close(handle), OK);
        assert_eq!(dp_close(handle), OK);
        assert!(markers.released);
        assert!(markers.records[3].3.is_empty());
        assert_eq!(dp_recovery_ticket(handle, app, 2, &mut ticket), DP_CLOSED);
    }
}
