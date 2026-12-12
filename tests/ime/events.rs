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
