use domport_runtime::{
    contract::{doubles::DocumentDouble, *},
    vm::{Limits, Vm},
};
use std::{cell::RefCell, rc::Rc, time::Duration};

const FIXTURE: &str = include_str!("../../../../contracts/fixtures/render.js");
fn tap() -> Tap {
    serde_json::from_str(include_str!("../../../../contracts/fixtures/input.json")).unwrap()
}
fn make() -> (Rc<RefCell<DocumentDouble>>, Vm) {
    let doc = Rc::new(RefCell::new(DocumentDouble::default()));
    let vm = Vm::new(doc.clone()).unwrap();
    (doc, vm)
}
#[test]
fn real_vm_exercises_the_frozen_fixture_and_variants() -> PortResult<()> {
    for (first, second) in [(300, 200), (177, 91), (917, 32)] {
        let (d, mut vm) = make();
        let script = FIXTURE
            .replace("300", &first.to_string())
            .replace("200", &second.to_string());
        vm.execute(&script)?;
        assert_eq!(d.borrow_mut().offset_width(2)?, first);
        assert_eq!(d.borrow().writes.len(), 5);
        assert_eq!(d.borrow().listeners.len(), 1);
        assert!(vm.eval::<bool>("document.body.firstChild === document.body.childNodes[0] && document.body === document.body && document.body.firstChild.style === document.body.firstChild.style")?);
        assert_eq!(
            vm.eval::<String>("document.body.firstChild.style.backgroundColor")?,
            "blue"
        );
        vm.collect_garbage()?;
        assert!(vm.click(tap())?);
        assert_eq!(d.borrow_mut().offset_width(2)?, second);
        assert_eq!(d.borrow().writes.len(), 6);
        assert!(vm.take_diagnostics().is_empty());
        vm.close()?;
        vm.close()?;
        assert_eq!(vm.click(tap()), Err(PortError::Closed));
        assert_eq!(vm.execute("throw 1"), Err(PortError::Closed));
        assert!(d.borrow().listeners.is_empty());
        assert_eq!(Rc::strong_count(&d), 2);
        drop(vm);
        assert_eq!(Rc::strong_count(&d), 1);
    }
    Ok(())
}

#[test]
fn identity_style_and_geometry_are_synchronous() -> PortResult<()> {
    let (d, vm) = make();
    vm.execute(r#"
      const box = document.createElement('section')
      const before = document.createTextNode('한글')
      box.id = 'card'
      document.body.appendChild(box)
      document.body.insertBefore(before,box)
      box.style.width='200px'
      box.style.width = box.getBoundingClientRect().width + 20 + 'px'
      if (box.offsetWidth !== 220 || document.getElementById('card') !== box) throw Error('synchronous')
      if (box.previousSibling!==before || before.parentElement!==document.body || before.data!=='한글') throw Error('identity')
      box.removeAttribute('id')
      if(box.hasAttribute('id')) throw Error('removeAttribute')
      box.remove()
      if (box.isConnected || document.body.firstChild!==before) throw Error('remove')
      document.body.appendChild(box)
      if (document.body.lastChild!==box || box.ownerDocument!==document || !box.isConnected) throw Error('append')
    "#)?;
    assert_eq!(d.borrow_mut().offset_width(2)?, 220);
    assert!(vm.eval::<bool>("window === self && self === globalThis && box instanceof HTMLElement && typeof port === 'undefined'")?);
    Ok(())
}
#[test]
fn listener_order_duplicates_reentrancy_and_default_action() -> PortResult<()> {
    let (_, vm) = make();
    vm.execute(r#"
        const box=document.body.appendChild(document.createElement('div'))
        let log=[]
        const f=function(e){
            if(this!==box || e.target!==box || e.currentTarget!==this || e.eventPhase!==2 || e.clientX!==25 || !e.isTrusted) throw Error('target')
            log.push('target')
            e.preventDefault()
            box.removeEventListener('click',removed)
            queueMicrotask(()=>log.push('microtask'))
        }
        const removed=()=>log.push('removed')
        window.addEventListener('click', () => log.push('window'), true)
        document.body.addEventListener('click', () => log.push('capture'), true)
        box.addEventListener('click',f)
        box.addEventListener('click',f)
        box.addEventListener('click',removed)
        box.addEventListener('click',{handleEvent(){log.push('once')}},{once:true})
        document.body.addEventListener('click', () => log.push('bubble'))
        document.addEventListener('click', () => log.push('document'))
    "#)?;
    assert!(!vm.click(tap())?);
    assert_eq!(
        vm.eval::<String>("log.join(',')")?,
        "window,capture,target,once,bubble,document,microtask"
    );
    vm.execute("log=[]")?;
    assert!(!vm.click(tap())?);
    assert_eq!(
        vm.eval::<String>("log.join(',')")?,
        "window,capture,target,bubble,document,microtask"
    );
    assert!(vm.take_diagnostics().is_empty());
    Ok(())
}
#[test]
fn promises_exceptions_and_passive_synthetic_events() -> PortResult<()> {
    let (_, vm) = make();
    vm.execute(
        r#"
        let order=[]
        const el=document.body.appendChild(document.createElement('p'))
        el.addEventListener('click',e=>{e.preventDefault();order.push('click')},{passive:true})
        el.addEventListener('click',()=>{throw Error('listener failed')})
        el.addEventListener('click',()=>order.push('continued'))
        Promise.resolve().then(()=>{order.push('a');Promise.resolve().then(()=>order.push('c'))})
        queueMicrotask(()=>order.push('b'))
        order.push('sync')
    "#,
    )?;
    assert!(vm.click(tap())?);
    assert_eq!(
        vm.eval::<String>("order.join(',')")?,
        "sync,a,b,c,click,continued"
    );
    assert!(vm.take_diagnostics()[0].contains("listener failed"));
    let err = vm
        .execute("Promise.resolve().then(()=>order.push('finally'));throw Error('bad script')")
        .unwrap_err();
    assert!(err.to_string().contains("bad script"));
    assert_eq!(vm.eval::<String>("order.at(-1)")?, "finally");
    assert!(vm.execute("function {").is_err());
    assert_eq!(vm.eval::<i32>("40+2")?, 42);
    assert!(vm.eval::<bool>(r#"
        const e=new CustomEvent('custom',{cancelable:true,detail:42})
        const fn=(e)=>e.preventDefault()
        el.addEventListener('custom',fn)
        !el.dispatchEvent(e) && e.detail===42 && !e.isTrusted && e.target===el && e.currentTarget===null
    "#)?);
    Ok(())
}
#[test]
fn stale_click_and_shutdown_do_not_cross_realms() -> PortResult<()> {
    let (d, vm) = make();
    vm.execute(FIXTURE)?;
    for bad in [
        Tap {
            generation: 2,
            ..tap()
        },
        Tap {
            surface_id: 2,
            ..tap()
        },
        Tap {
            revision: 8,
            ..tap()
        },
    ] {
        assert_eq!(vm.click(bad), Err(PortError::Stale));
    }
    assert_eq!(d.borrow().writes.len(), 5);
    d.borrow_mut().id.generation = 2;
    assert_eq!(
        vm.execute("document.body.style.width='500px'"),
        Err(PortError::Stale)
    );
    drop(vm);
    assert!(!d.borrow().closed);
    let (_, next) = make();
    assert!(
        next.eval::<bool>("typeof box === 'undefined' && document.body.childNodes.length===0")?
    );
    Ok(())
}
#[test]
fn interrupt_runaway_script_and_recover() -> PortResult<()> {
    let doc = Rc::new(RefCell::new(DocumentDouble::default()));
    let vm = Vm::with_limits(
        doc,
        Limits {
            turn_timeout: Duration::from_millis(50),
            ..Limits::default()
        },
    )?;
    assert!(vm.execute("for (;;) {}").is_err());
    assert_eq!(vm.eval::<u32>("6*7")?, 42);
    Ok(())
}
#[test]
fn close_can_be_retried_without_losing_the_realm() -> PortResult<()> {
    let (d, mut vm) = make();
    vm.execute(FIXTURE)?;
    let borrowed = d.borrow();
    assert_eq!(vm.close(), Err(PortError::Busy));
    drop(borrowed);
    assert!(vm.click(tap())?);
    vm.close()?;
    assert!(d.borrow().closed);
    Ok(())
}
#[test]
fn repeated_realm_gc_does_not_keep_document_ports_alive() -> PortResult<()> {
    for _ in 0..32 {
        let (d, vm) = make();
        let weak = Rc::downgrade(&d);
        vm.execute(FIXTURE)?;
        vm.execute("document.body.addEventListener('click', ()=>document.body.firstChild)")?;
        vm.collect_garbage()?;
        drop(d);
        drop(vm);
        assert!(weak.upgrade().is_none());
    }
    Ok(())
}
