use super::*;
use domport_core::accessibility::action;

#[test]
fn native_assistive_activation_uses_sample_time_in_the_active_document() -> PortResult<()> {
    let document = DocumentId {
        surface: 3,
        generation: 8,
    };
    let vm = Vm::new(Document::new(
        document,
        Viewport {
            width: 320.,
            height: 680.,
            scale: 2.,
        },
    )?)?;
    vm.set_task_clock(40_025_000_000, 25_000_000)?;
    vm.execute(
        r#"
        const button = document.createElement('button'), samples = []
        button.style.cssText='display:block;width:180px;height:48px'
        button.textContent='Open'
        document.body.append(button)
        button.addEventListener('click', e => samples.push([e.isTrusted,e.timeStamp]))
    "#,
    )?;
    let revision = vm.with_document(|doc| {
        let revision = doc.flush()?.unwrap().revision;
        doc.ack(document.generation, revision, true)?;
        Ok(revision)
    })?;
    let bytes = vm.accessibility_plan(Ok)?.unwrap();
    vm.accessibility_action(Request {
        document,
        revision,
        sequence: u64::from_le_bytes(bytes[32..40].try_into().unwrap()),
        node: 2,
        action: action::ACTIVATE,
        monotonic_ns: 40_012_500_000,
    })?;
    assert_eq!(vm.eval::<String>("samples.join()")?, "true,12.5");
    Ok(())
}

#[test]
fn assistive_dispatch_uses_logical_targets_focus_adjustments_and_cancelable_defaults()
-> PortResult<()> {
    let document = DocumentId {
        surface: 3,
        generation: 8,
    };
    let vm = Vm::new(Document::new(
        document,
        Viewport {
            width: 320.,
            height: 680.,
            scale: 2.,
        },
    )?)?;
    vm.execute(r#"
      const make=(tag,props={})=>{
        const e=document.createElement(tag);e.style.cssText='display:block;width:225px;height:48px'
        for (const [key,value] of Object.entries(props)) e.setAttribute(key,value)
        document.body.append(e)
        return e
      }
      const input=make('input',{'aria-label':'Name'}), check=make('input',{type:'checkbox','aria-label':'Auto'})
      const value=make('input',{type:'range',min:1,max:7,step:2,value:5,'aria-label':'Amount'})
      const disabled=make('button',{disabled:'','aria-label':'Disabled'})
      const events=[]
      for (const type of ['click','input','change']) document.addEventListener(type,e=>events.push(type+':'+e.isTrusted))
      check.addEventListener('click',e=>e.preventDefault(),{once:true})
    "#)?;
    let plan = || -> PortResult<Request> {
        let revision = vm.with_document(|doc| {
            if let Some(batch) = doc.flush()? {
                doc.ack(8, batch.revision, true)?;
            }
            Ok(doc.applied_revision())
        })?;
        vm.editor_plan(Ok)?;
        let bytes = vm.accessibility_plan(Ok)?.unwrap();
        Ok(Request {
            document,
            revision,
            sequence: u64::from_le_bytes(bytes[32..40].try_into().unwrap()),
            node: 2,
            action: action::FOCUS,
            monotonic_ns: 1_100_000,
        })
    };
    let initial = plan()?;
    vm.accessibility_action(initial)?;
    assert!(vm.eval::<bool>("document.activeElement===input")?);
    let current = plan()?;
    assert_eq!(vm.accessibility_action(initial), Err(PortError::Stale));
    assert_eq!(
        vm.accessibility_action(Request {
            node: 5,
            action: action::ACTIVATE,
            ..current
        }),
        Err(PortError::Denied)
    );
    vm.accessibility_action(Request {
        node: 3,
        action: action::ACTIVATE,
        ..current
    })?;
    assert!(!vm.eval::<bool>("check.checked")?);
    assert_eq!(vm.eval::<String>("events.join()")?, "click:true");
    // The canceled action leaves the previous logical state intact.
    vm.editor_plan(Ok)?;
    let next = vm.accessibility_plan(Ok)?;
    let seq = next.map_or(current.sequence, |b| {
        u64::from_le_bytes(b[32..40].try_into().unwrap())
    });
    vm.accessibility_action(Request {
        node: 3,
        action: action::ACTIVATE,
        sequence: seq,
        ..current
    })?;
    assert!(vm.eval::<bool>("check.checked")?);
    assert_eq!(
        vm.eval::<String>("events.slice(-3).join()")?,
        "click:true,input:true,change:true"
    );
    vm.accessibility_action(Request {
        node: 4,
        action: action::INCREMENT,
        ..plan()?
    })?;
    assert_eq!(vm.eval::<String>("value.value")?, "7");
    vm.accessibility_action(Request {
        node: 4,
        action: action::DECREMENT,
        ..plan()?
    })?;
    assert_eq!(vm.eval::<String>("value.value")?, "5");
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn indeterminate_checkbox_crosses_the_dom_and_wire_and_restores_after_cancellation()
-> PortResult<()> {
    use domport_core::accessibility::state;
    let id = DocumentId {
        surface: 19,
        generation: 11,
    };
    let vm = Vm::new(Document::new(
        id,
        Viewport {
            width: 320.,
            height: 640.,
            scale: 2.,
        },
    )?)?;
    vm.execute(r#"
        const box=document.createElement('input')
        box.type='checkbox'
        box.style.cssText='display:block;width:36px;height:36px'
        box.setAttribute('aria-label','Alerts')
        box.setAttribute('aria-checked','true')
        box.checked=true
        document.body.append(box)
        const historyOfChecks=[]
        const readCheck=(el=box)=>[el.checked,el.indeterminate,el.matches(':indeterminate'),el.hasAttribute('indeterminate')].join('/')
        for(const kind of ['click','input','change'])
          box.addEventListener(kind,()=>historyOfChecks.push(kind+'='+readCheck()))
    "#)?;
    let plan = || -> PortResult<(Request, u32)> {
        let revision = vm.with_document(|doc| {
            if let Some(batch) = doc.flush()? {
                doc.ack(11, batch.revision, true)?;
            }
            Ok(doc.applied_revision())
        })?;
        vm.editor_plan(Ok)?;
        let bytes = vm.accessibility_plan(Ok)?;
        // A change in accessibility state must invalidate the old snapshot.
        assert!(bytes.is_some());
        let bytes = bytes.unwrap();
        assert_eq!(&bytes[..4], b"DPA1");
        assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()), 1);
        let request = Request {
            document: id,
            revision,
            sequence: u64::from_le_bytes(bytes[32..40].try_into().unwrap()),
            node: u64::from_le_bytes(bytes[40..48].try_into().unwrap()),
            action: action::ACTIVATE,
            monotonic_ns: 80,
        };
        let flags = u32::from_le_bytes(bytes[60..64].try_into().unwrap());
        Ok((request, flags & (state::CHECKED | state::MIXED)))
    };
    let (old, initial) = plan()?;
    assert_eq!(initial, state::CHECKED);
    vm.execute("box.indeterminate=true")?;
    assert_eq!(vm.accessibility_action(old), Err(PortError::Stale));
    let (mixed, flags) = plan()?;
    assert_eq!(flags, state::MIXED);
    assert_eq!(vm.eval::<String>("readCheck()")?, "true/true/true/false");
    assert_eq!(
        vm.eval::<String>("readCheck(box.cloneNode())")?,
        "true/true/true/false"
    );
    vm.execute("box.addEventListener('click',e=>e.preventDefault(),{once:true})")?;
    assert!(vm.accessibility_plan(Ok)?.is_none());
    // A host may use its current action before asking for another plan.
    // Refreshing after the redundant write would hide a stale sequence.
    vm.execute("box.indeterminate=true")?;
    assert_eq!(vm.accessibility_action(mixed), Ok(()));
    assert_eq!(
        vm.eval::<String>("historyOfChecks.join()")?,
        "click=false/false/false/false"
    );
    assert_eq!(vm.eval::<String>("readCheck()")?, "true/true/true/false");
    let (again, restored) = plan()?;
    assert_eq!(restored, state::MIXED);
    vm.accessibility_action(again)?;
    assert_eq!(
        vm.eval::<String>("historyOfChecks.slice(1).join()")?,
        "click=false/false/false/false,input=false/false/false/false,change=false/false/false/false"
    );
    let (_, final_state) = plan()?;
    assert_eq!(final_state, 0);
    vm.execute("box.indeterminate=true; box.type='text'")?;
    assert_eq!(vm.eval::<String>("readCheck()")?, "false/true/false/false");
    vm.execute("box.type='checkbox'")?;
    assert_eq!(vm.eval::<String>("readCheck()")?, "false/true/true/false");
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}

#[test]
fn assistive_scroll_uses_the_reachable_axis_before_css_pixel_rounding() -> PortResult<()> {
    let document = DocumentId {
        surface: 3,
        generation: 8,
    };
    let mut doc = Document::new(
        document,
        Viewport {
            width: 320.,
            height: 680.,
            scale: 2.,
        },
    )?;
    doc.set_native_scroll(true)?;
    let vm = Vm::new(doc)?;
    vm.execute(
        r#"
        const pane = document.createElement('div')
        const inside = document.createElement('div')
        pane.style.cssText = 'width:190px;height:38px;overflow:auto'
        inside.style.cssText = 'width:190px;height:38.25px'
        pane.append(inside)
        document.body.append(pane)
    "#,
    )?;
    let mut sequence = 0;
    let mut plan = |action| -> PortResult<Request> {
        let revision = vm.with_document(|doc| {
            if let Some(batch) = doc.flush()? {
                doc.ack(8, batch.revision, true)?;
            }
            Ok(doc.applied_revision())
        })?;
        vm.editor_plan(Ok)?;
        if let Some(bytes) = vm.accessibility_plan(Ok)? {
            sequence = u64::from_le_bytes(bytes[32..40].try_into().unwrap());
        }
        Ok(Request {
            document,
            revision,
            sequence,
            node: 2,
            action,
            monotonic_ns: 1_100_000,
        })
    };
    let initial = plan(action::FORWARD)?;
    assert!(vm.eval::<bool>("pane.scrollHeight === pane.clientHeight")?);
    vm.accessibility_action(initial)?;
    assert_eq!(vm.eval::<f64>("pane.scrollTop")?, 0.25);
    assert_eq!(vm.eval::<f64>("pane.scrollLeft")?, 0.);
    vm.accessibility_action(plan(action::BACKWARD)?)?;
    assert_eq!(vm.eval::<f64>("pane.scrollTop")?, 0.);
    vm.execute("pane.style.overflowY = 'hidden'; inside.style.height = '60px'; inside.style.width = '190.25px'")?;
    let horizontal = plan(action::FORWARD)?;
    assert_eq!(vm.accessibility_action(initial), Err(PortError::Stale));
    vm.accessibility_action(horizontal)?;
    assert_eq!(vm.eval::<f64>("pane.scrollTop")?, 0.);
    assert_eq!(vm.eval::<f64>("pane.scrollLeft")?, 0.25);
    vm.accessibility_action(plan(action::BACKWARD)?)?;
    assert_eq!(vm.eval::<f64>("pane.scrollLeft")?, 0.);
    Ok(())
}
