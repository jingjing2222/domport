//! Load deployed files on a mobile target with no extension registration.
//! P14 and P15 cover actual UIKit and Android View adapters separately.
use domport_core::dom::Document;
use domport_runtime::{contract::*, vm::Vm};
use sha2::{Digest, Sha256};
use std::{env, fs, path::Path};

fn run(root: &Path, name: &str, generation: u64) -> PortResult<()> {
    let path = root.join(name);
    let script = fs::read_to_string(path.join("app.js")).expect("deployed JavaScript");
    let manifest = fs::read(path.join("domport.requires.json")).expect("deployed requirements");
    let id = DocumentId {
        surface: 7,
        generation,
    };
    let mut vm = Vm::new(Document::new(
        id,
        Viewport {
            width: 360.,
            height: 800.,
            scale: 2.,
        },
    )?)?;
    vm.execute(&script)?;
    assert!(vm.eval::<bool>("typeof __dp_domport_haptics_v1_m1==='undefined'")?);
    if name == "standard" {
        assert!(vm.eval::<bool>(
            "document.body.firstChild.offsetWidth===300 && typeof checkExtensions==='undefined'"
        )?);
    } else {
        assert!(vm.eval::<bool>(
            "typeof checkExtensions==='function' && globalThis.extensionResults===undefined"
        )?);
    }
    let revision = vm.with_document(|d| {
        let batch = d.flush()?.ok_or(PortError::NotFound)?;
        d.ack(generation, batch.revision, true)?;
        Ok(batch.revision)
    })?;
    vm.click(Tap {
        surface_id: id.surface,
        generation,
        revision,
        view_id: 2,
        x: 25.,
        y: 24.,
        monotonic_ns: 120000000,
    })?;
    if name == "standard" {
        assert!(vm.eval::<bool>("document.body.firstChild.offsetWidth===200")?);
    } else {
        assert!(vm.eval::<bool>("['h1','h2','i','a'].every(k=>extensionResults[k].status==='unavailable' && extensionResults[k].reason==='unsupported')")?);
    }
    assert!(vm.take_diagnostics().is_empty());
    vm.close();
    println!(
        "{} {} {:x} {:x}",
        env::consts::OS,
        name,
        Sha256::digest(script.as_bytes()),
        Sha256::digest(manifest)
    );
    Ok(())
}

fn main() {
    let root = env::args_os().nth(1).expect("deployed bundle directory");
    run(Path::new(&root), "standard", 1).unwrap();
    run(Path::new(&root), "extensions", 2).unwrap();
}
