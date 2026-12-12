use domport_runtime::{
    extensions::Target,
    versions::{Config, Error, Expected, InstallMode, Release, Store},
};
use sha2::{Digest, Sha256};
use std::{fs, path::Path};
pub fn open(dir: &Path, scope: &str) -> Store {
    let read = |name: &str| fs::read(dir.join(name)).unwrap();
    Store::open(
        dir.join(scope),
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
            signing_key: read("signing.pub").try_into().unwrap(),
            approval_key: Some(read("approval.pub").try_into().unwrap()),
            local_key: [71; 32],
            bundle: Some(format!("{:x}", Sha256::digest(read("1.dpk")))),
            quota: 16 << 20,
        },
    )
    .unwrap()
}
pub fn stage(dir: &Path, store: &Store, n: u32) -> Result<Release, Error> {
    let bytes = fs::read(dir.join(format!("{n}.dpk"))).unwrap();
    let expected = Expected {
        digest: format!("{:x}", Sha256::digest(&bytes)),
        version: n,
        size: bytes.len() as u64,
    };
    store.install(
        bytes.as_slice(),
        InstallMode::Staged {
            expected,
            approval: None,
        },
    )
}
pub fn setup(dir: &Path, scope: &str) -> Store {
    let store = open(dir, scope);
    store
        .install(
            fs::File::open(dir.join("1.dpk")).unwrap(),
            InstallMode::Bundled,
        )
        .unwrap();
    stage(dir, &store, 2).unwrap();
    store.promote(&store.pin().unwrap()).unwrap();
    stage(dir, &store, 3).unwrap();
    store
}
