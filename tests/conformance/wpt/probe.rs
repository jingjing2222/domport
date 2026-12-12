//! Run each HTTPS test in its own document, profile, scheduler and VM.
//! The Rust adapter never parses or rewrites a test or harness script.
use domport_runtime::{
    contract::{PortError, PortResult, Viewport},
    document::Surface,
    network::Profile,
    remote::{Kind, Settings},
    storage::Database,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, Write},
    panic::{AssertUnwindSafe, catch_unwind},
    process::ExitCode,
    thread,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
struct Case {
    path: String,
    hash: String,
    url: String,
}
#[derive(Deserialize)]
struct Suite {
    sha: String,
    platform: String,
    commit: String,
    tree: String,
    ca: String,
    cases: Vec<Case>,
}

fn collect(surface: &Surface, out: &mut Value) -> PortResult<()> {
    let vm = surface.vm()?;
    let data = vm.eval::<String>("__dp_wpt_snapshot()")?;
    let observation: Value = serde_json::from_str(&data).map_err(|_| PortError::Invalid)?;
    for (key, value) in observation.as_object().ok_or(PortError::Invalid)? {
        out[key] = value.clone();
    }
    Ok(())
}

fn execute(suite: &Suite, case: &Case, out: &mut Value) -> PortResult<()> {
    let epoch = Instant::now();
    let mut surface = Surface::new(
        1,
        Viewport {
            width: 800.,
            height: 600.,
            scale: 1.,
        },
    )?;
    surface.configure_remote(Settings {
        profile: Profile::new(Database::memory()?, "wpt")?.with_root(suite.ca.as_bytes())?,
        account: "isolated".to_owned(),
        scripting: true,
    })?;
    surface.load_url(&case.url)?;
    let mut committed = false;
    let mut configured = false;
    let mut loaded = false;
    let mut check = Duration::ZERO;
    let mut frames = 0;
    let mut reason = None;
    loop {
        let elapsed = epoch.elapsed();
        if elapsed >= Duration::from_secs(15) {
            reason = Some("No testharness completion before the document watchdog");
            break;
        }
        let step = surface.remote_step(elapsed.as_nanos() as u64)?;
        match step.kind {
            Kind::Start | Kind::None => (),
            Kind::Commit if !committed && step.url == case.url && step.http_status == 200 => {
                surface.vm()?.execute(include_str!("observe.js"))?;
                committed = true;
            }
            Kind::Complete => loaded = true,
            _ => {
                out["navigation"] = json!(format!("{step:?}"));
                reason = Some("Navigation did not deliver the selected source");
                break;
            }
        }
        if committed && (step.work || elapsed >= check) {
            if !configured
                && surface.vm()?.eval::<bool>(
                    "typeof add_completion_callback==='function' && typeof setup==='function'",
                )?
            {
                surface.vm()?.execute("setup({output:false})")?;
                configured = true;
            }
            if let Some(batch) = surface.flush()? {
                surface.ack(batch.generation, batch.revision, true)?;
                frames += 1;
            }
            if elapsed >= check {
                check = elapsed + Duration::from_millis(5);
                if surface.vm()?.eval::<bool>("__dp_wpt_complete")? {
                    break;
                }
            }
        }
        if !step.work {
            thread::sleep(Duration::from_millis(1));
        }
    }
    out["loaded"] = json!(loaded);
    out["configured"] = json!(configured);
    out["mounts"] = json!(frames);
    if committed {
        if let Some(page) = surface.remote_page_mut() {
            out["lifecycle"] = json!(
                page.take_trace()
                    .iter()
                    .map(|t| format!("{:?}", t.event))
                    .collect::<Vec<_>>()
            );
            out["scripts"] = json!(
                page.take_script_trace()
                    .iter()
                    .map(|t| format!("{t:?}"))
                    .collect::<Vec<_>>()
            );
        }
        collect(&surface, out)?;
        out["diagnostics"] = json!(surface.vm()?.take_diagnostics());
    }
    if let Some(message) = reason {
        out["failure"] = json!(message);
    }
    Ok(())
}

fn run(suite: &Suite, case: &Case) -> Value {
    let started = Instant::now();
    let mut out = json!({
        "suite":"wpt","commit":suite.commit,"tree":suite.tree,"sha":suite.sha,
        "platform":suite.platform,"os":env::consts::OS,"arch":env::consts::ARCH,
        "path":case.path,"url":case.url,"hash":case.hash,"status":"FAIL",
        "complete":false,"subtests":[],"harness":{"status":null,"message":"No completion"}
    });
    match catch_unwind(AssertUnwindSafe(|| execute(suite, case, &mut out))) {
        Ok(Ok(())) => (),
        Ok(Err(error)) => out["failure"] = json!(format!("Document error: {error:?}")),
        Err(_) => out["failure"] = json!("Document execution panicked"),
    }
    out["elapsedMs"] = json!(started.elapsed().as_millis());
    if out["failure"].is_null()
        && out["complete"] == true
        && out["started"] == true
        && out["configured"] == true
        && out["harness"]["status"] == 0
        && out["subtests"].as_array().is_some_and(|tests| {
            let mut names = std::collections::HashSet::new();
            !tests.is_empty()
                && tests.iter().all(|test| {
                    test["status"] == 0 && test["name"].as_str().is_some_and(|s| names.insert(s))
                })
        })
    {
        out["status"] = json!("PASS");
        out.as_object_mut().unwrap().remove("scripts");
    }
    out
}

fn main() -> ExitCode {
    let input = env::args_os().nth(1).expect("WPT manifest path");
    let suite: Suite =
        serde_json::from_slice(&fs::read(input).expect("manifest")).expect("WPT suite");
    assert_eq!(
        suite.sha,
        option_env!("DOMPORT_WPT_SHA").unwrap_or("development")
    );
    assert!(
        suite.platform == env::consts::OS
            || (suite.platform == "host" && !cfg!(any(target_os = "ios", target_os = "android")))
    );
    let mut failed = suite.cases.is_empty();
    let mut writer = io::stdout().lock();
    for case in &suite.cases {
        let result = run(&suite, case);
        failed |= result["status"] != "PASS";
        writeln!(writer, "{result}").expect("subtest result");
        writer.flush().expect("flush result");
    }
    if failed {
        ExitCode::FAILURE
    } else {
        ExitCode::SUCCESS
    }
}
