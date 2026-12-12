use domport_runtime::{
    contract::{DocumentPort, Tap, doubles::DocumentDouble},
    vm::Vm,
};
use std::{cell::RefCell, rc::Rc};

fn main() {
    let model = Rc::new(RefCell::new(DocumentDouble::default()));
    let mut vm = Vm::new(model.clone()).expect("initialize QuickJS");
    vm.execute(include_str!("../../../../contracts/fixtures/render.js"))
        .expect("render.js");
    let before = model.borrow_mut().offset_width(2).unwrap();
    assert_eq!(before, 300);
    vm.execute("globalThis.jobs = 0; Promise.resolve().then(()=>jobs++);")
        .unwrap();
    vm.collect_garbage().unwrap();
    let tap: Tap =
        serde_json::from_str(include_str!("../../../../contracts/fixtures/input.json")).unwrap();
    assert!(vm.click(tap).unwrap());
    let after = model.borrow_mut().offset_width(2).unwrap();
    let jobs = vm.eval::<u32>("jobs").unwrap();
    assert_eq!((after, jobs), (200, 1));
    assert_eq!(model.borrow().writes.len(), 6);
    assert!(vm.take_diagnostics().is_empty());
    vm.close().unwrap();
    assert!(model.borrow().closed && model.borrow().listeners.is_empty());
    println!("QuickJS document-double before={before} after={after} jobs={jobs} closed=true");
}
