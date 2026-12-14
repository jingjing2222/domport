use domport_runtime::{
    contract::doubles::DocumentDouble,
    extensions::{Access, MethodKey, Registration, Target},
    versions::{Config, Error, Expected, InstallEvent, InstallMode, Lease, Role, Store},
    vm::Vm,
};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::OnceLock,
};
use tempfile::tempdir;

fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn generate(path: &Path) {
    let generator =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/ota/store/generate.mjs");
    let result = Command::new("node")
        .arg(generator)
        .arg(path)
        .status()
        .unwrap();
    assert!(result.success());
}
fn fixture(name: &str) -> &'static [u8] {
    static FILES: OnceLock<HashMap<String, Vec<u8>>> = OnceLock::new();
    &FILES.get_or_init(|| {
        let dir = tempdir().unwrap();
        generate(dir.path());
        fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| {
                let entry = entry.unwrap();
                (
                    entry.file_name().into_string().unwrap(),
                    fs::read(entry.path()).unwrap(),
                )
            })
            .collect()
    })[name]
}
fn config() -> Config {
    Config {
        app: "catalog".into(),
        channel: "stable".into(),
        origin: "https://catalog.test".into(),
        mount: "/app/".into(),
        engine: "0.1.0".into(),
        abi: 1,
        target: Target::Ios,
        registrations: vec![],
        local_key: [49; 32],
        signing_key: fixture("signing.pub").try_into().unwrap(),
        approval_key: Some(fixture("approval.pub").try_into().unwrap()),
        bundle: Some(hash(fixture("1.dpk"))),
        quota: 16 << 20,
    }
}
fn stage(bytes: &[u8], version: u32, proof: Option<&[u8]>) -> InstallMode {
    InstallMode::Staged {
        expected: Expected {
            digest: hash(bytes),
            version,
            size: bytes.len() as u64,
        },
        approval: proof.map(|p| p.to_vec()),
    }
}
fn installed(path: &Path) -> Store {
    let store = Store::open(path, config()).unwrap();
    store
        .install(fixture("1.dpk"), InstallMode::Bundled)
        .unwrap();
    store
}
fn update(store: &Store, n: u32) -> Lease {
    let bytes = fixture(&format!("{n}.dpk"));
    store.install(bytes, stage(bytes, n, None)).unwrap();
    store.pin().unwrap()
}
fn slot(parent: &Path) -> PathBuf {
    fs::read_dir(parent)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path()
}
fn check_execution(v: &Lease, n: i32) {
    let vm = Vm::new(DocumentDouble::default()).unwrap();
    for name in ["version.js", "lazy.js"] {
        vm.execute(std::str::from_utf8(&v.read(name).unwrap()).unwrap())
            .unwrap()
    }
    assert_eq!(vm.eval::<i32>("revision").unwrap(), n);
    assert_eq!(vm.eval::<i32>("lazyRevision").unwrap(), n);
    assert_eq!(vm.eval::<i32>("executions").unwrap(), 1);
}
#[test]
fn signed_node_output_is_portable_and_launch_only_reads_the_index() {
    for target in [Target::Ios, Target::Android] {
        let path = tempdir().unwrap();
        let mut c = config();
        c.target = target;
        let store = Store::open(path.path(), c.clone()).unwrap();
        let bundled = store
            .install(fixture("1.dpk"), InstallMode::Bundled)
            .unwrap();
        let same = Store::open(path.path(), c).unwrap();
        let lease = same.pin().unwrap();
        assert_eq!(lease.role(), Role::Bundled);
        assert_eq!(lease.release(), &bundled);
        assert!(lease.index_bytes() < bundled.size / 10);
        assert_eq!(lease.reads(), (0, 0));
        assert_eq!(
            lease.manifest().asset("tile.svg").unwrap().queries,
            ["", "?v=1"]
        );
        assert_eq!(
            lease.read("경로/한글.txt").unwrap(),
            "안녕하세요".as_bytes()
        );
        assert_eq!(lease.reads(), (1, 15));
        assert_eq!(lease.read("../version.js"), Err(Error::Missing));
        check_execution(&lease, 1);
        assert!(lease.reads().1 < 1024);
        assert_ne!(lease.identity().token, same.pin().unwrap().identity().token);
    }
}

#[test]
fn invalid_signed_metadata_partial_content_low_space_and_cancellation_preserve_old_state() {
    let path = tempdir().unwrap();
    let store = installed(path.path());
    let v2 = fixture("2.dpk");
    for name in [
        "traverse",
        "query",
        "unknown",
        "duplicate",
        "mime",
        "cookie",
        "origin",
        "channel",
        "path",
        "falsified",
    ] {
        let bytes = fixture(&format!("{name}.dpk"));
        assert!(
            store.install(bytes, stage(bytes, 2, None)).is_err(),
            "{name}"
        );
    }
    for n in [0, 3, 8, 63, 4096, v2.len() - 1] {
        assert!(store.install(&v2[..n], stage(v2, 2, None)).is_err());
    }
    for at in [0, 6, 10, 200, v2.len() - 1] {
        let mut corrupt = v2.to_vec();
        corrupt[at] ^= 1;
        assert!(
            store
                .install(&corrupt[..], stage(&corrupt, 2, None))
                .is_err()
        );
    }
    assert!(store.install(v2, InstallMode::Bundled).is_err());
    let mut small = config();
    small.quota = fixture("1.dpk").len() as u64 + v2.len() as u64 - 1;
    let low = Store::open(path.path(), small).unwrap();
    assert_eq!(low.install(v2, stage(v2, 2, None)), Err(Error::Quota));
    assert_eq!(
        store.install_observed(v2, stage(v2, 2, None), |e| {
            if e == InstallEvent::Chunk {
                Err(Error::Cancelled)
            } else {
                Ok(())
            }
        }),
        Err(Error::Cancelled)
    );
    assert_eq!(store.state().unwrap().highest, 1);
    assert!(!slot(path.path()).join("package.part").exists());
    check_execution(&store.pin().unwrap(), 1);
}

#[test]
fn install_overlaps_unblocked_reads_old_document_leases_and_lazy_imports() {
    let root = tempdir().unwrap();
    let store = installed(root.path());
    let lease = update(&store, 2);
    store.promote(&lease).unwrap();
    let pinned = store.pin().unwrap();
    drop(lease);
    let nested = pinned.clone();
    let other = Store::open(root.path(), config()).unwrap();
    let (arrived, waiting) = std::sync::mpsc::channel();
    let (resume, hold) = std::sync::mpsc::channel();
    let uploader = std::thread::spawn(move || {
        let next = fixture("3.dpk");
        let mut seen = false;
        other
            .install_observed(next, stage(next, 3, None), |event| {
                if event == InstallEvent::Chunk && !seen {
                    seen = true;
                    arrived.send(()).unwrap();
                    hold.recv_timeout(std::time::Duration::from_secs(10))
                        .unwrap();
                }
                Ok(())
            })
            .unwrap();
    });
    waiting
        .recv_timeout(std::time::Duration::from_secs(10))
        .unwrap();
    let current = Store::open(root.path(), config()).unwrap();
    assert_eq!(current.pin().unwrap().release().version, 2);
    assert_eq!(current.collect_unused(), Err(Error::Busy));
    check_execution(&pinned, 2);
    resume.send(()).unwrap();
    uploader.join().unwrap();
    let three = store.pin().unwrap();
    assert_eq!(three.role(), Role::Staged);
    check_execution(&three, 3);
    assert_eq!(
        store.pin_first(&[Role::Stable]).unwrap().release().version,
        2
    );
    store.promote(&three).unwrap();
    assert_eq!(store.promote(&three), Err(Error::Stale));
    let next = update(&store, 4);
    store.promote(&next).unwrap();
    let old = slot(root.path()).join(format!("{}.dpk", pinned.release().digest));
    drop(pinned);
    store.collect_unused().unwrap();
    assert!(old.exists());
    check_execution(&nested, 2);
    assert_ne!(
        nested.identity().release,
        store.pin().unwrap().identity().release
    );
    drop(nested);
    assert_eq!(store.collect_unused().unwrap(), 1);
    assert!(!old.exists());
    check_execution(&store.pin().unwrap(), 4);
}

#[test]
fn tampered_data_never_reaches_the_vm_and_header_or_catalog_tampering_fails_closed() {
    let root = tempdir().unwrap();
    let store = installed(root.path());
    let lease = update(&store, 2);
    let dir = slot(root.path());
    let file = dir.join(format!("{}.dpk", lease.release().digest));
    let mut bytes = fs::read(&file).unwrap();
    let script = lease.read("version.js").unwrap();
    let offset = bytes
        .windows(script.len())
        .position(|chunk| chunk == script)
        .unwrap();
    bytes[offset] ^= 32;
    fs::write(&file, &bytes).unwrap();
    let vm = Vm::new(DocumentDouble::default()).unwrap();
    if let Ok(script) = lease.read("version.js") {
        vm.execute(std::str::from_utf8(&script).unwrap()).unwrap();
    }
    assert!(
        vm.eval::<bool>("typeof executions === 'undefined'")
            .unwrap()
    );
    assert_eq!(lease.read("version.js"), Err(Error::Integrity));
    bytes[22] ^= 1;
    fs::write(&file, &bytes).unwrap();
    assert_eq!(
        store.pin_first(&[Role::Staged]).unwrap_err(),
        Error::Signature
    );
    assert_eq!(store.pin().unwrap().release().version, 1);
    let path = dir.join("catalog");
    let mut raw = fs::read(&path).unwrap();
    raw[0] ^= 1;
    fs::write(&path, raw).unwrap();
    assert_eq!(store.pin().unwrap_err(), Error::Integrity);
    fs::remove_file(path).unwrap();
    assert!(matches!(
        Store::open(root.path(), config()),
        Err(Error::Integrity)
    ));
}

#[test]
fn rollback_approval_binds_versions_and_high_water_survives_a_restart() {
    let path = tempdir().unwrap();
    let store = installed(path.path());
    let lease = update(&store, 3);
    store.promote(&lease).unwrap();
    let old = fixture("2.dpk");
    assert_eq!(
        store.install(old, stage(old, 2, None)),
        Err(Error::Downgrade)
    );
    assert_eq!(
        store.install(old, stage(old, 2, Some(fixture("expired.dpr")))),
        Err(Error::Downgrade)
    );
    let approval = fixture("rollback.dpr");
    let mut forged = approval.to_vec();
    forged[15] ^= 1;
    assert_eq!(
        store.install(old, stage(old, 2, Some(&forged))),
        Err(Error::Signature)
    );
    assert_eq!(
        store.install(fixture("1.dpk"), stage(fixture("1.dpk"), 1, Some(approval))),
        Err(Error::Downgrade)
    );
    store.install(old, stage(old, 2, Some(approval))).unwrap();
    let old = store.pin().unwrap();
    check_execution(&old, 2);
    store.promote(&old).unwrap();
    drop(store);
    let store = Store::open(path.path(), config()).unwrap();
    assert_eq!(store.state().unwrap().highest, 3);
    assert_eq!(store.pin().unwrap().release().version, 2);
    let alternate = fixture("equivocation.dpk");
    assert_eq!(
        store.install(alternate, stage(alternate, 2, None)),
        Err(Error::Downgrade)
    );
    let next = update(&store, 4);
    store.quarantine(next.release()).unwrap();
    assert_eq!(store.state().unwrap().highest, 4);
    let current = Store::open(path.path(), config()).unwrap();
    assert_eq!(current.pin().unwrap().release().version, 2);
    assert_eq!(
        current.install(fixture("4.dpk"), stage(fixture("4.dpk"), 4, None)),
        Err(Error::Quarantined)
    );
    assert_eq!(
        current.install(fixture("3.dpk"), stage(fixture("3.dpk"), 3, None)),
        Err(Error::Downgrade)
    );
    let schema = fixture("schema.dpk");
    assert_eq!(
        current.install(schema, stage(schema, 7, None)),
        Err(Error::Schema)
    );
    check_execution(&lease, 3);
}

#[test]
fn app_upgrades_recheck_capabilities_and_never_share_storage_between_channels() {
    let path = tempdir().unwrap();
    let store = installed(path.path());
    let before = store.pin().unwrap();
    let required = fixture("required.dpk");
    assert_eq!(
        store.install(required, stage(required, 8, None)),
        Err(Error::Incompatible)
    );
    let mut c = config();
    c.registrations.push(Registration {
        key: MethodKey::HapticsSelectionChanged,
        major: 1,
        minor: 0,
        access: Access::PermissionDenied,
    });
    let new = Store::open(path.path(), c).unwrap();
    new.install(required, stage(required, 8, None)).unwrap();
    let with_method = new.pin().unwrap();
    assert_eq!(with_method.release().version, 8);
    // On an app upgrade which removed a required method, use the compatible
    // fallback. Merely having an optional declaration is harmless.
    let older = Store::open(path.path(), config()).unwrap();
    assert_eq!(older.pin().unwrap().release().version, 1);
    assert_eq!(older.promote(&with_method), Err(Error::Incompatible));
    let optional = fixture("optional.dpk");
    older.install(optional, stage(optional, 9, None)).unwrap();
    let ready = older.pin().unwrap();
    older.promote(&ready).unwrap();
    let mut upgrade = config();
    upgrade.abi = 2;
    let bytes = fixture("upgrade.dpk");
    upgrade.bundle = Some(hash(bytes));
    let next = Store::open(path.path(), upgrade).unwrap();
    assert!(next.pin().is_err());
    next.install(bytes, InstallMode::Bundled).unwrap();
    assert_eq!(next.pin().unwrap().release().version, 10);
    check_execution(&before, 1);
    check_execution(&with_method, 8);
    check_execution(&ready, 9);
    let mut other = config();
    other.channel = "other".into();
    let scoped = Store::open(path.path(), other).unwrap();
    assert_eq!(scoped.pin().unwrap_err(), Error::Missing);
    assert_eq!(
        scoped.install(fixture("1.dpk"), InstallMode::Bundled),
        Err(Error::Policy)
    );
}

fn kill_child(dir: &Path, step: &str) {
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "installer_survives_process_death", "--nocapture"])
        .env("DP_TEST_KILL_AT", step)
        .env("DP_TEST_STORE", dir)
        .stdout(Stdio::piped())
        .stdin(Stdio::null())
        .spawn()
        .unwrap();
    let mut output = child.stdout.take().unwrap();
    let (sent, receive) = std::sync::mpsc::channel();
    let reader = std::thread::spawn(move || {
        let mut buffer = [0; 512];
        let mut all = Vec::new();
        loop {
            let n = output.read(&mut buffer).unwrap();
            if n == 0 {
                break;
            }
            all.extend_from_slice(&buffer[..n]);
            if all.windows(11).any(|s| s == b"ready-kill!") {
                sent.send(()).unwrap();
                break;
            }
        }
    });
    let reached = receive.recv_timeout(std::time::Duration::from_secs(30));
    let _ = child.kill();
    let result = child.wait().unwrap();
    reader.join().unwrap();
    assert!(reached.is_ok(), "did not reach {step}");
    assert!(!result.success());
    assert_eq!(
        std::os::unix::process::ExitStatusExt::signal(&result),
        Some(libc::SIGKILL)
    );
}

#[test]
fn installer_survives_process_death() {
    // The subprocess stops at the exact production state transition. SIGKILL
    // prevents cleanup handlers and Drop from simulating a clean shutdown.
    if let Some(stop) = std::env::var_os("DP_TEST_KILL_AT") {
        let dir = PathBuf::from(std::env::var_os("DP_TEST_STORE").unwrap());
        let c: [u8; 32] = fs::read(dir.join("key")).unwrap().try_into().unwrap();
        let ca = fs::read(dir.join("approval")).unwrap().try_into().unwrap();
        let bundled = fs::read_to_string(dir.join("bundle")).unwrap();
        let config = Config {
            app: "catalog".into(),
            channel: "stable".into(),
            origin: "https://catalog.test".into(),
            mount: "/app/".into(),
            engine: "0.1.0".into(),
            abi: 1,
            target: Target::Ios,
            registrations: vec![],
            local_key: [49; 32],
            signing_key: c,
            approval_key: Some(ca),
            bundle: Some(bundled),
            quota: 16 << 20,
        };
        let store = Store::open(dir.join("versions"), config).unwrap();
        let payload = fs::read(dir.join("staged")).unwrap();
        store
            .install_observed(payload.as_slice(), stage(&payload, 2, None), |event| {
                if format!("{event:?}") == stop.to_string_lossy() {
                    print!("ready-kill!");
                    std::io::stdout().flush().unwrap();
                    loop {
                        std::thread::park();
                    }
                }
                Ok(())
            })
            .unwrap();
        panic!("lost barrier")
    }
    for step in [
        "Opened",
        "IndexVerified",
        "Chunk",
        "PayloadVerified",
        "PayloadSynced",
        "Published",
        "CatalogWritten",
        "CatalogSynced",
        "Committed",
    ] {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let path = root.join("versions");
        let store = installed(&path);
        fs::write(root.join("key"), fixture("signing.pub")).unwrap();
        fs::write(root.join("approval"), fixture("approval.pub")).unwrap();
        fs::write(root.join("bundle"), hash(fixture("1.dpk"))).unwrap();
        fs::write(root.join("staged"), fixture("2.dpk")).unwrap();
        let running = store.pin().unwrap();
        kill_child(root, step);
        let fresh = Store::open(&path, config()).unwrap();
        let slot = slot(&path);
        assert!(!slot.join("package.part").exists() && !slot.join("catalog.new").exists());
        let expected = if step == "Committed" { 2 } else { 1 };
        check_execution(&fresh.pin().unwrap(), expected);
        check_execution(&running, 1);
        assert_eq!(
            fs::read_dir(&slot)
                .unwrap()
                .filter_map(|f| f.ok())
                .filter(|f| f.path().extension().is_some_and(|ext| ext == "dpk"))
                .count(),
            expected as usize
        );
        println!("SIGKILL {step}: recovered release {expected}");
    }
}

#[test]
fn running_documents_outlive_catalog_slots_and_still_constrain_schema_changes() {
    let parent = tempdir().unwrap();
    let mut c = config();
    c.bundle = None;
    let store = Store::open(parent.path(), c).unwrap();
    let old = update(&store, 1);
    // Reinstall while still pinned. Replacing the inode here would break
    // both retention and schema checks after the slot is superseded.
    let one = fixture("1.dpk");
    store.install(one, stage(one, 1, None)).unwrap();
    store.promote(&old).unwrap();
    for n in [11, 12] {
        let next = update(&store, n);
        store.promote(&next).unwrap();
    }
    store.collect_unused().unwrap();
    assert!(
        slot(parent.path())
            .join(format!("{}.dpk", old.release().digest))
            .exists()
    );
    let bytes = fixture("13.dpk");
    assert_eq!(
        store.install(bytes, stage(bytes, 13, None)),
        Err(Error::Schema)
    );
    check_execution(&old, 1);
    drop(old);
    let latest = update(&store, 13);
    check_execution(&latest, 13);
}

#[test]
fn approved_downgrade_is_invalidated_if_source_or_authority_changes_before_commit() {
    for change_key in [false, true] {
        let parent = tempdir().unwrap();
        let store = installed(parent.path());
        let active = update(&store, 3);
        store.promote(&active).unwrap();
        let bytes = fixture("2.dpk");
        store
            .install(bytes, stage(bytes, 2, Some(fixture("rollback.dpr"))))
            .unwrap();
        let candidate = store.pin().unwrap();
        assert_eq!(candidate.release().version, 2);
        let mut c = config();
        if change_key {
            c.approval_key = None;
        } else {
            store.quarantine(active.release()).unwrap();
        }
        let next = Store::open(parent.path(), c).unwrap();
        assert!(next.state().unwrap().staged.is_none());
        assert!(next.promote(&candidate).is_err());
        assert_eq!(
            next.pin().unwrap().release().version,
            if change_key { 3 } else { 1 }
        );
    }
}
#[test]
fn installing_a_newer_bundled_default_invalidates_an_older_candidate() {
    let parent = tempdir().unwrap();
    let store = installed(parent.path());
    let candidate = update(&store, 2);
    let bytes = fixture("5.dpk");
    let mut c = config();
    c.bundle = Some(hash(bytes));
    let next = Store::open(parent.path(), c).unwrap();
    next.install(bytes, InstallMode::Bundled).unwrap();
    assert!(next.promote(&candidate).is_err());
    assert!(next.state().unwrap().staged.is_none());
    check_execution(&candidate, 2);
    check_execution(&next.pin().unwrap(), 5);
}

#[test]
fn admission_and_caches_use_the_immutable_release_held_by_each_document() {
    use domport_runtime::{
        contract::{DocumentId, PortError},
        policy::ApplicationPolicy,
    };
    let path = tempdir().unwrap();
    let store = installed(path.path());
    let policy =
        ApplicationPolicy::new("catalog", "stable", "https://catalog.test", "reader").unwrap();
    let first = store.pin().unwrap();
    let p = policy
        .admit(
            DocumentId {
                surface: 7,
                generation: 1,
            },
            &first.identity(),
            "reader",
        )
        .unwrap();
    let next = update(&store, 2);
    let newer = policy
        .admit(
            DocumentId {
                surface: 7,
                generation: 2,
            },
            &next.identity(),
            "reader",
        )
        .unwrap();
    assert_eq!(p.storage().unwrap(), newer.storage().unwrap());
    assert_ne!(p.cache().unwrap(), newer.cache().unwrap());
    assert_eq!(p.check_lease(&next.identity()), Err(PortError::Denied));
    newer.check_lease(&next.identity()).unwrap();
    p.close();
    assert_eq!(p.check_lease(&first.identity()), Err(PortError::Stale));
    newer.require_live().unwrap();
}

#[test]
fn a_pinned_lazy_import_keeps_its_original_inode_after_a_path_replacement() {
    let temp = tempdir().unwrap();
    let store = installed(temp.path());
    let lease = update(&store, 2);
    let file = slot(temp.path()).join(format!("{}.dpk", lease.release().digest));
    let retired = file.with_extension("retired");
    let vm = Vm::new(DocumentDouble::default()).unwrap();
    vm.execute(std::str::from_utf8(&lease.read("version.js").unwrap()).unwrap())
        .unwrap();
    // Replace only the directory entry in this private fixture. A lazy read
    // must keep using the verified descriptor, even across a replacement.
    fs::rename(&file, &retired).unwrap();
    fs::write(&file, fixture("3.dpk")).unwrap();
    let lazy = lease.read("lazy.js");
    fs::rename(&retired, &file).unwrap();
    assert!(lazy.is_ok());
    vm.execute(std::str::from_utf8(&lazy.unwrap()).unwrap())
        .unwrap();
    assert_eq!(vm.eval::<u32>("revision").unwrap(), 2);
    assert_eq!(vm.eval::<u32>("lazyRevision").unwrap(), 2);
    assert_eq!(lease.reads().0, 2);
}
