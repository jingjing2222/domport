//! Exercise the same staged documents and observations as the mobile hosts.
//! The platform tests independently drive real taps on native views.
use domport_runtime::{contract::*, document::Surface};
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

fn main() -> PortResult<()> {
    let directory = env::args_os().nth(1).unwrap();
    for (index, name) in ["react-client", "react-hydrate", "vue-client", "vue-hydrate"]
        .iter()
        .enumerate()
    {
        run(Path::new(&directory), name, index)?;
    }
    Ok(())
}
