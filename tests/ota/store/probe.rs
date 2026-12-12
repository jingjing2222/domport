//! Exercises the host-signed byte stream on the device filesystem.
use domport_runtime::{
    contract::doubles::DocumentDouble,
    extensions::Target,
    versions::{Config, Error, Expected, InstallMode, Role, Store},
    vm::Vm,
};
use sha2::{Digest, Sha256};
use std::{fs, path::PathBuf};
fn digest(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}
fn main() {
    let dir = PathBuf::from(
        std::env::args_os()
            .nth(1)
            .expect("signed release directory"),
    );
    let read = |name: &str| fs::read(dir.join(name)).unwrap();
    let first = read("1.dpk");
    let store = Store::open(
        dir.join("store"),
        Config {
            app: "catalog".into(),
            channel: "stable".into(),
            origin: "https://catalog.test".into(),
            mount: "/app/".into(),
            engine: "0.1.0".into(),
            abi: 1,
            target: if cfg!(target_os = "android") {
                Target::Android
            } else {
                Target::Ios
            },
            registrations: vec![],
            local_key: [48; 32],
            signing_key: read("signing.pub").try_into().unwrap(),
            approval_key: Some(read("approval.pub").try_into().unwrap()),
            bundle: Some(digest(&first)),
            quota: 8 << 20,
        },
    )
    .unwrap();
    store
        .install(first.as_slice(), InstallMode::Bundled)
        .unwrap();
    let original = store.pin().unwrap();
    assert_eq!(original.role(), Role::Bundled);
    assert_eq!(original.reads(), (0, 0));
    let bad = read("falsified.dpk");
    let stage = |bytes: &[u8]| InstallMode::Staged {
        expected: Expected {
            digest: digest(bytes),
            size: bytes.len() as u64,
            version: 2,
        },
        approval: None,
    };
    assert_eq!(
        store.install(bad.as_slice(), stage(&bad)),
        Err(Error::Integrity)
    );
    let next = read("2.dpk");
    assert_eq!(
        store.install(&next[..next.len() - 1], stage(&next)),
        Err(Error::Incomplete)
    );
    store.install(next.as_slice(), stage(&next)).unwrap();
    let candidate = store.pin().unwrap();
    assert_eq!(candidate.role(), Role::Staged);
    store.promote(&candidate).unwrap();
    assert_eq!(store.pin().unwrap().release().version, 2);
    let os = std::env::consts::OS;
    for (lease, version) in [(original, 1), (candidate, 2)] {
        let vm = Vm::new(DocumentDouble::default()).unwrap();
        for name in ["version.js", "lazy.js"] {
            vm.execute(std::str::from_utf8(&lease.read(name).unwrap()).unwrap())
                .unwrap();
        }
        assert_eq!(vm.eval::<u32>("revision").unwrap(), version);
        assert_eq!(vm.eval::<u32>("lazyRevision").unwrap(), version);
        let (calls, n) = lease.reads();
        assert_eq!(calls, 2);
        assert!(n < 1024);
        println!(
            "{os} version {version} {} {} {n}",
            lease.release().digest,
            lease.index_bytes()
        );
    }
}
