//! Exercise the signed preparation and live HTTPS peer, including fallback,
//! on the host. No host measurements contribute to a physical distribution.
use super::*;
use domport_runtime::{
    contract::{LaunchSignal, Viewport},
    document::Surface,
    network::Profile,
    remote::{Kind, Settings},
    storage::Database,
};
use std::process::Command;

#[test]
fn every_startup_state_runs_through_the_real_loader() {
    let dir = tempfile::tempdir().unwrap();
    let assets = dir.path().join("assets");
    let script =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/bench-startup/fixture.mjs");
    assert!(
        Command::new("node")
            .arg(script)
            .arg(&assets)
            .status()
            .unwrap()
            .success()
    );
    let session = Session::new(assets).unwrap();
    let mut count = 0;
    for trial in session.assets.plan["trials"].as_array().unwrap() {
        if trial["host"] != "domport" {
            continue;
        }
        let index = trial["index"].as_u64().unwrap();
        let input = session
            .prepare(index, dir.path().join(index.to_string()))
            .unwrap();
        assert!(session.trace(index + 1).is_err());
        assert!(
            session
                .prepare(index, dir.path().join("duplicate"))
                .is_err()
        );
        let installed = input["registration"].is_object();
        let mut surface = Surface::new(
            900 + index,
            Viewport {
                width: 360.,
                height: 640.,
                scale: 2.,
            },
        )
        .unwrap();
        if installed {
            surface
                .register_app(open(&input["registration"]).unwrap())
                .unwrap();
            surface.open_app("catalog").unwrap();
        } else {
            let ca = string(&input, "ca").unwrap();
            let profile = Profile::new(Database::memory().unwrap(), "url")
                .unwrap()
                .with_root(ca.as_bytes())
                .unwrap();
            surface
                .configure_remote(Settings {
                    profile,
                    account: "bench".into(),
                    scripting: true,
                })
                .unwrap();
            surface.load_url(input["url"].as_str().unwrap()).unwrap();
        }
        let start = Instant::now();
        let mut commits = 0;
        let mut failed = 0;
        let done = loop {
            assert!(
                start.elapsed() < Duration::from_secs(12),
                "timeout for {trial}"
            );
            let event = surface
                .remote_step(start.elapsed().as_nanos() as u64)
                .unwrap();
            match event.kind {
                Kind::Start | Kind::Downloading => {}
                Kind::Commit => commits += 1,
                Kind::Failed if trial["scenario"] == "recovery" && commits == 1 && failed == 0 => {
                    failed += 1;
                }
                Kind::None => {
                    if !event.work {
                        thread::sleep(Duration::from_millis(1))
                    }
                }
                Kind::Complete => break event,
                other => panic!("unexpected {other:?} for {trial}"),
            }
        };
        let width = 260 - 20 * trial["version"].as_i64().unwrap();
        assert_eq!(
            commits,
            if trial["scenario"] == "recovery" {
                2
            } else {
                1
            }
        );
        assert_eq!(failed, usize::from(trial["scenario"] == "recovery"));
        let current = surface.vm().unwrap();
        assert_eq!(
            current
                .eval::<i32>("document.getElementById('card').offsetWidth")
                .unwrap() as i64,
            width
        );
        let batch = surface.flush().unwrap().unwrap();
        assert_eq!(done.generation, batch.generation);
        assert!(!batch.ops.is_empty());
        surface.ack(batch.generation, batch.revision, true).unwrap();
        // An explicitly injected gate signal checks the state machine, never
        // claimed as a visible native presentation.
        let signal = LaunchSignal::Presented {
            revision: batch.revision,
            monotonic_ns: 8,
        };
        assert_eq!(
            surface.app_signal(batch.generation, signal, true).unwrap(),
            installed
        );
        current
            .eval::<()>("document.getElementById('card').click()")
            .unwrap();
        assert_eq!(
            current
                .eval::<i32>("document.getElementById('card').offsetWidth")
                .unwrap() as i64,
            width - 50
        );
        let trace = session.trace(index).unwrap();
        let events = trace["events"].as_array().unwrap();
        let position = |kind: &str| events.iter().position(|e| e["kind"] == kind);
        if installed {
            let body = position("body").unwrap();
            assert!(position("post-presentation-update").unwrap() > body);
            if trial["scenario"] != "first-acquisition" {
                assert!(position("update").unwrap() > body);
                assert!(position("connection").is_none_or(|p| p > body));
            } else {
                assert!(position("connection").unwrap() < body);
                assert_eq!(trace["requests"][0]["kind"], "channel");
                assert_eq!(trace["requests"][1]["kind"], "package");
            }
        } else {
            assert!(position("update").is_none());
            assert_eq!(trace["requests"][0]["kind"], "web");
        }
        println!(
            "{} {} width={width} commits={commits} events={}",
            trial["scenario"],
            trial["network"],
            events.len()
        );
        assert!(session.trace(index).is_err());
        count += 1;
    }
    assert_eq!(count, 11);
}
