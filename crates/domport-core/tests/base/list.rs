use super::*;

fn marker_id(owner: NodeId) -> NodeId {
    (1u64 << 32) | owner
}

#[test]
fn list_marker_lives_in_the_scene_not_the_dom_and_keeps_owner_after_reorder() -> PortResult<()> {
    let mut d = doc();
    let mut host = MockMount::new(ID);
    let list = d.create_element("ol")?;
    d.set_attribute(list, "reversed", Some(""))?;
    d.append_child(d.body()?, list)?;
    let mut items = vec![];
    for word in ["walk", "ride", "fly"] {
        let li = d.create_element("li")?;
        let label = d.create_text(word)?;
        d.append_child(li, label)?;
        d.append_child(list, li)?;
        items.push(li)
    }
    d.set_attribute(items[1], "value", Some("7"))?;
    let start = apply(&mut d, &mut host)?;
    let labels: std::collections::HashMap<_, _> = start
        .ops
        .iter()
        .filter_map(|op| match op {
            MountOp::Create {
                id,
                view: ViewKind::Text,
                initial,
            } if *id > (1u64 << 32) => Some((*id, initial.text.clone().unwrap())),
            _ => None,
        })
        .collect();
    assert_eq!(labels.len(), 3);
    for (item, text) in items.iter().zip(["3. ", "7. ", "6. "]) {
        assert_eq!(labels[&marker_id(*item)], text);
        assert_eq!(d.applied_view(*item)?, Some(*item));
        assert_eq!(d.applied_node(marker_id(*item))?, Some(*item));
        assert_eq!(d.children(*item)?.len(), 1);
    }
    assert_eq!(d.text_content(list)?, "walkridefly");
    let marker = marker_id(items[0]);
    let click = Tap {
        view_id: marker,
        revision: start.revision,
        generation: ID.generation,
        surface_id: ID.surface,
        ..tap()
    };
    assert_eq!(d.click(click)?.target, items[0]);
    d.append_child(list, items[0])?;
    let changed = apply(&mut d, &mut host)?;
    assert!(changed.ops.iter().any(|op| matches!(op,MountOp::Update{id,patch} if *id==marker&&patch.text.as_deref()==Some("5. "))));
    assert!(
        !changed
            .ops
            .iter()
            .any(|op| matches!(op,MountOp::Destroy{id} if *id==marker))
    );
    assert!(matches!(d.click(click), Err(PortError::Stale)));
    d.set_style(list, "list-style", "none")?;
    let removed = apply(&mut d, &mut host)?;
    assert_eq!(
        removed
            .ops
            .iter()
            .filter(|op| matches!(op,MountOp::Destroy{id} if *id>(1<<32)))
            .count(),
        3
    );
    assert_eq!(d.applied_node(marker)?, None);
    assert_eq!(d.text_content(list)?, "rideflywalk");
    Ok(())
}
