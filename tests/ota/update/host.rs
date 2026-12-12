use domport_core::dom::Document;
use domport_runtime::{
    contract::{DocumentId, Viewport},
    extensions::Target,
    updater::{Options, Outcome, Result, Update, Updater},
    versions::{Config, Expected, InstallMode, Lease, Role, Store},
    vm::Vm,
};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::Path,
    thread,
    time::{Duration, Instant},
};

pub fn store(dir: &Path) -> Store {
    let read = |name: &str| fs::read(dir.join(name)).unwrap();
    Store::open(
        dir.join("releases"),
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
            local_key: [0x29; 32],
            bundle: None,
            quota: 16 << 20,
        },
    )
    .unwrap()
}
pub fn options(dir: &Path) -> Options {
    let mut options = Options::new(
        fs::read_to_string(dir.join("endpoint")).unwrap(),
        dir.join("updates"),
    );
    options.loopback_ca = Some(fs::read(dir.join("root.pem")).unwrap());
    options.retry_delay = Duration::from_millis(20);
    options.request_timeout = Duration::from_secs(10);
    options
}
pub fn updater(dir: &Path, store: &Store) -> Updater {
    Updater::new(store.clone(), options(dir)).unwrap()
}
pub fn initial(dir: &Path) -> Store {
    let store = store(dir);
    let bytes = fs::read(dir.join("1.dpk")).unwrap();
    let expected = Expected {
        version: 1,
        digest: format!("{:x}", Sha256::digest(&bytes)),
        size: bytes.len() as u64,
    };
    store
        .install(
            bytes.as_slice(),
            InstallMode::Staged {
                expected,
                approval: None,
            },
        )
        .unwrap();
    store.promote(&store.pin().unwrap()).unwrap();
    assert_eq!(store.pin().unwrap().role(), Role::Stable);
    store
}
pub fn wait(job: &Update) -> Result<Outcome> {
    let start = Instant::now();
    loop {
        if let Some(result) = job.result() {
            return result;
        }
        assert!(
            start.elapsed() < Duration::from_secs(40),
            "worker deadline {:?}",
            job.progress()
        );
        thread::sleep(Duration::from_millis(5));
    }
}

pub fn start(lease: &Lease) -> Vm<Document> {
    let document = Document::new(
        DocumentId {
            surface: 1,
            generation: 1,
        },
        Viewport {
            width: 390.,
            height: 844.,
            scale: 3.,
        },
    )
    .unwrap();
    let vm = Vm::new(document).unwrap();
    vm.execute(std::str::from_utf8(&lease.read("page.js").unwrap()).unwrap())
        .unwrap();
    vm
}
pub fn edit(vm: &Vm<Document>) {
    vm.execute("editor.value='draft';editor.dispatchEvent(new Event('input',{bubbles:true}))")
        .unwrap();
}
pub fn verify_active(vm: &Vm<Document>, lease: &Lease) {
    vm.execute(std::str::from_utf8(&lease.read("lazy.js").unwrap()).unwrap())
        .unwrap();
    assert!(vm.eval::<bool>("revision===1 && starts===1 && lazyRevision===1 && editor===document.body.firstChild && editor.value==='draft' && edits===1").unwrap());
}

pub fn verify_next(store: &Store, lease: &Lease) {
    assert_eq!(lease.release().version, 1);
    assert_eq!(store.state().unwrap().stable.unwrap().version, 1);
    let next = store.pin().unwrap();
    assert_eq!(next.role(), Role::Staged);
    assert_eq!(next.release().version, 2);
    assert_ne!(next.identity().token, lease.identity().token);
    assert!(
        start(&next)
            .eval::<bool>("revision===2 && starts===1 && edits===0")
            .unwrap()
    );
}
