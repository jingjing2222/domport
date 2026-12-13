use super::*;

#[test]
fn utf16_replacements_share_w03_grapheme_boundaries() -> PortResult<()> {
    let phrase = "a👩🏽‍💻한b";
    assert_eq!(length(phrase), 12);
    assert_eq!(snap(phrase, 2..2), 8..8);
    assert_eq!(snap(phrase, 3..6), 1..8);
    assert_eq!(snap(phrase, 9..10), 8..11);
    assert_eq!(slice(phrase, 2..6), Err(PortError::Invalid));
    let mut state = Snapshot {
        value: phrase.into(),
        ..Default::default()
    };
    state.replace(3..5, "각", "select")?;
    assert_eq!(state.value, "a각한b");
    assert_eq!(state.selection, 1..2);
    state.replace(3..4, "한", "end")?;
    assert_eq!(state.value, "a각한b");
    assert_eq!(state.selection, 3..3);
    assert_eq!(difference("a각한b", "a가가한b"), (1..2, "가가".into()));
    Ok(())
}

fn setup() -> PortResult<(Document, Editors, Edit)> {
    let mut doc = Document::new(
        DocumentId {
            surface: 15,
            generation: 3,
        },
        Viewport {
            width: 340.,
            height: 600.,
            scale: 2.,
        },
    )?;
    let id = doc.create_element("input")?;
    doc.set_style(id, "height", "36px")?;
    doc.append_child(doc.body()?, id)?;
    let revision = doc.flush()?.unwrap().revision;
    doc.ack(3, revision, true)?;
    let mut fields = Editors::default();
    let bytes = fields.plan(&doc, Ok)?.unwrap();
    assert_eq!(&bytes[..4], b"DPE1");
    assert_eq!(bytes.len(), 80);
    let event = Edit {
        source: Tap {
            surface_id: 15,
            generation: 3,
            revision,
            view_id: id,
            x: 0.,
            y: 0.,
            monotonic_ns: 999,
        },
        sequence: 1,
        based_on: 1,
        intent: Intent::Composition,
        text: Snapshot {
            value: "각".into(),
            selection: 1..1,
            marked: Some(0..1),
            backward: false,
        },
    };
    Ok((doc, fields, event))
}

#[test]
fn marked_text_survives_a_controlled_redraw_and_reattachment_rejects_retired_editor()
-> PortResult<()> {
    let (mut doc, mut model, edit) = setup()?;
    let id = edit.source.view_id;
    let first = model.prepare(&doc, edit.clone())?;
    assert!(first.started && first.changed && first.composing);
    model.finish(&first, true)?;
    model.write(&doc, id, "old controlled value")?;
    let first_reply = model.plan(&doc, Ok)?.unwrap();
    assert_eq!(
        u64::from_le_bytes(first_reply[48..56].try_into().unwrap()),
        1
    );
    assert_eq!(
        u32::from_le_bytes(first_reply[68..72].try_into().unwrap()),
        0
    );
    assert_eq!(
        u32::from_le_bytes(first_reply[72..76].try_into().unwrap()),
        1
    );
    assert_eq!(&first_reply[80..], "각".as_bytes());
    assert!(matches!(
        model.prepare(&doc, edit.clone()),
        Err(PortError::Stale)
    ));
    let mut next = edit.clone();
    next.sequence = 2;
    next.text.value = "가가".into();
    next.text.marked = Some(1..2);
    next.text.selection = 2..2;
    let second = model.prepare(&doc, next.clone())?;
    assert_eq!(second.inserted, "가가");
    model.finish(&second, true)?;
    assert_eq!(model.value(&doc, id)?, "가가");
    doc.remove_child(doc.body()?, id)?;
    let rev = doc.flush()?.unwrap().revision;
    doc.ack(3, rev, true)?;
    assert!(model.plan(&doc, Ok)?.is_none());
    doc.append_child(doc.body()?, id)?;
    let rev = doc.flush()?.unwrap().revision;
    doc.ack(3, rev, true)?;
    let reinstated = model.plan(&doc, Ok)?.unwrap();
    next.sequence = 3;
    next.source.revision = rev;
    assert!(matches!(
        model.prepare(&doc, next.clone()),
        Err(PortError::Stale)
    ));
    next.based_on = u64::from_le_bytes(reinstated[40..48].try_into().unwrap());
    assert!(model.prepare(&doc, next).is_ok());
    Ok(())
}

#[test]
fn canceled_edit_and_malformed_ranges_cannot_consume_a_newer_edit() -> PortResult<()> {
    let (doc, mut model, mut event) = setup()?;
    event.text.marked = None;
    event.intent = Intent::Paste;
    event.text.selection = 0..4;
    assert!(matches!(
        model.prepare(&doc, event.clone()),
        Err(PortError::Invalid)
    ));
    event.text.selection = 1..1;
    let step = model.prepare(&doc, event.clone())?;
    model.finish(&step, false)?;
    assert_eq!(model.value(&doc, event.source.view_id)?, "");
    let failed = model.plan::<()>(&doc, |_| Err(PortError::Quota));
    assert_eq!(failed, Err(PortError::Quota));
    let bytes = model.plan(&doc, Ok)?.unwrap();
    assert_eq!(bytes.len(), 80);
    assert_eq!(u64::from_le_bytes(bytes[48..56].try_into().unwrap()), 1);
    assert!(model.plan(&doc, Ok)?.is_none());
    assert!(matches!(model.prepare(&doc, event), Err(PortError::Stale)));
    Ok(())
}
