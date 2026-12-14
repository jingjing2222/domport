//! The document and native views survive a history traversal. Input packets
//! from the previous display of those same views must not survive it.
use super::*;
use crate::resources::tests::server::Server;
use domport_core::{
    accessibility::{Request, action},
    forms::{Edit, Intent, Snapshot},
    pointer::{Device, Phase, Sample},
};
fn click(batch: &MountBatch, id: NodeId) -> Tap {
    Tap {
        surface_id: batch.surface_id,
        generation: batch.generation,
        revision: batch.revision,
        view_id: id,
        x: 3.,
        y: 2.,
        monotonic_ns: 77,
    }
}
fn view(batch: &MountBatch, text: &str) -> NodeId {
    batch
        .ops
        .iter()
        .find_map(|op| match op {
            MountOp::Create { id, initial, .. } if initial.text.as_deref() == Some(text) => {
                Some(*id)
            }
            _ => None,
        })
        .unwrap_or_else(|| panic!("no view for {text:?} in {batch:?}"))
}

fn number(bytes: &[u8], off: usize) -> u64 {
    u64::from_le_bytes(bytes[off..off + 8].try_into().unwrap())
}

fn drain(page: &mut Page, now: &mut u64) -> PortResult<()> {
    for _ in 0..256 {
        *now += 1_000;
        if !page.pump(*now)? {
            return Ok(());
        }
    }
    panic!("page never quiesced")
}

#[test]
fn restored_host_reissues_input_editor_semantics_and_retains_frame_identities() -> PortResult<()> {
    let doc = DocumentId {
        surface: 107,
        generation: 11,
    };
    let viewport = Viewport {
        width: 360.,
        height: 640.,
        scale: 2.,
    };
    let origin = Server::new();
    let mut foreign = Server::new();
    let url = origin.url("/page");
    let headers: Headers = vec![("Content-Type".into(), "text/html;charset=utf-8".into())];
    let policy = DocumentPolicy::web(doc, &url, "reader")?;
    let client = Rc::new(Client::new(policy.clone(), &url, headers.clone())?);
    let generations = Rc::new(Cell::new(doc.generation));
    let mut page = Page::new(
        policy,
        client,
        &url,
        headers,
        73,
        Host {
            viewport,
            text: None,
            images: None,
            native_scroll: true,
            generations: generations.clone(),
            scripting: true,
            assets: None,
        },
    )?;
    let vm = page.vm()?;
    vm.enable_native_scroll()?;
    let html = format!(
        r#"<!doctype html><body>
        <input id="field" aria-label="Name" style="height:40px"><button>parent</button>
        <script>globalThis.messages=[];addEventListener('message',e=>messages.push(e.origin+'|'+e.data))</script>
        <iframe srcdoc="<button>same</button><script>document.querySelector('button').onclick=()=>parent.postMessage('same','*')</script>"></iframe>
        <iframe src="{}"></iframe>
        <div style="height:2000px"></div>"#,
        foreign.url("/frame")
    );
    page.receive(&ResponsePart::Bytes(html.into_bytes()))?;
    page.receive(&ResponsePart::End)?;
    let mut now = 40_000_000_000;
    foreign.until(|s| {
        drain(&mut page, &mut now)?;
        Ok::<_, PortError>(s.requested("/frame"))
    })?;
    foreign.send("/frame",200,"Content-Type: text/html; charset=utf-8\r\n",br#"<!doctype html><button>foreign</button><script>document.querySelector('button').onclick=()=>parent.postMessage('foreign','*')</script>"#);
    foreign.until(|_| {
        drain(&mut page, &mut now)?;
        Ok::<_, PortError>(page.complete())
    })?;
    let first = page.render(now)?.unwrap();
    page.ack(doc.generation, first.revision, true)?;
    let parent = view(&first, "parent");
    let same = view(&first, "same");
    let cross = view(&first, "foreign");
    assert!(parent <= u32::MAX as u64 && same > u32::MAX as u64 && cross > u32::MAX as u64);
    assert_ne!(same, cross);
    let field = vm.with_document(|d| d.get_element_by_id("field"))?.unwrap();
    let editors = vm.editor_plan(Ok)?.unwrap();
    let access = vm.accessibility_plan(Ok)?.unwrap();
    let pointers = vm.input_plan(Ok)?.unwrap();
    for packet in [&editors, &access, &pointers] {
        assert_eq!(number(packet, 16), doc.generation);
    }
    let edit = Edit {
        source: click(&first, number(&editors, 32)),
        sequence: 1,
        based_on: number(&editors, 40),
        intent: Intent::Focus,
        text: Snapshot::default(),
    };
    let request = Request {
        document: doc,
        revision: first.revision,
        sequence: number(&access, 32),
        node: field,
        action: action::FOCUS,
        monotonic_ns: 100,
    };
    let down = Sample {
        hit: click(&first, parent),
        pointer: 1,
        device: Device::Touch,
        phase: Phase::Down,
        pressure: 1.,
        width: 1.,
        height: 1.,
        buttons: 1,
    };
    let scroll = Tap {
        x: 0.,
        y: 20.,
        ..click(&first, 1)
    };
    let expected = format!("{}|same,{}|foreign", origin.url(""), foreign.url(""));
    for id in [same, cross] {
        page.click(click(&first, id))?;
        drain(&mut page, &mut now)?;
    }
    assert_eq!(vm.eval::<String>("messages.join(',')")?, expected);
    vm.edit(edit.clone())?;
    vm.pointer(down)?;
    page.freeze(now)?;
    assert_eq!(vm.execute("throw 1"), Err(PortError::Stale));
    let generation = generations.get() + 1;
    generations.set(generation);
    now += 1_000_000;
    page.restore(now, generation, viewport)?;
    assert_eq!(vm.identity(), doc);
    assert_eq!(page.presentation(), generation);
    assert_eq!(
        page.ack(doc.generation, first.revision, true),
        Err(PortError::Stale)
    );
    assert_eq!(vm.edit(edit.clone()), Err(PortError::Stale));
    assert_eq!(vm.pointer(down), Err(PortError::Stale));
    assert_eq!(vm.native_scroll(scroll, 1, true), Err(PortError::Stale));
    assert_eq!(vm.accessibility_action(request), Err(PortError::Stale));
    let mut revision = first.revision;
    if let Some(batch) = page.render(now)? {
        assert_eq!(batch.generation, generation);
        assert!(
            !batch
                .ops
                .iter()
                .any(|op| matches!(op, MountOp::Create { .. } | MountOp::Destroy { .. }))
        );
        revision = batch.revision;
        page.ack(generation, revision, true)?;
    }
    let fresh = |view| Tap {
        generation,
        revision,
        ..click(&first, view)
    };
    let new_editors = vm.editor_plan(Ok)?.unwrap();
    let new_access = vm.accessibility_plan(Ok)?.unwrap();
    let new_pointers = vm.input_plan(Ok)?.unwrap();
    for packet in [&new_editors, &new_access, &new_pointers] {
        assert_eq!(number(packet, 16), generation);
    }
    assert_eq!(number(&new_editors, 32), edit.source.view_id);
    assert_eq!(number(&new_editors, 48), 0);
    for id in [same, cross] {
        assert_eq!(page.click(click(&first, id)), Err(PortError::Stale));
        page.click(fresh(id))?;
        drain(&mut page, &mut now)?;
    }
    assert_eq!(
        vm.eval::<String>("messages.join(',')")?,
        format!("{expected},{expected}")
    );
    vm.accessibility_action(Request {
        document: DocumentId { generation, ..doc },
        revision,
        sequence: number(&new_access, 32),
        ..request
    })?;
    vm.edit(Edit {
        source: fresh(edit.source.view_id),
        based_on: number(&new_editors, 40),
        ..edit
    })?;
    assert!(vm.eval::<bool>("document.activeElement===document.getElementById('field')")?);
    vm.pointer(Sample {
        hit: fresh(parent),
        ..down
    })?;
    vm.native_scroll(
        Tap {
            generation,
            revision,
            ..scroll
        },
        1,
        true,
    )?;
    Ok(())
}
