mod cases;
use domport_core::dom::Document;
use domport_runtime::{contract::*, loader::HtmlLoader, vm::Vm};
use std::{env, fs, path::Path, rc::Rc};

fn consumer(root: &Path, framework: &str, hydrate: bool) -> PortResult<()> {
    let id = DocumentId {
        surface: 19,
        generation: 1,
    };
    let viewport = Viewport {
        width: 360.,
        height: 720.,
        scale: 3.,
    };
    let vm = Rc::new(Vm::new(Document::empty(id, viewport)?)?);
    let mut loader = HtmlLoader::new(vm.clone(), "https://fixture.test/app/", None)?;
    let initial = if hydrate { "<button>0</button>" } else { "" };
    let markup = format!("<!doctype html><main>{initial}</main>");
    loader.load_local(markup.as_bytes())?;
    vm.execute("const before = document.querySelector('button')")?;
    let bundle =
        fs::read_to_string(root.join(format!("{framework}.js"))).map_err(|_| PortError::Io)?;
    vm.eval_at::<()>(&bundle, &format!("https://fixture.test/app/{framework}.js"))?;
    vm.run_tasks(1_000_000)?;
    assert!(
        vm.take_diagnostics().is_empty(),
        "unexpected {framework} startup diagnostic"
    );
    assert!(
        vm.eval::<bool>("document.querySelector('button')?.textContent === '0'")?,
        "{framework} mount"
    );
    if hydrate {
        assert!(
            vm.eval::<bool>("before === document.querySelector('button')")?,
            "{framework} replaced server markup"
        );
    }
    vm.execute("document.querySelector('button').click()")?;
    vm.run_tasks(2_000_000)?;
    vm.animation_frame(16_000_000)?;
    assert_eq!(vm.take_diagnostics(), Vec::<String>::new());
    assert_eq!(
        vm.eval::<String>("document.querySelector('button').textContent")?,
        "1"
    );
    println!(
        "{} {framework} {}",
        env::consts::OS,
        if hydrate { "hydrate" } else { "mount" }
    );
    Ok(())
}

fn main() -> PortResult<()> {
    macro_rules! exercise {
        ($($case:ident),*) => {$({
            cases::$case()?;
            println!("{} {}", env::consts::OS, stringify!($case));
        })*}
    }
    exercise!(
        bindings, events, mutations, streaming, scheduling, modules, workers, framework
    );
    let dir = env::args_os()
        .nth(1)
        .expect("a directory from tests/webidl/consumers.mjs");
    for framework in ["react", "vue"] {
        for hydrate in [false, true] {
            consumer(Path::new(&dir), framework, hydrate)?;
        }
    }
    Ok(())
}
