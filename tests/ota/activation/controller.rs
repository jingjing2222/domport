//! Isolated, account-scoped host for the real W12 command integration.
#[path = "../update/host.rs"]
mod host;

use domport_runtime::{
    contract::DocumentId,
    recovery::{Recovery, control::Controller},
    sources::StartupGate,
};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    os::unix::{fs::PermissionsExt, net::UnixListener},
    path::PathBuf,
    time::Duration,
};

fn main() {
    let dir = PathBuf::from(std::env::args_os().nth(1).unwrap());
    let store = host::initial(&dir);
    let gate = Recovery::new(store.clone()).unwrap();
    let lease = gate
        .pin(DocumentId {
            surface: 1,
            generation: 1,
        })
        .unwrap();
    let vm = host::start(&lease);
    host::edit(&vm);
    let updater = host::updater(&dir, &store);
    let mut controller = Controller::new(&gate, updater, "test-profile".into()).unwrap();
    let path = dir.join("controller");
    let socket = UnixListener::bind(&path).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    println!("ready");
    for stream in socket.incoming() {
        let mut stream = stream.unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut data = vec![];
        BufReader::new((&stream).take(4097))
            .read_until(b'\n', &mut data)
            .unwrap();
        let reply = controller
            .dispatch(&data)
            .unwrap_or_else(|_| b"{}".to_vec());
        stream.write_all(&reply).unwrap();
        if data == b"verify-and-end\n" {
            assert!(matches!(
                host::wait(controller.transfer().unwrap()),
                Ok(domport_runtime::updater::Outcome::Staged(_))
            ));
            host::verify_active(&vm, &lease);
            host::verify_next(&store, &lease);
            break;
        }
    }
}
