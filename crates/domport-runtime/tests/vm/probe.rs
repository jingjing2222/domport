use domport_runtime::{
    contract::{DocumentPort, Tap, doubles::DocumentDouble},
    vm::Vm,
};

fn main() {
    let mut vm = Vm::new(DocumentDouble::default()).expect("initialize QuickJS");
    vm.execute(include_str!("../../../../contracts/fixtures/render.js"))
        .expect("render.js");
    let before = vm.with_document(|d| d.offset_width(2)).unwrap();
    assert_eq!(before, 300);
    vm.execute("globalThis.jobs = 0; Promise.resolve().then(()=>jobs++);")
        .unwrap();
    vm.collect_garbage().unwrap();
    let tap: Tap =
        serde_json::from_str(include_str!("../../../../contracts/fixtures/input.json")).unwrap();
    assert!(vm.click(tap).unwrap());
    let after = vm.with_document(|d| d.offset_width(2)).unwrap();
    let jobs = vm.eval::<u32>("jobs").unwrap();
    assert_eq!((after, jobs), (200, 1));
    assert_eq!(vm.with_document(|d| Ok(d.writes.len())).unwrap(), 6);
    assert!(vm.take_diagnostics().is_empty());
    vm.close();
    assert_eq!(
        vm.click(tap),
        Err(domport_runtime::contract::PortError::Closed)
    );
    println!("QuickJS document-double before={before} after={after} jobs={jobs} closed=true");
}
