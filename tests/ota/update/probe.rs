mod host;

use domport_runtime::updater::Outcome;
use std::path::PathBuf;

fn main() {
    let directory = PathBuf::from(std::env::args_os().nth(1).unwrap());
    let store = host::initial(&directory);
    let updater = host::updater(&directory, &store);
    let mut entry = updater.entry(1);
    let lease = store.pin().unwrap();
    let vm = host::start(&lease);
    assert!(entry.presented(1, false).unwrap().is_none());
    let job = entry.presented(1, true).unwrap().unwrap();
    host::edit(&vm);
    let Outcome::Staged(release) = host::wait(&job).unwrap() else {
        panic!("candidate missing")
    };
    host::verify_active(&vm, &lease);
    host::verify_next(&store, &lease);
    assert_eq!(
        host::wait(&updater.prefetch().unwrap()),
        Ok(Outcome::NotModified(2))
    );
    println!(
        "{} update {} {} {} {}",
        std::env::consts::OS,
        lease.release().digest,
        release.digest,
        job.progress().resumed_from,
        release.size
    );
}
