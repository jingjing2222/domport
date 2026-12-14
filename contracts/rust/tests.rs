use super::{doubles::*, *};
const DOC: DocumentId = DocumentId {
    surface: 7,
    generation: 1,
};

#[test]
fn fixture_applies_once_preserves_identity_and_disposes() {
    let batches: Vec<MountBatch> =
        serde_json::from_str(include_str!("../fixtures/mount.json")).unwrap();
    let mut h = MockMount::new(DOC);
    assert_eq!(h.apply(&batches[0]), Ok(1));
    assert_eq!(h.apply(&batches[0]), Err(PortError::Stale));
    assert_eq!(h.views[&2].props.frame.unwrap().width, 300.);
    assert_eq!(h.views[&2].props.background, Some(0x0000ffff));
    let mut bad = batches[1].clone();
    bad.ops.push(MountOp::Destroy { id: 2 });
    assert_eq!(h.apply(&bad), Err(PortError::Invalid));
    assert_eq!(h.views[&2].props.frame.unwrap().width, 300.);
    assert_eq!(h.apply(&batches[1]), Ok(2));
    assert_eq!(h.views[&2].props.frame.unwrap().width, 200.);
    assert_eq!(h.creations, 1);
    assert_eq!(h.apply(&batches[2]), Ok(3));
    assert_eq!(h.views.len(), 1);
}
#[test]
fn document_port_has_synchronous_reads_and_scoped_events() -> PortResult<()> {
    let mut d = DocumentDouble::default();
    let port: &mut dyn DocumentPort = &mut d;
    let id = port.create_element("div")?;
    port.append_child(port.body()?, id)?;
    for w in ["100px", "200px", "300px"] {
        port.set_style(id, "width", w)?;
    }
    assert_eq!(port.offset_width(id)?, 300);
    port.add_listener(id, "click", 5, Default::default())?;
    let mut tap: Tap = serde_json::from_str(include_str!("../fixtures/input.json")).unwrap();
    assert_eq!(port.click(tap)?.listeners[0].id, 5);
    tap.generation += 1;
    assert_eq!(port.click(tap), Err(PortError::Stale));
    port.close();
    assert_eq!(port.body(), Err(PortError::Closed));
    Ok(())
}
#[test]
fn replace_after_commit_cancel_and_reorder() -> PortResult<()> {
    let mut p = PipelineDouble::default();
    let first = p.begin(Entry::Url("https://example.test/".into()))?;
    p.commit(first, DOC)?;
    let req = |id| Request {
        id,
        document: DOC,
        url: format!("https://example.test/{id}"),
        method: "GET".into(),
        headers: vec![],
        body: vec![],
        lease: None,
    };
    p.request(req(10))?;
    p.request(req(11))?;
    p.receive(11, ResponsePart::Bytes(vec![3]))?;
    p.receive(11, ResponsePart::End)?;
    for b in [vec![1], vec![2]] {
        p.receive(10, ResponsePart::Bytes(b))?;
    }
    p.receive(10, ResponsePart::End)?;
    let ids = p.responses.iter().map(|(id, _)| *id).collect::<Vec<_>>();
    assert_eq!(ids, [11, 11, 10, 10, 10]);
    let next = DocumentId {
        generation: 2,
        ..DOC
    };
    let cancelled = p.begin(Entry::Url("https://cancel.test/".into()))?;
    ResponsePort::cancel(&mut p, cancelled);
    assert_eq!(p.commit(cancelled, next), Err(PortError::Stale));
    let second = p.begin(Entry::Url("https://second.test/".into()))?;
    p.request(req(12))?;
    p.request(req(13))?;
    ResponsePort::cancel(&mut p, 13);
    assert_eq!(p.receive(13, ResponsePart::End), Err(PortError::Stale));
    assert_eq!(p.current, Some(DOC));
    p.commit(second, next)?;
    assert_eq!(p.receive(12, ResponsePart::End), Err(PortError::Stale));
    assert_eq!(p.microtasks(DOC), Err(PortError::Stale));
    Ok(())
}
#[test]
fn script_pause_reentry_and_generation_revocation() -> PortResult<()> {
    let mut p = PipelineDouble {
        current: Some(DOC),
        ..Default::default()
    };
    let point = InsertionPoint {
        document: DOC,
        sequence: 1,
        script: 4,
    };
    p.next_pause = Some(point);
    assert_eq!(
        p.feed(DOC, b"<script></script>", false)?,
        ParserState::Suspended(point)
    );
    assert_eq!(p.feed(DOC, b"tail", false), Err(PortError::Busy));
    p.write(point, "<i>insert</i>")?;
    p.resume(point)?;
    assert_eq!(p.write(point, "again"), Err(PortError::Stale));
    for byte in "한".as_bytes() {
        p.feed(DOC, &[*byte], false)?;
    }
    assert_eq!(p.feed(DOC, b"", true)?, ParserState::Complete);
    assert_eq!(p.bytes, "<script></script>한".as_bytes());
    ParserPort::cancel(&mut p, DOC);
    assert_eq!(p.feed(DOC, b"", true), Err(PortError::Stale));
    Ok(())
}
#[test]
fn packed_host_fixtures_match_and_nonfinite_frames_fail() {
    let mut batches: Vec<MountBatch> =
        serde_json::from_str(include_str!("../fixtures/mount.json")).unwrap();
    let golden: [&[u8]; 3] = [
        include_bytes!("../fixtures/mount-1.bin"),
        include_bytes!("../fixtures/mount-2.bin"),
        include_bytes!("../fixtures/mount-3.bin"),
    ];
    for (batch, bytes) in batches.iter().zip(golden) {
        assert_eq!(batch.encode().unwrap(), bytes);
    }
    if let MountOp::Update { patch, .. } = &mut batches[1].ops[0] {
        patch.frame.as_mut().unwrap().width = f32::NAN;
    }
    assert_eq!(batches[1].encode(), Err(PortError::Invalid));
}
#[test]
fn host_revokes_late_and_duplicate_requests() -> PortResult<()> {
    let mut h = HostDouble::default();
    let method = Method {
        capability: "domport.haptics".into(),
        major: 1,
        min_minor: 0,
        method: 1,
        scope: "haptics.selection".into(),
    };
    let principal = Principal {
        origin: "https://example.test".into(),
        account: "a".into(),
        app: Some("sample".into()),
        top_level: true,
    };
    assert!(!h.allows(DOC, &principal, &method));
    h.grants.push((DOC, principal.clone(), method.clone()));
    for request in [1, 2, 3] {
        h.submit(Call {
            document: DOC,
            request,
            handle: 1,
            method: method.clone(),
            payload: vec![],
        })?;
    }
    h.resolve(DOC, 1, NativeResult::Ok(vec![]))?;
    assert_eq!(h.cancel(DOC, 1), Err(PortError::Stale));
    h.cancel(DOC, 2)?;
    let late = h.calls[&(DOC, 3)].clone();
    h.close(DOC);
    assert_eq!(h.submit(late), Err(PortError::Stale));
    assert!(!h.allows(DOC, &principal, &method));
    assert_eq!(
        h.resolve(DOC, 3, NativeResult::Ok(vec![])),
        Err(PortError::Stale)
    );
    assert_eq!(h.replies.len(), 2);
    h.put(&principal, "sample", Some(b"data"))?;
    assert_eq!(
        h.get(
            &Principal {
                account: "b".into(),
                ..principal
            },
            "sample"
        )?,
        None
    );
    Ok(())
}
#[test]
fn navigation_ids_never_alias_resources_even_after_close() -> PortResult<()> {
    let mut p = PipelineDouble::default();
    let url = || Entry::Url("https://a.test/".into());
    let first = p.begin(url())?;
    p.commit(first, DOC)?;
    let request = |id, doc| Request {
        id,
        document: doc,
        url: "https://a.test/style.css".into(),
        method: "GET".into(),
        headers: vec![],
        body: vec![],
        lease: None,
    };
    p.request(request(2, DOC))?;
    let next = p.begin(url())?;
    assert_ne!(next, 2);
    assert_eq!(p.request(request(next, DOC)), Err(PortError::Stale));
    ResponsePort::cancel(&mut p, next);
    p.receive(2, ResponsePart::End)?;
    let old = p.begin(url())?;
    let doc = DocumentId {
        generation: 2,
        ..DOC
    };
    p.commit(old, doc)?;
    assert_eq!(p.request(request(2, doc)), Err(PortError::Stale));
    assert_eq!(
        p.receive(2, ResponsePart::Bytes(vec![42])),
        Err(PortError::Stale)
    );
    ParserPort::cancel(&mut p, doc);
    let replacement = p.begin(url())?;
    assert_eq!(p.commit(replacement, DOC), Err(PortError::Stale));
    Ok(())
}
