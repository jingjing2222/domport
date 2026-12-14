use domport_core::dom::Document;
use domport_runtime::{
    contract::{DocumentId, LaunchSignal as Signal, PortError, Viewport},
    recovery::{Action, LaunchTicket, Recovery},
    sources::StartupGate,
    versions::{Error, Lease, Role},
    vm::Vm,
};
#[path = "store.rs"]
mod store;
use std::{fs, path::Path};
pub use store::{open, setup, stage};

pub fn document(n: u64) -> DocumentId {
    DocumentId {
        surface: n,
        generation: 1,
    }
}
pub fn presented(revision: u64) -> Signal {
    Signal::Presented {
        revision,
        monotonic_ns: 4000 + revision,
    }
}
fn execute(lease: &Lease) {
    let document = Document::new(
        document(1),
        Viewport {
            width: 390.,
            height: 844.,
            scale: 3.,
        },
    )
    .unwrap();
    let vm = Vm::new(document).unwrap();
    vm.execute(std::str::from_utf8(&lease.read("version.js").unwrap()).unwrap())
        .unwrap();
    vm.execute("globalThis.taps=0;document.body.addEventListener('click',()=>taps++);document.body.dispatchEvent(new Event('click'))").unwrap();
    vm.execute(std::str::from_utf8(&lease.read("lazy.js").unwrap()).unwrap())
        .unwrap();
    assert!(
        vm.eval::<bool>("executions===1&&taps===1&&revision===lazyRevision")
            .unwrap()
    );
    assert_eq!(vm.eval::<u32>("revision").unwrap(), lease.release().version);
}

pub fn normal(dir: &Path) {
    let store = setup(dir, "ordinary");
    for (surface, signal) in [(1, Signal::Closed), (2, Signal::Background)] {
        let gate = Recovery::new(store.clone()).unwrap();
        let doc = document(surface);
        let lease = gate.pin(doc).unwrap();
        assert_eq!(lease.release().version, 3);
        let ticket = gate.ticket(doc).unwrap();
        gate.signal(doc, &lease, Signal::Mounted(1), false).unwrap();
        gate.signal(doc, &lease, Signal::Initialized, false)
            .unwrap();
        gate.signal(doc, &lease, presented(1), false).unwrap();
        assert_eq!(store.state().unwrap().stable.unwrap().version, 2);
        gate.lifecycle(doc, signal).unwrap();
        assert_eq!(gate.confirm_crash(&ticket), Err(PortError::Stale));
        assert!(store.state().unwrap().quarantine.is_empty());
    }
    let gate = Recovery::new(open(dir, "ordinary")).unwrap();
    let doc = document(3);
    let three = gate.pin(doc).unwrap();
    gate.signal(doc, &three, Signal::Failed("init".into()), false)
        .unwrap();
    assert!(
        store
            .state()
            .unwrap()
            .quarantine
            .contains(&three.release().digest)
    );
    assert_eq!(stage(dir, &store, 3), Err(Error::Quarantined));
    let previous = gate.pin(document(4)).unwrap();
    assert_eq!(previous.release().version, 2);
    execute(&previous);
    stage(dir, &store, 4).unwrap();
    let first = document(5);
    let second = document(6);
    let four = gate.pin(first).unwrap();
    let concurrent = gate.pin(second).unwrap();
    assert_eq!(four.role(), Role::Staged);
    assert_eq!(
        gate.signal(first, &concurrent, Signal::Initialized, false),
        Err(PortError::Stale)
    );
    assert_eq!(
        gate.signal(first, &four, presented(1), true),
        Err(PortError::Stale)
    );
    gate.signal(first, &four, Signal::Mounted(3), false)
        .unwrap();
    gate.signal(first, &four, presented(3), true).unwrap();
    assert_eq!(store.state().unwrap().stable.unwrap().version, 2);
    gate.signal(first, &four, Signal::Initialized, false)
        .unwrap();
    gate.signal(first, &four, Signal::Initialized, false)
        .unwrap();
    gate.signal(second, &concurrent, Signal::Failed("late".into()), false)
        .unwrap();
    assert_eq!(store.state().unwrap().stable.unwrap().version, 4);
    assert!(
        !store
            .state()
            .unwrap()
            .quarantine
            .contains(&four.release().digest)
    );
    execute(&previous);
    execute(&four);
    let history = gate.history().unwrap();
    assert_eq!(
        history
            .iter()
            .filter(|v| v.action == Action::Promoted)
            .count(),
        1
    );
    assert_eq!(
        history
            .iter()
            .filter(|v| v.action == Action::Superseded)
            .count(),
        1
    );
    println!("ordinary {}", serde_json::to_string(&history).unwrap());
}

pub fn crash(dir: &Path) -> ! {
    let store = setup(dir, "crash");
    let gate = Recovery::new(store).unwrap();
    let marker = dir.join("crash-ticket");
    gate.observe(move |_, ticket| {
        fs::write(&marker, ticket.unwrap().as_str()).map_err(|_| PortError::Io)
    })
    .unwrap();
    let lease = gate.pin(document(10)).unwrap();
    assert_eq!(lease.release().version, 3);
    execute(&lease);
    println!("candidate 3 before initialization");
    std::process::abort()
}
pub fn interrupt_recovery(dir: &Path) -> ! {
    let store = open(dir, "crash");
    let gate = Recovery::new(store.clone()).unwrap();
    let ticket =
        LaunchTicket::parse(&fs::read_to_string(dir.join("crash-ticket")).unwrap()).unwrap();
    gate.confirm_crash(&ticket).unwrap();
    // Process death between authenticated decision and catalog update.
    assert_eq!(store.state().unwrap().staged.unwrap().version, 3);
    println!("confirmed 3 before quarantine");
    // SAFETY: only this short-lived isolated test process receives the signal.
    unsafe {
        libc::raise(libc::SIGKILL);
    }
    panic!("termination failed")
}
pub fn restore(dir: &Path) {
    let store = open(dir, "crash");
    let gate = Recovery::new(store.clone()).unwrap();
    for n in 12..15 {
        let lease = gate.pin(document(n)).unwrap();
        assert_eq!(lease.role(), Role::Stable);
        assert_eq!(lease.release().version, 2);
        execute(&lease);
        gate.lifecycle(document(n), Signal::Closed).unwrap();
    }
    assert_eq!(stage(dir, &store, 3), Err(Error::Quarantined));
    let history = gate.history().unwrap();
    for action in [Action::CrashConfirmed, Action::Quarantined] {
        assert_eq!(history.iter().filter(|v| v.action == action).count(), 1);
    }
    println!("restart {}", serde_json::to_string(&history).unwrap());
}
