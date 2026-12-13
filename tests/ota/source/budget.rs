use super::{Gate, Kind, Site, until, wait_js};
use domport_runtime::{
    contract::PortResult, policy::Resource, sources::Application, versions::Store,
};

const SIZE: u64 = 131072;

pub(super) fn check(site: &Site, store: &Store) -> PortResult<()> {
    let lease = store.pin().unwrap();
    for path in ["charged-a.js", "charged-b.js"] {
        assert_eq!(lease.manifest().asset(path).unwrap().size, SIZE);
    }
    let gate = Gate::new(store.clone(), Some(lease.clone()));
    let mut surface = site.surface()?;
    surface.register_app(
        Application::new(
            store.clone(),
            "isolation".into(),
            None,
            site.profile("charged")?,
            None,
        )?
        .with_gate(gate.clone()),
    )?;
    surface.open_app("catalog")?;
    until(&mut surface, Kind::Complete)?;
    let policy = surface.policy()?;
    let budget = policy.budget();
    let initial = budget.available();
    let before = lease.reads();
    let hold = budget.reserve(Resource::ResponseBytes, initial.bytes - SIZE + 1)?;
    let vm = surface.vm()?;
    vm.execute(
        r#"
        globalThis.outcomes = [];
        globalThis.inject = path => {
            const el = document.createElement('script');
            el.src = path;
            el.addEventListener('load', () => outcomes.push('load'));
            el.addEventListener('error', () => outcomes.push('error'));
            document.body.appendChild(el);
        };
        inject('charged-a.js');
    "#,
    )?;
    wait_js(&mut surface, "outcomes.length===1")?;
    // A late quota failure in the resource graph would also fire 'error'.
    // Require a terminal miss before a single verification read starts.
    assert_eq!(lease.reads(), before);
    assert_eq!(vm.eval::<String>("outcomes.join(',')")?, "error");
    assert!(!vm.eval::<bool>("!!globalThis.ranA")?);
    drop(hold);
    assert_eq!(budget.available(), initial);

    vm.execute("inject('charged-b.js')")?;
    wait_js(&mut surface, "outcomes.length===2")?;
    assert_eq!(lease.reads(), (before.0 + 1, before.1 + SIZE));
    assert_eq!(vm.eval::<String>("outcomes.join(',')")?, "error,load");
    assert!(vm.eval::<bool>("globalThis.ranB===true && !globalThis.ranA")?);
    drop(vm);
    drop(surface);
    gate.balanced(1);
    assert_eq!(budget.available(), budget.limits());
    eprintln!("PASS signed buffer quota before verification and subsequent recovery");
    Ok(())
}
