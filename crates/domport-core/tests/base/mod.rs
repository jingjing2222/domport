use crate::contract::{doubles::MockMount, *};
use crate::dom::{Document, MutationKind};
mod list;

const ID: DocumentId = DocumentId {
    surface: 7,
    generation: 1,
};
const VIEWPORT: Viewport = Viewport {
    width: 375.,
    height: 812.,
    scale: 3.,
};

fn doc() -> Document {
    Document::new(ID, VIEWPORT).unwrap()
}

fn new_box(d: &mut Document, width: &str) -> PortResult<NodeId> {
    let id = d.create_element("div")?;
    d.set_style(id, "width", width)?;
    d.set_style(id, "height", "48px")?;
    d.set_style(id, "background-color", "blue")?;
    d.append_child(d.body()?, id)?;
    Ok(id)
}

fn apply(d: &mut Document, host: &mut MockMount) -> PortResult<MountBatch> {
    let batch = d.flush()?.expect("a visible change must produce a batch");
    let rev = host.apply(&batch)?;
    d.ack(batch.generation, rev, true)?;
    Ok(batch)
}

fn tap() -> Tap {
    serde_json::from_str(include_str!("../../../../contracts/fixtures/input.json")).unwrap()
}

#[test]
fn fixed_script_as_port_calls_replays_all_three_packed_batches() -> PortResult<()> {
    let mut d = doc();
    let mut host = MockMount::new(ID);
    let id = d.create_element("div")?;
    for width in ["100px", "200px", "300px"] {
        d.set_style(id, "width", width)?;
    }
    assert_eq!(d.offset_width(id)?, 0);
    d.set_style(id, "height", "48px")?;
    d.set_style(id, "background-color", "blue")?;
    d.append_child(d.body()?, id)?;
    assert_eq!(d.offset_width(id)?, 300);
    assert_eq!(d.applied_revision(), 0);
    assert_eq!(host.creations, 0);
    d.add_listener(id, "click", 19, Default::default())?;
    assert_eq!(
        apply(&mut d, &mut host)?.encode()?,
        include_bytes!("../../../../contracts/fixtures/mount-1.bin")
    );
    assert!(d.flush()?.is_none());
    assert_eq!(d.click(tap())?.listeners[0].id, 19);
    d.set_style(id, "width", "200px")?;
    assert_eq!(d.offset_width(id)?, 200);
    assert_eq!(
        apply(&mut d, &mut host)?.encode()?,
        include_bytes!("../../../../contracts/fixtures/mount-2.bin")
    );
    assert!(d.flush()?.is_none());
    assert_eq!(host.creations, 1);
    d.remove_child(d.body()?, id)?;
    assert_eq!(
        apply(&mut d, &mut host)?.encode()?,
        include_bytes!("../../../../contracts/fixtures/mount-3.bin")
    );
    assert_eq!(host.views.len(), 1);
    Ok(())
}

#[test]
fn reads_observe_every_write_while_only_the_final_value_reaches_the_host() -> PortResult<()> {
    let mut d = doc();
    let mut host = MockMount::new(ID);
    let id = new_box(&mut d, "0px")?;
    for width in [0.125f32, 17.5, 439.25, 711.75, 221.5] {
        d.set_style(id, "width", &format!("{width}px"))?;
        assert_eq!(d.frame(id)?.width, width);
        assert_eq!(d.offset_width(id)?, width.round() as i32);
        let stats = d.layout_stats();
        for _ in 0..100 {
            assert_eq!(d.frame(id)?.width, width);
        }
        assert_eq!(d.layout_stats(), stats);
    }
    let mutations = d.take_mutations();
    let writes = mutations
        .iter()
        .filter(|m| matches!(&m.kind, MutationKind::Attributes { name, .. } if name=="style"));
    assert_eq!(writes.count(), 8);
    assert!(d.mutations().is_empty());
    assert_eq!(apply(&mut d, &mut host)?.ops.len(), 2);
    assert_eq!(host.views[&id].props.frame.unwrap().width, 221.5);
    d.set_style(id, "background-color", "red")?;
    let color = apply(&mut d, &mut host)?;
    assert!(
        matches!(&color.ops[..], [MountOp::Update { patch, .. }] if patch.background==Some(0xff0000ff) && patch.frame.is_none())
    );
    d.set_style(id, "background-color", "")?;
    apply(&mut d, &mut host)?;
    assert_eq!(host.views[&id].props.background, Some(0));
    assert_eq!(host.creations, 1);
    Ok(())
}

#[test]
fn delayed_lost_and_duplicate_acknowledgments_preserve_actual_state() -> PortResult<()> {
    let mut d = doc();
    let mut host = MockMount::new(ID);
    let first = new_box(&mut d, "213px")?;
    let batch = d.flush()?.unwrap();
    assert_eq!(d.click(tap()), Err(PortError::Stale));
    d.set_style(first, "width", "53px")?;
    assert_eq!(d.offset_width(first)?, 53);
    assert_eq!(d.flush()?, None);
    d.set_style(first, "width", "65px")?;
    let second = new_box(&mut d, "68px")?;
    assert_eq!(d.ack(2, batch.revision, true), Err(PortError::Stale));
    assert_eq!(d.ack(1, batch.revision + 1, true), Err(PortError::Stale));
    assert!(d.flush()?.is_none());
    d.ack(1, host.apply(&batch)?, true)?;
    assert_eq!(d.ack(1, batch.revision, true), Err(PortError::Stale));
    let discarded = d.flush()?.unwrap();
    d.ack(1, host.revision, false)?;
    let retry = d.flush()?.unwrap();
    assert_eq!(retry.base_revision, batch.revision);
    assert_eq!(discarded.ops, retry.ops);
    assert!(retry.revision > discarded.revision);
    assert_eq!(d.ack(1, discarded.revision, true), Err(PortError::Stale));
    d.ack(1, host.apply(&retry)?, true)?;
    assert_eq!(host.views[&first].props.frame.unwrap().width, 65.);
    assert_eq!(host.views[&second].props.frame.unwrap().width, 68.);
    assert_eq!(host.creations, 2);
    assert!(d.flush()?.is_none());
    Ok(())
}

#[test]
fn discarded_creation_does_not_become_an_update_or_destroy() -> PortResult<()> {
    let mut d = doc();
    let mut host = MockMount::new(ID);
    let id = new_box(&mut d, "28px")?;
    let discarded = d.flush()?.unwrap();
    d.remove_child(d.body()?, id)?;
    d.ack(1, 0, false)?;
    assert!(d.flush()?.is_none());
    d.append_child(d.body()?, id)?;
    let batch = apply(&mut d, &mut host)?;
    assert!(batch.revision > discarded.revision);
    assert_eq!(batch.ops, discarded.ops);
    let newer = new_box(&mut d, "17px")?;
    let pending = d.flush()?.unwrap();
    assert_eq!(d.ack(1, 730, false), Err(PortError::Stale));
    assert!(d.flush()?.is_none());
    d.ack(1, 0, false)?; // Host reset to a pre-mounted empty root.
    let mut reset = MockMount::new(ID);
    let after_reset = apply(&mut d, &mut reset)?;
    assert!(after_reset.revision > pending.revision);
    assert_eq!(after_reset.base_revision, 0);
    assert_eq!(reset.views[&1].children, [id, newer]);
    Ok(())
}

#[test]
fn accepted_initial_batch_can_be_removed_while_waiting() -> PortResult<()> {
    let mut d = doc();
    let mut host = MockMount::new(ID);
    let id = new_box(&mut d, "76px")?;
    let initial = d.flush()?.unwrap();
    d.remove_child(d.body()?, id)?;
    assert!(d.flush()?.is_none());
    d.ack(1, host.apply(&initial)?, true)?;
    assert_eq!(d.click(tap()), Err(PortError::Stale));
    let removal = apply(&mut d, &mut host)?;
    assert_eq!(
        removal.ops,
        [MountOp::Remove { id }, MountOp::Destroy { id }]
    );
    assert_eq!(d.style(id, "width")?, "76px");
    assert_eq!(d.offset_width(id)?, 0);
    d.append_child(d.body()?, id)?;
    apply(&mut d, &mut host)?;
    assert_eq!(d.offset_width(id)?, 76);
    assert_eq!(host.views[&1].children, [id]);
    Ok(())
}

#[test]
fn real_event_path_capture_target_bubble_and_snapshot_lifetime() -> PortResult<()> {
    let mut d = doc();
    let parent = new_box(&mut d, "47px")?;
    let child = d.create_element("em")?;
    d.append_child(parent, child)?;
    let root = d.document_node();
    let html = d.document_element()?.unwrap();
    let body = d.body()?;
    let capture = ListenerOptions {
        capture: true,
        ..Default::default()
    };
    let once = ListenerOptions {
        once: true,
        passive: true,
        ..Default::default()
    };
    d.add_listener(parent, "click", 1, Default::default())?;
    d.add_listener(parent, "click", 1, once)?;
    d.add_listener(parent, "other", 2, capture)?;
    d.add_listener(parent, "click", 3, capture)?;
    d.add_listener(root, "click", 4, capture)?;
    d.add_listener(child, "click", 5, once)?;
    d.add_listener(child, "click", 6, capture)?;
    d.add_listener(body, "click", 7, Default::default())?;
    let mut host = MockMount::new(ID);
    apply(&mut d, &mut host)?;
    let path = d.click(Tap {
        view_id: child,
        ..tap()
    })?;
    assert_eq!(path.nodes, [child, parent, body, html, root]);
    assert_eq!(
        path.listeners.iter().map(|l| l.id).collect::<Vec<_>>(),
        [4, 3, 6, 5, 1, 7]
    );
    assert_eq!(path.listeners[3].options, once);
    assert!(!path.listeners[4].options.once);
    d.remove_listener(child, "click", 5)?;
    assert!(!d.has_listener("click", &path.listeners[3]));
    d.remove_child(parent, child)?;
    assert_eq!(d.event_path(child, "click")?.nodes, [child]);
    assert_eq!(path.nodes[1], parent);
    assert_eq!(
        d.click(Tap {
            view_id: child,
            ..tap()
        }),
        Err(PortError::Stale)
    );
    Ok(())
}

#[test]
fn replacement_invalidates_pending_batches_and_callbacks_of_old_realm() -> PortResult<()> {
    let mut d = doc();
    let mut host = MockMount::new(ID);
    let id = new_box(&mut d, "76px")?;
    d.add_listener(id, "click", 9, Default::default())?;
    apply(&mut d, &mut host)?;
    for bad in [
        Tap {
            generation: 12,
            ..tap()
        },
        Tap {
            surface_id: 23,
            ..tap()
        },
        Tap {
            revision: 0,
            ..tap()
        },
        Tap {
            revision: 2,
            ..tap()
        },
        Tap {
            view_id: 11,
            ..tap()
        },
    ] {
        assert_eq!(d.click(bad), Err(PortError::Stale));
    }
    assert_eq!(
        d.click(Tap {
            x: f32::NAN,
            ..tap()
        }),
        Err(PortError::Invalid)
    );
    d.set_style(id, "width", "42px")?;
    d.flush()?.unwrap();
    assert_eq!(d.click(tap())?.listeners.len(), 1);
    assert!(matches!(d.replacement(1), Err(PortError::Stale)));
    let mut next = d.replacement(2)?;
    assert_eq!(d.click(tap()), Err(PortError::Closed));
    assert_eq!(d.ack(1, 2, true), Err(PortError::Closed));
    assert_eq!(d.flush(), Err(PortError::Closed));
    assert_eq!(d.node(id), Err(PortError::Closed));
    assert_eq!(d.set_style(id, "height", "38px"), Err(PortError::Closed));
    assert!(d.mutations().is_empty());
    d.close();
    let alias = new_box(&mut next, "21px")?;
    assert_eq!(id, alias);
    let mut host = MockMount::new(next.identity());
    apply(&mut next, &mut host)?;
    assert_eq!(next.click(tap()), Err(PortError::Stale));
    assert!(
        next.click(Tap {
            generation: 2,
            ..tap()
        })?
        .listeners
        .is_empty()
    );
    Ok(())
}

#[test]
fn fragments_splice_atomically_and_names_text_and_attributes_remain_live() -> PortResult<()> {
    let mut d = Document::empty(ID, VIEWPORT)?;
    assert_eq!(d.body(), Err(PortError::NotFound));
    let root = d.document_node();
    let html = d.create_element("HTML")?;
    d.append_child(root, html)?;
    let body = d.create_element("body")?;
    d.append_child(html, body)?;
    assert_eq!(d.body()?, body);
    let fragment = d.create_fragment()?;
    let text = d.create_text("한글")?;
    let note = d.create_comment("a comment")?;
    let first = d.create_element("P")?;
    for child in [text, note, first] {
        d.append_child(fragment, child)?;
    }
    let count = d.mutations().len();
    assert_eq!(d.append_child(root, fragment), Err(PortError::Hierarchy));
    assert_eq!(d.append_child(first, fragment), Err(PortError::Hierarchy));
    assert_eq!(
        d.insert_before(body, fragment, Some(text)),
        Err(PortError::NotFound)
    );
    assert_eq!(d.children(fragment)?, [text, note, first]);
    assert_eq!(d.mutations().len(), count);
    d.append_child(body, fragment)?;
    assert!(d.children(fragment)?.is_empty());
    assert_eq!(d.previous_sibling(first)?, Some(note));
    assert_eq!(d.next_sibling(text)?, Some(note));
    assert_eq!(d.parent(first)?, Some(body));
    assert_eq!(d.node(first)?.kind, NodeKind::Element("p".into()));
    assert_eq!(d.append_child(text, first), Err(PortError::Hierarchy));
    assert_eq!(d.append_child(first, body), Err(PortError::Hierarchy));
    assert_eq!(d.parent(body)?, Some(html));
    d.set_attribute(first, "ID", Some("x"))?;
    assert_eq!(d.attribute(first, "id")?, Some("x"));
    assert_eq!(d.get_element_by_id("x")?, Some(first));
    d.set_text(first, "👋")?;
    d.set_text(note, "invisible")?;
    assert_eq!(d.text_content(body)?, "한글👋");
    assert_eq!(d.text_content(note)?, "invisible");
    let old_text = d.first_child(first)?.unwrap();
    d.set_text(first, "new")?;
    assert_eq!(d.parent(old_text)?, None);
    assert_eq!(d.text_content(old_text)?, "👋");
    assert_eq!(d.text_content(body)?, "한글new");
    let mut host = MockMount::new(ID);
    apply(&mut d, &mut host)?;
    assert_eq!(host.views[&1].children, [text, first]);
    assert_eq!(host.views[&text].props.text.as_deref(), Some("한글"));
    d.set_text(text, "changed")?;
    let batch = apply(&mut d, &mut host)?;
    assert!(
        matches!(&batch.ops[..], [MountOp::Update{id,patch}] if *id==text && patch.text.as_deref()==Some("changed") && patch.frame.is_none())
    );
    d.set_text(body, "")?;
    assert!(d.children(body)?.is_empty());
    assert_eq!(d.get_element_by_id("x")?, None);
    apply(&mut d, &mut host)?;
    assert_eq!(host.views.len(), 1);
    Ok(())
}

#[test]
fn incremental_block_geometry_and_resize_skip_unchanged_branches() -> PortResult<()> {
    let mut d = doc();
    let root = d.body()?;
    let container = d.create_element("div")?;
    d.set_attribute(
        container,
        "style",
        Some("width: 50%; padding: 2px 5px; margin: 3px; --mark: 'a;b';"),
    )?;
    d.append_child(root, container)?;
    let child = d.create_element("div")?;
    d.set_style(child, "height", "18px")?;
    d.append_child(container, child)?;
    let sibling = new_box(&mut d, "41px")?;
    assert_eq!(d.style(container, "--mark")?, "'a;b'");
    assert_eq!(d.frame(container)?.width, 197.5);
    assert_eq!(d.frame(container)?.height, 22.);
    assert_eq!(
        d.frame(child)?,
        Frame {
            x: 8.,
            y: 5.,
            width: 187.5,
            height: 18.
        }
    );
    let mut host = MockMount::new(ID);
    apply(&mut d, &mut host)?;
    assert_eq!(
        host.views[&child].props.frame,
        Some(Frame {
            x: 5.,
            y: 2.,
            width: 187.5,
            height: 18.
        })
    );
    assert_eq!(d.frame(sibling)?.y, 28.);
    let visits = d.layout_stats().visits;
    d.set_style(child, "height", "32px")?;
    assert_eq!(d.frame(sibling)?.y, 42.);
    assert_eq!(d.layout_stats().visits - visits, 3);
    let stats = d.layout_stats();
    assert_eq!(
        d.resize(Viewport {
            scale: f32::NAN,
            ..VIEWPORT
        }),
        Err(PortError::Invalid)
    );
    d.resize(VIEWPORT)?;
    assert_eq!(d.offset_width(child)?, 188);
    assert_eq!(d.layout_stats(), stats);
    d.resize(Viewport {
        width: 600.,
        ..VIEWPORT
    })?;
    assert_eq!(d.offset_width(child)?, 300);
    d.set_style(container, "box-sizing", "border-box")?;
    assert_eq!(d.offset_width(child)?, 290);
    d.set_style(container, "display", "none")?;
    assert_eq!(d.offset_width(child)?, 0);
    assert_eq!(d.frame(sibling)?.y, 0.);
    d.set_style(child, "width", "52px")?;
    d.set_style(container, "display", "block")?;
    assert_eq!(d.offset_width(child)?, 52);
    Ok(())
}

#[test]
fn invalid_lengths_do_not_corrupt_inline_values_or_generate_batches() -> PortResult<()> {
    let mut d = doc();
    let id = new_box(&mut d, "73.25px")?;
    let mut host = MockMount::new(ID);
    apply(&mut d, &mut host)?;
    for invalid in [
        "NaNpx",
        "infinitypx",
        "-1px",
        "123",
        "10px; background:red",
        "5px 9px",
    ] {
        d.set_style(id, "width", invalid)?;
        assert_eq!(d.style(id, "width")?, "73.25px");
        assert!(d.flush()?.is_none());
    }
    d.set_attribute(
        id,
        "style",
        Some("width: 22px !important; width: 2px; background-color:#1234;"),
    )?;
    assert_eq!(d.offset_width(id)?, 22);
    apply(&mut d, &mut host)?;
    assert_eq!(host.views[&id].props.background, Some(0x11223344));
    d.set_style(id, "width", "8px")?;
    d.set_style(id, "background-color", "rgba(17, 34, 51, 0.5)")?;
    assert_eq!(d.offset_width(id)?, 8);
    apply(&mut d, &mut host)?;
    assert_eq!(host.views[&id].props.background, Some(0x11223380));
    d.set_attribute(id, "style", None)?;
    assert_eq!(d.style(id, "width")?, "");
    assert_eq!(d.offset_width(id)?, 375);
    Ok(())
}

#[test]
fn reorder_and_reparent_without_recreation_or_obsolete_moves() -> PortResult<()> {
    let mut d = doc();
    let mut host = MockMount::new(ID);
    let root = d.body()?;
    let mut ids = vec![];
    for _ in 0..5 {
        let child = d.create_element("div")?;
        d.append_child(root, child)?;
        ids.push(child);
    }
    apply(&mut d, &mut host)?;
    let a = ids[0];
    let b = ids[1];
    let c = ids[2];
    d.append_child(root, a)?;
    let batch = apply(&mut d, &mut host)?;
    assert_eq!(
        batch.ops,
        [MountOp::Move {
            id: a,
            parent: root,
            index: 4
        }]
    );
    d.remove_child(root, b)?;
    d.insert_before(root, b, Some(c))?;
    assert!(d.flush()?.is_none());
    d.append_child(a, b)?;
    d.append_child(b, c)?;
    apply(&mut d, &mut host)?;
    d.append_child(root, c)?;
    d.append_child(c, a)?;
    apply(&mut d, &mut host)?;
    assert_eq!(host.views[&c].children, [a]);
    assert_eq!(host.views[&a].children, [b]);
    d.remove_child(root, c)?;
    d.append_child(root, b)?;
    let batch = apply(&mut d, &mut host)?;
    let moved = batch
        .ops
        .iter()
        .position(|op| matches!(op,MountOp::Move{id,..} if *id==b))
        .unwrap();
    let destroyed = batch
        .ops
        .iter()
        .position(|op| matches!(op,MountOp::Destroy{id} if *id==a))
        .unwrap();
    assert!(moved < destroyed);
    assert_eq!(host.views[&b].parent, Some(root));
    assert_eq!(host.creations, 5);
    Ok(())
}

#[test]
fn mixed_tree_edits_match_a_full_walk_at_every_applied_revision() -> PortResult<()> {
    let mut d = doc();
    let mut host = MockMount::new(ID);
    let root = d.body()?;
    let ids = (0..24)
        .map(|_| new_box(&mut d, "12px"))
        .collect::<PortResult<Vec<_>>>()?;
    apply(&mut d, &mut host)?;
    let mut seed = 0x79_61_38_09u64;
    let mut sample = |size: usize| {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
        (seed >> 32) as usize % size
    };
    for round in 0..600 {
        for _ in 0..6 {
            let child = ids[sample(ids.len())];
            let parent = if sample(3) == 0 {
                root
            } else {
                ids[sample(ids.len())]
            };
            match sample(7) {
                0 => {
                    if let Some(old) = d.parent(child)? {
                        d.remove_child(old, child)?;
                    }
                }
                1 => d.set_style(child, "width", &format!("{}px", sample(160)))?,
                2 => d.set_style(child, "height", &format!("{}px", sample(100)))?,
                _ if !d.contains(child, parent)? => {
                    let siblings = d.children(parent)?;
                    let before = siblings.get(sample(siblings.len() + 1)).copied();
                    d.insert_before(parent, child, before)?;
                }
                _ => {}
            }
        }
        if let Some(batch) = d.flush()? {
            assert_eq!(batch.base_revision, host.revision);
            let revision = host
                .apply(&batch)
                .unwrap_or_else(|e| panic!("round {round}, {e:?} {batch:?}"));
            d.ack(1, revision, true)?;
        }
        assert!(d.flush()?.is_none());
        let live = d.subtree(root)?.map(|n| n.id).collect::<Vec<_>>();
        assert_eq!(host.views.len(), live.len());
        for id in live {
            let view = &host.views[&id];
            assert_eq!(view.children, d.children(id)?, "round {round} node {id}");
            if id != root {
                assert_eq!(view.parent, d.parent(id)?);
                let frame = view.props.frame.unwrap();
                assert_eq!(
                    frame.width,
                    d.style(id, "width")?
                        .trim_end_matches("px")
                        .parse::<f32>()
                        .unwrap()
                );
                assert_eq!(
                    frame.height,
                    d.style(id, "height")?
                        .trim_end_matches("px")
                        .parse::<f32>()
                        .unwrap()
                );
                let siblings = d.children(view.parent.unwrap())?;
                let y: f32 = siblings
                    .iter()
                    .take_while(|&&n| n != id)
                    .map(|n| host.views[n].props.frame.unwrap().height)
                    .sum();
                assert_eq!(frame.y, y);
            }
        }
        d.take_mutations();
    }
    Ok(())
}

#[test]
fn deep_input_stays_off_the_call_stack() -> PortResult<()> {
    let mut d = doc();
    let mut parent = d.body()?;
    for _ in 0..4096 {
        let child = d.create_element("div")?;
        d.append_child(parent, child)?;
        parent = child;
    }
    d.set_style(parent, "width", "23px")?;
    assert_eq!(d.offset_width(parent)?, 23);
    assert_eq!(d.event_path(parent, "click")?.nodes.len(), 4099);
    assert_eq!(d.flush()?.unwrap().ops.len(), 8192);
    d.ack(1, 1, true)?;
    d.set_style(parent, "width", "9px")?;
    assert_eq!(d.flush()?.unwrap().ops.len(), 1);
    Ok(())
}

#[test]
fn native_controls_own_their_text_without_losing_dom_descendants() -> PortResult<()> {
    let mut d = doc();
    let mut host = MockMount::new(ID);
    let button = d.create_element("button")?;
    let span = d.create_element("span")?;
    let hidden = d.create_element("span")?;
    let editor = d.create_element("textarea")?;
    d.set_text(button, "Check ")?;
    d.set_text(span, "extensions")?;
    d.set_text(hidden, "hidden")?;
    d.set_style(hidden, "display", "none")?;
    d.append_child(button, span)?;
    d.append_child(button, hidden)?;
    d.set_text(editor, "한글🎉")?;
    d.append_child(d.body()?, button)?;
    d.append_child(d.body()?, editor)?;
    apply(&mut d, &mut host)?;
    assert_eq!(host.views.len(), 3);
    assert_eq!(d.text_content(button)?, "Check extensionshidden");
    assert_eq!(
        host.views[&button].props.text.as_deref(),
        Some("Check extensions")
    );
    assert_eq!(host.views[&editor].props.text.as_deref(), Some("한글🎉"));
    d.set_text(span, "again")?;
    apply(&mut d, &mut host)?;
    assert_eq!(
        host.views[&button].props.text.as_deref(),
        Some("Check again")
    );
    d.set_text(button, "")?;
    apply(&mut d, &mut host)?;
    assert_eq!(host.views[&button].props.text.as_deref(), Some(""));
    assert_eq!(host.creations, 2);
    Ok(())
}
