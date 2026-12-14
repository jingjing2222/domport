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
    let stage = |bytes: &[u8], version| InstallMode::Staged {
        expected: Expected {
            digest: digest(bytes),
            size: bytes.len() as u64,
            version,
        },
        approval: None,
    };
    assert_eq!(
        store.install(bad.as_slice(), stage(&bad, 2)),
        Err(Error::Integrity)
    );
    let next = read("2.dpk");
    assert_eq!(
        store.install(&next[..next.len() - 1], stage(&next, 2)),
        Err(Error::Incomplete)
    );
    store.install(next.as_slice(), stage(&next, 2)).unwrap();
    let candidate = store.pin().unwrap();
    assert_eq!(candidate.role(), Role::Staged);
    store.promote(&candidate).unwrap();
    assert_eq!(store.pin().unwrap().release().version, 2);
    let os = std::env::consts::OS;
    // Keep a cloned document and a second independent pin on the same
    // package while it falls out of the stable and previous slots.
    let nested = candidate.clone();
    let independent = store.pin().unwrap();
    for version in [3, 4] {
        let bytes = read(&format!("{version}.dpk"));
        store
            .install(bytes.as_slice(), stage(&bytes, version))
            .unwrap();
        store.promote(&store.pin().unwrap()).unwrap();
        let active = store.pin().unwrap();
        let vm = Vm::new(DocumentDouble::default()).unwrap();
        vm.execute(std::str::from_utf8(&active.read("version.js").unwrap()).unwrap())
            .unwrap();
        assert_eq!(vm.eval::<u32>("revision").unwrap(), version);
        assert_eq!(candidate.reads(), (0, 0));
        println!("{os} active version {version} {}", active.release().digest);
    }
    assert_eq!(store.collect_unused().unwrap(), 0);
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
    assert_eq!(store.collect_unused().unwrap(), 0);
    drop(independent);
    assert_eq!(store.collect_unused().unwrap(), 0);
    assert_eq!(
        nested.read("lazy.js").unwrap(),
        b"globalThis.lazyRevision=2;"
    );
    drop(nested);
    assert_eq!(store.collect_unused().unwrap(), 1);
    assert_eq!(store.collect_unused().unwrap(), 0);
    assert_eq!(store.pin().unwrap().release().version, 4);
    println!("{os} reclaimed version 2 after the final lease");
}
