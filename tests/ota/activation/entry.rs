//! Drive signed packages through the same parser, policy and VM used by
//! the mobile hosts. This process never claims a display receipt.
use crate::scenario::{open, stage};
use domport_runtime::{
    contract::{PortError, Tap, Viewport},
    document::Surface,
    network::Profile,
    recovery::Action,
    remote::Kind,
    sources::Application,
    storage::Database,
    versions::InstallMode,
};
use std::{
    fs::File,
    path::Path,
    thread,
    time::{Duration, Instant},
};

pub fn exercise(dir: &Path) {
    let mut result = vec![];
    for (name, stable, candidate, expected) in [
        ("block", 2, 7, 2),
        ("defer", 2, 3, 2),
        ("inline", 2, 4, 2),
        ("module", 2, 6, 2),
        ("async", 2, 5, 5),
        ("pending", 2, 8, 8),
        ("written-error", 2, 9, 2),
        ("written-ok", 2, 10, 10),
        ("inline-denied", 2, 11, 0),
        ("written-denied", 2, 12, 0),
        ("module-denied", 2, 13, 0),
        ("bundled", 1, 3, 1),
        ("empty", 0, 3, 0),
        ("broken-stable", 3, 4, 0),
    ] {
        let store = open(dir, name);
        if stable == 1 {
            store
                .install(File::open(dir.join("1.dpk")).unwrap(), InstallMode::Bundled)
                .unwrap();
        }
        if stable > 1 {
            stage(dir, &store, stable).unwrap();
            store.promote(&store.pin().unwrap()).unwrap();
        }
        let release = stage(dir, &store, candidate).unwrap();
        let profile = Profile::new(Database::memory().unwrap(), "test-profile").unwrap();
        let app =
            Application::new(store.clone(), "test-profile".into(), None, profile, None).unwrap();
        let gate = app.recovery().unwrap();
        let mut surface = Surface::new(
            71,
            Viewport {
                width: 360.,
                height: 640.,
                scale: 2.,
            },
        )
        .unwrap();
        surface.register_app(app).unwrap();
        surface.open_app("catalog").unwrap();
        let start = Instant::now();
        let mut opened = 0;
        let mut failed = 0;
        let mut done = false;
        let mut idle = 0;
        while start.elapsed() < Duration::from_secs(8) {
            let event = surface
                .remote_step(start.elapsed().as_nanos() as u64)
                .unwrap();
            match event.kind {
                Kind::Start => {
                    opened += 1;
                    assert!(opened <= 2, "retry loop for {name}")
                }
                Kind::Commit | Kind::None => (),
                Kind::Failed => {
                    failed += 1;
                    assert_eq!(
                        surface.click(Tap {
                            surface_id: 71,
                            generation: event.generation,
                            revision: 1,
                            view_id: 1,
                            x: 1.,
                            y: 1.,
                            monotonic_ns: 1
                        }),
                        Err(PortError::Stale)
                    );
                }
                Kind::Complete => {
                    assert!(!done);
                    done = true;
                    if candidate == 8 {
                        let history = gate.history().unwrap();
                        assert!(
                            !history
                                .iter()
                                .any(|event| event.action == Action::Initialized)
                        );
                        surface.vm().unwrap().execute("confirmLaunch()").unwrap();
                    }
                }
                kind => panic!("unexpected {kind:?} for {name}"),
            }
            if let Some(batch) = surface.flush().unwrap() {
                surface.ack(batch.generation, batch.revision, true).unwrap();
            }
            if event.kind == Kind::None && !event.work {
                idle += 1;
                if idle >= 10 && (done || expected == 0 && failed > 0) {
                    break;
                }
                thread::sleep(Duration::from_millis(2));
            } else {
                idle = 0
            }
        }
        let actions = gate.history().unwrap();
        let versions = |action| {
            actions
                .iter()
                .filter(|e| e.action == action)
                .map(|e| e.version)
                .collect::<Vec<_>>()
        };
        let state = store.state().unwrap();
        if matches!(candidate, 11..=13) {
            // A complete document with a visible card is not proof that its
            // CSP-blocked initializer ran. Permission denial is inconclusive.
            assert_eq!((opened, failed, done), (1, 0, true), "{name} {actions:?}");
            assert_eq!(versions(Action::Candidate), [candidate]);
            assert!(
                versions(Action::Initialized).is_empty(),
                "{name} {actions:?}"
            );
            assert!(versions(Action::Promoted).is_empty());
            assert!(versions(Action::Quarantined).is_empty());
            assert!(!state.quarantine.contains(&release.digest));
            assert_eq!(state.stable.unwrap().version, stable);
            assert_eq!(state.staged.unwrap().version, candidate);
            if candidate == 12 {
                assert!(
                    surface
                        .vm()
                        .unwrap()
                        .eval::<bool>("outerFinished===true")
                        .unwrap()
                );
            }
            assert!(
                surface
                    .vm()
                    .unwrap()
                    .eval::<bool>(
                        "!!document.getElementById('card') && typeof activations==='undefined'"
                    )
                    .unwrap()
            );
            result.push((name, opened, failed, expected));
            continue;
        }
        let rejected = !matches!(candidate, 5 | 8 | 10);
        assert_eq!(
            state.quarantine.contains(&release.digest),
            rejected,
            "{name} {actions:?}"
        );
        assert_eq!(
            state.stable.as_ref().map(|r| r.version),
            (stable > 1).then_some(stable)
        );
        assert_eq!(versions(Action::Candidate), [candidate]);
        assert_eq!(
            versions(Action::Quarantined),
            if rejected { vec![candidate] } else { vec![] }
        );
        assert!(versions(Action::Promoted).is_empty());
        assert_eq!(opened, if rejected && stable > 0 { 2 } else { 1 });
        assert_eq!(
            failed,
            if expected == 0 {
                opened
            } else {
                u32::from(rejected)
            }
        );
        assert_eq!(done, expected > 0, "{name} {actions:?}");
        if expected > 0 {
            assert_eq!(versions(Action::Initialized), [expected]);
            let vm = surface.vm().unwrap();
            assert!(
                vm.eval::<bool>(
                    "document.getElementById('card').click();activations===1&&inputs===1"
                )
                .unwrap()
            );
        } else {
            assert!(versions(Action::Initialized).is_empty())
        }
        result.push((name, opened, failed, expected));
    }
    println!("loader {}", serde_json::to_string(&result).unwrap());
}
