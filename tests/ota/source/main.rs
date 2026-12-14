mod budget;
mod child;

use domport_runtime::{
    contract::*,
    document::Surface,
    network::Profile,
    policy::Realm,
    remote::{Kind, Observation, Settings},
    resources::Failure,
    scripts::Stage,
    sources::{Application, StartupGate},
    storage::Database,
    versions::{Lease, Store},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    io::{BufRead, BufReader},
    process::{Command, Stdio},
    rc::Rc,
    sync::OnceLock,
    thread,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
struct Site {
    config: Value,
    ca: String,
    rotated: String,
}
impl Site {
    fn profile(&self, name: &str) -> PortResult<Profile> {
        Profile::new(Database::memory()?, name)?.with_root(self.ca.as_bytes())
    }
    fn unconfigured(&self) -> PortResult<Surface> {
        Surface::new(
            41,
            Viewport {
                width: 360.,
                height: 720.,
                scale: 2.,
            },
        )
    }
    fn surface(&self) -> PortResult<Surface> {
        let mut surface = self.unconfigured()?;
        surface.configure_remote(Settings {
            profile: self.profile("ordinary")?,
            account: "isolation".into(),
            scripting: true,
        })?;
        Ok(surface)
    }
    fn application(&self) -> PortResult<Application> {
        Application::from_json(&serde_json::to_vec(&self.config).unwrap(), false)
    }
}

fn step(surface: &mut Surface) -> PortResult<Observation> {
    static EPOCH: OnceLock<Instant> = OnceLock::new();
    surface.remote_step(EPOCH.get_or_init(Instant::now).elapsed().as_nanos() as u64)
}
fn until(surface: &mut Surface, kind: Kind) -> PortResult<Observation> {
    let start = Instant::now();
    loop {
        let e = step(surface)?;
        if e.kind == kind {
            return Ok(e);
        }
        assert!(
            matches!(e.kind, Kind::None | Kind::Start | Kind::Commit),
            "unexpected navigation {e:?}"
        );
        assert!(
            start.elapsed() < Duration::from_secs(12),
            "timeout {kind:?} latest event {e:?}"
        );
        if !e.work {
            thread::sleep(Duration::from_millis(1))
        }
    }
}
fn wait_js(surface: &mut Surface, predicate: &str) -> PortResult<()> {
    let start = Instant::now();
    while !surface.vm()?.eval::<bool>(predicate)? {
        let e = step(surface)?;
        assert_eq!(e.kind, Kind::None, "{e:?}");
        assert!(
            start.elapsed() < Duration::from_secs(6),
            "timeout {predicate}"
        );
        if !e.work {
            thread::sleep(Duration::from_millis(1))
        }
    }
    Ok(())
}
fn snapshot(surface: &Surface) -> PortResult<Value> {
    let raw = surface.vm()?.eval::<String>(
        r#"JSON.stringify({
        dom:document.documentElement.outerHTML, title:document.getElementById('card').textContent,
        width:document.getElementById('card').offsetWidth, url:location.href,
        state:document.readyState, order:globalThis.sequence, inline:!!globalThis.inlineRan,
        probeInserted:globalThis.probeInserted
    })"#,
    )?;
    let data: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(data["title"], "verified", "{data}");
    assert_eq!(data["width"], 237);
    assert_eq!(data["state"], "complete");
    assert_eq!(data["probeInserted"], true);
    assert_eq!(data["inline"], false);
    let trace = surface.remote_page().unwrap().take_script_trace();
    let denied: Vec<_> = trace
        .iter()
        .filter(|e| matches!(e.stage, Stage::Failed(Failure::Policy(PortError::Denied))))
        .collect();
    assert_eq!(denied.len(), 1, "{trace:?}");
    let events: Vec<_> = trace
        .iter()
        .filter(|e| e.node == denied[0].node)
        .map(|e| &e.stage)
        .collect();
    assert_eq!(
        events,
        [
            &Stage::Prepared,
            &Stage::Failed(Failure::Policy(PortError::Denied))
        ]
    );
    assert_eq!(
        data["order"],
        json!([
            "classic:loading",
            "defer:interactive",
            "dependency",
            "module:interactive",
            "dcl:interactive",
            "load:complete"
        ])
    );
    assert!(data["dom"].as_str().unwrap().contains("verified"));
    Ok(data)
}
fn render(surface: &Surface, installed: bool) -> PortResult<()> {
    let batch = surface.flush()?.expect("mount after display");
    assert!(!batch.ops.is_empty());
    let present = LaunchSignal::Presented {
        revision: batch.revision,
        monotonic_ns: 88,
    };
    if installed {
        assert_eq!(
            surface.app_signal(batch.generation, present.clone(), true),
            Err(PortError::Stale)
        );
    }
    surface.ack(batch.generation, batch.revision, true)?;
    let empty = LaunchSignal::Presented {
        revision: batch.revision,
        monotonic_ns: 77,
    };
    assert_eq!(
        surface.app_signal(batch.generation, empty, false)?,
        installed
    );
    assert_eq!(
        surface.app_signal(batch.generation, present.clone(), true)?,
        installed
    );
    assert_eq!(
        surface.app_signal(batch.generation, present, true)?,
        installed
    );
    Ok(())
}

#[derive(Default)]
struct Events {
    pins: Vec<DocumentId>,
    signals: Vec<(DocumentId, LaunchSignal)>,
}
struct Gate {
    store: Store,
    events: RefCell<Events>,
    fixed: Option<Lease>,
}
impl Gate {
    fn new(store: Store, fixed: Option<Lease>) -> Rc<Self> {
        Rc::new(Self {
            store,
            fixed,
            events: RefCell::default(),
        })
    }
    fn count(&self, kind: LaunchSignal) -> usize {
        self.events
            .borrow()
            .signals
            .iter()
            .filter(|(_, s)| *s == kind)
            .count()
    }
    fn balanced(&self, n: usize) {
        let events = self.events.borrow();
        assert_eq!(events.pins.len(), n);
        for doc in &events.pins {
            assert_eq!(
                events
                    .signals
                    .iter()
                    .filter(|(id, s)| id == doc && *s == LaunchSignal::Closed)
                    .count(),
                1
            );
        }
    }
}
impl StartupGate for Gate {
    fn pin(&self, doc: DocumentId) -> PortResult<Lease> {
        let lease = self
            .fixed
            .clone()
            .unwrap_or_else(|| self.store.pin().unwrap());
        self.events.borrow_mut().pins.push(doc);
        Ok(lease)
    }
    fn signal(&self, doc: DocumentId, _: &Lease, signal: LaunchSignal, _: bool) -> PortResult<()> {
        self.events.borrow_mut().signals.push((doc, signal));
        Ok(())
    }
}

fn exercise(site: &Site) -> PortResult<()> {
    // Install the bundled package through the same asynchronous first entry
    // used by both SDKs. There is no update endpoint or prior catalog.
    let app = site.application()?;
    let store = app.store().clone();
    let mut first = site.surface()?;
    first.register_app(app)?;
    assert_eq!(first.open_app("missing"), Err(PortError::NotFound));
    let request = first.open_app("catalog")?;
    let loaded = until(&mut first, Kind::Complete)?;
    assert_eq!(loaded.request, request);
    assert_eq!(loaded.http_status, 200);
    let installed = snapshot(&first)?;
    render(&first, true)?;
    drop(first);
    budget::check(site, &store)?;
    eprintln!(
        "PASS bundled entry and ordered lifecycle {0}",
        installed["order"]
    );

    let mut surface = site.surface()?;
    let gate = Gate::new(store.clone(), None);
    let warm = Application::new(
        store.clone(),
        "isolation".into(),
        None,
        site.profile("installed")?,
        None,
    )?;
    surface.register_app(warm.with_gate(gate.clone()))?;
    surface.open_app("catalog")?;
    let warm = until(&mut surface, Kind::Complete)?;
    assert_eq!(warm.url, loaded.url);
    assert_eq!(snapshot(&surface)?, installed);
    assert_eq!(surface.policy()?.realm(), Realm::Installed);
    assert_eq!(gate.count(LaunchSignal::Initialized), 1);
    // A second initialization callback is harmless for the same generation.
    // Its stale sibling cannot signal either the gate or a later document.
    assert!(surface.app_signal(warm.generation, LaunchSignal::Initialized, false)?);
    assert_eq!(
        surface.app_signal(warm.generation + 1, LaunchSignal::Initialized, false),
        Err(PortError::Stale)
    );
    assert_eq!(gate.count(LaunchSignal::Initialized), 1);
    let lease = surface.app_lease().unwrap();
    render(&surface, true)?;
    assert_eq!(
        gate.count(LaunchSignal::Presented {
            revision: 1,
            monotonic_ns: 77
        }),
        0
    );
    assert_eq!(
        gate.count(LaunchSignal::Presented {
            revision: 1,
            monotonic_ns: 88
        }),
        1
    );
    let vm = surface.vm()?;
    assert!(vm.eval::<bool>(
        "supported && moduleGrant==='function' &&
      !Object.hasOwn(globalThis,'__dp_domport_haptics_v1_m1') &&
      !Object.hasOwn(globalThis,'__dp_install_method') &&
      typeof __dp_domport_ios_probe_v1_m1==='undefined'"
    )?);
    let generation = surface.generation().unwrap();
    assert_eq!(
        surface.app_extension_owner(generation)?.as_deref(),
        Some("catalog")
    );
    assert_eq!(
        surface.app_extension_owner(generation + 1),
        Err(PortError::Stale)
    );
    let grants = surface.app_extensions().unwrap();
    vm.execute("ask()")?;
    let job = grants.next()?.expect("generated client dispatched");
    grants.complete(&job, NativeResult::Ok(vec![]))?;
    wait_js(&mut surface, "globalThis.answer==='ok'")?;
    vm.execute(
        r#"
      globalThis.misses=[];
      for(const path of ['unsigned.js','client.js?tampered=1','%63lient.js']){
        const script=document.createElement('script')
        script.src=path
        script.addEventListener('load',()=>misses.push('unexpected load'))
        script.addEventListener('error',()=>misses.push('denied'))
        document.body.appendChild(script)
      }
    "#,
    )?;
    wait_js(&mut surface, "misses.length===3")?;
    assert_eq!(
        vm.eval::<String>("misses.join(',')")?,
        "denied,denied,denied"
    );
    vm.execute("localStorage.setItem('private','signed');ask()")?;
    let stale = grants.next()?.unwrap();
    vm.execute(
        r#"
      Promise.all([fetch('api.json'),fetch('api.json',{method:'POST',body:'sent'})])
        .then(r=>Promise.all(r.map(x=>x.json()))).then(r=>globalThis.results=r)
        .catch(e=>globalThis.results=String(e))
    "#,
    )?;
    wait_js(&mut surface, "globalThis.results!==undefined")?;
    assert_eq!(
        vm.eval::<String>("JSON.stringify(results)")?,
        r#"[{"source":"network","method":"GET","body":""},{"source":"network","method":"POST","body":"sent"}]"#
    );
    vm.execute("document.getElementById('next').click()")?;
    let next = until(&mut surface, Kind::Complete)?;
    assert_ne!(next.generation, warm.generation);
    assert_eq!(surface.app_lease().unwrap(), lease);
    assert!(surface.vm()?.eval::<bool>(
        "supported&&document.getElementById('second').textContent==='pinned next'"
    )?);
    assert!(grants.complete(&stale, NativeResult::Ok(vec![])).is_err());
    assert!(vm.eval::<i32>("1").is_err());
    assert_eq!(gate.count(LaunchSignal::Closed), 1);
    eprintln!("PASS exact lease, dynamic GET and POST, generated call, old handle retirement");

    surface.open_app("catalog")?;
    until(&mut surface, Kind::Complete)?;
    child::check(&mut surface)?;
    eprintln!("PASS pinned nested document and child without grants");
    surface.open_app("catalog")?;
    until(&mut surface, Kind::Complete)?;
    surface
        .vm()?
        .execute("document.getElementById('external').click()")?;
    until(&mut surface, Kind::Complete)?;
    assert_eq!(surface.policy()?.realm(), Realm::Web);
    assert!(surface.app_lease().is_none() && surface.app_extensions().is_none());
    assert!(surface.vm()?.eval::<bool>("privilege==='undefined'")?);

    // Identical URL, headers and script bytes must not reuse a signed
    // principal or its origin store even within the same surface.
    surface.open_app("catalog")?;
    until(&mut surface, Kind::Complete)?;
    surface.load_url(&loaded.url)?;
    until(&mut surface, Kind::Complete)?;
    assert_eq!(surface.policy()?.realm(), Realm::Web);
    assert!(surface.app_lease().is_none() && surface.app_extensions().is_none());
    assert_eq!(
        surface.app_extension_owner(generation),
        Err(PortError::Stale)
    );
    assert_eq!(
        surface.app_extension_owner(surface.generation().unwrap())?,
        None
    );
    assert_eq!(snapshot(&surface)?, installed);
    render(&surface, false)?;
    let web = surface.vm()?;
    assert!(web.eval::<bool>(
        "!supported&&moduleGrant==='undefined'&&localStorage.getItem('private')===null"
    )?);
    web.execute("ask()")?;
    wait_js(&mut surface, "globalThis.answer==='unavailable'")?;
    drop(surface);
    gate.balanced(4);
    eprintln!("PASS ordinary URL DOM and script parity, no extension or storage privilege");

    // On the first host loadURL, the signed app may still be waiting for
    // its own document head. This is the first configuration of the web
    // profile. The app's pending response never uses this profile.
    let mut fresh = site.unconfigured()?;
    fresh.register_app(Application::new(
        store.clone(),
        "isolation".into(),
        None,
        site.profile("separate")?,
        None,
    )?)?;
    let old = fresh.open_app("catalog")?;
    assert_eq!(until(&mut fresh, Kind::Start)?.request, old);
    fresh
        .configure_remote(Settings {
            profile: site.profile("independent")?,
            account: "default".into(),
            scripting: true,
        })
        .expect("an installed transfer must not lock the independent web profile");
    let next = fresh.load_url(&loaded.url)?;
    assert_eq!(
        fresh.configure_remote(Settings {
            profile: site.profile("not-admitted")?,
            account: "default".into(),
            scripting: false,
        }),
        Err(PortError::Busy)
    );
    assert_eq!(until(&mut fresh, Kind::Cancelled)?.request, old);
    assert_eq!(until(&mut fresh, Kind::Complete)?.request, next);
    assert_eq!(fresh.policy()?.realm(), Realm::Web);
    assert!(fresh.app_lease().is_none() && fresh.app_extensions().is_none());

    // Observe the older synchronous fragment before admitting the newer
    // host command. A stale notification must not cancel the new opening.
    fresh.vm()?.execute("location.hash='#old'")?;
    let replacement = fresh.open_app("catalog")?;
    assert_eq!(step(&mut fresh)?.kind, Kind::Fragment);
    assert_eq!(until(&mut fresh, Kind::Complete)?.request, replacement);
    let id = fresh.generation().unwrap();
    assert_eq!(fresh.app_extension_owner(id)?.as_deref(), Some("catalog"));
    // A page reload queued before a same-turn pushState must fetch from
    // the same signed lease and leave the new state reachable by Forward.
    let lease = fresh.app_lease().unwrap();
    fresh
        .vm()?
        .execute("history.go(0);history.pushState(null,'','#later')")?;
    let reload = until(&mut fresh, Kind::Start)?;
    assert_eq!(reload.url, loaded.url);
    let started = Instant::now();
    loop {
        let event = step(&mut fresh)?;
        if event.kind == Kind::Complete {
            assert_eq!(event.request, reload.request);
            break;
        }
        assert!(
            matches!(event.kind, Kind::Commit | Kind::Fragment | Kind::None),
            "{event:?}"
        );
        assert!(started.elapsed() < Duration::from_secs(12));
        if !event.work {
            thread::sleep(Duration::from_millis(1))
        }
    }
    assert_eq!(fresh.app_lease().unwrap(), lease);
    fresh.traverse(1)?;
    assert_eq!(
        until(&mut fresh, Kind::Fragment)?.url,
        format!("{}#later", loaded.url)
    );
    eprintln!("PASS installed reload retains the selected entry, lease and forward state");
    drop(fresh);
    eprintln!("PASS first URL supersedes pending app, older fragment preserves app opening");

    let mut surface = site.surface()?;
    let gate = Gate::new(store.clone(), None);
    surface.register_app(
        Application::new(
            store.clone(),
            "isolation".into(),
            None,
            site.profile("cancel")?,
            None,
        )?
        .with_gate(gate.clone()),
    )?;
    let first = surface.open_app("catalog")?;
    surface.cancel(first)?;
    gate.balanced(1);
    surface.open_app("catalog")?;
    surface.open_app("catalog")?;
    assert_eq!(gate.count(LaunchSignal::Closed), 2);
    drop(surface);
    gate.balanced(3);

    // A lease from an old key set is not valid for a new registration
    // which happens to share its filesystem path and ABI.
    let old = store.pin().unwrap();
    let mut rotated = site.config.clone();
    rotated["signingKey"] = json!(site.rotated);
    let other = Application::from_json(&serde_json::to_vec(&rotated).unwrap(), false)?;
    let gate = Gate::new(store, Some(old));
    let mut surface = site.surface()?;
    surface.register_app(other.with_gate(gate.clone()))?;
    assert_eq!(surface.open_app("catalog"), Err(PortError::Denied));
    gate.balanced(1);
    eprintln!("PASS cancel, replacement, disposal and signing key rotation close every launch");
    Ok(())
}

#[test]
fn installed_and_ordinary_sources() {
    let mut child = Command::new("node")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../tests/ota/source/server.mjs"
        ))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let site: Site = serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
    let result = std::panic::catch_unwind(|| exercise(&site));
    drop(child.stdin.take());
    let log: Vec<Value> = serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
    assert!(child.wait().unwrap().success());
    eprintln!("TLS {log:?}");
    result.unwrap().unwrap();
    let mut paths: Vec<_> = log
        .iter()
        .map(|row| {
            (
                row["method"].as_str().unwrap(),
                row["path"].as_str().unwrap(),
            )
        })
        .collect();
    paths.sort_unstable();
    let mut expected = vec![
        ("GET", "/outside"),
        ("GET", "/app/inline-source.js"),
        ("GET", "/app/frame.html?route=child"),
        ("GET", "/app/frame-confirm.js"),
        ("GET", "/app/api.json"),
        ("POST", "/app/api.json"),
    ];
    for file in [
        "/app/index.html",
        "/app/card.css",
        "/app/start.js",
        "/app/client.js",
        "/app/main.js",
        "/app/dep.js",
        "/app/deferred.js",
    ] {
        // Both ordinary entries fetch every file once, even when the
        // requested URL also exists in a verified package.
        expected.extend([("GET", file); 2]);
    }
    expected.sort_unstable();
    assert_eq!(paths, expected);
    assert!(log.iter().all(|r| r["cookie"] == ""));
}
