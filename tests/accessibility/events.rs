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
