mod entry;
mod scenario;

#[test]
fn signed_script_failure_reopens_one_installed_predecessor() {
    let tmp = tempdir().unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/ota/activation/entry.mjs");
    assert!(
        Command::new("node")
            .arg(script)
            .arg(tmp.path())
            .status()
            .unwrap()
            .success()
    );
    entry::exercise(tmp.path());
}
use domport_runtime::{
    contract::{LaunchSignal as Signal, PortError},
    recovery::{Action, Recovery},
    sources::StartupGate,
    versions::{InstallMode, Role},
};
use scenario::{document, open, presented, setup, stage};
use std::{fs, os::unix::process::ExitStatusExt, path::Path, process::Command};
use tempfile::{TempDir, tempdir};

fn fixture() -> TempDir {
    let tmp = tempdir().unwrap();
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/ota/store/generate.mjs");
    assert!(
        Command::new("node")
            .arg(dir)
            .arg(tmp.path())
            .status()
            .unwrap()
            .success()
    );
    tmp
}

#[test]
fn candidate_proof_and_late_failure() {
    let fixture = fixture();
    scenario::normal(fixture.path());
}

#[test]
fn crash_interrupt_and_replay_exactly_once() {
    if let Some(path) = std::env::var_os("DOMPORT_ACTIVATION_CHILD") {
        let dir = Path::new(&path);
        if dir.join("crash-ticket").exists() {
            scenario::interrupt_recovery(dir)
        }
        scenario::crash(dir)
    }
    let temp = fixture();
    for signal in [libc::SIGABRT, libc::SIGKILL] {
        let status = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "crash_interrupt_and_replay_exactly_once",
                "--nocapture",
            ])
            .env("DOMPORT_ACTIVATION_CHILD", temp.path())
            .status()
            .unwrap();
        assert_eq!(status.signal(), Some(signal));
    }
    scenario::restore(temp.path());
}

#[test]
fn benign_shutdown_unreported_death_and_replaced_attempt() {
    let fixture = fixture();
    let dir = fixture.path();
    let store = setup(dir, "state");
    let first = Recovery::new(store.clone()).unwrap();
    let doc = document(1);
    let candidate = first.pin(doc).unwrap();
    assert!(matches!(first.pin(doc), Err(PortError::Busy)));
    let ticket = first.ticket(doc).unwrap();
    drop(first);
    let next = Recovery::new(store.clone()).unwrap();
    let live = next.pin(doc).unwrap();
    assert_eq!(live.release(), candidate.release());
    assert!(store.state().unwrap().quarantine.is_empty());
    stage(dir, &store, 4).unwrap();
    next.confirm_crash(&ticket).unwrap();
    let four = next.pin(document(2)).unwrap();
    assert_eq!(four.release().version, 4);
    assert!(store.state().unwrap().quarantine.is_empty());
    assert_eq!(next.confirm_crash(&ticket), Err(PortError::Stale));
    assert!(
        next.history()
            .unwrap()
            .iter()
            .any(|v| v.action == Action::Superseded)
    );
}

#[test]
fn background_between_body_and_initialization_preserves_one_real_presentation() {
    let fixture = fixture();
    let store = setup(fixture.path(), "body-before-background");
    let gate = Recovery::new(store.clone()).unwrap();
    let doc = document(1);
    let lease = gate.pin(doc).unwrap();
    let ticket = gate.ticket(doc).unwrap();
    gate.signal(doc, &lease, Signal::Mounted(7), false).unwrap();
    gate.signal(doc, &lease, presented(7), true).unwrap();
    gate.lifecycle(doc, Signal::Background).unwrap();
    gate.lifecycle(doc, Signal::Background).unwrap();
    assert_eq!(gate.confirm_crash(&ticket), Err(PortError::Stale));
    assert_eq!(store.state().unwrap().stable.unwrap().version, 2);

    // Both native hosts report the first meaningful presentation once.
    // A delayed initializer cannot wait for another first frame on resume.
    gate.signal(doc, &lease, Signal::Initialized, false)
        .unwrap();
    gate.signal(doc, &lease, Signal::Initialized, false)
        .unwrap();
    assert_eq!(store.state().unwrap().stable.unwrap().version, 3);
    assert!(store.state().unwrap().staged.is_none());
    let history = gate.history().unwrap();
    for action in [
        Action::BodyPresented,
        Action::Background,
        Action::Initialized,
        Action::Promoted,
    ] {
        assert_eq!(history.iter().filter(|row| row.action == action).count(), 1);
    }
    assert!(store.state().unwrap().quarantine.is_empty());
}

#[test]
fn background_after_a_splash_is_not_proof_of_a_body() {
    let fixture = fixture();
    let store = setup(fixture.path(), "splash-before-background");
    let gate = Recovery::new(store.clone()).unwrap();
    let doc = document(1);
    let lease = gate.pin(doc).unwrap();
    gate.signal(doc, &lease, Signal::Mounted(7), false).unwrap();
    gate.signal(doc, &lease, presented(7), false).unwrap();
    gate.lifecycle(doc, Signal::Background).unwrap();
    gate.signal(doc, &lease, Signal::Initialized, false)
        .unwrap();
    assert_eq!(store.state().unwrap().stable.unwrap().version, 2);
    assert!(
        gate.history()
            .unwrap()
            .iter()
            .all(|entry| entry.action != Action::Promoted)
    );
    gate.signal(doc, &lease, Signal::Mounted(8), false).unwrap();
    gate.signal(doc, &lease, presented(8), true).unwrap();
    assert_eq!(store.state().unwrap().stable.unwrap().version, 3);
}

#[test]
fn background_alone_is_benign_but_later_initialization_failure_is_explicit() {
    let fixture = fixture();
    let dir = fixture.path();
    let store = setup(dir, "paused");
    let gate = Recovery::new(store.clone()).unwrap();
    let doc = document(1);
    let lease = gate.pin(doc).unwrap();
    gate.lifecycle(doc, Signal::Background).unwrap();
    assert_eq!(store.pin().unwrap().release(), lease.release());
    gate.signal(doc, &lease, Signal::Failed("initialization".into()), false)
        .unwrap();
    assert_eq!(store.pin().unwrap().release().version, 2);
    assert!(
        store
            .state()
            .unwrap()
            .quarantine
            .contains(&lease.release().digest)
    );
}

#[test]
fn initialize_first_with_splash_rejects_wrong_revision_and_tampering() {
    let fixture = fixture();
    let dir = fixture.path();
    let store = setup(dir, "auth");
    let gate = Recovery::new(store.clone()).unwrap();
    let doc = document(1);
    let lease = gate.pin(doc).unwrap();
    gate.signal(doc, &lease, Signal::Initialized, false)
        .unwrap();
    gate.signal(doc, &lease, Signal::Mounted(2), false).unwrap();
    gate.signal(doc, &lease, presented(2), false).unwrap();
    assert_eq!(
        gate.signal(doc, &lease, presented(1), true),
        Err(PortError::Stale)
    );
    assert_eq!(
        gate.signal(
            doc,
            &lease,
            Signal::Presented {
                revision: 2,
                monotonic_ns: 0
            },
            true
        ),
        Err(PortError::Stale)
    );
    assert_eq!(store.state().unwrap().stable.unwrap().version, 2);
    gate.signal(doc, &lease, presented(2), true).unwrap();
    assert_eq!(store.state().unwrap().stable.unwrap().version, 3);
    let journal = fs::read_dir(dir.join("auth"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path()
        .join("launch");
    let mut raw = fs::read(&journal).unwrap();
    raw[6] ^= 1;
    fs::write(journal, raw).unwrap();
    assert!(matches!(Recovery::new(store), Err(PortError::Denied)));
}

#[test]
fn missing_lease_and_bundled_fallback_do_not_demote_stable() {
    let fixture = fixture();
    let dir = fixture.path();
    let store = open(dir, "bundle");
    let gate = Recovery::new(store.clone()).unwrap();
    assert!(matches!(gate.pin(document(1)), Err(PortError::NotFound)));
    store
        .install(
            fs::File::open(dir.join("1.dpk")).unwrap(),
            InstallMode::Bundled,
        )
        .unwrap();
    stage(dir, &store, 2).unwrap();
    let two = gate.pin(document(1)).unwrap();
    gate.signal(document(1), &two, Signal::Failed("init".into()), false)
        .unwrap();
    let one = gate.pin(document(2)).unwrap();
    assert_eq!(one.role(), Role::Bundled);
    gate.signal(document(2), &one, Signal::Failed("network".into()), false)
        .unwrap();
    assert_eq!(gate.pin(document(3)).unwrap().role(), Role::Bundled);
    assert_eq!(store.state().unwrap().quarantine.len(), 1);
}
