mod cases;

use std::{
    io::{BufRead, BufReader},
    process::{Command, Stdio},
};

#[test]
fn controlled_data_and_transport() {
    let mut server = Command::new("node")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../tests/data/fixture.mjs"
        ))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(server.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let result = std::panic::catch_unwind(|| cases::run(line.trim()));
    drop(server.stdin.take());
    assert!(server.wait().unwrap().success());
    match result {
        Ok(v) => v.unwrap(),
        Err(e) => std::panic::resume_unwind(e),
    }
}

#[test]
fn saved_profile_reopens_with_same_scope() {
    use domport_runtime::{
        contract::DocumentId,
        network::Profile,
        policy::DocumentPolicy,
        storage::{Area, Database},
    };
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("profile.sqlite");
    let base = "https://origin.test/content";
    let connect = |generation, account: &str| {
        let db = Database::open(&path).unwrap();
        let policy = DocumentPolicy::web(
            DocumentId {
                surface: 1,
                generation,
            },
            base,
            account,
        )
        .unwrap();
        Profile::new(db, "visit")
            .unwrap()
            .connect(policy, base, vec![])
            .unwrap()
    };
    {
        let doc = connect(1, "A");
        doc.set_cookie("persistent=1; Max-Age=3600; Secure")
            .unwrap();
        doc.storage()
            .unwrap()
            .write(Area::Local, "key", Some(b"A".to_vec()))
            .unwrap();
    }
    let doc = connect(2, "B");
    assert_eq!(doc.cookie().unwrap(), "");
    assert_eq!(
        doc.storage().unwrap().read(Area::Local, "key").unwrap(),
        None
    );
    let doc = connect(3, "A");
    assert_eq!(doc.cookie().unwrap(), "persistent=1");
    assert_eq!(
        doc.storage().unwrap().read(Area::Local, "key").unwrap(),
        Some(b"A".to_vec())
    );
}

#[test]
fn indexeddb_terminal_exceptions_cannot_starve_the_request_queue() {
    use domport_core::dom::Document;
    use domport_runtime::{
        contract::{DocumentId, Viewport},
        network::Profile,
        policy::DocumentPolicy,
        storage::Database,
        vm::Vm,
    };
    use std::rc::Rc;

    let id = DocumentId {
        surface: 1,
        generation: 1,
    };
    let origin = "https://origin.test/";
    let policy = DocumentPolicy::web(id, origin, "local").unwrap();
    let profile = Profile::new(Database::memory().unwrap(), "callbacks").unwrap();
    let client = Rc::new(profile.connect(policy, origin, vec![]).unwrap());
    let viewport = Viewport {
        width: 360.,
        height: 720.,
        scale: 2.,
    };
    let vm = Rc::new(Vm::new(Document::new(id, viewport).unwrap()).unwrap());
    client.install(&vm).unwrap();
    vm.eval::<()>(include_str!("indexed-errors.js")).unwrap();
    for turn in 1..=100 {
        vm.run_tasks(turn * 10_000_000).unwrap();
        if vm.eval::<bool>("idbTrace.includes('done')").unwrap() {
            break;
        }
    }
    assert_eq!(
        vm.eval::<String>("idbTrace.join(',')").unwrap(),
        "upgrade,complete,abort,request,AbortError,observer,AbortError,kept,VersionError,reopen,delete,done"
    );
    let diagnostics = vm.take_diagnostics();
    for label in [
        "upgrade",
        "complete",
        "abort",
        "request",
        "observer",
        "VersionError",
        "reopen",
        "delete",
    ] {
        let message = format!("handler {label}");
        assert_eq!(
            diagnostics.iter().filter(|d| d.contains(&message)).count(),
            1,
            "{diagnostics:?}"
        );
    }
}
