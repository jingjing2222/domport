//! Additional transaction adversaries run in a real mobile QuickJS process.
//! No fixture callbacks, script substitutes or simulated document implementations.
use domport::{
    abi::{
        DP_CLOSED, DP_EMPTY, DP_OK, DP_SCRIPT, DP_STALE, DpBuffer, DpBytes, DpClick, DpStatus,
        DpViewport, DpWidthRead,
    },
    surface::*,
};
use domport_runtime::{contract::*, document::Surface};
use std::{cell::Cell, rc::Rc};

const BASE: &str = include_str!("../../../contracts/fixtures/render.js");
const VARIANT: &str = include_str!("../../../platforms/ios/RuntimeTests/App/variant.js");
const FIXED: [&[u8]; 3] = [
    include_bytes!("../../../contracts/fixtures/mount-1.bin"),
    include_bytes!("../../../contracts/fixtures/mount-2.bin"),
    include_bytes!("../../../contracts/fixtures/mount-3.bin"),
];
const TAP: Tap = Tap {
    surface_id: 7,
    generation: 1,
    revision: 1,
    view_id: 2,
    x: 25.,
    y: 24.,
    monotonic_ns: 120_000_000,
};
const OK: DpStatus = DP_OK as DpStatus;

fn surface() -> PortResult<Surface> {
    Surface::new(
        7,
        Viewport {
            width: 375.,
            height: 812.,
            scale: 3.,
        },
    )
}

fn packed(name: &str, bytes: &[u8]) {
    use std::fmt::Write;
    let mut hex = String::new();
    for value in bytes {
        write!(&mut hex, "{value:02x}").unwrap();
    }
    println!("packet {name} {hex}");
}

fn transaction(host: &Surface) -> PortResult<MountBatch> {
    Ok(host.flush()?.expect("missing native transaction"))
}

fn bridge(source: &str, name: &str, initial: i32, update: i32, version: u8) {
    let prefix = match version {
        1 => "",
        2 => "typography-",
        3 => "language-",
        _ => unreachable!(),
    };
    let flush = match version {
        1 => dp_flush,
        2 => dp_flush_with_typography,
        3 => dp_flush_with_language,
        _ => unreachable!(),
    };
    let mut handle = 0;
    let screen = DpViewport {
        width: 375.,
        height: 812.,
        scale: 3.,
    };
    assert_eq!(unsafe { dp_create(7, screen, &mut handle) }, OK);
    let input = DpBytes {
        data: source.as_ptr(),
        len: source.len(),
    };
    let mut current = 0;
    let load =
        |out: &mut u64| unsafe { dp_load(handle, DP_SCRIPT, input, DpBytes::default(), out) };
    let tap = DpClick {
        surface_id: TAP.surface_id,
        generation: TAP.generation,
        revision: TAP.revision,
        view_id: TAP.view_id,
        x: TAP.x,
        y: TAP.y,
        monotonic_ns: TAP.monotonic_ns,
    };
    assert_eq!(load(&mut current), OK);
    assert_eq!(current, 1);
    for (generation, revision, width) in [(1, 1, initial), (1, 2, update), (2, 1, initial)] {
        if generation == 2 {
            assert_eq!(load(&mut current), OK);
            assert_eq!(current, generation);
            assert_eq!(dp_click(handle, tap), DP_STALE);
            assert_eq!(dp_ack(handle, 1, 2, 1), DP_STALE);
        }
        if revision == 2 {
            assert_eq!(dp_click(handle, tap), OK);
        }
        let mut read = DpWidthRead::default();
        assert_eq!(
            unsafe { dp_last_width_read(handle, generation, &mut read) },
            OK
        );
        assert_eq!(
            (read.node_id, read.width, read.sequence),
            (2, width, revision)
        );
        let mut output = DpBuffer::default();
        assert_eq!(unsafe { flush(handle, &mut output) }, OK);
        assert!(!output.data.is_null() && output.len > 40 && output.token > 0);
        let bytes = unsafe { std::slice::from_raw_parts(output.data, output.len) };
        if version == 1 && generation == 1 && name == "standard" {
            assert_eq!(bytes, FIXED[revision as usize - 1]);
        }
        packed(&format!("{prefix}{name}-{generation}-{revision}"), bytes);
        assert_eq!(dp_release_buffer(output.token), OK);
        assert_eq!(dp_release_buffer(output.token), DP_STALE);
        assert_eq!(dp_ack(handle, generation, revision + 1, 1), DP_STALE);
        if revision == 1 {
            assert_eq!(dp_click(handle, tap), DP_STALE);
        }
        assert_eq!(unsafe { flush(handle, &mut output) }, DP_EMPTY as DpStatus);
        assert_eq!(dp_ack(handle, generation, revision, 1), OK);
        assert_eq!(dp_ack(handle, generation, revision, 1), DP_STALE);
        assert_eq!(unsafe { flush(handle, &mut output) }, DP_EMPTY as DpStatus);
    }
    assert_eq!(dp_close(handle), OK);
    assert_eq!(dp_ack(handle, 2, 1, 1), DP_CLOSED);
    assert_eq!(dp_click(handle, tap), DP_CLOSED);
    println!(
        "bridge {prefix}{name} first={initial} after={update} reset={initial} stale={DP_STALE} closed={DP_CLOSED}"
    );
}

fn identity() -> PortResult<()> {
    let mut host = surface()?;
    assert_eq!(host.load_script(BASE, "render.js")?, 1);
    let retired = host.vm()?;
    let callback = Rc::new(Cell::new(0));
    let count = callback.clone();
    host.on_dispose(move || count.set(count.get() + 1))?;
    retired.execute(r#"
        const box=document.body.firstChild
        const style=box.style
        let deliveries=0
        function count(e) {
            if(e.target !== box || !e.isTrusted || e.clientX!==25 || e.clientY!==24) throw Error('wrong input')
            deliveries++
        }
        box.addEventListener('click',count)
        box.addEventListener('click',count)
    "#)?;
    retired.collect_garbage()?;
    assert!(retired.eval::<bool>("box===document.body.childNodes[0] && style===box.style")?);
    assert_eq!(transaction(&host)?.encode()?, FIXED[0]);
    host.ack(1, 1, true)?;
    assert!(host.click(TAP)?);
    assert!(retired.eval::<bool>("deliveries===1 && style===box.style && box.offsetWidth===200")?);
    assert_eq!(transaction(&host)?.encode()?, FIXED[1]);
    retired.execute("box.remove()")?;
    assert_eq!(host.flush()?, None);
    host.ack(1, 2, true)?;
    let bytes = transaction(&host)?.encode()?;
    assert_eq!(bytes, FIXED[2]);
    packed("removed", &bytes);
    host.ack(1, 3, true)?;
    assert!(matches!(
        host.load_script("throw Error('aborted')", "broken.js"),
        Err(PortError::Exception(_))
    ));
    assert_eq!(callback.get(), 0);
    assert!(Rc::ptr_eq(&retired, &host.vm()?));
    assert!(retired.take_diagnostics().is_empty());
    let generation = host.load_script(VARIANT, "variant.js")?;
    assert!(generation > 1);
    assert_eq!(callback.get(), 1);
    assert_eq!(
        retired.execute("box.style.width='1px'"),
        Err(PortError::Closed)
    );
    assert_eq!(host.ack(1, 3, true), Err(PortError::Stale));
    assert_eq!(host.click(TAP), Err(PortError::Stale));
    assert_eq!(
        host.vm()?
            .eval::<i32>("document.body.firstChild.offsetWidth")?,
        173
    );
    drop(host);
    assert_eq!(callback.get(), 1);
    println!("identity deliveries=1 dispose=1 abort=retained callback=closed");
    Ok(())
}

fn pending() -> PortResult<()> {
    let mut host = surface()?;
    host.load_script(BASE, "render.js")?;
    let vm = host.vm()?;
    let first = transaction(&host)?;
    assert_eq!(first.encode()?, FIXED[0]);
    vm.execute("const a=document.body.firstChild;a.style.width='67px'")?;
    assert_eq!(host.flush()?, None);
    vm.execute("a.style.width='211px'")?;
    assert_eq!(host.ack(2, 1, true), Err(PortError::Stale));
    assert_eq!(host.ack(1, 9, false), Err(PortError::Stale));
    assert_eq!(host.flush()?, None);
    host.ack(1, 1, true)?;
    let discard = transaction(&host)?;
    assert_eq!(discard.base_revision, 1);
    assert!(
        matches!(&discard.ops[..],[MountOp::Update{id:2,patch}] if patch.frame.unwrap().width == 211.)
    );
    host.ack(1, 1, false)?;
    let retry = transaction(&host)?;
    assert_eq!(retry.ops, discard.ops);
    assert_eq!(retry.base_revision, 1);
    assert!(retry.revision > discard.revision);
    assert_eq!(host.ack(1, discard.revision, true), Err(PortError::Stale));
    host.ack(1, retry.revision, true)?;
    assert_eq!(host.flush()?, None);
    packed("retry", &retry.encode()?);
    println!(
        "pending last=211 discarded={} retry={} base={}",
        discard.revision, retry.revision, retry.base_revision
    );
    vm.execute("const b=a.cloneNode();document.body.appendChild(b)")?;
    let insert = transaction(&host)?;
    assert!(insert.ops.iter().any(|op| matches!(
        op,
        MountOp::Insert {
            id: 3,
            parent: 1,
            ..
        }
    )));
    host.ack(1, insert.revision, true)?;
    packed("insert", &insert.encode()?);
    vm.execute("document.body.insertBefore(b,a)")?;
    let moved = transaction(&host)?;
    assert!(
        moved
            .ops
            .iter()
            .any(|op| matches!(op, MountOp::Move { .. }))
    );
    assert!(
        !moved
            .ops
            .iter()
            .any(|op| matches!(op, MountOp::Create { .. } | MountOp::Destroy { .. }))
    );
    host.ack(1, moved.revision, true)?;
    packed("move", &moved.encode()?);
    assert!(vm.eval::<bool>("document.body.firstChild===b && document.body.lastChild===a")?);
    vm.execute("b.remove()")?;
    let detached = transaction(&host)?;
    assert!(
        detached
            .ops
            .iter()
            .any(|op| matches!(op, MountOp::Remove { id: 3 }))
    );
    assert!(
        detached
            .ops
            .iter()
            .any(|op| matches!(op, MountOp::Destroy { id: 3 }))
    );
    host.ack(1, detached.revision, true)?;
    packed("destroy", &detached.encode()?);
    assert_eq!(host.flush()?, None);
    assert!(vm.eval::<bool>("document.body.firstChild===a && !b.isConnected")?);
    println!("movement retained=2 destroyed=3");
    Ok(())
}

fn main() -> PortResult<()> {
    println!("start {} {}", std::env::consts::OS, std::env::consts::ARCH);
    for version in 1..=3 {
        bridge(BASE, "standard", 300, 200, version);
        bridge(VARIANT, "variant", 173, 241, version);
    }
    identity()?;
    pending()?;
    println!("complete");
    Ok(())
}
