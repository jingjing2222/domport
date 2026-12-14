use base64::{Engine, engine::general_purpose::STANDARD};
use domport_runtime::{
    contract::*,
    network::{Client, Options, Profile},
    policy::DocumentPolicy,
    storage::{Area, Database},
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    thread,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
struct Site {
    first: String,
    second: String,
    ca: String,
}
fn id(n: u64) -> DocumentId {
    DocumentId {
        surface: 41,
        generation: n,
    }
}
fn get(url: &str) -> Resource {
    Resource {
        request: Request {
            id: 0,
            document: id(1),
            url: url.to_owned(),
            method: "GET".into(),
            headers: vec![],
            body: vec![],
            lease: None,
        },
        base: url.into(),
        destination: "fetch".into(),
        mode: "cors".into(),
        credentials: "include".into(),
        integrity: String::new(),
        speculative: false,
        blockers: Blockers::default(),
    }
}
#[derive(Debug, Default)]
struct ResultBody {
    status: u16,
    url: String,
    h: Headers,
    body: Vec<u8>,
    chunks: usize,
    error: Option<String>,
}
impl ResultBody {
    fn header(&self, key: &str) -> Option<&str> {
        self.h
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, v)| v.as_str())
    }
    fn text(&self) -> &str {
        assert!(self.error.is_none(), "{self:?}");
        std::str::from_utf8(&self.body).unwrap()
    }
    fn json(&self) -> serde_json::Value {
        serde_json::from_str(self.text()).unwrap()
    }
    fn failed(&self, why: &str) {
        assert_eq!(self.error.as_deref(), Some(why), "{self:?}")
    }
}
fn read(client: &Client, id: RequestId) -> PortResult<ResultBody> {
    let mut payload = ResultBody::default();
    let start = Instant::now();
    loop {
        assert!(
            start.elapsed().as_secs() < 12,
            "no terminal event: {payload:?}"
        );
        let Some((current, part)) = client.poll()? else {
            thread::sleep(Duration::from_millis(2));
            continue;
        };
        assert_eq!(current, id);
        match part {
            ResponsePart::Head {
                status,
                final_url,
                headers,
            } => {
                payload.status = status;
                payload.url = final_url;
                payload.h = headers;
            }
            ResponsePart::Bytes(data) => {
                payload.chunks += 1;
                payload.body.extend(data)
            }
            ResponsePart::End => return Ok(payload),
            ResponsePart::Cancelled => panic!("unexpected cancellation"),
            ResponsePart::Failed(e) => {
                payload.error = Some(e);
                return Ok(payload);
            }
        }
    }
}
fn send(c: &Client, r: Resource) -> PortResult<ResultBody> {
    read(c, c.start(r)?)
}
pub fn run(config: &str) -> PortResult<()> {
    browser_api()?;
    let s: Site = serde_json::from_str(config).unwrap();
    web_fetch(&s)?;
    let first = |p: &str| get(&format!("{}{p}", s.first));
    let other = |p: &str| get(&format!("{}{p}", s.second));
    let history_url = format!("{}/start?key=value#ignore", s.first);
    let p = DocumentPolicy::web(id(1), &s.first, "alice")?;
    let db = Database::memory()?;
    let profile = Profile::new(db.clone(), "tab")?.with_root(s.ca.as_bytes())?;
    let c = profile.connect(p.clone(), &history_url, vec![])?;
    let no_ca = Client::new(p.clone(), &s.first, vec![])?;
    send(&no_ca, first("/echo"))?.failed("network or TLS failure");
    assert_eq!(send(&c, first("/status"))?.status, 404);
    for (path, method) in [("/redirect", "GET"), ("/preserve", "POST")] {
        let mut r = first(path);
        r.request.method = "POST".into();
        r.request.body = b"original".into();
        r.request
            .headers
            .push(("Content-Type".into(), "text/plain".into()));
        let received = send(&c, r)?;
        assert_eq!(received.url, format!("{}/echo", s.first));
        let body = received.json();
        assert_eq!(body["method"], method);
        assert_eq!(body["referer"], format!("{}/start?key=value", s.first));
        if method == "GET" {
            assert_eq!(body["body"], "");
            assert!(body.get("type").is_none())
        } else {
            assert_eq!(body["body"], "original")
        }
    }
    for (path, expect) in [("/convert", "GET"), ("/preserve-cross", "POST")] {
        use domport_runtime::navigation::{Action, History, Navigation};
        let mut original = Navigation::get(&format!("{}{path}", s.first))?;
        original.method = "POST".into();
        original.body = b"test".to_vec();
        original.headers = vec![
            ("authorization".into(), "Basic fixture".into()),
            ("content-type".into(), "text/plain".into()),
        ];
        let token = c.start(original.resource(id(1), 0))?;
        let start = Instant::now();
        let final_url = loop {
            assert!(start.elapsed() < Duration::from_secs(8));
            match c.poll()? {
                Some((received, ResponsePart::Head { final_url, .. })) => {
                    assert_eq!(token, received);
                    break final_url;
                }
                None => thread::sleep(Duration::from_millis(2)),
                other => panic!("expected navigation head, got {other:?}"),
            }
        };
        let final_request = c.effective_navigation(token, Action::Push)?;
        let mut history = History::default();
        history.commit(id(1), final_request, &final_url)?;
        let stored = history.traversal(0)?;
        assert_eq!(stored.method, expect);
        if expect == "GET" {
            assert!(stored.body.is_empty());
            assert!(
                stored
                    .headers
                    .iter()
                    .all(|(name, _)| name != "content-type")
            );
        } else {
            assert_eq!(stored.body, b"test");
            assert!(
                stored
                    .headers
                    .iter()
                    .all(|(name, _)| name != "authorization")
            );
        }
        history.commit(id(2), Navigation::get(&s.first)?, &s.first)?;
        assert_eq!(history.traversal(-1)?.method, expect);
        c.cancel(token)
    }
    send(&c, first("/loop"))?.failed("redirect");
    send(&c, first("/cleartext"))?.failed("mixed content");
    let mut duplicate = first("/echo");
    duplicate.request.id = 47;
    assert_eq!(c.start(duplicate.clone())?, 47);
    assert_eq!(c.start(duplicate), Err(PortError::Busy));
    c.cancel(47);
    let mut forbidden = first("/echo");
    forbidden
        .request
        .headers
        .push(("Cookie".into(), "other=1".into()));
    assert_eq!(c.start(forbidden), Err(PortError::Denied));
    let mut restricted = other("/cors");
    restricted.mode = "same-origin".into();
    send(&c, restricted)?.failed("same origin required");
    send(&c, other("/wildcard"))?.failed("CORS");
    send(&c, other("/twice"))?.failed("CORS");
    let mut anonymous = other("/wildcard");
    anonymous.credentials = "omit".into();
    assert_eq!(send(&c, anonymous)?.status, 200);
    let mut opaque = other("/echo");
    opaque.mode = "no-cors".into();
    let response = send(&c, opaque)?;
    assert!(
        response.status == 0
            && response.body.is_empty()
            && response.h.is_empty()
            && response.url.is_empty()
    );
    let mut preflight = other("/cors");
    preflight.request.method = "PUT".into();
    preflight.request.body = b"{}".into();
    preflight.request.headers = vec![
        ("X-Write".into(), "true".into()),
        ("Content-Type".into(), "application/json".into()),
    ];
    let reply = send(&c, preflight.clone())?;
    assert_eq!(reply.json()["method"], "PUT");
    assert_eq!(reply.header("x-visible"), Some("exposed"));
    assert_eq!(reply.header("x-hidden"), None);
    preflight.request.url = format!("{}/echo", s.second);
    send(&c, preflight)?.failed("CORS preflight");
    let mut cross = first("/cross");
    cross
        .request
        .headers
        .push(("Authorization".into(), "Basic local".into()));
    let reply = send(&c, cross)?.json();
    assert!(reply.get("authorization").is_none());
    assert_eq!(reply["referer"], format!("{}/", s.first));
    send(&c, first("/deny"))?.failed("CORS");
    let mut frame = first("/frames");
    frame.destination = "iframe".into();
    frame.mode = "navigate".into();
    send(&c, frame)?.failed("frame ancestor");
    println!(
        "PASS TLS, redirect method/body/headers, CORS preflight/opaque, frame and mixed content"
    );
    for path in ["/gzip", "/brotli"] {
        let response = send(&c, first(path))?;
        assert_eq!(response.text(), "한😀");
        assert_eq!(response.header("content-encoding"), None);
    }
    let streamed = send(&c, first("/late"))?;
    assert!(streamed.chunks > 1);
    assert_eq!(streamed.text(), "text-후반");
    send(&c, first("/truncated"))?.failed("truncated or undecodable body");
    let mut script = first("/bad-js");
    script.destination = "script".into();
    send(&c, script)?.failed("MIME");
    let mut sri = first("/js");
    sri.destination = "module".into();
    sri.integrity = format!(
        "sha256-{}",
        STANDARD.encode(Sha256::digest("globalThis.reached=true"))
    );
    assert_eq!(send(&c, sri.clone())?.text(), "globalThis.reached=true");
    sri.integrity.push_str(" sha384-AAAA");
    let invalid = send(&c, sri)?;
    invalid.failed("integrity");
    assert_eq!(invalid.chunks, 0);
    assert!(invalid.h.is_empty());
    let csp=c.fork(p.clone(),&s.first,vec![
        ("Content-Security-Policy".into(),"default-src 'self'; script-src 'nonce-ok'; style-src 'unsafe-inline'; connect-src 'self'".into()),
        ("content-security-policy".into(),"img-src 'none'".into())])?;
    let dynamic = c.fork(
        p.clone(),
        &s.first,
        vec![(
            "Content-Security-Policy".into(),
            "script-src 'nonce-secret' 'strict-dynamic'".into(),
        )],
    )?;
    for parser_inserted in [false, true] {
        assert_eq!(
            dynamic.check_inline("script", "", "denied()", false, parser_inserted),
            Err(PortError::Denied)
        );
        dynamic.check_inline("script", "secret", "allowed()", false, parser_inserted)?;
    }
    csp.check_inline("script", "ok", "allowed()", false, true)?;
    assert_eq!(
        csp.check_inline("script", "ok", "blocked()", true, true),
        Err(PortError::Denied)
    );
    let mut js = first("/js");
    js.destination = "script".into();
    send(&csp, js.clone())?.failed("CSP:script-src");
    let req = csp.start_with(
        js,
        Options {
            nonce: "ok".into(),
            ..Options::default()
        },
    )?;
    assert_eq!(read(&csp, req)?.status, 200);
    send(&csp, first("/cross"))?.failed("CSP:connect-src");
    println!("PASS CSP, SRI strongest digest, MIME and decompressed incremental response");
    let reply = send(&c, first("/set"))?;
    assert_eq!(reply.header("set-cookie"), None);
    assert_eq!(
        reply.json()["cookie"],
        "auth=private; public=value; cross=visible"
    );
    assert_eq!(c.cookie()?, "public=value; cross=visible");
    c.set_cookie("auth=overwritten; Path=/")?;
    c.set_cookie("forged=1; Domain=org")?;
    assert_eq!(
        send(&c, first("/sub/echo"))?.json()["cookie"],
        "scoped=match; auth=private; public=value; cross=visible"
    );
    send(&c, other("/set-cross"))?;
    assert_eq!(send(&c, other("/cors"))?.json()["cookie"], "guest=yes");
    let mut omit = other("/cors");
    omit.credentials = "same-origin".into();
    assert_eq!(send(&c, omit)?.json()["cookie"], "");
    let b = profile.connect(
        DocumentPolicy::web(id(1), &s.first, "bob")?,
        &s.first,
        vec![],
    )?;
    assert!(b.cookie()?.is_empty());
    assert_eq!(send(&b, other("/cors"))?.json()["cookie"], "");
    let second = profile.connect(
        DocumentPolicy::web(id(1), &s.second, "alice")?,
        &s.second,
        vec![],
    )?;
    assert_eq!(second.cookie()?, "guest=yes");
    // Navigation within one origin changes Referer, but not the resource.
    let next = profile.connect(p.clone(), &format!("{}/warm.html", s.first), vec![])?;
    assert_eq!(send(&c, first("/fresh"))?.text(), "1");
    assert_eq!(send(&next, first("/fresh"))?.text(), "1");
    assert_eq!(send(&c, first("/by-source"))?.text(), "1");
    assert_eq!(send(&next, first("/by-source"))?.text(), "2");
    assert_eq!(send(&c, first("/by-source"))?.text(), "1");
    assert_eq!(send(&next, first("/by-source"))?.text(), "2");
    let mut no_cookies = first("/fresh");
    no_cookies.credentials = "omit".into();
    assert_eq!(send(&next, no_cookies)?.text(), "2");
    assert_eq!(send(&c, first("/fresh"))?.text(), "1");
    assert_eq!(send(&c, first("/max"))?.text(), "1");
    assert_eq!(send(&c, first("/max"))?.text(), "1");
    assert_eq!(send(&b, first("/max"))?.text(), "2");
    let mut variant = first("/mutable#lang");
    variant
        .request
        .headers
        .push(("accept-language".into(), "ko".into()));
    assert_eq!(send(&c, first("/mutable"))?.text(), "1");
    assert_eq!(send(&c, variant.clone())?.text(), "2");
    assert_eq!(send(&c, first("/mutable#other"))?.text(), "1");
    assert_eq!(send(&c, first("/related"))?.text(), "1");
    let mut mutation = first("/mutable");
    mutation.request.method = "PUT".into();
    mutation
        .request
        .headers
        .push(("x-error".into(), "yes".into()));
    assert_eq!(send(&c, mutation.clone())?.status, 409);
    assert_eq!(send(&c, first("/mutable"))?.text(), "1");
    mutation.request.headers = vec![("x-related".into(), "yes".into())];
    assert_eq!(send(&c, mutation.clone())?.text(), "4");
    assert_eq!(send(&c, first("/mutable"))?.text(), "5");
    assert_eq!(send(&c, variant)?.text(), "6");
    assert_eq!(send(&c, first("/related"))?.text(), "2");
    mutation.request.method = "DELETE".into();
    assert_eq!(send(&c, mutation)?.text(), "7");
    assert_eq!(send(&c, first("/mutable"))?.text(), "8");
    assert_eq!(send(&b, first("/max"))?.text(), "2");
    assert_eq!(send(&c, first("/vary"))?.text(), "1");
    assert_eq!(send(&c, first("/vary"))?.text(), "2");
    assert_eq!(send(&c, first("/revalidate"))?.text(), "original");
    let validated = send(&c, first("/revalidate"))?;
    assert_eq!(validated.header("x-revalidated"), Some("yes"));
    assert_eq!(validated.text(), "original");
    profile.offline(true);
    assert_eq!(send(&c, first("/revalidate"))?.text(), "original");
    send(&b, first("/revalidate"))?.failed("offline");
    profile.offline(false);
    println!(
        "PASS actual-target cookies, HttpOnly, SameSite, account partition and HTTP validators"
    );
    let revisit = profile.connect(
        DocumentPolicy::web(id(2), &s.first, "alice")?,
        &s.first,
        vec![],
    )?;
    let tab = Profile::new(db, "another-tab")?.connect(p.clone(), &s.first, vec![])?;
    for area in [
        Area::Local,
        Area::Session,
        Area::IndexedDb,
        Area::CacheStorage,
    ] {
        c.storage()?.write(area, "saved", Some(vec![1]))?;
        assert_eq!(revisit.storage()?.read(area, "saved")?, Some(vec![1]));
        for foreign in [&b, &second] {
            assert_eq!(foreign.storage()?.read(area, "saved")?, None)
        }
        assert_eq!(
            tab.storage()?.read(area, "saved")?,
            if area == Area::Session {
                None
            } else {
                Some(vec![1])
            }
        );
    }
    let db = c.storage()?;
    let version = db.revision(Area::IndexedDb)?;
    let invalid = vec![("saved".into(), Some(vec![0])), ("X".repeat(70000), None)];
    assert_eq!(
        db.commit(Area::IndexedDb, version, &invalid),
        Err(PortError::Quota)
    );
    assert_eq!(db.read(Area::IndexedDb, "saved")?, Some(vec![1]));
    assert_eq!(db.revision(Area::IndexedDb)?, version);
    db.write(Area::IndexedDb, "concurrent", Some(vec![]))?;
    assert_eq!(
        db.commit(Area::IndexedDb, version, &[]),
        Err(PortError::Stale)
    );
    let child = p.opaque_child(id(3))?;
    let opaque = c.fork(child, "data:text/html,frame", vec![])?;
    assert_eq!(opaque.cookie(), Err(PortError::Denied));
    let mut frame_request = other("/cors");
    assert_eq!(opaque.start(frame_request.clone()), Err(PortError::Stale));
    frame_request.request.document = id(3);
    assert_eq!(send(&opaque, frame_request)?.json()["cookie"], "");
    let scheduled = c.start(first("/slow-cookie"))?;
    c.cancel(scheduled);
    c.start(first("/slow-cookie"))?;
    p.close();
    thread::sleep(Duration::from_millis(290));
    assert_eq!(c.poll(), Err(PortError::Stale));
    assert_eq!(c.pending(), 0);
    assert_eq!(db.read(Area::Local, "saved"), Err(PortError::Stale));
    assert!(!revisit.cookie()?.contains("stale"));
    println!(
        "PASS storage isolation, rollback, session and generation cancellation on {}",
        std::env::consts::OS
    );
    Ok(())
}

pub fn browser_api() -> PortResult<()> {
    use domport_core::dom::Document;
    use domport_runtime::vm::Vm;
    use std::rc::Rc;
    let url = "https://sample.test/blog/home?s=1";
    let policy = DocumentPolicy::web(id(1), url, "alice")?;
    let client = Rc::new(Client::new(policy.clone(), url, vec![])?);
    let vm = Rc::new(Vm::new(Document::new(
        id(1),
        Viewport {
            width: 360.,
            height: 720.,
            scale: 2.,
        },
    )?)?);
    client.install(&vm)?;
    assert_eq!(vm.eval::<String>("location.href")?, url);
    assert!(vm.eval::<bool>(
        r#"(()=>{
        const u=new URL("../x?name=한+글#y",document.baseURI)
        u.searchParams.append("x","A B")
        document.cookie="foo=set; Secure; Path=/"
        document.cookie="blog=source; Secure"
        document.cookie="scoped=destination; Secure; Path=/private"
        history.replaceState(null,"","/private/one")
        if(document.cookie.includes("blog=")||!document.cookie.includes("scoped="))return false
        document.cookie="derived=private; Secure"
        history.replaceState(null,"","/private/two")
        if(!document.cookie.includes("derived=private"))return false
        history.replaceState(null,"","/blog/other")
        if(!document.cookie.includes("blog=source")||document.cookie.includes("derived="))return false
        history.replaceState({old:1},"","/one")
        history.pushState({id:2},"","/two")
        if(history.length!==2||history.state.id!==2)return false
        history.back()
        return document.URL.endsWith('/one')&&history.state.old===1&&navigator.onLine&&
          u.origin===location.origin&&u.hash==='#y'&&u.searchParams.get('name')==='한 글'&&
          u.search.endsWith('x=A+B')&&document.cookie==='foo=set'
    })()"#
    )?);
    assert_eq!(
        client.check_policy(&DocumentPolicy::web(id(1), url, "alice")?),
        Err(PortError::Stale)
    );
    vm.eval::<()>("location.replace('next')")?;
    let nav = client.take_navigation()?.unwrap();
    assert_eq!(nav.url.as_str(), "https://sample.test/next");
    assert_eq!(nav.action, domport_runtime::navigation::Action::Replace);
    assert!(vm.eval::<bool>("(()=>{try{history.pushState(null,'','https://elsewhere.test')}catch(e){return e.name==='SecurityError'}return false})()")?);
    policy.close();
    assert_eq!(client.pump_web(&vm), Err(PortError::Stale));
    println!("PASS URL, cookie and same-document history in QuickJS");
    Ok(())
}

fn web_fetch(s: &Site) -> PortResult<()> {
    use domport_core::dom::Document;
    use domport_runtime::vm::Vm;
    use std::rc::Rc;
    let p = DocumentPolicy::web(id(1), &s.first, "isolated")?;
    let profile = Profile::new(Database::memory()?, "fetch")?.with_root(s.ca.as_bytes())?;
    let client = Rc::new(profile.connect(p.clone(), &s.first, vec![])?);
    let vm = Rc::new(Vm::new(Document::new(
        id(1),
        Viewport {
            width: 360.,
            height: 720.,
            scale: 2.,
        },
    )?)?);
    client.install(&vm)?;
    vm.eval::<()>(&format!(
        "globalThis.other={:?};globalThis.result='';",
        s.second
    ))?;
    vm.eval::<()>(include_str!("browser.js"))?;
    let started = Instant::now();
    loop {
        assert!(
            started.elapsed().as_secs() < 15,
            "QuickJS completion timeout {:?} pending {}",
            vm.eval::<String>("result"),
            client.pending()
        );
        assert!(client.poll()?.is_none(), "page stole web request");
        let active = client.pump_web(&vm)?;
        vm.run_tasks(started.elapsed().as_nanos() as u64)?;
        let result: String = vm.eval("result")?;
        if !result.is_empty() {
            assert_eq!(result, "ok");
            break;
        }
        if !active {
            thread::sleep(Duration::from_millis(2))
        }
    }
    assert_eq!(client.pending(), 0);
    let mut pass = get(&format!("{}/pass", s.first));
    pass.mode = "navigate".into();
    pass.destination = "document".into();
    assert_eq!(send(&client, pass)?.text(), "worker:network");
    vm.eval::<()>(
        "globalThis.retired=false;fetch('/slow-cookie').then(()=>retired=true,()=>retired=true)",
    )?;
    assert_eq!(client.pending(), 1);
    p.close();
    assert_eq!(client.pump_web(&vm), Err(PortError::Stale));
    assert!(!vm.eval::<bool>("retired")?);
    assert_eq!(client.pending(), 0);
    profile.offline(true);
    let q = DocumentPolicy::web(id(2), &s.first, "isolated")?;
    let restored = profile.connect(q, &s.first, vec![])?;
    let mut nav = get(&format!("{}/restored", s.first));
    nav.request.document = id(2);
    nav.mode = "navigate".into();
    nav.destination = "document".into();
    let reply = send(&restored, nav.clone())?;
    assert_eq!(reply.text(), "online:7");
    let mut stored = nav.clone();
    stored.request.url = format!("{}/saved", s.first);
    assert_eq!(send(&restored, stored)?.text(), "installed");
    let stranger = profile.connect(
        DocumentPolicy::web(id(2), &s.first, "other")?,
        &s.first,
        vec![],
    )?;
    send(&stranger, nav.clone())?.failed("offline");
    // A shared origin never grants a web worker access to a signed load.
    let lease = ReleaseLease {
        app: "demo".into(),
        channel: "stable".into(),
        release: "10".into(),
        origin: s.first.clone(),
        token: 9,
    };
    let mut packaged = nav.clone();
    packaged.request.lease = Some(lease.clone());
    assert_eq!(restored.start(packaged.clone()), Err(PortError::Denied));
    let installed =
        domport_runtime::policy::ApplicationPolicy::new("demo", "stable", &s.first, "isolated")?
            .admit(id(2), &lease, "isolated")?;
    let installed = profile.connect(installed, &s.first, vec![])?;
    send(&installed, packaged.clone())?.failed("offline");
    packaged.request.lease.as_mut().unwrap().release = "11".into();
    assert_eq!(installed.start(packaged), Err(PortError::Denied));
    send(&installed, nav.clone())?.failed("offline");
    nav.request.url = format!("{}/restored", s.second);
    let other = profile.connect(
        DocumentPolicy::web(id(2), &s.second, "isolated")?,
        &s.second,
        vec![],
    )?;
    send(&other, nav)?.failed("offline");
    println!(
        "PASS service worker installation, interception, activation failure and offline revisit"
    );
    println!(
        "PASS native QuickJS Fetch, XHR, streams, CORS, clone, timeout, abort and replacement"
    );
    Ok(())
}
