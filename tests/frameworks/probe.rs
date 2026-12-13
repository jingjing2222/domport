//! Exercise the same staged documents and observations as the mobile hosts.
//! The platform tests independently drive real taps on native views.
use domport_core::dom::Document;
use domport_runtime::{
    contract::*,
    document::Surface,
    vm::{Limits, Vm},
};
use serde_json::Value;
use std::{env, fs, path::Path};

fn snapshot(surface: &mut Surface, generation: Generation, text: &str) -> PortResult<Value> {
    let value = surface.inspect_framework_fixture(generation, text)?;
    serde_json::from_slice(&value).map_err(|_| PortError::Invalid)
}

fn run(root: &Path, name: &str, index: usize) -> PortResult<()> {
    let mut surface = Surface::new(
        10 + index as u64,
        Viewport {
            width: 390.,
            height: 844.,
            scale: 2.,
        },
    )?;
    let source = fs::read(root.join(format!("{name}.json"))).map_err(|_| PortError::Io)?;
    eprintln!("loading {name}");
    let generation = surface.load_framework_fixture(&source)?;
    assert_eq!(
        surface.inspect_framework_fixture(generation + 1, ""),
        Err(PortError::Stale)
    );
    assert_eq!(
        surface.load_framework_fixture(b"{}"),
        Err(PortError::Invalid)
    );
    let initial = snapshot(&mut surface, generation, "")?;
    let mut records = vec![];
    let mut mounted = surface.flush()?.ok_or(PortError::NotFound)?;
    surface.ack(generation, mounted.revision, true)?;
    let action = initial["nodes"]["action"]["id"].as_u64().unwrap();
    if name.ends_with("-hydrate") {
        assert_eq!(initial["report"], Value::Null);
        records.push(initial);
        let hydrated = snapshot(&mut surface, generation, "preserved")?;
        records.push(hydrated);
        assert_eq!(
            surface.inspect_framework_fixture(generation, "again"),
            Err(PortError::Stale)
        );
        if let Some(changes) = surface.flush()? {
            mounted = changes;
            surface.ack(generation, mounted.revision, true)?;
        }
    } else {
        records.push(initial);
    }
    for count in 1..=2 {
        let frame: Frame =
            serde_json::from_value(records.last().unwrap()["nodes"]["action"]["frame"].clone())
                .unwrap();
        surface.click(Tap {
            surface_id: surface.id(),
            generation,
            revision: mounted.revision,
            view_id: action,
            x: frame.x + frame.width / 2.,
            y: frame.y + frame.height / 2.,
            monotonic_ns: count * 100_000_000,
        })?;
        let changes = surface.flush()?.ok_or(PortError::NotFound)?;
        surface.ack(generation, changes.revision, true)?;
        records.push(snapshot(&mut surface, generation, "")?);
        mounted = changes;
    }
    let next = surface.load_html(b"<p>replacement</p>", "https://fixture.invalid/")?;
    assert_eq!(
        surface.inspect_framework_fixture(generation, ""),
        Err(PortError::Stale)
    );
    assert_eq!(
        surface.inspect_framework_fixture(next, ""),
        Err(PortError::Denied)
    );
    println!("{}", serde_json::to_string(&records).unwrap());
    Ok(())
}

fn examine() -> PortResult<()> {
    #[cfg(any(target_os = "ios", target_os = "android"))]
    domport_runtime::web_integration::stack::verify("document", 4 * 1024 * 1024)
        .map_err(PortError::Exception)?;
    recursion()?;
    let directory = env::args_os().nth(1).unwrap();
    for (index, name) in ["react-client", "react-hydrate", "vue-client", "vue-hydrate"]
        .iter()
        .enumerate()
    {
        run(Path::new(&directory), name, index)?;
    }
    Ok(())
}

fn recursion() -> PortResult<()> {
    assert_eq!(Limits::default().stack_bytes, 768 * 1024);
    let vm = Vm::new(Document::new(
        DocumentId {
            surface: 1,
            generation: 1,
        },
        Viewport {
            width: 390.,
            height: 844.,
            scale: 2.,
        },
    )?)?;
    vm.set_script_base("https://fixture.invalid/")?;
    let recursive = "(function dive(n){ return 1 + dive(n + 1) })(0)";
    let error = vm.execute(recursive).unwrap_err();
    assert!(
        matches!(error, PortError::Exception(ref msg) if msg.to_lowercase().contains("stack")),
        "{error:?}"
    );
    assert_eq!(vm.eval::<i32>("6 * 7")?, 42);
    vm.register_worker(
        "https://fixture.invalid/check.js",
        &format!(
            r#"
        let limit = 'unbounded'
        try {{ {recursive} }}
        catch (error) {{ if (/stack/i.test(error.message)) limit = 'bounded' }}
        onmessage = event => postMessage(limit + ':' + (event.data * 7))
    "#
        ),
    )?;
    vm.execute(
        r#"
        let reply = ''
        const worker = new Worker('./check.js')
        worker.onmessage = e => { reply = e.data; worker.terminate() }
        worker.onerror = e => { reply = 'error: ' + e.message }
        worker.postMessage(6)
    "#,
    )?;
    let start = std::time::Instant::now();
    while start.elapsed().as_secs() < 5 && vm.eval::<bool>("reply === ''")? {
        vm.run_tasks(start.elapsed().as_nanos() as u64)?;
        std::thread::yield_now();
    }
    assert_eq!(vm.eval::<String>("reply")?, "bounded:42");
    assert!(vm.take_diagnostics().is_empty());
    eprintln!("document and worker recursion stopped; both recovered");
    Ok(())
}

fn main() -> PortResult<()> {
    std::thread::Builder::new()
        .name("framework-document".to_owned())
        .stack_size(4 * 1024 * 1024)
        .spawn(examine)
        .map_err(|_| PortError::Io)?
        .join()
        .expect("document probe panicked")
}
