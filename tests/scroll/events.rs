use super::*;
use domport_core::pointer::Phase;

fn fixture(js: &str) -> PortResult<(Vm<Document>, Sample)> {
    let vm = Vm::new(Document::new(
        DocumentId {
            surface: 7,
            generation: 1,
        },
        Viewport {
            width: 320.,
            height: 480.,
            scale: 2.,
        },
    )?)?;
    vm.execute(js)?;
    let revision = vm.with_document(|doc| {
        let batch = doc.flush()?.unwrap();
        doc.ack(1, batch.revision, true)?;
        Ok(batch.revision)
    })?;
    let hit = Tap {
        surface_id: 7,
        generation: 1,
        revision,
        view_id: 2,
        x: 18.,
        y: 19.,
        monotonic_ns: 10_000,
    };
    Ok((
        vm,
        Sample {
            hit,
            pointer: 1,
            phase: Phase::Down,
            device: Device::Touch,
            width: 8.,
            height: 8.,
            buttons: 1,
            pressure: 0.5,
        },
    ))
}

#[test]
fn offsets_use_the_transformed_targets_padding_edge_even_when_bubbling() -> PortResult<()> {
    let (vm, mut sample) = fixture(include_str!("assets/offsets.js"))?;
    for (x, y) in [(30., 39.), (8., 9.)] {
        sample.hit.x = x;
        sample.hit.y = y;
        sample.phase = Phase::Down;
        sample.buttons = 1;
        vm.pointer(sample)?;
        sample.phase = Phase::Up;
        sample.buttons = 0;
        vm.pointer(sample)?;
    }
    assert_eq!(
        vm.eval::<String>("JSON.stringify(offsets)")?,
        "[[true,5,7],[true,-6,-3]]"
    );
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

const BOUNDARIES: &str = include_str!("assets/boundaries.js");

#[test]
fn nested_contact_enters_each_ancestor_and_leaves_in_reverse_order() -> PortResult<()> {
    for (phase, end) in [(Phase::Up, "up"), (Phase::Cancel, "cancel")] {
        let (vm, mut sample) = fixture(BOUNDARIES)?;
        sample.hit.view_id = 3;
        vm.pointer(sample)?;
        sample.phase = phase;
        sample.buttons = 0;
        sample.pressure = 0.;
        vm.pointer(sample)?;
        assert_eq!(
            vm.eval::<String>("boundaryTrace.join('|')")?,
            include_str!("assets/boundaries.txt")
                .trim()
                .replace("|up:child:", &format!("|{end}:child:"))
        );
        assert!(vm.take_diagnostics().is_empty());
    }
    Ok(())
}

#[test]
fn changing_capture_crosses_only_unshared_element_boundaries() -> PortResult<()> {
    let (vm, mut sample) = fixture(BOUNDARIES)?;
    vm.execute("child.onpointerdown = e => peer.setPointerCapture(e.pointerId)")?;
    sample.hit.view_id = 3;
    vm.pointer(sample)?;
    sample.phase = Phase::Move;
    vm.pointer(sample)?;
    vm.pointer(sample)?;
    vm.execute("peer.releasePointerCapture(1)")?;
    vm.pointer(sample)?;
    sample.phase = Phase::Up;
    sample.buttons = 0;
    sample.pressure = 0.;
    vm.pointer(sample)?;
    assert_eq!(
        vm.eval::<String>("boundaryTrace.join('|')")?,
        concat!(
            "over:child:-|enter:html:-|enter:body:-|enter:panel:-|enter:child:-|down:child:-|",
            "out:child:peer|leave:child:peer|over:peer:child|enter:peer:child|move:peer:-|move:peer:-|",
            "out:peer:child|leave:peer:child|over:child:peer|enter:child:peer|move:child:-|",
            "up:child:-|out:child:-|leave:child:-|leave:panel:-|leave:body:-|leave:html:-"
        )
    );
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn capture_handoffs_recheck_the_pending_target_after_lost_listeners() -> PortResult<()> {
    for (mode, suffix) in [
        ("detach", "lost@document|move@h|up@h"),
        ("replace", "lost@document|got@b+|move@b+|up@b+|lost@b"),
        ("switch", "lost@a|got@b+|move@b+|up@b+|lost@b"),
        ("pending", "move@h|up@h"),
        ("during", "lost@a|move@h|up@h"),
        ("release", "lost@a|move@h|up@h"),
    ] {
        let (vm, mut sample) = fixture(include_str!("assets/capture.js"))?;
        sample.device = Device::Mouse;
        vm.pointer(sample)?;
        sample.phase = Phase::Move;
        let prefix = if mode == "pending" {
            ""
        } else {
            vm.pointer(sample)?;
            "got@a+|move@a+|"
        };
        vm.execute(&format!("changeCapture('{mode}')"))?;
        assert_eq!(
            vm.eval::<String>("capLog.join('|')")?,
            prefix.trim_end_matches('|'),
            "unexpected synchronous capture event for {mode}"
        );
        vm.pointer(sample)?;
        sample.phase = Phase::Up;
        sample.buttons = 0;
        sample.pressure = 0.;
        vm.pointer(sample)?;
        assert_eq!(
            vm.eval::<String>("capLog.join('|')")?,
            format!("{prefix}{suffix}"),
            "{mode}"
        );
        assert!(vm.take_diagnostics().is_empty());
    }
    Ok(())
}

#[test]
fn pen_contact_captures_across_hits_without_sending_legacy_touch_events() -> PortResult<()> {
    for (device, release, expected) in [
        (Device::Pen, false, "pen:true|got:a|move:a|up:a|lost:a"),
        (Device::Pen, true, "pen:true|move:b|up:b"),
        (Device::Mouse, false, "mouse:false|move:b|up:b"),
        (
            Device::Touch,
            false,
            "touch:true|start|got:a|move:a|touch|up:a|end|lost:a",
        ),
    ] {
        let (vm, mut input) = fixture(
            r#"
            const trace = []
            const [a, b] = ['a', 'b'].map(id => {
                const el = document.createElement('div')
                el.id = id
                el.style.height = '48px'
                document.body.append(el)
                el.ongotpointercapture = () => trace.push('got:' + id)
                el.onlostpointercapture = () => trace.push('lost:' + id)
                el.onpointermove = () => trace.push('move:' + id)
                el.onpointerup = () => trace.push('up:' + id)
                return el
            })
            a.onpointerdown = e => {
                trace.push(e.pointerType + ':' + a.hasPointerCapture(e.pointerId))
                if (globalThis.drop) a.releasePointerCapture(e.pointerId)
            }
            a.ontouchstart = () => trace.push('start')
            a.ontouchmove = () => trace.push('touch')
            a.ontouchend = () => trace.push('end')
        "#,
        )?;
        input.device = device;
        if release {
            vm.execute("globalThis.drop = true")?;
        }
        vm.pointer(input)?;
        input.hit.y = 62.;
        input.hit.view_id = 3;
        input.phase = Phase::Move;
        vm.pointer(input)?;
        input.phase = Phase::Up;
        input.buttons = 0;
        input.pressure = 0.;
        vm.pointer(input)?;
        assert_eq!(vm.eval::<String>("trace.join('|')")?, expected);
        assert!(!vm.eval::<bool>("a.hasPointerCapture(1) || b.hasPointerCapture(1)")?);
        assert!(vm.take_diagnostics().is_empty());
    }
    Ok(())
}

#[test]
fn capture_requests_inside_got_apply_on_the_next_sample_without_losing_notifications()
-> PortResult<()> {
    for device in [Device::Mouse, Device::Pen] {
        for (mode, suffix) in [
            ("release", "lost@a|move@h|up@h"),
            ("transfer", "lost@a|got@b+|move@b+|up@b+|lost@b"),
        ] {
            let (vm, mut sample) = fixture(include_str!("assets/capture.js"))?;
            vm.execute(&format!("duringGain('{mode}')"))?;
            sample.device = device;
            vm.pointer(sample)?;
            sample.phase = Phase::Move;
            vm.pointer(sample)?;
            // hasPointerCapture reports the new pending state, even though
            // the transfer cannot retarget the sample being dispatched.
            assert_eq!(vm.eval::<String>("capLog.join('|')")?, "got@a+|move@a");
            assert_eq!(
                vm.eval::<bool>("b.hasPointerCapture(contactId)")?,
                mode == "transfer"
            );
            vm.pointer(sample)?;
            sample.phase = Phase::Up;
            sample.buttons = 0;
            sample.pressure = 0.;
            vm.pointer(sample)?;
            assert_eq!(
                vm.eval::<String>("capLog.join('|')")?,
                format!("got@a+|move@a|{suffix}")
            );
            assert!(vm.take_diagnostics().is_empty());
        }
    }
    Ok(())
}

#[test]
fn capture_retargets_then_cancels_once_without_a_default_click() -> PortResult<()> {
    let (vm, mut sample) = fixture(
        r#"
        const trace = [], a = document.createElement("div"), b = document.createElement("div")
        a.style.height = b.style.height = '40px'
        document.body.append(a, b)
        a.onpointerdown = e => {
          trace.push([e.type, e.isTrusted, e.pointerId, e.pointerType, e.isPrimary, e.clientX, e.clientY].join(':'))
          b.setPointerCapture(e.pointerId)
          trace.push(b.hasPointerCapture(e.pointerId))
        }
        a.ontouchstart = e => trace.push(e.touches.length, e.targetTouches[0].target === a)
        b.ongotpointercapture = b.onpointercancel = b.onlostpointercapture = e => trace.push(e.type)
        b.onpointermove = e => trace.push(e.type, e.target === b)
        a.ontouchcancel = e => trace.push(e.type, e.touches.length)
        a.onclick = () => trace.push('UNEXPECTED')
    "#,
    )?;
    assert!(vm.pointer(sample)?);
    sample.phase = Phase::Move;
    vm.pointer(sample)?;
    sample.phase = Phase::Cancel;
    sample.buttons = 0;
    vm.pointer(sample)?;
    assert!(!vm.click(sample.hit)?);
    assert_eq!(vm.pointer(sample), Err(PortError::Stale));
    assert_eq!(
        vm.eval::<String>("trace.join('|')")?,
        "pointerdown:true:1:touch:true:18:19|true|1|true|gotpointercapture|pointermove|true|pointercancel|touchcancel|0|lostpointercapture"
    );
    assert!(vm.eval::<bool>("!b.hasPointerCapture(1)")?);
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn removing_the_pressed_view_cancels_the_contact_and_releases_its_pointer_id() -> PortResult<()> {
    let (vm, mut sample) = fixture(
        r#"
        const trace = [], a = document.createElement('div'), b = document.createElement('div')
        a.style.height = b.style.height = '40px'
        document.body.append(a, b)
        a.onpointerdown = e => { trace.push(e.isPrimary); a.remove() }
        a.onpointerup = a.onclick = () => trace.push('UNEXPECTED')
        a.onpointercancel = e => trace.push(e.type, e.buttons, e.pressure)
        a.ontouchcancel = e => trace.push(e.type, e.touches.length)
        b.onpointerdown = e => trace.push(e.type, e.isPrimary)
        b.onpointerup = e => trace.push(e.type)
        "#,
    )?;
    vm.pointer(sample)?;
    sample.phase = Phase::Up;
    sample.hit.monotonic_ns += 100;
    vm.pointer(sample)?;
    assert_eq!(vm.pointer(sample), Err(PortError::Stale));
    sample.hit.view_id = 3;
    sample.phase = Phase::Down;
    sample.hit.monotonic_ns += 100;
    vm.pointer(sample)?;
    sample.phase = Phase::Up;
    sample.buttons = 0;
    sample.pressure = 0.;
    vm.pointer(sample)?;
    assert_eq!(
        vm.eval::<String>("trace.join('|')")?,
        "true|pointercancel|0|0|touchcancel|0|pointerdown|true|pointerup"
    );
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn tap_activation_and_prevent_default_have_one_owner() -> PortResult<()> {
    let (vm, mut sample) = fixture(
        r#"
        const trace = [], input = document.createElement('input')
        input.type = 'checkbox'
        input.style.height = '36px'
        document.body.append(input)
        for (const name of ['click', 'input', 'change']) input.addEventListener(name, e => trace.push(e.type, input.checked))
        input.addEventListener('click', e => e.preventDefault(), {once:true})
    "#,
    )?;
    vm.pointer(sample)?;
    sample.phase = Phase::Up;
    sample.buttons = 0;
    vm.pointer(sample)?;
    assert!(!vm.click(sample.hit)?);
    assert!(!vm.eval::<bool>("input.checked")?);
    assert!(vm.click(sample.hit)?);
    assert!(vm.eval::<bool>("input.checked && input === document.activeElement")?);
    assert_eq!(
        vm.eval::<String>("trace.join('|')")?,
        "click|true|click|true|input|true|change|true"
    );
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn separate_touches_release_capture_and_passive_handlers_cannot_cancel() -> PortResult<()> {
    let (vm, mut one) = fixture(
        r#"
        const panel = document.createElement('div'), trace = []
        panel.style.height = '90px'
        document.body.append(panel)
        panel.addEventListener('touchstart', e => { e.preventDefault(); trace.push(e.touches.length,e.defaultPrevented) }, {passive:true})
        panel.onpointerdown = e => { trace.push(e.isPrimary); panel.releasePointerCapture(e.pointerId) }
        panel.ontouchend = e => trace.push(e.changedTouches[0].identifier, e.touches.length)
        panel.ongotpointercapture = () => trace.push('unexpected capture')
    "#,
    )?;
    let mut two = one;
    two.pointer = 2;
    assert!(vm.pointer(one)?);
    assert!(vm.pointer(two)?);
    one.phase = Phase::Up;
    two.phase = Phase::Up;
    assert!(vm.pointer(two)?);
    assert!(vm.pointer(one)?);
    assert_eq!(
        vm.eval::<String>("trace.join('|')")?,
        "true|1|false|false|2|false|2|1|1|0"
    );
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn mobile_fixture_uses_inverse_coordinates_and_reports_native_inertia() -> PortResult<()> {
    let (vm, mut pointer) = fixture(include_str!("assets/fixture.js"))?;
    vm.enable_native_scroll()?;
    let mut sequence = 0;
    let mut hit = pointer.hit;
    let revision = vm.with_document(|doc| {
        if let Some(batch) = doc.flush()? {
            doc.ack(1, batch.revision, true)?;
        }
        Ok(doc.applied_revision())
    })?;
    hit.revision = revision;
    let plan = vm.input_plan(Ok)?.unwrap();
    assert_eq!(&plan[0..4], b"DPS2");
    let mut send = |id, phase, x, y| {
        pointer.hit = Tap {
            view_id: id,
            x,
            y,
            ..hit
        };
        pointer.phase = phase;
        pointer.buttons = if matches!(phase, Phase::Up | Phase::Cancel) {
            0
        } else {
            1
        };
        vm.pointer(pointer)
    };
    let mut scroll = |id, y, done| {
        sequence += 1;
        vm.native_scroll(
            Tap {
                view_id: id,
                x: 0.,
                y,
                ..hit
            },
            sequence,
            done,
        )
    };
    send(4, Phase::Down, 150., 104.)?;
    send(4, Phase::Move, 150., 58.)?;
    send(4, Phase::Up, 150., 58.)?;
    send(6, Phase::Down, 150., 204.)?;
    send(6, Phase::Cancel, 150., 160.)?;
    scroll(5, 121., false)?;
    // A native position arrives between down and up. The original trusted
    // target remains captured, and canceling mousedown suppresses focus once.
    for offset in [122., 123.] {
        send(6, Phase::Down, 85., 170.)?;
        scroll(5, offset, false)?;
        send(6, Phase::Up, 85., 170.)?;
        vm.click(Tap {
            view_id: 6,
            x: 85.,
            y: 170.,
            ..hit
        })?;
    }
    scroll(5, 123., true)?;
    assert_eq!(
        vm.eval::<String>("JSON.stringify(stats.nestedFocus)")?,
        "[false,true]"
    );
    assert_eq!(
        vm.eval::<String>("JSON.stringify(stats.nestedHits)")?,
        "[[171,121],[172,122]]"
    );
    send(7, Phase::Down, 120., 264.)?;
    send(7, Phase::Up, 120., 264.)?;
    vm.click(Tap {
        view_id: 7,
        x: 120.,
        y: 264.,
        ..hit
    })?;
    assert_eq!(vm.eval::<String>("stats.hit.join(',')")?, "120,264,40,16");
    assert_eq!(vm.eval::<String>("stats.clickPoint.join(',')")?, "120,264");
    assert!(vm.input_plan(Ok)?.is_some());
    scroll(5, 37., false)?;
    scroll(5, 37., true)?;
    send(10, Phase::Down, 150., 380.)?;
    send(10, Phase::Cancel, 150., 320.)?;
    scroll(2, 183., false)?;
    scroll(2, 225., false)?;
    scroll(2, 225., true)?;
    assert!(
        vm.eval::<bool>(
            r#"
        stats.focus && stats.clicks===1 && stats.cancelled===2 && stats.touchCancelled===2 &&
        stats.capture===1 && stats.moved===1 && stats.released===1 && stats.beforeOuter===0 &&
        stats.afterScript===37 && stats.stickyError===0 && stats.finalPosition===225 &&
        stats.blockedMs>=200 && stats.output===1
    "#
        )?,
        "{}",
        vm.eval::<String>("JSON.stringify(stats)")?
    );
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn cancelable_touch_and_radio_activation_defer_focus_and_restore_the_previous_group()
-> PortResult<()> {
    let (vm, mut input) = fixture(
        r#"
        const trace = [], next = document.createElement('input'), old = document.createElement('input')
        for (const el of [next,old]) {
            el.type='radio'
            el.name='group'
            el.style.height='44px'
            document.body.append(el)
        }
        old.checked=true
        next.addEventListener('touchstart', e => { trace.push('touch'); e.preventDefault() }, {once:true})
        next.addEventListener('click', e => { trace.push(next.checked,old.checked); e.preventDefault() }, {once:true})
        next.oninput = () => trace.push('input')
        next.onchange = () => trace.push('change')
    "#,
    )?;
    assert!(!vm.pointer(input)?);
    input.phase = Phase::Up;
    input.buttons = 0;
    assert!(!vm.pointer(input)?);
    assert!(!vm.click(input.hit)?);
    assert!(vm.eval::<bool>("old.checked && !next.checked && document.activeElement !== next && trace.join() === 'touch'")?);
    assert!(!vm.click(input.hit)?);
    assert!(
        vm.eval::<bool>("old.checked && !next.checked && trace.join() === 'touch,true,false'")?
    );
    assert!(vm.click(input.hit)?);
    assert!(vm.eval::<bool>(
        "!old.checked && next.checked && trace.join() === 'touch,true,false,input,change'"
    )?);
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn radio_activation_uses_explicit_form_owners_during_click_and_rollback() -> PortResult<()> {
    let (vm, input) = fixture(include_str!("assets/radios.js"))?;
    assert!(vm.eval::<bool>("next.form === old.form && separate.form !== old.form")?);
    assert_eq!(vm.eval::<String>("choices().join()")?, "false,true,true");
    assert!(!vm.click(input.hit)?);
    assert_eq!(
        vm.eval::<String>("duringClick[0].join()")?,
        "true,false,true"
    );
    assert_eq!(vm.eval::<String>("choices().join()")?, "false,true,true");
    assert!(vm.click(input.hit)?);
    assert_eq!(
        vm.eval::<String>("duringClick[1].join()")?,
        "true,false,true"
    );
    assert_eq!(vm.eval::<String>("choices().join()")?, "true,false,true");
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn canceled_radio_click_rechecks_the_inclusive_group_in_its_own_tree() -> PortResult<()> {
    let (vm, _) = fixture(include_str!("assets/detached.js"))?;
    for root in ["section", "fragment", "input"] {
        assert_eq!(
            vm.eval::<String>(&format!("detachedRollback('{root}')"))?,
            "true,false,true|false,true,true|true,false,true",
            "{root}"
        );
    }
    // HTML's legacy canceled activation checks the group again after
    // dispatch. An old peer that left the group must not be reselected.
    for edit in ["name", "tree", "target", "form", "type"] {
        assert_eq!(
            vm.eval::<String>(&format!("detachedRollback('section','{edit}')"))?,
            "true,false,true|false,true,true|false,false,true",
            "{edit}"
        );
    }
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

fn activate_in_fieldset(
    parent: &str,
    listener: &str,
    touch: bool,
) -> PortResult<(Vm<Document>, bool)> {
    let setup = format!(
        "{}\n{parent}.append(control); {listener}",
        include_str!("assets/disabled.js")
    );
    let (vm, mut input) = fixture(&setup)?;
    input.hit.view_id = vm.with_document(|doc| {
        let node = doc.query_selector(doc.body()?, "#subject")?.unwrap();
        Ok(doc.applied_view(node)?.unwrap())
    })?;
    if touch {
        vm.pointer(input)?;
        input.phase = Phase::Up;
        input.buttons = 0;
        vm.pointer(input)?;
    }
    let accepted = vm.click(input.hit)?;
    Ok((vm, accepted))
}

#[test]
fn disabled_fieldset_skips_trusted_click_and_focus_except_in_first_legend() -> PortResult<()> {
    // The compatibility mouse gate runs before the shared activation gate.
    // A trusted click without a preceding pointer sequence must test the latter too.
    for (parent, enabled, touch) in [
        ("fieldset", false, false),
        ("second", false, false),
        ("first", true, false),
        ("fieldset", false, true),
        ("second", false, true),
        ("first", true, true),
    ] {
        let (vm, accepted) = activate_in_fieldset(parent, "", touch)?;
        assert_eq!(accepted, enabled, "{parent} touch={touch}");
        assert_eq!(
            vm.eval::<bool>("document.activeElement === control")?,
            touch && enabled
        );
        assert_eq!(
            vm.eval::<String>("mouseLog.join('|')")?,
            if touch && enabled {
                "mousemove:true|mousedown:true|mouseup:true"
            } else {
                ""
            },
            "{parent} touch={touch}"
        );
        let state = vm.eval::<String>("take()")?;
        if enabled {
            assert_eq!(
                state,
                "true/false/false/click:true:true|input:true:true|change:true:true"
            );
        } else {
            assert_eq!(state, "false/false/true/");
        }
        assert!(vm.take_diagnostics().is_empty());
    }
    Ok(())
}

#[test]
fn compatibility_handlers_can_move_a_control_out_of_the_first_legend() -> PortResult<()> {
    for phase in ["mousedown", "focus", "mouseup"] {
        let (vm, accepted) = activate_in_fieldset("first", &format!("moveOn('{phase}')"), true)?;
        assert!(vm.eval::<bool>("control.parentNode === second")?, "{phase}");
        assert!(!accepted, "{phase}");
        assert_eq!(
            vm.eval::<String>("mouseLog.join('|')")?,
            if phase == "mouseup" {
                "mousemove:true|mousedown:true|mouseup:true"
            } else {
                "mousemove:true|mousedown:true"
            },
            "{phase}"
        );
        assert_eq!(vm.eval::<String>("take()")?, "false/false/true/", "{phase}");
        assert!(vm.take_diagnostics().is_empty());
    }
    Ok(())
}

#[test]
fn inherited_disabled_state_is_live_for_scripted_focus_and_click() -> PortResult<()> {
    let (vm, _) = fixture(include_str!("assets/disabled.js"))?;
    vm.execute("second.append(control); control.focus()")?;
    assert!(!vm.eval::<bool>("document.activeElement === control")?);
    vm.execute("control.click()")?;
    assert_eq!(vm.eval::<String>("take()")?, "false/false/true/");
    vm.execute("first.append(control); control.focus(); control.click()")?;
    assert!(vm.eval::<bool>("document.activeElement === control")?);
    assert_eq!(
        vm.eval::<String>("take()")?,
        "true/false/false/click:true:false|input:true:true|change:true:true"
    );
    vm.execute("control.disabled=true; control.click()")?;
    assert_eq!(vm.eval::<String>("take()")?, "true/true/true/");
    vm.execute(
        "control.disabled=false; fieldset.disabled=false; second.append(control); control.click()",
    )?;
    assert_eq!(
        vm.eval::<String>("take()")?,
        "false/false/false/click:false:false|input:false:true|change:false:true"
    );
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn checkbox_activation_notifies_even_when_a_click_listener_resets_its_value() -> PortResult<()> {
    let (vm, input) = fixture(include_str!("assets/reset.js"))?;
    vm.click(input.hit)?;
    assert_eq!(
        vm.eval::<String>("takeActivation()")?,
        "click:1:1|input:0:1|change:0:1"
    );
    assert_eq!(
        vm.eval::<String>("resetCases()")?,
        concat!(
            "click:1:0|input:0:1|change:0:1/click:0:0/click:0:0/",
            "click:1:0|input:0:1|change:0:1//click:1:0|input:0:1|change:0:1/",
            "false/click:1:0/click:1:0/click:1:0"
        )
    );
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn scripted_checkbox_cancels_mixed_state_and_limits_reentry_to_the_same_control() -> PortResult<()>
{
    let (vm, _) = fixture(include_str!("assets/disabled.js"))?;
    vm.execute(
        r#"
        first.append(control)
        control.setAttribute('type','ChEcKbOx')
        control.indeterminate = true
        const peer = document.createElement('input')
        peer.type = 'checkbox'
        document.body.append(peer)
        const phases = []
        control.addEventListener('click', event => {
            phases.push([control.checked, control.indeterminate, event.isTrusted].join(':'))
            peer.click()
            control.click()
            event.preventDefault()
        }, { once:true })
        control.click()
    "#,
    )?;
    assert_eq!(vm.eval::<String>("phases.join()")?, "true:false:false");
    assert_eq!(
        vm.eval::<String>("take()")?,
        "false/false/false/click:true:false"
    );
    assert!(vm.eval::<bool>("control.indeterminate && peer.checked")?);
    vm.execute("control.click()")?;
    assert!(vm.eval::<bool>("control.checked && !control.indeterminate")?);
    assert_eq!(
        vm.eval::<String>("take()")?,
        "true/false/false/click:true:false|input:true:true|change:true:true"
    );
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[path = "activation.rs"]
mod activation;
