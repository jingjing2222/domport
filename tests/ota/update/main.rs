mod host;
use domport_runtime::{
    updater::{Error, Outcome, Phase, Update, Updater},
    versions::{Error as Storage, Lease, Role, Store},
};
use host::{edit, initial, options, start, store, updater, verify_active, verify_next, wait};
use serde_json::Value;
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    os::unix::process::ExitStatusExt,
    path::Path,
    process::{Child, ChildStdout, Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use tempfile::tempdir;

struct Server {
    process: Child,
    output: BufReader<ChildStdout>,
}
impl Server {
    fn start(directory: &Path) -> Self {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/ota/update/server.mjs");
        let mut process = Command::new("node")
            .arg(path)
            .arg(directory)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let output = BufReader::new(process.stdout.take().unwrap());
        let mut server = Self { process, output };
        assert_eq!(server.response(), true);
        server
    }
    fn response(&mut self) -> Value {
        let mut text = String::new();
        self.output.read_line(&mut text).unwrap();
        serde_json::from_str(&text).unwrap()
    }
    fn command(&mut self, command: &str) -> Value {
        writeln!(self.process.stdin.as_mut().unwrap(), "{command}").unwrap();
        self.response()
    }
    fn mode(&mut self, mode: &str) {
        assert_eq!(self.command(mode), true);
    }
    fn stats(&mut self) -> Vec<Value> {
        self.command("stats").as_array().unwrap().clone()
    }
}
impl Drop for Server {
    fn drop(&mut self) {
        self.process.stdin.take();
        let result = self.process.wait().unwrap();
        if !thread::panicking() {
            assert!(result.success());
        }
    }
}
fn until(mut ready: impl FnMut() -> bool) {
    let start = Instant::now();
    while !ready() {
        assert!(
            start.elapsed() < Duration::from_secs(15),
            "fixture deadline"
        );
        thread::sleep(Duration::from_millis(5));
    }
}
fn partial(job: &Update) {
    until(|| {
        assert_eq!(job.result(), None);
        job.progress().received == 32768
    });
    assert_eq!(job.progress().phase, Phase::Downloading);
}
fn unchanged(store: &Store, active: &Lease) {
    assert_eq!(
        store.state().unwrap().stable.as_ref(),
        Some(active.release())
    );
    assert!(store.state().unwrap().staged.is_none());
    assert_eq!(store.pin().unwrap().release(), active.release());
    assert_eq!(active.read("data.bin").unwrap(), vec![1; 270000]);
}
fn staged(job: &Update) {
    let Outcome::Staged(release) = wait(job).unwrap() else {
        panic!("expected install")
    };
    assert_eq!(release.version, 2);
    assert_eq!(job.progress().phase, Phase::Finished);
    assert_eq!(job.progress().received, release.size);
}

#[test]
fn presentation_gates_background_work_without_touching_the_document() {
    let root = tempdir().unwrap();
    let path = root.path();
    let mut server = Server::start(path);
    server.mode("delay");
    let store = initial(path);
    let client = updater(path, &store);
    let mut entry = client.entry(24);
    let active = store.pin().unwrap();
    let vm = start(&active);
    assert!(entry.presented(23, true).unwrap().is_none());
    assert!(entry.presented(24, false).unwrap().is_none());
    assert!(!path.join("updates").exists());
    assert!(server.stats().is_empty());
    let job = entry.presented(24, true).unwrap().unwrap();
    assert!(entry.presented(24, true).unwrap().is_none());
    until(|| !server.stats().is_empty());
    let same = client.prefetch().unwrap();
    assert!(job.same_transfer(&same));
    let rival = updater(path, &store).prefetch().unwrap();
    assert_eq!(wait(&rival), Err(Error::Store(Storage::Busy)));
    // The TLS server cannot respond until after these synchronous reads and input.
    edit(&vm);
    unchanged(&store, &active);
    assert_eq!(job.result(), None);
    assert_eq!(server.stats().len(), 1);
    server.mode("release");
    staged(&job);
    assert_eq!(wait(&same), wait(&job));
    verify_active(&vm, &active);
    verify_next(&store, &active);
    assert_eq!(
        wait(&client.prefetch().unwrap()),
        Ok(Outcome::NotModified(2))
    );
    let trace = server.stats();
    assert_eq!(trace.len(), 3);
    assert_eq!(trace[1]["kind"], "package");
    assert_eq!(trace[2]["status"], 304);
    assert!(trace[2]["ifNoneMatch"].is_string());
    println!("presentation previous=1 active=1 edits=1 next=2 before=0 requests={trace:?}");
}

#[test]
fn cancelling_a_silent_channel_and_backoff_never_needs_a_response() {
    let root = tempdir().unwrap();
    let path = root.path();
    let mut server = Server::start(path);
    let store = initial(path);
    let active = store.pin().unwrap();
    let mut config = options(path);
    config.retry_delay = Duration::from_secs(10);
    config.request_timeout = Duration::from_secs(60);
    let client = Updater::new(store.clone(), config).unwrap();
    for mode in ["delay", "failed"] {
        server.mode(mode);
        let job = client.prefetch().unwrap();
        until(|| !server.stats().is_empty());
        if mode == "failed" {
            until(|| job.progress().phase == Phase::Backoff);
        }
        job.cancel();
        job.cancel();
        assert_eq!(wait(&job), Err(Error::Cancelled));
        assert_eq!(server.stats().len(), 1);
        unchanged(&store, &active);
        println!("cancel {mode} stable=1 attempts=1");
    }
    server.mode("normal");
    staged(&client.prefetch().unwrap());
    server.mode("normal");
    let distinct = updater(path, &store);
    assert_eq!(wait(&distinct.prefetch().unwrap()), Ok(Outcome::Current(2)));
    assert_eq!(server.stats().len(), 1);
    verify_next(&store, &active);
}

#[test]
fn untrusted_targets_protocol_errors_and_corrupt_bodies_fail_closed() {
    let root = tempdir().unwrap();
    let path = root.path();
    let mut server = Server::start(path);
    let store = initial(path);
    let active = store.pin().unwrap();
    let mut config = options(path);
    config.attempts = 1;
    config.loopback_ca = None;
    let untrusted = Updater::new(store.clone(), config).unwrap();
    assert_eq!(wait(&untrusted.prefetch().unwrap()), Err(Error::Network));
    assert!(server.stats().is_empty());
    for endpoint in [
        "http://127.0.0.1",
        "https://user@host.test",
        "https://host.test/path",
        "https://host.test?channel=different",
        "https://host.test",
    ] {
        let mut unsafe_options = options(path);
        unsafe_options.endpoint = endpoint.into();
        assert!(matches!(
            Updater::new(store.clone(), unsafe_options),
            Err(Error::Configuration)
        ));
    }
    let client = updater(path, &store);
    for (mode, error, count) in [
        ("wrong-app", Error::Store(Storage::Policy), 1),
        ("wrong-channel", Error::Store(Storage::Policy), 1),
        ("wrong-origin", Error::Store(Storage::Policy), 1),
        ("wrong-mount", Error::Store(Storage::Policy), 1),
        ("wrong-engine", Error::Store(Storage::Incompatible), 1),
        ("wrong-abi", Error::Store(Storage::Incompatible), 1),
        ("wrong-os", Error::Store(Storage::Incompatible), 2),
        ("oversized", Error::Store(Storage::Invalid), 1),
        ("malformed", Error::Store(Storage::Invalid), 1),
        ("signature", Error::Store(Storage::Signature), 1),
        ("wrong-type", Error::Protocol, 1),
        ("redirect", Error::Http(307), 1),
        ("unexpected-304", Error::Protocol, 1),
        ("short-length", Error::Protocol, 2),
        ("wrong-etag", Error::Protocol, 2),
        ("tampered", Error::Store(Storage::Integrity), 2),
        ("failed", Error::Http(503), 3),
    ] {
        server.mode(mode);
        assert_eq!(wait(&client.prefetch().unwrap()), Err(error), "{mode}");
        let trace = server.stats();
        assert_eq!(trace.len(), count, "{mode}");
        unchanged(&store, &active);
        println!("rejected {mode} error={error:?} requests={trace:?}");
    }
}

#[test]
fn retry_rechecks_the_channel_and_resumes_only_at_the_confirmed_offset() {
    for mode in ["disconnect", "interrupted", "retry"] {
        let root = tempdir().unwrap();
        let path = root.path();
        let mut server = Server::start(path);
        server.mode(mode);
        let store = initial(path);
        let active = store.pin().unwrap();
        let client = updater(path, &store);
        let job = client.prefetch().unwrap();
        if mode == "interrupted" {
            assert_eq!(wait(&job), Err(Error::Network));
            assert_eq!(job.progress().attempt, 3);
            assert_eq!(job.progress().received, 3 * 32768);
            unchanged(&store, &active);
            server.mode("normal");
            let resume = client.prefetch().unwrap();
            staged(&resume);
            assert_eq!(resume.progress().resumed_from, 3 * 32768);
        } else {
            staged(&job);
            assert_eq!(job.progress().attempt, 2);
            assert_eq!(
                job.progress().resumed_from,
                if mode == "disconnect" { 32768 } else { 0 }
            );
        }
        let trace = server.stats();
        let end = trace.last().unwrap();
        if mode != "retry" {
            assert_eq!(end["status"], 206);
            assert!(end["ifRange"].is_string());
            assert_eq!(
                end["range"],
                if mode == "disconnect" {
                    "bytes=32768-"
                } else {
                    "bytes=98304-"
                }
            );
        }
        verify_next(&store, &active);
        println!("retry {mode} requests={trace:?}");
    }
}

#[test]
fn cancellation_range_validation_and_cached_prefix_tampering() {
    for followup in ["normal", "ignored-range", "corrupt-prefix"] {
        let root = tempdir().unwrap();
        let path = root.path();
        let mut server = Server::start(path);
        let store = initial(path);
        let active = store.pin().unwrap();
        let client = updater(path, &store);
        server.mode("partial");
        let job = client.prefetch().unwrap();
        partial(&job);
        job.cancel();
        assert_eq!(wait(&job), Err(Error::Cancelled));
        unchanged(&store, &active);
        server.mode("bad-range");
        assert_eq!(wait(&client.prefetch().unwrap()), Err(Error::Protocol));
        unchanged(&store, &active);
        if followup == "corrupt-prefix" {
            let file = fs::read_dir(path.join("updates"))
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .path();
            let mut bytes = fs::read(&file).unwrap();
            *bytes.last_mut().unwrap() ^= 1;
            fs::write(file, bytes).unwrap();
            server.mode("normal");
            assert_eq!(
                wait(&client.prefetch().unwrap()),
                Err(Error::Store(Storage::Integrity))
            );
            unchanged(&store, &active);
        }
        server.mode(followup);
        let next = client.prefetch().unwrap();
        staged(&next);
        assert_eq!(
            next.progress().resumed_from,
            if followup == "normal" { 32768 } else { 0 }
        );
        verify_next(&store, &active);
        println!("cancel {followup} requests={:?}", server.stats());
    }
}

#[test]
fn background_termination_reopens_the_partial_without_changing_stable() {
    const CHILD: &str = "DOMPORT_UPDATE_TERMINATION_CHILD";
    if let Some(path) = std::env::var_os(CHILD) {
        let path = Path::new(&path);
        let job = updater(path, &store(path)).prefetch().unwrap();
        partial(&job);
        fs::write(path.join("partial-ready"), b"32768").unwrap();
        thread::sleep(Duration::from_secs(30));
        panic!("child was not terminated");
    }
    let root = tempdir().unwrap();
    let path = root.path();
    let mut server = Server::start(path);
    let original = initial(path);
    let active = original.pin().unwrap();
    server.mode("partial");
    let mut worker = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "background_termination_reopens_the_partial_without_changing_stable",
            "--nocapture",
        ])
        .env(CHILD, path)
        .spawn()
        .unwrap();
    until(|| {
        assert!(worker.try_wait().unwrap().is_none());
        path.join("partial-ready").exists()
    });
    worker.kill().unwrap();
    assert_eq!(worker.wait().unwrap().signal(), Some(libc::SIGKILL));
    let reopened = store(path);
    unchanged(&reopened, &active);
    server.mode("normal");
    let next = updater(path, &reopened).prefetch().unwrap();
    staged(&next);
    assert_eq!(next.progress().resumed_from, 32768);
    verify_next(&reopened, &active);
    println!(
        "SIGKILL stable=1 resumed=32768 next=2 requests={:?}",
        server.stats()
    );
}

#[test]
fn explicit_prefetch_quarantine_and_signed_rollback() {
    let root = tempdir().unwrap();
    let path = root.path();
    let mut server = Server::start(path);
    let store = store(path);
    assert!(matches!(store.pin(), Err(Storage::Missing)));
    let client = updater(path, &store);
    staged(&client.prefetch().unwrap());
    let two = store.pin().unwrap();
    store.promote(&two).unwrap();
    for mode in ["downgrade", "expired"] {
        server.mode(mode);
        assert_eq!(
            wait(&client.prefetch().unwrap()),
            Err(Error::Store(Storage::Downgrade))
        );
        assert_eq!(store.pin().unwrap().release(), two.release());
    }
    server.mode("rollback");
    let Ok(Outcome::Staged(one)) = wait(&client.prefetch().unwrap()) else {
        panic!("missing approved rollback")
    };
    assert_eq!(one.version, 1);
    assert_eq!(store.pin().unwrap().role(), Role::Staged);
    assert_eq!(store.state().unwrap().stable.as_ref(), Some(two.release()));
    store.quarantine(&one).unwrap();
    server.mode("rollback");
    assert_eq!(
        wait(&client.prefetch().unwrap()),
        Err(Error::Store(Storage::Quarantined))
    );
    let trace = server.stats();
    assert_eq!(trace.len(), 1);
    assert!(trace[0].get("ifNoneMatch").is_none());
    assert_eq!(store.pin().unwrap().release(), two.release());
    println!("prefetch stable=2 approved=1 quarantined=1 next=2 requests={trace:?}");
}
