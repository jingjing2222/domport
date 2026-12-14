use super::*;

fn login_button() -> PortResult<(Vm<Document>, Sample)> {
    let (vm, mut input) = fixture(include_str!("assets/touch-activation.js"))?;
    input.hit.view_id = vm.with_document(|doc| {
        let node = doc.query_selector(doc.body()?, "#submit")?.unwrap();
        Ok(doc.applied_view(node)?.unwrap())
    })?;
    input.hit.y = 62.;
    assert!(vm.eval::<bool>("document.activeElement === editor")?);
    Ok((vm, input))
}

fn release(vm: &Vm<Document>, input: &mut Sample) -> PortResult<()> {
    input.phase = Phase::Up;
    input.buttons = 0;
    vm.pointer(*input)?;
    Ok(())
}

#[test]
fn touch_focus_waits_for_the_native_tap_after_release() -> PortResult<()> {
    let (vm, mut input) = login_button()?;
    vm.execute("editor.addEventListener('blur', () => { editor.style.width = '180px' })")?;
    vm.pointer(input)?;
    input.phase = Phase::Move;
    input.hit.monotonic_ns += 50_000_000;
    vm.pointer(input)?;
    // A mobile display can present a frame between press and release. A focus
    // change here invalidates the very tap that was supposed to cause it.
    assert!(vm.with_document(|doc| Ok(doc.flush()?.is_none()))?);
    assert!(vm.eval::<bool>("document.activeElement === editor")?);
    input.hit.monotonic_ns += 60_000_000;
    release(&vm, &mut input)?;
    assert_eq!(
        vm.eval::<String>("trace.join('|')")?,
        "pointerdown|touchstart|pointerup|touchend"
    );
    assert!(vm.eval::<bool>("document.activeElement === editor")?);
    assert!(!vm.click(input.hit)?);
    assert_eq!(
        vm.eval::<String>("trace.join('|')")?,
        "pointerdown|touchstart|pointerup|touchend|mousemove|mousedown|blur|mouseup|click"
    );
    assert!(vm.eval::<bool>("document.activeElement === submit")?);
    assert!(vm.with_document(|doc| Ok(doc.flush()?.is_some()))?);
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn touch_mouse_compatibility_obeys_each_cancellation_boundary() -> PortResult<()> {
    for (cancel, suffix) in [
        ("touchstart", ""),
        ("touchend", ""),
        ("pointerdown", "|click"),
        ("mousedown", "|mousemove|mousedown|mouseup|click"),
    ] {
        let (vm, mut input) = login_button()?;
        vm.execute(&format!("block = '{cancel}'"))?;
        vm.pointer(input)?;
        release(&vm, &mut input)?;
        assert!(!vm.click(input.hit)?);
        assert_eq!(
            vm.eval::<String>("trace.join('|')")?,
            format!("pointerdown|touchstart|pointerup|touchend{suffix}"),
            "{cancel}"
        );
        assert!(vm.eval::<bool>("document.activeElement === editor")?);
        assert!(vm.take_diagnostics().is_empty());
    }
    Ok(())
}

#[test]
fn canceled_touch_does_not_blur_the_editor_or_send_mouse_input() -> PortResult<()> {
    let (vm, mut input) = login_button()?;
    vm.pointer(input)?;
    input.phase = Phase::Cancel;
    input.buttons = 0;
    vm.pointer(input)?;
    assert!(!vm.click(input.hit)?);
    assert_eq!(
        vm.eval::<String>("trace.join('|')")?,
        "pointerdown|touchstart"
    );
    assert!(vm.eval::<bool>("document.activeElement === editor")?);
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn pen_and_mouse_still_focus_on_press() -> PortResult<()> {
    for device in [Device::Pen, Device::Mouse] {
        let (vm, mut input) = login_button()?;
        input.device = device;
        vm.pointer(input)?;
        assert_eq!(
            vm.eval::<String>("trace.join('|')")?,
            "pointerdown|mousedown|blur"
        );
        assert!(vm.eval::<bool>("document.activeElement === submit")?);
        release(&vm, &mut input)?;
        assert!(!vm.click(input.hit)?);
        assert_eq!(
            vm.eval::<String>("trace.join('|')")?,
            "pointerdown|mousedown|blur|pointerup|mouseup|click"
        );
        assert!(vm.take_diagnostics().is_empty());
    }
    Ok(())
}

#[test]
fn touch_mouse_events_use_release_coordinates_and_consume_the_contact_once() -> PortResult<()> {
    let (vm, mut input) = login_button()?;
    vm.execute(
        r#"
        const states = []
        for (const k of ['mousemove','mousedown','mouseup']) submit.addEventListener(k, e => {
            states.push([e.clientX, e.clientY, e.button, e.buttons].join(':'))
        })
    "#,
    )?;
    vm.pointer(input)?;
    input.hit.x += 2.;
    input.hit.y += 1.;
    release(&vm, &mut input)?;
    assert!(!vm.click(input.hit)?);
    assert!(!vm.click(input.hit)?);
    assert_eq!(
        vm.eval::<String>("states.join('|')")?,
        "20:63:0:0|20:63:0:1|20:63:0:0"
    );
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn activation_stops_if_a_mouse_handler_replaces_or_disables_the_control() -> PortResult<()> {
    for event in ["mousemove", "mousedown", "mouseup"] {
        for edit in [
            "submit.replaceWith(submit.cloneNode(true))",
            "submit.disabled = true",
        ] {
            let (vm, mut input) = login_button()?;
            vm.execute(&format!(
                "submit.addEventListener('{event}', () => {{ {edit} }});
                 document.addEventListener('click', () => trace.push('bubbled'))"
            ))?;
            vm.pointer(input)?;
            release(&vm, &mut input)?;
            assert!(!vm.click(input.hit)?);
            assert_eq!(
                vm.eval::<String>("trace.at(-1)")?,
                event,
                "{event} / {edit}"
            );
            assert!(vm.take_diagnostics().is_empty());
        }
    }
    Ok(())
}

#[test]
fn touch_click_bubbles_along_the_path_after_mouse_handlers_run() -> PortResult<()> {
    let (vm, mut input) = login_button()?;
    vm.execute(
        r#"
        const moved = document.createElement('section')
        submit.addEventListener('mousedown', () => {
            document.body.append(moved)
            moved.append(submit)
        })
        moved.addEventListener('click', () => trace.push('new-parent'))
    "#,
    )?;
    vm.pointer(input)?;
    release(&vm, &mut input)?;
    assert!(!vm.click(input.hit)?);
    assert_eq!(
        vm.eval::<String>("trace.slice(-2).join('|')")?,
        "click|new-parent"
    );
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn an_unrelated_frame_after_release_still_rejects_the_stale_tap() -> PortResult<()> {
    let (vm, mut input) = login_button()?;
    vm.pointer(input)?;
    release(&vm, &mut input)?;
    vm.execute("submit.style.width = '200px'")?;
    vm.with_document(|doc| {
        let frame = doc.flush()?.unwrap();
        assert_ne!(frame.revision, input.hit.revision);
        doc.ack(1, frame.revision, true)
    })?;
    assert_eq!(vm.click(input.hit), Err(PortError::Stale));
    assert_eq!(
        vm.eval::<String>("trace.join('|')")?,
        "pointerdown|touchstart|pointerup|touchend"
    );
    assert!(vm.eval::<bool>("document.activeElement === editor")?);
    Ok(())
}

#[test]
fn touch_compatibility_uses_the_capture_target_and_release_clock() -> PortResult<()> {
    let (vm, mut input) = login_button()?;
    vm.execute(
        r#"
        submit.onpointerdown = e => editor.setPointerCapture(e.pointerId)
        const captured = []
        for (const type of ['pointerup','mousemove','mousedown','mouseup','click']) {
            editor.addEventListener(type, e => captured.push([type, e.timeStamp]))
        }
    "#,
    )?;
    vm.pointer(input)?;
    input.hit.monotonic_ns = 100_000_000;
    release(&vm, &mut input)?;
    input.hit.monotonic_ns += 10_000_000;
    vm.click(input.hit)?;
    assert_eq!(
        vm.eval::<String>("captured.map(pair => pair.join(':')).join('|')")?,
        "pointerup:100|mousemove:100|mousedown:100|mouseup:100|click:110"
    );
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn a_disabled_control_cannot_receive_a_pending_touch_activation() -> PortResult<()> {
    let (vm, mut input) = login_button()?;
    vm.pointer(input)?;
    release(&vm, &mut input)?;
    vm.execute("submit.disabled = true")?;
    assert!(!vm.click(input.hit)?);
    assert_eq!(
        vm.eval::<String>("trace.join('|')")?,
        "pointerdown|touchstart|pointerup|touchend"
    );
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn canceling_mouse_compatibility_does_not_retarget_a_detached_touch() -> PortResult<()> {
    let (vm, mut input) = login_button()?;
    vm.execute(
        r#"
        submit.onpointerdown = e => {
            editor.setPointerCapture(e.pointerId)
            e.preventDefault()
        }
        editor.onpointerup = () => { trace.push('captured'); editor.remove() }
        editor.onclick = () => trace.push('editor-click')
    "#,
    )?;
    vm.pointer(input)?;
    release(&vm, &mut input)?;
    assert!(!vm.click(input.hit)?);
    assert_eq!(
        vm.eval::<String>("trace.join('|')")?,
        "pointerdown|touchstart|captured|touchend"
    );
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}
