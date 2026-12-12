use domport_core::dom::Document;
use domport_runtime::{
    contract::*,
    document::Surface,
    extensions::{
        Access, ExtensionSession, Host, MethodKey::*, Registration, Requirements, Target,
    },
    policy::{ApplicationPolicy, Budget, DocumentPolicy, Quotas, Realm, Resource, network_url},
    vm::{Limits, Vm},
};
use sha2::{Digest, Sha256};
use std::{rc::Rc, time::Duration};

const APP: &str = include_str!("../../examples/web/assets/extensions/app.js");
const MANIFEST: &[u8] =
    include_bytes!("../../examples/web/assets/extensions/domport.requires.json");
const ORIGIN: &str = "https://app.example";
const CDN: &str = "https://cdn.example/app.js?rev=1";
const LIB: &str = "globalThis.calls = checkExtensions()";
const VP: Viewport = Viewport {
    width: 360.,
    height: 800.,
    scale: 3.,
};
fn id(generation: u64) -> DocumentId {
    DocumentId {
        surface: 7,
        generation,
    }
}
fn lease() -> ReleaseLease {
    ReleaseLease {
        app: "demo".into(),
        channel: "stable".into(),
        release: "10".into(),
        origin: ORIGIN.into(),
        token: 87,
    }
}
fn application() -> PortResult<ApplicationPolicy> {
    let mut p = ApplicationPolicy::new("demo", "stable", ORIGIN, "alice")?;
    p.permit(HapticsSelectionChanged)?;
    p.pin_script(CDN, Sha256::digest(LIB).into())?;
    Ok(p)
}
fn method() -> Method {
    Method {
        capability: "domport.haptics".into(),
        major: 1,
        min_minor: 0,
        method: 1,
        scope: "haptics.selection".into(),
    }
}
fn host(principal: &Principal) -> Host {
    Host {
        principal: principal.clone(),
        target: if cfg!(target_os = "android") {
            Target::Android
        } else {
            Target::Ios
        },
        allow_test_probes: false,
        registrations: vec![Registration {
            key: HapticsSelectionChanged,
            major: 1,
            minor: 0,
            access: Access::Allowed,
        }],
        policy: None,
    }
}
fn denied<T>(value: PortResult<T>) {
    assert_eq!(value.err(), Some(PortError::Denied));
}

#[cfg_attr(test, test)]
pub fn admission() -> PortResult<()> {
    let mut app = application()?;
    denied(app.permit(IosProbePing));
    denied(app.permit(AndroidProbePing));
    denied(app.pin_script("http://cdn.example/app.js", [0; 32]));
    for origin in [
        "http://app.example",
        "https://app.example/",
        "https://app.example:443",
        "https://app.example/x",
        "https://app.example#fragment",
        "https://evil@app.example",
        "file:///tmp/page",
    ] {
        assert!(ApplicationPolicy::new("demo", "stable", origin, "alice").is_err());
    }
    assert_eq!(
        network_url("https://EXAMPLE.org:443/path?q=1")?
            .origin()
            .ascii_serialization(),
        "https://example.org"
    );
    for value in [
        "file:///path",
        "data:text/html,X",
        "javascript:void 0",
        "https://alice:pw@app.example",
        "https://app.\nexample",
    ] {
        assert!(network_url(value).is_err())
    }
    for untrusted in [
        ReleaseLease {
            app: "other".into(),
            ..lease()
        },
        ReleaseLease {
            channel: "preview".into(),
            ..lease()
        },
        ReleaseLease {
            origin: "https://app.example.evil".into(),
            ..lease()
        },
        ReleaseLease {
            token: 0,
            ..lease()
        },
    ] {
        denied(app.admit(id(1), &untrusted, "alice"));
    }
    denied(app.admit(id(1), &lease(), "bob"));
    let admitted = app.admit(id(1), &lease(), "alice")?;
    admitted.check_lease(&lease())?;
    denied(admitted.check_lease(&ReleaseLease {
        token: 88,
        ..lease()
    }));
    assert_eq!(admitted.realm(), Realm::Installed);
    let principal = admitted.principal();
    assert!(admitted.allows(id(1), principal, &method()));
    for untrusted in [
        Principal {
            top_level: false,
            ..principal.clone()
        },
        Principal {
            app: None,
            ..principal.clone()
        },
        Principal {
            account: "bob".into(),
            ..principal.clone()
        },
        Principal {
            origin: "https://news.example".into(),
            ..principal.clone()
        },
    ] {
        assert!(!admitted.allows(id(1), &untrusted, &method()));
        denied(admitted.bind(&mut host(&untrusted)));
    }
    for mismatch in [
        Method {
            major: 2,
            ..method()
        },
        Method {
            method: 99,
            ..method()
        },
        Method {
            scope: "haptics.*".into(),
            ..method()
        },
        Method {
            capability: "domport.ios.probe".into(),
            ..method()
        },
    ] {
        assert!(!admitted.allows(id(1), principal, &mismatch));
    }
    assert!(!admitted.allows(id(2), principal, &method()));
    assert!(!admitted.allows(
        DocumentId {
            surface: 8,
            ..id(1)
        },
        principal,
        &method()
    ));
    let mut with_probe = host(principal);
    with_probe.allow_test_probes = true;
    denied(admitted.bind(&mut with_probe));
    admitted.bind(&mut host(principal))?;
    denied(admitted.bind(&mut host(principal)));
    Ok(())
}

#[cfg_attr(test, test)]
pub fn ordinary() -> PortResult<()> {
    let app = application()?.admit(id(1), &lease(), "alice")?;
    let mut surface = Surface::new(7, VP)?;
    let mut child = None;
    for frame in [false, true] {
        surface.replace_with_policy(
            |doc| if frame {app.child(doc, ORIGIN)} else {DocumentPolicy::web(doc, ORIGIN, "alice")},
            |vm, policy| {
                assert_eq!(policy.principal().app, None);
                assert_eq!(policy.principal().top_level, !frame);
                assert!(!policy.allows(vm.identity(), app.principal(), &method()));
                denied(policy.bind(&mut host(app.principal())));
                if frame { child=Some(policy.clone()); }
                // Even the real bundle, known origin, and a forged manifest provide no grant.
                vm.execute("globalThis.domport = {capabilities:['domport.haptics'], app:'demo', trusted:true}")?;
                vm.eval_at::<()>(APP, "https://app.example/signed.js")?;
                vm.execute(LIB)?;
                assert!(vm.eval::<bool>("Object.values(extensionResults).every(v=>v.status==='unavailable' && v.reason==='unsupported') && !Object.keys(globalThis).some(k=>k.startsWith('__dp_'))")?);
                Ok(())
            },
        )?;
    }
    let previous = surface.vm()?;
    surface.load_html(
        b"<!doctype html><script>globalThis.trusted = typeof __dp_domport_haptics_v1_m1</script>",
        ORIGIN,
    )?;
    assert!(
        surface
            .vm()?
            .eval::<bool>("trusted==='undefined' && typeof extensionResults==='undefined'")?
    );
    denied(surface.policy()?.storage());
    assert_eq!(child.unwrap().require_live(), Err(PortError::Stale));
    assert!(previous.execute("checkExtensions()").is_err());
    Ok(())
}

#[cfg_attr(test, test)]
pub fn realm() -> PortResult<()> {
    let app = application()?;
    let mut surface = Surface::new(7, VP)?;
    let mut session = None;
    surface.replace_with_policy(
        |id| app.admit(id, &lease(), "alice"),
        |vm, policy| {
            let mut registry = host(policy.principal());
            policy.bind(&mut registry)?;
            session = Some(Rc::new(ExtensionSession::load(
                vm,
                APP,
                registry,
                &Requirements::parse(MANIFEST)?,
            )?));
            Ok(())
        },
    )?;
    let session = session.unwrap();
    let cleanup = session.clone();
    surface.on_dispose(move || cleanup.close())?;
    let policy = surface.policy()?;
    denied(policy.check_script("https://cdn.example/app.js?rev=2", LIB.as_bytes()));
    denied(policy.check_script(CDN, b"other bytes"));
    denied(policy.check_script("https://app.example/app.js", LIB.as_bytes()));
    policy.check_script(&format!("{CDN}#same"), LIB.as_bytes())?;
    let vm = surface.vm()?;
    vm.eval_at::<()>(LIB, CDN)?;
    let work = session
        .next()?
        .expect("pinned third party runs in the admitted realm");
    assert_eq!(work.key, HapticsSelectionChanged);
    policy.deny(work.key);
    assert_eq!(session.next()?, None);
    session.complete(&work, NativeResult::Ok(Vec::new()))?;
    assert!(vm.eval::<bool>("[extensionResults.h1, extensionResults.h2].every(r=>r.status==='denied' && r.reason==='policy')")?);
    surface.load_script(APP, CDN)?;
    surface.vm()?.execute(LIB)?;
    assert!(surface.vm()?.eval::<bool>(
        "extensionResults.h1.status==='unavailable' && extensionResults.h1.reason==='unsupported'"
    )?);
    assert!(
        session
            .complete(&work, NativeResult::Ok(Vec::new()))
            .is_err()
    );
    assert_eq!(policy.require_live(), Err(PortError::Stale));
    Ok(())
}

#[cfg_attr(test, test)]
pub fn lifetime() -> PortResult<()> {
    let mut surface = Surface::new(7, VP)?;
    surface.load_script("globalThis.value=42", ORIGIN)?;
    let old = surface.policy()?;
    let callback = old.callback();
    let child = old.child(id(12), ORIGIN)?;
    let grandchild = child.child(id(13), "https://other.example")?;
    let opaque = child.opaque_child(id(14))?;
    assert_eq!(opaque.principal().origin, "null");
    assert!(!opaque.principal().top_level && opaque.principal().app.is_none());
    assert_eq!(opaque.storage(), Err(PortError::Denied));
    assert_eq!(opaque.cache(), Err(PortError::Denied));
    assert_eq!(opaque.check_lease(&lease()), Err(PortError::Denied));
    assert_eq!(
        opaque.check_script("http://app.example/x.js", b""),
        Err(PortError::Denied)
    );
    assert_eq!(
        opaque.callback().check(&child.opaque_child(id(15))?),
        Err(PortError::Stale)
    );
    let mut candidate = None;
    assert_eq!(
        surface.replace_with_policy(
            |id| DocumentPolicy::web(id, ORIGIN, "alice"),
            |vm, p| {
                candidate = Some(p.clone());
                vm.execute("globalThis.value=99")?;
                Err(PortError::Io)
            }
        ),
        Err(PortError::Io)
    );
    assert_eq!(candidate.unwrap().require_live(), Err(PortError::Stale));
    callback.check(&surface.policy()?)?;
    assert_eq!(surface.vm()?.eval::<u32>("value")?, 42);
    let same_numbers = DocumentPolicy::local(old.id())?;
    assert_eq!(callback.check(&same_numbers), Err(PortError::Stale));
    assert_eq!(
        surface.replace_with_policy(|_| Ok(old.clone()), |_, _| Ok(())),
        Err(PortError::Stale)
    );
    old.require_live()?;
    assert_eq!(surface.load_script("globalThis.value=8", ORIGIN)?, 4);
    let active = surface.policy()?;
    for retired in [&old, &child, &grandchild, &opaque] {
        assert_eq!(retired.require_live(), Err(PortError::Stale));
        assert_eq!(retired.callback().check(&active), Err(PortError::Stale));
        assert_eq!(
            retired.budget().reserve(Resource::PendingRequests, 1).err(),
            Some(PortError::Stale)
        );
    }
    assert_eq!(surface.vm()?.eval::<u32>("value")?, 8);
    drop(surface);
    assert_eq!(active.require_live(), Err(PortError::Stale));
    Ok(())
}

#[cfg_attr(test, test)]
pub fn partitions() -> PortResult<()> {
    let app = application()?;
    let first = app.admit(id(1), &lease(), "alice")?;
    let newer = app.admit(
        id(2),
        &ReleaseLease {
            release: "11".into(),
            token: 98,
            ..lease()
        },
        "alice",
    )?;
    assert_eq!(first.storage()?, newer.storage()?);
    assert_ne!(first.cache()?, newer.cache()?);
    let public = DocumentPolicy::web(id(3), "https://APP.example:443/one", "alice")?;
    let sub = first.child(id(4), "https://app.example/two")?;
    assert_eq!(sub.storage()?, public.storage()?);
    assert_ne!(first.storage()?, public.storage()?);
    for (url, account) in [
        ("https://app.example:444", "alice"),
        (ORIGIN, "bob"),
        ("https://other.example", "alice"),
        ("http://app.example", "alice"),
    ] {
        assert_ne!(
            public.storage()?,
            DocumentPolicy::web(id(5), url, account)?.storage()?
        );
    }
    denied(public.check_script("http://cdn.example/script", b""));
    public.check_script(CDN, b"unprivileged")?;
    for (app, channel) in [("other", "stable"), ("demo", "test")] {
        let other = ApplicationPolicy::new(app, channel, ORIGIN, "alice")?.admit(
            id(6),
            &ReleaseLease {
                app: app.into(),
                channel: channel.into(),
                ..lease()
            },
            "alice",
        )?;
        assert_ne!(first.storage()?, other.storage()?);
    }
    Ok(())
}

#[cfg_attr(test, test)]
pub fn limits() -> PortResult<()> {
    let quotas = Quotas {
        bytes: 16,
        requests: 1,
        pixels: 16,
        workers: 2,
    };
    let budget = Budget::new(quotas);
    for (r, count) in [
        (Resource::ResponseBytes, 16),
        (Resource::PendingRequests, 1),
        (Resource::DecodedPixels, 16),
        (Resource::Workers, 2),
    ] {
        let reservation = budget.reserve(r, count)?;
        assert_eq!(budget.reserve(r, 1).err(), Some(PortError::Quota));
        assert_eq!(budget.reserve(r, u64::MAX).err(), Some(PortError::Quota));
        drop(reservation);
        assert_eq!(budget.available(), quotas);
    }
    let mut parents = vec![DocumentPolicy::web(id(1), ORIGIN, "alice")?];
    for next in 2..=33 {
        parents.push(parents.last().unwrap().child(id(next), ORIGIN)?);
    }
    assert_eq!(
        parents.last().unwrap().child(id(34), ORIGIN).err(),
        Some(PortError::Quota)
    );
    parents[0].close();
    assert_eq!(
        parents.last().unwrap().require_live(),
        Err(PortError::Stale)
    );
    let vm = Vm::with_limits(
        Document::new(id(1), VP)?,
        Limits {
            heap_bytes: 16 << 20,
            stack_bytes: 256 << 10,
            turn_timeout: Duration::from_millis(150),
        },
    )?;
    for js in [
        "for (;;) {}",
        "(function r(){return 1+r()})()",
        "new ArrayBuffer(64*1024*1024)",
    ] {
        assert!(vm.execute(js).is_err(), "unbounded script: {js}");
        assert_eq!(vm.eval::<u32>("6*7")?, 42);
    }
    Ok(())
}

#[cfg_attr(test, test)]
pub fn frames() -> PortResult<()> {
    let root = DocumentPolicy::web(id(1), ORIGIN, "alice")?;
    let first = root.child(id(2), ORIGIN)?;
    let second = root.child(id(3), ORIGIN)?;
    let mut page = Surface::new(33, VP)?;
    page.replace_with_policy(
        |doc| first.child(doc, ORIGIN),
        |vm, _| {
            vm.set_script_base("https://app.example/")?;
            vm.register_worker(
                "https://app.example/w.js",
                "self.onmessage = e => postMessage(e.data)",
            )?;
            Ok(())
        },
    )?;
    let held = page.vm()?;
    let cap = root.budget().limits().workers;
    let permit = second.budget().reserve(Resource::Workers, cap - 1)?;
    held.execute("globalThis.worker = new Worker('w.js')")?;
    assert_eq!(root.budget().available().workers, 0);
    assert!(held.execute("new Worker('w.js')").is_err());
    drop(permit);
    first.close();
    assert!(held.execute("globalThis.bad = 1").is_err());
    assert_eq!(page.policy().err(), Some(PortError::Stale));
    let first = root.child(id(2), ORIGIN)?;
    let frames: Vec<_> = (4..130)
        .map(|n| first.child(id(n), ORIGIN))
        .collect::<PortResult<_>>()?;
    assert_eq!(second.child(id(130), ORIGIN).err(), Some(PortError::Quota));
    let bytes = root.budget().limits().bytes;
    let lease = first.budget().reserve(Resource::ResponseBytes, bytes)?;
    assert_eq!(
        frames[0].budget().reserve(Resource::ResponseBytes, 1).err(),
        Some(PortError::Quota)
    );
    assert_eq!(
        second.budget().reserve(Resource::ResponseBytes, 1).err(),
        Some(PortError::Quota)
    );
    first.close();
    assert!(
        frames
            .iter()
            .all(|p| p.require_live() == Err(PortError::Stale))
    );
    // Closing a frame does not magically free response buffers still held by the host.
    assert_eq!(root.budget().available().bytes, 0);
    drop(lease);
    let next = second.child(id(130), ORIGIN)?;
    let allocation = next.budget().reserve(Resource::ResponseBytes, bytes)?;
    drop(allocation);
    // The child VM is already revoked. Its worker releases the permit only on
    // actual thread exit, which is asynchronous relative to the caller.
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    while root.budget().available().workers != cap && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(2));
    }
    assert_eq!(root.budget().available(), root.budget().limits());
    Ok(())
}

#[cfg_attr(test, test)]
pub fn dom_limits() -> PortResult<()> {
    use domport_core::dom::DomLimits;
    let mut d = Document::new(id(1), VP)?;
    let root = d.body()?;
    let a = d.create_element("a")?;
    let b = d.create_element("b")?;
    let txt = d.create_text("ok")?;
    d.insert_before(root, a, None)?;
    d.insert_before(root, b, None)?;
    d.insert_before(a, txt, None)?;
    d.take_mutations();
    d.restrict(DomLimits {
        nodes: 7,
        attributes: 1,
        strings: 24,
        records: 1,
        journal: 96,
    })?;
    assert_eq!(d.create_fragment(), Err(PortError::Quota));
    assert_eq!(d.insert_before(b, txt, None), Err(PortError::Quota));
    assert_eq!(d.parent(txt)?, Some(a));
    assert!(d.children(b)?.is_empty() && d.mutations().is_empty());
    d.set_attribute_ns(a, "urn:a", "p:x", Some("1"))?;
    d.take_mutations();
    assert_eq!(
        d.set_attribute_ns(a, "urn:b", "p:x", Some("2")),
        Err(PortError::Quota)
    );
    assert_eq!(d.set_attribute(a, "id", Some("2")), Err(PortError::Quota));
    assert_eq!(d.attribute_ns(a, "urn:a", "x")?, Some("1"));
    d.set_attribute_ns(a, "urn:a", "x", None)?;
    d.take_mutations();
    assert_eq!(d.set_text(txt, &"x".repeat(32)), Err(PortError::Quota));
    assert_eq!(d.text_content(txt)?, "ok");
    assert_eq!(
        d.set_style_property(a, "color", "rgb(50, 60, 70)", ""),
        Err(PortError::Quota)
    );
    assert!(d.inline_style(a).is_none());
    d.set_attribute(a, "id", Some("go"))?;
    assert_eq!(d.set_text(txt, "change"), Err(PortError::Quota));
    assert_eq!(d.text_content(txt)?, "ok");
    d.take_mutations();
    d.set_text(txt, "next")?;
    assert_eq!(d.text_content(txt)?, "next");
    assert_eq!(d.restrict(DomLimits::default()), Err(PortError::Invalid));
    let mut ns_doc = Document::new(id(3), VP)?;
    ns_doc.restrict(DomLimits {
        nodes: 6,
        strings: 12,
        ..DomLimits::default()
    })?;
    let names = Vm::new(ns_doc)?;
    names.execute(r#"
        const ns = 'urn:éé';
        const one = document.createElementNS(ns,'x')
        if (one.namespaceURI!==ns) throw Error('foreign namespace')
        for (let i=0;i<12;i++) {
            let denied=false
            try { document.createElementNS(ns,'x') } catch(e) { denied=e.name==='QuotaExceededError' }
            if (!denied) throw Error('foreign namespace quota')
        }
        const two=document.createElementNS('http://www.w3.org/1999/xhtml','abc')
        if (two.localName!=='abc') throw Error('quota rejection leaked a node or bytes')
    "#)?;
    let mut observed = Document::new(id(2), VP)?;
    observed.restrict(DomLimits {
        records: 8,
        journal: 128,
        ..DomLimits::default()
    })?;
    let vm = Vm::new(observed)?;
    vm.execute(
        r#"
      const target = document.body
      const observer = new MutationObserver(()=>{})
      observer.observe(target, {attributes:true, attributeOldValue:true})
      for (let i=0; i<100; i++) target.setAttribute('id', String(i))
      const batch = observer.takeRecords()
      if (batch.length !== 100 || batch[99].oldValue !== '98' || target.id !== '99')
        throw Error('observer checkpoint lost records')
    "#,
    )?;
    vm.with_document(|d| {
        assert!(d.mutations().len() < 8);
        Ok(())
    })?;
    Ok(())
}
