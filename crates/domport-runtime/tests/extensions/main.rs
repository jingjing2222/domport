//! Real QuickJS, DOM, generated Rust and npm clients. The UI queue is
//! inspected here without claiming a physical haptic or permission prompt.
use domport_core::dom::Document;
use domport_runtime::{
    contract::{doubles::HostDouble, *},
    extensions::{MethodKey::*, *},
    vm::Vm,
};
use std::{cell::RefCell, rc::Rc};

const APP: &str = include_str!("app.js");
const INVOKE: &str = "testApp.haptic().then(value => globalThis.answer = value)";
const MANIFEST: &str = r#"{"format":1,"features":[
    {"id":"domport.haptics","major":1,"minMinor":0,"methods":[1],"required":false},
    {"id":"domport.ios.probe","major":1,"minMinor":0,"methods":[1],"required":false},
    {"id":"domport.android.probe","major":1,"minMinor":0,"methods":[1],"required":false}
]}"#;

fn requirements() -> Requirements {
    Requirements::parse(MANIFEST.as_bytes()).unwrap()
}

fn vm(generation: u64) -> Rc<Vm<Document>> {
    Rc::new(
        Vm::new(
            Document::new(
                DocumentId {
                    surface: 7,
                    generation,
                },
                Viewport {
                    width: 360.,
                    height: 800.,
                    scale: 3.,
                },
            )
            .unwrap(),
        )
        .unwrap(),
    )
}

fn host(target: Target) -> Host {
    let probe = if target == Target::Ios {
        IosProbePing
    } else {
        AndroidProbePing
    };
    Host {
        principal: Principal {
            app: Some("demo".into()),
            account: "alice".into(),
            origin: "https://app.example".into(),
            top_level: true,
        },
        target,
        allow_test_probes: true,
        registrations: vec![HapticsSelectionChanged, probe]
            .into_iter()
            .map(|key| Registration {
                key,
                major: 1,
                minor: 0,
                access: Access::Allowed,
            })
            .collect(),
        policy: None,
    }
}

fn app(vm: &Rc<Vm<Document>>, host: Host) -> ExtensionSession {
    ExtensionSession::load(vm, APP, host, &requirements()).unwrap()
}

fn run(session: &ExtensionSession) -> Invocation {
    session.next().unwrap().unwrap()
}

#[test]
fn same_bundle_both_platforms_queues_two_identical_actions_and_one_probe() -> PortResult<()> {
    for target in [Target::Ios, Target::Android] {
        let vm = vm(1);
        let session = app(&vm, host(target));
        assert_eq!(session.next()?, None);
        assert!(vm.eval::<bool>("testApp.haptic.isSupported() && testApp.ios.isSupported() !== testApp.android.isSupported()")?);
        assert_eq!(session.next()?, None);
        assert!(vm.eval::<bool>("typeof __dp_domport_haptics_v1_m1 === 'undefined' && !Object.getOwnPropertyNames(globalThis).some(k=>k.startsWith('__dp_'))")?);
        vm.execute("globalThis.count=0; testApp.checkExtensions().then(r=>{ globalThis.answer=r; count++ })")?;
        let first = run(&session);
        let second = run(&session);
        let probe = run(&session);
        assert_eq!(session.next()?, None);
        assert_eq!(first.key, HapticsSelectionChanged);
        assert_eq!(second.key, first.key);
        assert_eq!(first.call.handle, second.call.handle);
        assert_ne!(first.call.request, second.call.request);
        assert_ne!(first.call.handle, probe.call.handle);
        assert_eq!(first.call.method.scope, "haptics.selection");
        assert_eq!(first.call.document, vm.identity());
        assert!(first.call.payload.is_empty());
        assert_eq!(
            probe.key,
            if target == Target::Ios {
                IosProbePing
            } else {
                AndroidProbePing
            }
        );
        vm.collect_garbage()?;
        session.complete(&second, NativeResult::Failed("haptics.setting".into()))?;
        assert_eq!(
            session.complete(&second, NativeResult::Cancelled),
            Err(PortError::Stale)
        );
        session.complete(&probe, NativeResult::Ok("단말".as_bytes().into()))?;
        assert_eq!(vm.eval::<i32>("count")?, 0);
        session.complete(&first, NativeResult::Ok(vec![]))?;
        assert_eq!(vm.eval::<i32>("count")?, 1);
        assert!(vm.eval::<bool>("answer.h1.status==='ok' && Object.hasOwn(answer.h1,'value') && answer.h1.value===undefined && answer.h2.status==='failed' && answer.h2.code==='haptics.setting'")?);
        let (supported, missing) = if target == Target::Ios {
            ("i", "a")
        } else {
            ("a", "i")
        };
        assert!(vm.eval::<bool>(&format!(
            "answer.{supported}.value==='단말' && answer.{missing}.reason==='unsupported'"
        ))?);
    }
    Ok(())
}

#[test]
fn drop_in_either_order_with_unsettled_promises() -> PortResult<()> {
    for generation in 1..=24 {
        let vm = vm(generation);
        let session = app(&vm, host(Target::Ios));
        vm.execute("testApp.checkExtensions()")?;
        let call = run(&session);
        let weak = Rc::downgrade(&vm);
        if generation % 2 == 0 {
            drop(vm);
            assert_eq!(
                session.complete(&call, NativeResult::Cancelled),
                Err(PortError::Closed)
            );
        } else {
            drop(session);
            vm.execute(INVOKE)?;
            assert!(
                vm.eval::<bool>("answer.status==='cancelled' && !testApp.haptic.isSupported()")?
            );
            drop(vm);
        }
        assert!(weak.upgrade().is_none());
    }
    Ok(())
}

#[test]
fn denial_before_invocation_and_after_queueing_never_submits_to_the_ui() -> PortResult<()> {
    for (access, reason) in [
        (Access::PolicyDenied, "policy"),
        (Access::PermissionDenied, "permission"),
    ] {
        let vm = vm(1);
        let mut settings = host(Target::Ios);
        settings.registrations[0].access = access;
        let session = app(&vm, settings);
        // Support is a statement about registered versions, never permission.
        assert!(vm.eval::<bool>("testApp.haptic.isSupported()")?);
        let mut ui = HostDouble::default();
        vm.execute(INVOKE)?;
        assert!(!session.submit_next(&mut ui)?);
        assert!(vm.eval::<bool>(&format!(
            "answer.status==='denied' && answer.reason==='{reason}'"
        ))?);
        session.set_access(vm.identity(), HapticsSelectionChanged, Access::Allowed)?;
        vm.execute("globalThis.answer=undefined")?;
        vm.execute(INVOKE)?;
        session.set_access(vm.identity(), HapticsSelectionChanged, access)?;
        assert!(!session.submit_next(&mut ui)?);
        assert!(ui.calls.is_empty());
        assert!(vm.eval::<bool>(&format!(
            "answer.status==='denied' && answer.reason==='{reason}'"
        ))?);
    }
    Ok(())
}

fn haptic_grant(vm: &Vm<Document>, settings: &Host) -> (DocumentId, Principal, Method) {
    (
        vm.identity(),
        settings.principal.clone(),
        Method {
            capability: "domport.haptics".into(),
            major: 1,
            min_minor: 0,
            method: 1,
            scope: "haptics.selection".into(),
        },
    )
}

#[test]
fn dynamic_policy_rechecks_principal_scope_and_generation_on_dispatch_and_response()
-> PortResult<()> {
    let vm = vm(3);
    let mut settings = host(Target::Ios);
    let policy = Rc::new(RefCell::new(HostDouble::default()));
    let grant = haptic_grant(&vm, &settings);
    settings.policy = Some(policy.clone());
    let session = app(&vm, settings);
    let mut ui = HostDouble::default();
    for index in 0..5 {
        let mut wrong = grant.clone();
        match index {
            0 => wrong.0.generation += 1,
            1 => wrong.1.account = "bob".into(),
            2 => wrong.1.app = Some("untrusted".into()),
            3 => wrong.1.origin = "https://evil.example".into(),
            _ => wrong.2.scope = "probe.ping".into(),
        }
        policy.borrow_mut().grants = vec![wrong];
        vm.execute(INVOKE)?;
        assert!(!session.submit_next(&mut ui)?);
        assert!(vm.eval::<bool>("answer.reason==='policy'")?);
    }
    policy.borrow_mut().grants = vec![grant.clone()];
    vm.execute("globalThis.answer=undefined")?;
    vm.execute(INVOKE)?;
    assert!(vm.eval::<bool>("answer===undefined")?);
    policy.borrow_mut().grants.clear();
    assert!(!session.submit_next(&mut ui)?);
    assert!(ui.calls.is_empty());
    assert!(vm.eval::<bool>("answer.reason==='policy'")?);
    policy.borrow_mut().grants = vec![grant.clone()];
    vm.execute(INVOKE)?;
    let call = run(&session);
    policy.borrow_mut().grants.clear();
    session.complete(&call, NativeResult::Ok(vec![]))?;
    assert!(vm.eval::<bool>("answer.reason==='policy'")?);
    policy.borrow_mut().grants = vec![grant];
    session.close();
    assert!(policy.borrow().grants.is_empty());
    Ok(())
}

#[test]
fn missing_and_incompatible_optional_features_keep_the_rest_working() -> PortResult<()> {
    for mode in 0..5 {
        let vm = vm(1);
        let mut settings = host(Target::Ios);
        let mut manifest = requirements();
        match mode {
            0 => {
                settings.registrations.remove(0);
            }
            1 => {
                manifest.features.remove(0);
            }
            2 => {
                manifest.features[0].major = 2;
            }
            3 => {
                settings.registrations[0].major = 2;
            }
            _ => {
                manifest.features[0].min_minor = 2;
            }
        }
        let session = ExtensionSession::load(&vm, APP, settings, &manifest)?;
        assert!(vm.eval::<bool>("!testApp.haptic.isSupported() && testApp.ios.isSupported()")?);
        vm.execute(INVOKE)?;
        assert_eq!(session.next()?, None);
        let reason = if mode < 2 {
            "unsupported"
        } else {
            "incompatible"
        };
        assert!(vm.eval::<bool>(&format!(
            "answer.status==='unavailable' && answer.reason==='{reason}'"
        ))?);
        vm.execute("testApp.ios().then(r=>globalThis.answer=r)")?;
        session.cancel(&run(&session))?;
        assert!(vm.eval::<bool>("answer.status==='cancelled'")?);
    }
    Ok(())
}

#[test]
fn required_features_stop_before_any_script_but_do_not_require_user_permission() -> PortResult<()> {
    let vm = vm(1);
    for index in 0..4 {
        let mut manifest = requirements();
        manifest.features[0].required = true;
        match index {
            0 => manifest.features[0].major += 1,
            1 => manifest.features[0].min_minor += 1,
            2 => manifest.features[0].methods = vec![1, 99],
            _ => manifest.features[2].required = true,
        }
        let result = ExtensionSession::load(
            &vm,
            "globalThis.ran = true; throw 7",
            host(Target::Ios),
            &manifest,
        );
        assert_eq!(result.err(), Some(PortError::Incompatible));
    }
    let mut manifest = requirements();
    manifest.features[0].required = true;
    manifest.features[0].min_minor = 2;
    let mut settings = host(Target::Ios);
    settings.registrations[0].minor = 3;
    settings.registrations[0].access = Access::PermissionDenied;
    let session = ExtensionSession::load(&vm, APP, settings, &manifest)?;
    assert!(vm.eval::<bool>("typeof ran==='undefined' && testApp.haptic.isSupported()")?);
    vm.execute(INVOKE)?;
    assert!(vm.eval::<bool>("answer.reason==='permission'")?);
    assert_eq!(session.next()?, None);
    Ok(())
}

#[test]
fn ordinary_or_reused_realms_and_invalid_principals_are_denied() -> PortResult<()> {
    for source in [
        "",
        "globalThis.Function=()=>{globalThis.escaped=true}",
        "throw Error('first')",
    ] {
        let vm = vm(2);
        let _ = vm.execute(source);
        assert_eq!(
            ExtensionSession::load(&vm, APP, host(Target::Ios), &requirements()).err(),
            Some(PortError::Denied)
        );
        assert!(vm.eval::<bool>("typeof testApp==='undefined' && typeof escaped==='undefined'")?);
    }
    let vm = vm(2);
    for index in 0..7 {
        let mut settings = host(Target::Ios);
        match index {
            0 => settings.principal.app = None,
            1 => settings.principal.app = Some(" ".into()),
            2 => settings.principal.top_level = false,
            3 => settings.principal.origin = "http://app.example".into(),
            4 => settings.principal.origin = "https://app.example/path".into(),
            5 => settings.allow_test_probes = false,
            _ => settings.target = Target::Android,
        }
        assert_eq!(
            ExtensionSession::load(&vm, APP, settings, &requirements()).err(),
            Some(PortError::Denied)
        );
    }
    let session = app(&vm, host(Target::Ios));
    assert_eq!(
        ExtensionSession::load(&vm, APP, host(Target::Ios), &requirements()).err(),
        Some(PortError::Denied)
    );
    vm.execute(INVOKE)?;
    session.cancel(&run(&session))?;
    assert!(vm.eval::<bool>("answer.status==='cancelled'")?);
    Ok(())
}

#[test]
fn malformed_manifest_duplicate_registration_and_dynamic_argument_are_rejected() -> PortResult<()> {
    let mut settings = host(Target::Ios);
    settings.registrations.push(settings.registrations[0]);
    assert_eq!(settings.check(&requirements()), Err(PortError::Invalid));
    for bad in [
        MANIFEST.replace("domport.haptics", "domport.ios.probe"),
        MANIFEST.replace("domport.haptics", "domport.haptics()"),
        MANIFEST.replace("[1]", "[1,1]"),
        MANIFEST.replace("[1]", "[]"),
        MANIFEST.replace("[1]", "[0]"),
        MANIFEST.replace("\"format\":1", "\"format\":1,\"handle\":999"),
    ] {
        assert_eq!(
            Requirements::parse(bad.as_bytes()).err(),
            Some(PortError::Invalid)
        );
    }
    let vm = vm(1);
    let source = format!(
        "{APP}\n{}",
        r#"
      globalThis.seen=[]
      try { __dp_domport_haptics_v1_m1('domport.ios.probe') } catch (e) { seen.push(e.name) }
      testApp.haptic({method:1}).catch(e=>seen.push(e.name))
    "#
    );
    let session = ExtensionSession::load(&vm, &source, host(Target::Ios), &requirements())?;
    assert_eq!(vm.eval::<String>("seen.join(',')")?, "TypeError,TypeError");
    assert_eq!(session.next()?, None);
    Ok(())
}

#[test]
fn failed_startup_revokes_queued_work_and_cannot_be_reused() -> PortResult<()> {
    let vm = vm(1);
    let mut settings = host(Target::Ios);
    let policy = Rc::new(RefCell::new(HostDouble::default()));
    policy
        .borrow_mut()
        .grants
        .push(haptic_grant(&vm, &settings));
    settings.policy = Some(policy.clone());
    let script = format!("{APP}\ntestApp.haptic(); throw new Error('abort')");
    assert!(matches!(
        ExtensionSession::load(&vm, &script, settings, &requirements()),
        Err(PortError::Exception(_))
    ));
    assert!(policy.borrow().grants.is_empty());
    vm.execute(INVOKE)?;
    assert!(vm.eval::<bool>("answer.status==='cancelled'")?);
    assert_eq!(
        ExtensionSession::load(&vm, APP, host(Target::Ios), &requirements()).err(),
        Some(PortError::Denied)
    );
    Ok(())
}

#[test]
fn forged_replayed_and_old_generation_calls_do_not_consume_current_requests() -> PortResult<()> {
    let old_vm = vm(9);
    let old = app(&old_vm, host(Target::Ios));
    old_vm.execute(INVOKE)?;
    let stale = run(&old);
    old.close();
    let vm = vm(10);
    let session = app(&vm, host(Target::Ios));
    vm.execute(INVOKE)?;
    let call = run(&session);
    assert_ne!(call.call.handle, stale.call.handle);
    assert_eq!(
        old.complete(&stale, NativeResult::Ok(vec![])),
        Err(PortError::Closed)
    );
    assert_eq!(
        session.complete(&stale, NativeResult::Ok(vec![])),
        Err(PortError::Stale)
    );
    assert_eq!(
        session.cancel_request(old_vm.identity(), call.call.request),
        Err(PortError::Stale)
    );
    assert_eq!(
        session.set_access(old_vm.identity(), call.key, Access::PermissionDenied),
        Err(PortError::Stale)
    );
    assert_eq!(session.dispatched(vm.identity(), call.call.request)?, call);
    assert_eq!(
        session.dispatched(old_vm.identity(), call.call.request),
        Err(PortError::Stale)
    );
    for field in 0..11 {
        let mut forged = call.clone();
        match field {
            0 => forged.call.handle = 0,
            1 => forged.call.handle = stale.call.handle,
            2 => forged.call.document.surface += 1,
            3 => forged.call.document.generation -= 1,
            4 => forged.call.method.major += 1,
            5 => forged.call.method.min_minor += 1,
            6 => forged.call.method.capability = "domport.ios.probe".into(),
            7 => forged.call.method.method = 99,
            8 => forged.call.method.scope = "probe.ping".into(),
            9 => forged.call.payload.push(1),
            _ => forged.key = IosProbePing,
        }
        assert_eq!(
            session.complete(&forged, NativeResult::Ok(vec![])),
            Err(PortError::Stale)
        );
        assert_eq!(session.cancel(&forged), Err(PortError::Stale));
    }
    assert!(vm.eval::<bool>("typeof answer==='undefined'")?);
    session.cancel(&call)?;
    assert_eq!(session.cancel(&call), Err(PortError::Stale));
    assert_eq!(
        session.complete(&call, NativeResult::Ok(vec![])),
        Err(PortError::Stale)
    );
    assert_eq!(
        session.dispatched(vm.identity(), call.call.request),
        Err(PortError::Stale)
    );
    assert!(vm.eval::<bool>("answer.status==='cancelled'")?);
    assert!(old_vm.eval::<bool>("typeof answer==='undefined'")?);
    Ok(())
}

#[test]
fn regrant_rotates_handles_and_failed_submission_does_not_retry() -> PortResult<()> {
    let vm = vm(2);
    let session = app(&vm, host(Target::Android));
    vm.execute(INVOKE)?;
    let before = run(&session);
    session.set_access(vm.identity(), before.key, Access::PermissionDenied)?;
    assert!(vm.eval::<bool>("answer.status==='denied'")?);
    session.set_access(vm.identity(), before.key, Access::Allowed)?;
    vm.execute(INVOKE)?;
    let mut ui = HostDouble::default();
    assert!(session.submit_next(&mut ui)?);
    let after = ui.calls.values().next().unwrap().clone();
    assert_ne!(after.handle, before.call.handle);
    assert_eq!(
        session.complete(&before, NativeResult::Ok(vec![])),
        Err(PortError::Stale)
    );
    session.cancel_request(after.document, after.request)?;
    assert!(vm.eval::<bool>("answer.status==='cancelled'")?);
    ui.close(vm.identity());
    vm.execute(INVOKE)?;
    assert_eq!(session.submit_next(&mut ui), Err(PortError::Stale));
    assert!(vm.eval::<bool>("answer.status==='failed' && answer.code==='domport.submit'")?);
    assert_eq!(session.next()?, None);
    Ok(())
}

#[test]
fn host_payload_validation_and_reentrant_microtasks_use_the_live_dom() -> PortResult<()> {
    let vm = vm(1);
    let session = app(&vm, host(Target::Android));
    for result in [
        NativeResult::Ok(vec![0]),
        NativeResult::Failed("Exception at /private/host".into()),
    ] {
        vm.execute(INVOKE)?;
        session.complete(&run(&session), result)?;
        assert!(
            vm.eval::<bool>("answer.status==='failed' && answer.code==='domport.invalid_result'")?
        );
    }
    vm.execute("testApp.android().then(r=>globalThis.answer=r)")?;
    session.complete(&run(&session), NativeResult::Ok(vec![255]))?;
    assert!(vm.eval::<bool>("answer.code==='domport.invalid_result'")?);
    vm.execute(
        r#"
        const box = document.body.appendChild(document.createElement("div"))
        box.style.width = '150px'
        testApp.haptic().then(r=>{
            if (r.status==='ok') box.style.width=box.offsetWidth+25+'px'
            return testApp.android()
        }).then(r=>{globalThis.width=box.offsetWidth; globalThis.ping=r.value})
    "#,
    )?;
    assert!(vm.eval::<bool>("box.offsetWidth===150")?);
    session.complete(&run(&session), NativeResult::Ok(vec![]))?;
    let probe = run(&session);
    assert_eq!(probe.key, AndroidProbePing);
    session.complete(&probe, NativeResult::Ok(b"pong".to_vec()))?;
    assert!(vm.eval::<bool>("width===175 && ping==='pong'")?);
    Ok(())
}

#[test]
fn pending_limit_bounds_native_state_without_coalescing_or_losing_callbacks() -> PortResult<()> {
    let vm = vm(1);
    let session = app(&vm, host(Target::Ios));
    vm.execute("globalThis.outcomes=[]; for(let i=0;i<1025;i++) testApp.haptic().then(r=>outcomes.push(r))")?;
    assert!(vm.eval::<bool>("outcomes.length===1 && outcomes[0].code==='domport.busy'")?);
    let mut dispatched = 0;
    while let Some(call) = session.next()? {
        session.cancel(&call)?;
        dispatched += 1;
    }
    assert_eq!(dispatched, 1024);
    assert!(vm.eval::<bool>(
        "outcomes.length===1025 && outcomes.slice(1).every(r=>r.status==='cancelled')"
    )?);
    Ok(())
}
