use domport_runtime::{
    contract::*,
    document::Surface,
    network::Profile,
    policy::Realm,
    remote::{Kind, Observation, Settings},
    storage::Database,
};
use serde::Deserialize;
use std::{
    cell::Cell,
    io::{BufRead, BufReader},
    process::{Command, Stdio},
    rc::Rc,
    thread,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Site {
    base_url: String,
    ca: String,
}

struct Run {
    surface: Surface,
    epoch: Instant,
    trace: Vec<serde_json::Value>,
    commits: Vec<Observation>,
}

impl Run {
    fn tick(&mut self) -> PortResult<Observation> {
        let e = self
            .surface
            .remote_step_with_cache(self.epoch.elapsed().as_nanos() as u64, true)?;
        if e.kind == Kind::Commit {
            // All HTML in this fixture is no-store. Even a cache-capable host
            // must discard the old presentation and commit a new realm.
            assert_eq!((e.views.park, e.views.restore), (0, 0));
            assert_eq!(self.surface.generation(), Some(e.generation));
            let policy = self.surface.policy()?;
            assert_eq!(policy.realm(), Realm::Web);
            assert!(policy.principal().app.is_none());
            assert!(policy.principal().top_level);
            assert_eq!(
                policy.principal().origin,
                url::Url::parse(&e.url)
                    .unwrap()
                    .origin()
                    .ascii_serialization()
            );
            self.commits.push(e.clone());
        }
        Ok(e)
    }
    fn until(&mut self, kind: Kind) -> PortResult<Observation> {
        let started = Instant::now();
        loop {
            let event = self.tick()?;
            if event.kind == kind {
                return Ok(event);
            }
            assert!(
                matches!(event.kind, Kind::Start | Kind::None | Kind::Commit),
                "unexpected {event:?} waiting for {kind:?}"
            );
            assert!(
                started.elapsed() < Duration::from_secs(8),
                "timeout waiting for {kind:?} at {:?}",
                self.surface.effective_url()
            );
            if !event.work {
                thread::sleep(Duration::from_millis(2))
            }
        }
    }
    fn observe(&mut self, name: &str) -> PortResult<()> {
        let vm = self.surface.vm()?;
        let data: String = vm.eval(include_str!("observation.js"))?;
        let item: serde_json::Value = serde_json::from_str(&data).unwrap();
        println!("{} {}", name, item);
        self.trace.push(serde_json::json!([name, item]));
        Ok(())
    }
    fn idle(&mut self, duration: Duration) -> PortResult<()> {
        let started = Instant::now();
        while started.elapsed() < duration {
            assert_eq!(self.tick()?.kind, Kind::None);
            thread::sleep(Duration::from_millis(2));
        }
        Ok(())
    }
}

fn owners_and_traversal(site: &Site) -> PortResult<()> {
    let url = |path: &str| format!("{}{}", site.base_url, path);
    for scripting in [true, false] {
        let profile = Profile::new(Database::memory()?, "owners")?.with_root(site.ca.as_bytes())?;
        let mut run = Run {
            surface: Surface::new(
                19,
                Viewport {
                    width: 360.,
                    height: 640.,
                    scale: 2.,
                },
            )?,
            epoch: Instant::now(),
            trace: vec![],
            commits: vec![],
        };
        run.surface.configure_remote(Settings {
            profile,
            account: "owners".into(),
            scripting,
        })?;
        run.surface.load_url(&url("/get-fragment"))?;
        let before = run.until(Kind::Complete)?;
        let original = run.surface.vm()?;
        original.eval::<()>("document.getElementById('send').click()")?;
        let submitted = run.until(Kind::Complete)?;
        assert_eq!(submitted.url, url("/get-fragment?#result"));
        assert!(submitted.generation > before.generation);
        assert_ne!(submitted.request, before.request);
        assert_eq!(submitted.http_status, 200);
        run.surface.load_url(&url("/owners"))?;
        run.until(Kind::Complete)?;
        let vm = run.surface.vm()?;
        // Test code activates through the same default action as a native input.
        vm.eval::<()>("document.getElementById('invalid').click()")?;
        run.idle(Duration::from_millis(35))?;
        assert!(vm.eval::<bool>(r#"(() => {
            const form=document.getElementById('primary')
            for(const [submitter, expected] of [[document.getElementById('foreign'),'NotFoundError'],[form,'TypeError']]){
               try { form.requestSubmit(submitter); return false } catch (e) { if (e.name !== expected) return false }
            }
            return true
        })()"#)?);
        run.idle(Duration::from_millis(35))?;
        vm.eval::<()>("document.getElementById('outside').click()")?;
        let done = run.until(Kind::Complete)?;
        assert_eq!((done.url, done.http_status), (url("/owned"), 200));

        // Input and a newer host action can arrive in one tick. Neither
        // unpolled page request may cancel the newer host navigation.
        run.surface.load_url(&url("/folder/home"))?;
        run.until(Kind::Complete)?;
        let vm = run.surface.vm()?;
        vm.eval::<()>("document.getElementById('link').click();location.assign('/slow')")?;
        let host = run.surface.load_url(&url("/timer"))?;
        let done = run.until(Kind::Complete)?;
        assert_eq!((done.request, done.url), (host, url("/timer")));
        run.idle(Duration::from_millis(35))?;

        // Host Back and local jumps honor the same order. A rejected
        // host request leaves the preceding valid page activation intact.
        run.surface.vm()?.eval::<()>("location.assign('/slow')")?;
        let back = run.surface.traverse(-1)?;
        assert_eq!(run.until(Kind::Complete)?.request, back);
        let vm = run.surface.vm()?;
        vm.eval::<()>("document.getElementById('link').click()")?;
        let jump = run.surface.load_url(&url("/folder/home#marker"))?;
        assert_eq!(run.until(Kind::Fragment)?.request, jump);
        run.idle(Duration::from_millis(35))?;
        vm.eval::<()>("document.getElementById('link').click()")?;
        assert!(run.surface.load_url("javascript:void(0)").is_err());
        assert_eq!(run.until(Kind::Complete)?.url, url("/folder/next"));
    }
    let mut run = Run {
        surface: Surface::new(
            20,
            Viewport {
                width: 360.,
                height: 640.,
                scale: 2.,
            },
        )?,
        epoch: Instant::now(),
        trace: vec![],
        commits: vec![],
    };
    run.surface.configure_remote(Settings {
        profile: Profile::new(Database::memory()?, "tail")?.with_root(site.ca.as_bytes())?,
        account: "tail".into(),
        scripting: true,
    })?;
    let first = run.surface.load_url(&url("/held"))?;
    let document = run.until(Kind::Commit)?.generation;
    let hash = run.surface.load_url(&url("/held#marker"))?;
    let event = run.until(Kind::Fragment)?;
    assert_eq!(
        (event.request, event.generation, event.url),
        (hash, document, url("/held#marker"))
    );
    let back = run.surface.traverse(-1)?;
    let event = run.until(Kind::Fragment)?;
    assert_eq!(
        (event.request, event.generation, event.url),
        (back, document, url("/held"))
    );
    let done = run.until(Kind::Complete)?;
    assert_eq!(
        (done.request, done.generation, done.url),
        (first, document, url("/held"))
    );
    assert_eq!(run.commits.len(), 1);
    run.idle(Duration::from_millis(35))
}

fn provisional_click_and_clock(site: &Site) -> PortResult<()> {
    let url = |path: &str| format!("{}{}", site.base_url, path);
    let mut run = Run {
        surface: Surface::new(
            23,
            Viewport {
                width: 360.,
                height: 640.,
                scale: 2.,
            },
        )?,
        epoch: Instant::now(),
        trace: vec![],
        commits: vec![],
    };
    run.surface.configure_remote(Settings {
        profile: Profile::new(Database::memory()?, "provisional")?.with_root(site.ca.as_bytes())?,
        account: "reader".into(),
        scripting: true,
    })?;
    run.surface.load_url(&url("/folder/home"))?;
    let home = run.until(Kind::Complete)?;
    let vm = run.surface.vm()?;
    let first = run.surface.load_url(&url("/slow"))?;
    assert_eq!(run.until(Kind::Start)?.request, first);
    vm.eval::<()>("document.getElementById('fragment').click()")?;
    assert_eq!(run.until(Kind::Cancelled)?.request, first);
    let fragment = run.until(Kind::Fragment)?;
    assert_eq!(fragment.generation, home.generation);
    assert_eq!(fragment.url, url("/folder/home#marker"));
    run.idle(Duration::from_millis(950))?;
    assert_eq!(run.commits.len(), 1);

    // Queue a new page activation only after the superseded response head
    // is ready. The next pump must observe the newer page request first.
    let stale = run.surface.load_url(&url("/slow"))?;
    assert_eq!(run.until(Kind::Start)?.request, stale);
    thread::sleep(Duration::from_millis(1100));
    vm.eval::<()>("document.getElementById('link').click()")?;
    assert_eq!(run.until(Kind::Cancelled)?.request, stale);
    assert_eq!(run.until(Kind::Complete)?.url, url("/folder/next"));
    assert_eq!(run.commits.len(), 2, "stale response replaced current page");
    run.surface.traverse(-1)?;
    let restored = run.until(Kind::Complete)?;
    assert_eq!(restored.url, url("/folder/home#marker"));
    let vm = run.surface.vm()?;

    // pushState changes the reported location without navigating away from
    // the page. It must not abort the in-progress network navigation.
    let second = run.surface.load_url(&url("/slow"))?;
    assert_eq!(run.until(Kind::Start)?.request, second);
    vm.eval::<()>("history.pushState({},'', '#state')")?;
    assert_eq!(run.until(Kind::Fragment)?.generation, restored.generation);
    assert_eq!(run.until(Kind::Complete)?.request, second);

    // The selected B entry must survive pushState on C while Back is
    // fetching B. Reapplying the original delta would overwrite C instead.
    run.surface.load_url(&url("/folder/next"))?;
    run.until(Kind::Complete)?;
    let back = run.surface.traverse(-1)?;
    assert_eq!(run.until(Kind::Start)?.request, back);
    run.surface
        .vm()?
        .eval::<()>("history.pushState(null,'', '#new')")?;
    run.until(Kind::Fragment)?;
    let done = run.until(Kind::Complete)?;
    assert_eq!((done.request, done.url), (back, url("/slow")));
    run.surface.traverse(-1)?;
    assert_eq!(run.until(Kind::Complete)?.url, url("/folder/home#state"));

    // A forward traversal can lose its selected entry entirely when the
    // current page pushes new state. It cannot overwrite the replacement.
    let forward = run.surface.traverse(1)?;
    assert_eq!(run.until(Kind::Start)?.request, forward);
    run.surface
        .vm()?
        .eval::<()>("history.pushState(null,'', '#truncate')")?;
    run.until(Kind::Fragment)?;
    assert_eq!(run.until(Kind::Cancelled)?.request, forward);
    assert_eq!(
        run.surface.effective_url().unwrap(),
        url("/folder/home#truncate")
    );
    assert_eq!(run.surface.traverse(1), Err(PortError::NotFound));

    // JavaScript can move the history cursor in the same turn that
    // selected the traversal, even before the host dequeues it.
    run.surface.load_url(&url("/slow"))?;
    run.until(Kind::Complete)?;
    run.surface.load_url(&url("/folder/next"))?;
    run.until(Kind::Complete)?;
    run.surface
        .vm()?
        .eval::<()>("history.back(); history.pushState(null,'', '#queued')")?;
    assert_eq!(run.until(Kind::Start)?.url, url("/slow"));
    run.until(Kind::Fragment)?;
    assert_eq!(run.until(Kind::Complete)?.url, url("/slow"));
    run.surface.traverse(-1)?;
    assert_eq!(run.until(Kind::Complete)?.url, url("/folder/home#truncate"));

    // Forward selected the old entry, not the replacement occupying its
    // index after pushState discarded the forward list.
    run.surface
        .vm()?
        .eval::<()>("history.forward(); history.pushState(null,'', '#drop')")?;
    assert_eq!(run.tick()?.kind, Kind::Fragment);
    run.idle(Duration::from_millis(20))?;
    assert_eq!(
        run.surface.effective_url().unwrap(),
        url("/folder/home#drop")
    );
    assert_eq!(run.surface.traverse(1), Err(PortError::NotFound));

    // A queued reload still fetches a document after a state change. Its
    // response replaces the previously current entry, retaining Forward.
    run.surface.load_url(&url("/slow"))?;
    run.until(Kind::Complete)?;
    run.surface
        .vm()?
        .eval::<()>("history.go(0); history.pushState(null,'', '#after-reload')")?;
    assert_eq!(run.until(Kind::Start)?.url, url("/slow"));
    run.until(Kind::Fragment)?;
    assert_eq!(run.until(Kind::Complete)?.url, url("/slow"));
    run.surface.traverse(1)?;
    assert_eq!(run.until(Kind::Fragment)?.url, url("/slow#after-reload"));

    // A response head commits the history entry. Retrying a truncated
    // body must replace that exact entry, even if the partial document
    // pushed new same-document state before the retry.
    for path in ["/interrupted", "/interrupted-state"] {
        run.surface.load_url(&url("/folder/home"))?;
        run.until(Kind::Complete)?;
        let first = run.surface.load_url(&url(path))?;
        let initial = run.until(Kind::Commit)?;
        assert_eq!(initial.request, first);
        assert_eq!(run.until(Kind::Failed)?.request, first);
        let vm = run.surface.vm()?;
        let before = vm.eval::<i32>("history.length")?;
        if path.ends_with("-state") {
            vm.eval::<()>("history.pushState({step:1},'', '#new')")?;
            run.until(Kind::Fragment)?;
        }
        let retry = run.surface.retry()?;
        let result = run.until(Kind::Complete)?;
        assert_eq!((result.request, result.url), (retry, url(path)));
        assert!(result.generation > initial.generation);
        let vm = run.surface.vm()?;
        assert_eq!(
            vm.eval::<i32>("history.length")?,
            before + i32::from(path.ends_with("-state"))
        );
        assert!(vm.eval::<bool>("document.title==='Body recovered'")?);
        run.surface.traverse(-1)?;
        assert_eq!(run.until(Kind::Complete)?.url, url("/folder/home"));
    }

    // The partial response is not the initiating page. Its restrictive
    // CSP and referrer policy apply to its own forms, not a retry of the
    // action previously allowed on the referring document.
    run.surface.load_url(&url("/post-before"))?;
    run.until(Kind::Complete)?;
    run.surface
        .vm()?
        .eval::<()>("document.getElementById('post').click()")?;
    let post = run.until(Kind::Commit)?;
    assert_eq!(
        (post.url, post.http_status),
        (url("/interrupted-post"), 200)
    );
    assert_eq!(run.until(Kind::Failed)?.request, post.request);
    let repeated = run.surface.retry()?;
    let completed = run.until(Kind::Complete)?;
    assert_eq!((completed.request, completed.http_status), (repeated, 200));
    assert_eq!(completed.url, url("/interrupted-post"));
    run.surface.traverse(-1)?;
    assert_eq!(run.until(Kind::Complete)?.url, url("/post-before"));

    // Mobile callers pass process-independent uptime. A ten second timer in
    // the first response script must not be due on its registration turn.
    run.surface.load_url(&url("/timer"))?;
    let base = 1_234_000_000_000_000u64;
    let start = Instant::now();
    loop {
        assert!(start.elapsed() < Duration::from_secs(6));
        let signal = run
            .surface
            .remote_step_with_cache(base + start.elapsed().as_nanos() as u64, true)?;
        if signal.kind == Kind::Complete {
            break;
        }
        if !signal.work {
            thread::sleep(Duration::from_millis(2))
        }
    }
    let vm = run.surface.vm()?;
    assert!(!vm.eval::<bool>("fired")?);
    let due = vm.next_timer_ns()?.expect("pending response timer");
    assert!(due >= base + 10_000_000_000);
    run.surface.remote_step_with_cache(due - 1, true)?;
    assert!(!vm.eval::<bool>("fired")?);
    run.surface.remote_step_with_cache(due, true)?;
    assert!(vm.eval::<bool>("fired")?);
    Ok(())
}

fn exercise(site: &Site) -> PortResult<()> {
    let profile =
        Profile::new(Database::memory()?, "profile-one")?.with_root(site.ca.as_bytes())?;
    let settings = || Settings {
        profile: profile.clone(),
        account: "alice".into(),
        scripting: true,
    };
    let url = |path: &str| format!("{}{}", site.base_url, path);
    let mut run = Run {
        surface: Surface::new(
            9,
            Viewport {
                width: 360.,
                height: 640.,
                scale: 2.,
            },
        )?,
        epoch: Instant::now(),
        trace: vec![],
        commits: vec![],
    };
    run.surface.configure_remote(settings())?;
    let first = run.surface.load_url(&url("/start"))?;
    assert_eq!(run.surface.generation(), None);
    let home = run.until(Kind::Complete)?;
    assert_eq!(home.request, first);
    assert_eq!(home.http_status, 200);
    assert_eq!(home.url, url("/folder/home"));
    assert_eq!(run.surface.effective_url(), Some(home.url.clone()));
    assert_eq!(run.commits.len(), 1);
    run.observe("redirect")?;
    let prior = run.surface.policy()?;
    let callback = prior.callback();
    let old_vm = run.surface.vm()?;
    let calls = Rc::new(Cell::new(0u32));
    let hook = calls.clone();
    run.surface.on_dispose(move || hook.set(hook.get() + 1))?;
    assert!(old_vm.eval::<bool>("document.getElementById('marker').getAttribute('data-resolved')==='/folder/home' && !document.cookie.includes('session=')")?);
    let mut changed = settings();
    changed.account = "bob".into();
    assert_eq!(
        run.surface.configure_remote(changed),
        Err(PortError::Denied)
    );
    assert!(run.surface.load_url("javascript:alert(1)").is_err());

    old_vm.eval::<()>("document.getElementById('fragment').click()")?;
    assert_eq!(run.until(Kind::Fragment)?.generation, home.generation);
    run.observe("fragment")?;
    for (delta, name) in [(-1, "fragment-back"), (1, "fragment-forward")] {
        run.surface.traverse(delta)?;
        assert_eq!(run.until(Kind::Fragment)?.generation, home.generation);
        run.observe(name)?;
    }
    assert_eq!(run.commits.len(), 1);
    assert_eq!(calls.get(), 0);
    callback.check(&run.surface.policy()?)?;
    old_vm.eval::<()>("document.getElementById('link').click()")?;
    let next = run.until(Kind::Complete)?;
    assert_eq!(next.url, url("/folder/next"));
    assert!(next.generation > home.generation);
    assert_eq!(calls.get(), 1);
    assert!(callback.check(&run.surface.policy()?).is_err());
    assert!(prior.require_live().is_err());
    assert!(old_vm.eval::<i32>("41+1").is_err());
    run.observe("relative-link")?;

    run.surface.traverse(-1)?;
    let back = run.until(Kind::Complete)?;
    assert!(back.generation > next.generation);
    run.observe("document-back")?;
    let vm = run.surface.vm()?;
    vm.eval::<()>("document.getElementById('form').addEventListener('submit',e=>e.preventDefault(),{once:true});document.getElementById('submit').click()")?;
    run.idle(Duration::from_millis(35))?;
    run.observe("cancelled-form")?;
    vm.eval::<()>("document.getElementById('submit').click()")?;
    let submitted = run.until(Kind::Complete)?;
    assert_eq!(submitted.url, url("/submit"));
    assert_eq!(
        submitted.http_status, 200,
        "POST needs the original path cookie and form body"
    );
    assert!(
        run.surface
            .vm()?
            .eval::<bool>("document.getElementById('title').textContent==='Submitted'")?
    );
    run.observe("post")?;
    let kept = run.surface.policy()?;
    for (path, kind, status) in [
        ("/no-content", Kind::NoContent, 204),
        ("/download", Kind::Download, 200),
        ("/fail-once", Kind::Failed, 0),
    ] {
        let id = run.surface.load_url(&url(path))?;
        let result = run.until(kind)?;
        assert_eq!((result.request, result.http_status), (id, status));
        assert_eq!(run.surface.effective_url(), Some(submitted.url.clone()));
        assert_eq!(run.surface.generation(), Some(submitted.generation));
        kept.require_live()?;
    }
    let retry = run.surface.retry()?;
    assert_eq!(run.until(Kind::Complete)?.request, retry);
    assert!(kept.require_live().is_err());
    assert!(
        run.surface
            .vm()?
            .eval::<bool>("document.getElementById('title').textContent==='Recovered'")?
    );
    let current = run.surface.policy()?;
    let slow = run.surface.load_url(&url("/slow"))?;
    assert_eq!(run.until(Kind::Start)?.request, slow);
    assert_eq!(run.surface.cancel(slow + 1), Err(PortError::Stale));
    run.surface.cancel(slow)?;
    assert_eq!(run.until(Kind::Cancelled)?.request, slow);
    assert_eq!(run.surface.cancel(slow), Err(PortError::Stale));
    current.require_live()?;
    let pending = run.surface.load_url(&url("/slow"))?;
    run.until(Kind::Start)?;
    let last = run.surface.load_url(&url("/missing"))?;
    assert_eq!(run.until(Kind::Cancelled)?.request, pending);
    let missing = run.until(Kind::Complete)?;
    assert_eq!((missing.http_status, missing.request), (404, last));
    assert!(
        run.surface
            .vm()?
            .eval::<bool>("document.getElementById('title').textContent==='Missing'")?
    );
    run.idle(Duration::from_millis(1000))?;
    assert_eq!(run.surface.generation(), Some(missing.generation));
    assert!(
        !run.commits
            .iter()
            .any(|x| x.request == slow || x.request == pending)
    );
    run.surface.load_url(&url("/blocked-script"))?;
    run.until(Kind::Complete)?;
    assert!(
        run.surface
            .vm()?
            .eval::<bool>("!document.getElementById('marker').hasAttribute('data-resolved')")?
    );
    assert_eq!(calls.get(), 1);
    if let Some(path) = std::env::var_os("DOMPORT_URL_TRACE") {
        std::fs::write(path, serde_json::to_vec_pretty(&run.trace).unwrap()).unwrap();
    }
    Ok(())
}

#[test]
fn real_navigation_and_authority() {
    let mut server = Command::new("node")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../tests/url/server.mjs"
        ))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(server.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let result = std::panic::catch_unwind(|| {
        let site = serde_json::from_str(&line).unwrap();
        provisional_click_and_clock(&site)?;
        owners_and_traversal(&site)?;
        exercise(&site)
    });
    drop(server.stdin.take());
    assert!(server.wait().unwrap().success());
    result.unwrap().unwrap();
}
