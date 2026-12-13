use super::*;
use domport_core::forms::Snapshot;

fn fixture() -> PortResult<(Vm<Document>, Edit)> {
    let vm = Vm::new(Document::new(
        DocumentId {
            surface: 41,
            generation: 7,
        },
        Viewport {
            width: 300.,
            height: 450.,
            scale: 2.,
        },
    )?)?;
    vm.execute(r#"
      const el=document.createElement('input'), area=document.createElement('textarea'), events=[]
      el.style.height='40px'
      area.style.height='110px'
      document.body.append(el,area)
      for(const name of ['focus','compositionstart','compositionupdate','compositionend','beforeinput','input','change','blur']) {
        el.addEventListener(name,e=>events.push([name,el.value,e.data??'',e.isComposing??false,e.inputType??'']))
      }
      el.addEventListener('input',()=>{ el.value=el.value })
    "#)?;
    let revision = vm.with_document(|doc| {
        let batch = doc.flush()?.unwrap();
        doc.ack(7, batch.revision, true)?;
        Ok(batch.revision)
    })?;
    let plan = vm.editor_plan(Ok)?.unwrap();
    assert_eq!(u32::from_le_bytes(plan[4..8].try_into().unwrap()), 2);
    Ok((
        vm,
        Edit {
            source: Tap {
                surface_id: 41,
                generation: 7,
                revision,
                view_id: 2,
                x: 0.,
                y: 0.,
                monotonic_ns: 1_000_000,
            },
            sequence: 1,
            based_on: 1,
            intent: Intent::Focus,
            text: Snapshot::default(),
        },
    ))
}

#[test]
fn native_composition_uses_the_sample_time_in_the_active_document() -> PortResult<()> {
    let (vm, mut edit) = fixture()?;
    vm.set_task_clock(40_025_000_000, 25_000_000)?;
    edit.source.monotonic_ns = 40_004_000_000;
    vm.edit(edit.clone())?;
    vm.execute(r#"
        const samples=[]
        for(const name of ['compositionstart','compositionupdate','beforeinput','input','compositionend']) {
          el.addEventListener(name,e=>samples.push(e.type+':'+e.timeStamp))
        }
    "#)?;
    edit.sequence += 1;
    edit.intent = Intent::Composition;
    edit.source.monotonic_ns = 40_012_500_000;
    edit.text = Snapshot {
        value: "ㅎ".into(),
        selection: 1..1,
        marked: Some(0..1),
        backward: false,
    };
    vm.edit(edit.clone())?;
    assert_eq!(
        vm.eval::<String>("samples.join()")?,
        "compositionstart:12.5,compositionupdate:12.5,beforeinput:12.5,input:12.5"
    );
    // A native callback after a pause must use the new offset, without
    // shifting the timestamps of events that were dispatched before it.
    vm.set_task_clock(46_045_000_000, 45_000_000)?;
    edit.sequence += 1;
    edit.source.monotonic_ns = 46_037_000_000;
    edit.text.value = "한".into();
    edit.text.marked = None;
    vm.edit(edit)?;
    assert_eq!(vm.eval::<String>("samples.at(-1)")?, "compositionend:37");
    Ok(())
}

#[test]
fn korean_recomposition_preserves_value_and_composition_event_order() -> PortResult<()> {
    let (vm, mut edit) = fixture()?;
    vm.edit(edit.clone())?;
    edit.intent = Intent::Composition;
    for (value, range) in [
        ("ㄱ", Some(0..1)),
        ("가", Some(0..1)),
        ("각", Some(0..1)),
        ("가가", Some(1..2)),
        ("가가", None),
    ] {
        edit.sequence += 1;
        let end = value.encode_utf16().count() as u32;
        edit.text = Snapshot {
            value: value.into(),
            selection: end..end,
            marked: range,
            backward: false,
        };
        vm.edit(edit.clone())?;
    }
    edit.sequence += 1;
    edit.intent = Intent::Blur;
    vm.edit(edit.clone())?;
    assert_eq!(vm.eval::<String>("el.value")?, "가가");
    assert_eq!(
        vm.eval::<String>("events.map(row=>row[0]).join(' ')")?,
        "focus compositionstart compositionupdate beforeinput input compositionupdate beforeinput input compositionupdate beforeinput input compositionupdate beforeinput input compositionend change blur"
    );
    assert!(vm.eval::<bool>(
        "events.filter(e=>e[0]==='input').every(e=>e[3] && e[4]==='insertCompositionText')"
    )?);
    assert_eq!(
        vm.eval::<String>("events.filter(e=>e[0]==='beforeinput').map(e=>e[1]).join('/')")?,
        "/ㄱ/가/각"
    );
    assert_eq!(
        vm.eval::<String>("events.filter(e=>e[0]==='input').map(e=>e[1]).join('/')")?,
        "ㄱ/가/각/가가"
    );
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn compound_jongseong_replacement_keeps_utf16_marks_and_paste_selection() -> PortResult<()> {
    let (vm, mut edit) = fixture()?;
    vm.execute(
        r#"
        const ranges = []
        for (const name of ['input', 'beforeinput']) {
            el.addEventListener(name, event => {
                ranges.push([name, el.selectionStart, el.selectionEnd, event.data, event.inputType])
                if (name === 'input' && event.data === '닭') {
                    el.value = 'obsolete'
                    el.setSelectionRange(0, 0)
                }
            })
        }
        "#,
    )?;
    vm.edit(edit.clone())?;
    let prefix = "한가ab👩🏽‍💻";
    assert_eq!(prefix.encode_utf16().count(), 11);
    for (intent, tail, selection, marked) in [
        (Intent::Insert, "", 11..11, None),
        (Intent::Composition, "닭", 12..12, Some(11..12)),
        (Intent::Composition, "달가", 13..13, Some(11..13)),
        (Intent::Composition, "달가", 13..13, None),
        (Intent::Selection, "달가", 12..13, None),
        (Intent::Paste, "달🇰🇷", 16..16, None),
    ] {
        edit.sequence += 1;
        edit.intent = intent;
        edit.text = Snapshot {
            value: format!("{prefix}{tail}"),
            selection,
            marked,
            backward: false,
        };
        vm.edit(edit.clone())?;
    }
    assert_eq!(vm.eval::<String>("el.value")?, "한가ab👩🏽‍💻달🇰🇷");
    assert_eq!(
        vm.eval::<String>(
            "events.filter(e=>e[0].startsWith('composition')).map(e=>e[0]+':'+e[2]).join('|')"
        )?,
        "compositionstart:|compositionupdate:닭|compositionupdate:달가|compositionend:달가"
    );
    assert_eq!(
        vm.eval::<String>("ranges.slice(2).map(e=>e.join(':')).join('|')")?,
        concat!(
            "beforeinput:11:11:닭:insertCompositionText|input:12:12:닭:insertCompositionText|",
            "beforeinput:12:12:달가:insertCompositionText|input:13:13:달가:insertCompositionText|",
            "beforeinput:12:13:🇰🇷:insertFromPaste|input:16:16:🇰🇷:insertFromPaste"
        )
    );
    assert_eq!(vm.edit(edit), Err(PortError::Stale));
    assert!(vm.eval::<bool>(
        "ranges.length === 8 && el.selectionStart === 16 && el.selectionEnd === 16"
    )?);
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

fn range_fixture() -> PortResult<(Vm<Document>, serde_json::Value)> {
    let (vm, _) = fixture()?;
    vm.execute(include_str!("assets/selection.js"))?;
    let expected = serde_json::from_str(include_str!("assets/selection.json")).unwrap();
    Ok((vm, expected))
}

#[test]
fn range_replacement_tracks_utf16_before_control_sanitization() -> PortResult<()> {
    let (vm, expected) = range_fixture()?;
    let actual = vm.eval::<String>("JSON.stringify(rangeValues(el,area))")?;
    let values = serde_json::from_str::<serde_json::Value>(&actual).unwrap();
    assert_eq!(values.as_array().unwrap().len(), 13);
    assert_eq!(values, expected["replacement"]);
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn range_assignment_compares_normalized_values_before_resetting() -> PortResult<()> {
    let (vm, expected) = range_fixture()?;
    let actual = vm.eval::<String>("JSON.stringify(rangeAssignments(el,area))")?;
    let values = serde_json::from_str::<serde_json::Value>(&actual).unwrap();
    assert_eq!(values.as_array().unwrap().len(), 4);
    assert_eq!(values, expected["assignment"]);
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn range_direction_distinguishes_none_forward_and_backward() -> PortResult<()> {
    let (vm, expected) = range_fixture()?;
    for name in ["el", "area"] {
        for direction in ["default", "invalid", "none", "forward", "backward"] {
            let input = if direction == "default" {
                "undefined".into()
            } else {
                format!("'{direction}'")
            };
            let observed = vm.eval::<String>(&format!("rangeDirections({name},{input})"))?;
            assert_eq!(
                observed, expected["direction"][direction],
                "{name} {direction}"
            );
        }
    }
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn range_queued_native_selection_and_cancel_preserve_the_correct_direction() -> PortResult<()> {
    let (vm, mut edit) = fixture()?;
    edit.intent = Intent::Insert;
    edit.text.value = "가나abc".into();
    edit.text.selection = 1..4;
    vm.edit(edit.clone())?;
    assert_eq!(vm.eval::<String>("el.selectionDirection")?, "forward");
    vm.execute(r#"
        const readSelection=()=>[el.value,el.selectionStart,el.selectionEnd,el.selectionDirection].join('/')
        el.value='obsolete'
        el.setSelectionRange(3,6,'none')
        el.addEventListener('beforeinput',e=>{
            globalThis.beforeCancel=readSelection()
            el.setSelectionRange(2,4,'backward')
            e.preventDefault()
        },{once:true})
    "#)?;
    edit.sequence += 1;
    edit.text.value = "가Xc".into();
    edit.text.selection = 2..2;
    vm.edit(edit.clone())?;
    assert_eq!(vm.eval::<String>("beforeCancel")?, "가나abc/1/4/forward");
    assert_eq!(
        vm.eval::<String>("readSelection()")?,
        "가나abc/2/4/backward"
    );
    assert_eq!(
        vm.eval::<u32>("events.filter(e=>e[0]==='input').length")?,
        1
    );
    assert_eq!(vm.edit(edit), Err(PortError::Stale));
    assert_eq!(
        vm.eval::<String>("readSelection()")?,
        "가나abc/2/4/backward"
    );
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn range_native_direction_changes_without_replacing_text() -> PortResult<()> {
    let (vm, mut edit) = fixture()?;
    edit.intent = Intent::Insert;
    edit.text.value = "abcd".into();
    edit.text.selection = 4..4;
    vm.edit(edit.clone())?;
    edit.intent = Intent::Selection;
    for (range, backward, direction) in [
        (1..3, false, "forward"),
        (1..3, true, "backward"),
        (2..2, false, "none"),
    ] {
        edit.sequence += 1;
        edit.text.selection = range;
        edit.text.backward = backward;
        vm.edit(edit.clone())?;
        assert_eq!(vm.eval::<String>("el.selectionDirection")?, direction);
    }
    assert_eq!(
        vm.eval::<u32>("events.filter(e=>e[0]==='input').length")?,
        1
    );
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn paste_default_and_multiline_selection_are_revision_safe() -> PortResult<()> {
    let (vm, mut edit) = fixture()?;
    vm.execute(r#"
        area.defaultValue='a👩🏽‍💻z'
        area.setSelectionRange(2,5,'backward')
        if(area.selectionStart!==1 || area.selectionEnd!==8 || area.selectionDirection!=='backward') throw Error('range')
        area.setRangeText('한\r\n글',2,5,'end')
        if(area.value!=='a한\n글z' || area.selectionEnd!==4) throw Error('replacement')
        el.addEventListener('beforeinput',e=>e.preventDefault(),{once:true})
    "#)?;
    edit.intent = Intent::Paste;
    edit.text.value = "pasted".into();
    edit.text.selection = 6..6;
    vm.edit(edit.clone())?;
    assert_eq!(vm.eval::<String>("el.value")?, "");
    edit.sequence += 1;
    vm.edit(edit.clone())?;
    assert_eq!(vm.eval::<String>("el.value")?, "pasted");
    assert_eq!(
        vm.eval::<String>("events.map(e=>e[0]).join(' ')")?,
        "beforeinput beforeinput input"
    );
    assert_eq!(vm.eval::<String>("events.at(-1)[4]")?, "insertFromPaste");
    assert_eq!(vm.edit(edit), Err(PortError::Stale));
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn queued_native_edit_discards_the_late_controlled_render_before_dispatch() -> PortResult<()> {
    let (vm, mut edit) = fixture()?;
    vm.execute("el.addEventListener('input',()=>{if(el.value==='a') el.value='obsolete'})")?;
    edit.intent = Intent::Insert;
    edit.text.value = "a".into();
    edit.text.selection = 1..1;
    vm.edit(edit.clone())?;
    assert_eq!(vm.eval::<String>("el.value")?, "obsolete");
    edit.sequence += 1;
    edit.text.value = "ab".into();
    edit.text.selection = 2..2;
    vm.edit(edit)?;
    assert_eq!(
        vm.eval::<String>(
            "JSON.stringify(events.filter(e=>e[0]==='beforeinput').map(e=>e.slice(1,3)))"
        )?,
        r#"[["","a"],["a","b"]]"#
    );
    assert_eq!(vm.eval::<String>("el.value")?, "ab");
    Ok(())
}

#[test]
fn unmark_supersedes_controlled_writes_from_earlier_composition() -> PortResult<()> {
    let (vm, mut edit) = fixture()?;
    edit.intent = Intent::Composition;
    edit.text.value = "각".into();
    edit.text.selection = 1..1;
    edit.text.marked = Some(0..1);
    vm.edit(edit.clone())?;
    vm.execute(
        "el.value='earlier'; el.oncompositionend=()=>{globalThis.committed=el.value;el.value+='!'}",
    )?;
    assert_eq!(vm.eval::<String>("el.value")?, "earlier");
    edit.sequence += 1;
    edit.text.marked = None;
    vm.edit(edit)?;
    assert_eq!(vm.eval::<String>("committed")?, "각");
    assert_eq!(vm.eval::<String>("el.value")?, "각!");
    Ok(())
}
