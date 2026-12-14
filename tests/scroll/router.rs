use super::*;
use crate::{
    contract::{DocumentId, Viewport},
    dom::Document,
};

fn mounted() -> PortResult<(Document, Sample)> {
    let mut doc = Document::new(
        DocumentId {
            surface: 9,
            generation: 4,
        },
        Viewport {
            width: 320.,
            height: 560.,
            scale: 2.,
        },
    )?;
    let node = doc.create_element("div")?;
    doc.set_style(node, "height", "65px")?;
    doc.append_child(doc.body()?, node)?;
    let batch = doc.flush()?.unwrap();
    doc.ack(4, batch.revision, true)?;
    let hit = Tap {
        surface_id: 9,
        generation: 4,
        revision: batch.revision,
        view_id: node,
        x: 20.,
        y: 21.,
        monotonic_ns: 44,
    };
    Ok((
        doc,
        Sample {
            hit,
            pointer: 1,
            phase: Phase::Down,
            device: Device::Touch,
            width: 1.,
            height: 1.,
            buttons: 1,
            pressure: 0.3,
        },
    ))
}

#[test]
fn does_not_transfer_primary_or_accept_duplicate_contacts() -> PortResult<()> {
    let (doc, mut sample) = mounted()?;
    let mut router = Router::default();
    assert!(router.route(&doc, sample)?.primary);
    assert_eq!(router.route(&doc, sample).unwrap_err(), PortError::Stale);
    sample.pointer = 2;
    assert!(!router.route(&doc, sample)?.primary);
    sample.pointer = 1;
    sample.phase = Phase::Up;
    assert!(router.route(&doc, sample)?.primary);
    sample.pointer = 2;
    sample.phase = Phase::Move;
    assert!(!router.route(&doc, sample)?.primary);
    sample.phase = Phase::Cancel;
    assert!(!router.route(&doc, sample)?.primary);
    assert_eq!(router.route(&doc, sample).unwrap_err(), PortError::Stale);
    Ok(())
}

#[test]
fn validates_view_time_and_identity_without_consuming_a_live_finger() -> PortResult<()> {
    let (mut doc, mut sample) = mounted()?;
    let mut router = Router::default();
    let target = router.route(&doc, sample)?.target;
    sample.phase = Phase::Move;
    let mut bad = sample;
    bad.hit.monotonic_ns -= 1;
    assert_eq!(router.route(&doc, bad).unwrap_err(), PortError::Stale);
    bad = sample;
    bad.hit.revision += 1;
    assert_eq!(router.route(&doc, bad).unwrap_err(), PortError::Stale);
    bad = sample;
    bad.hit.x = f32::NAN;
    assert_eq!(router.route(&doc, bad).unwrap_err(), PortError::Invalid);
    doc.remove_child(doc.body()?, target)?;
    assert_eq!(router.route(&doc, sample).unwrap_err(), PortError::Stale);
    sample.phase = Phase::Cancel;
    bad = sample;
    bad.hit.generation += 1;
    assert_eq!(router.route(&doc, bad).unwrap_err(), PortError::Stale);
    assert_eq!(router.route(&doc, sample)?.target, target);
    Ok(())
}

#[test]
fn terminal_contact_rejects_invalid_identity_time_and_unissued_revisions() -> PortResult<()> {
    let (mut doc, mut sample) = mounted()?;
    let mut router = Router::default();
    let target = router.route(&doc, sample)?.target;
    doc.remove_child(doc.body()?, target)?;
    sample.phase = Phase::Up;
    let mut invalid = [sample; 6];
    invalid[0].hit.surface_id += 1;
    invalid[1].hit.generation += 1;
    invalid[2].device = Device::Pen;
    invalid[3].hit.monotonic_ns -= 1;
    invalid[4].hit.revision = 0;
    invalid[5].hit.revision += 1;
    for input in invalid {
        assert_eq!(router.route(&doc, input).unwrap_err(), PortError::Stale);
    }
    let cancelled = router.route(&doc, sample)?;
    assert_eq!(cancelled.target, target);
    assert_eq!(cancelled.sample.phase, Phase::Cancel);
    assert_eq!(cancelled.sample.buttons, 0);
    assert_eq!(cancelled.sample.pressure, 0.);
    assert_eq!(router.route(&doc, sample).unwrap_err(), PortError::Stale);
    Ok(())
}

#[test]
fn viewport_intersects_html_and_body_actions_without_restricting_inner_scrollers() -> PortResult<()>
{
    let (mut doc, sample) = mounted()?;
    doc.set_native_scroll(true)?;
    let html = doc.document_element()?.unwrap();
    let body = doc.body()?;
    let panel = sample.hit.view_id;
    let content = doc.create_element("div")?;
    doc.append_child(panel, content)?;
    doc.set_style(content, "height", "900px")?;
    doc.set_style(panel, "overflow", "auto")?;
    doc.set_style(panel, "touch-action", "pan-y")?;
    doc.set_style(body, "height", "1200px")?;
    for (root_css, body_css, expected) in [
        ("none", "auto", 0),
        ("pan-x", "pan-y", 0),
        ("pan-x", "auto", PAN_X),
        ("PaN-y", "PAN-UP", UP),
        ("pan-y pinch-zoom", "pan-up pan-x", UP),
        ("auto", "pan-right", RIGHT),
        ("auto", "auto", AUTO),
    ] {
        doc.set_style(html, "touch-action", root_css)?;
        doc.set_style(body, "touch-action", body_css)?;
        // Invalid declarations cannot override the previous CSSOM value.
        doc.set_style(html, "touch-action", "pan-left pan-right")?;
        if let Some(batch) = doc.flush()? {
            doc.ack(4, batch.revision, true)?;
        }
        let input = plan::Plan::prepare(&mut doc, 0)?;
        let action = |id: u64| {
            let row = input.bytes[40..]
                .chunks_exact(88)
                .find(|row| row[..8] == id.to_le_bytes())
                .unwrap();
            u32::from_le_bytes(row[20..24].try_into().unwrap())
        };
        assert_eq!(
            action(doc.applied_view(body)?.unwrap()),
            expected,
            "{root_css} / {body_css}"
        );
        assert_eq!(action(doc.applied_view(panel)?.unwrap()), PAN_Y);
    }
    Ok(())
}

#[test]
fn touch_action_intersects_parent_and_target_constraints() {
    assert_eq!(touch_action("none"), 0);
    assert_eq!(touch_action("manipulation"), AUTO);
    for invalid in [
        "pan-right pan-x",
        "pan-y pan-up",
        "pinch-zoom pinch-zoom",
        "none pan-x",
    ] {
        assert_eq!(touch_action(invalid), AUTO, "{invalid}");
    }
    assert_eq!(touch_action("pan-y") & touch_action("pan-x"), 0);
    assert_eq!(
        touch_action("pan-up pan-x") & touch_action("pan-y pinch-zoom"),
        UP
    );
    assert_eq!(touch_action("pan-right pan-y"), RIGHT | PAN_Y);
}

#[test]
fn bordered_scroll_uses_the_padding_edges_for_hits_and_sticky_geometry() -> PortResult<()> {
    let (mut doc, _) = mounted()?;
    doc.set_native_scroll(true)?;
    let panel = doc.create_element("div")?;
    let sticky = doc.create_element("div")?;
    let child = doc.create_element("div")?;
    doc.append_child(doc.body()?, panel)?;
    doc.append_child(panel, sticky)?;
    doc.append_child(panel, child)?;
    for (property, value) in [
        ("width", "100px"),
        ("height", "80px"),
        ("box-sizing", "border-box"),
        ("border", "10px solid blue"),
        ("border-top-width", "6px"),
        ("border-bottom-width", "12px"),
        ("overflow", "auto"),
    ] {
        doc.set_style(panel, property, value)?;
    }
    doc.set_style(sticky, "position", "sticky")?;
    doc.set_style(sticky, "top", "0px")?;
    doc.set_style(sticky, "height", "12px")?;
    doc.set_style(child, "width", "180px")?;
    doc.set_style(child, "height", "200px")?;
    if let Some(batch) = doc.flush()? {
        doc.ack(4, batch.revision, true)?;
    }
    let bounds = doc.bounding_rect(panel)?;
    let [_, _, w, h, _, _] = doc.scroll_metrics(panel)?;
    assert_eq!([w, h], [80., 62.]);
    doc.set_scroll(panel, 30., 24.)?;
    assert_eq!(doc.hit_test(bounds.x + 85., bounds.y + 55.)?, Some(child));
    for (x, y) in [(9., 40.), (90., 40.), (55., 68.), (55., 5.)] {
        assert_eq!(doc.hit_test(bounds.x + x, bounds.y + y)?, Some(panel));
    }
    assert_eq!(doc.bounding_rect(sticky)?.y, bounds.y + 6.);
    let input = plan::Plan::prepare(&mut doc, 4)?;
    let row = |id| {
        input.bytes[40..]
            .chunks_exact(88)
            .find(|row| u64::from_le_bytes(row[..8].try_into().unwrap()) == id)
            .unwrap()
    };
    let field =
        |id, offset: usize| f32::from_le_bytes(row(id)[offset..offset + 4].try_into().unwrap());
    assert_eq!(&input.bytes[..4], b"DPS2");
    assert_eq!([field(panel, 80), field(panel, 84)], [10., 6.]);
    // The inset of the scroll origin cancels the child's border-box offset.
    assert_eq!(field(sticky, 68), 0.);
    Ok(())
}

#[test]
fn input_plan_tracks_transformed_fixed_boxes_and_per_axis_clips() -> PortResult<()> {
    let (mut doc, _) = mounted()?;
    doc.set_native_scroll(true)?;
    let body = doc.body()?;
    let panel = doc.create_element("div")?;
    let child = doc.create_element("div")?;
    let fixed = doc.create_element("div")?;
    doc.append_child(body, panel)?;
    doc.append_child(panel, child)?;
    doc.append_child(body, fixed)?;
    for id in [panel, child, fixed] {
        doc.set_style(id, "width", "70px")?;
        doc.set_style(id, "height", "50px")?;
    }
    doc.set_style(panel, "transform", "translateX(12px)")?;
    doc.set_style(panel, "overflow-x", "clip")?;
    doc.set_style(panel, "pointer-events", "none")?;
    doc.set_style(panel, "visibility", "hidden")?;
    doc.set_style(child, "pointer-events", "auto")?;
    doc.set_style(child, "visibility", "visible")?;
    doc.set_style(child, "touch-action", "none")?;
    doc.set_style(child, "position", "fixed")?;
    doc.set_style(fixed, "position", "fixed")?;
    let flags = |doc: &mut Document| -> PortResult<std::collections::HashMap<u64, u32>> {
        if let Some(batch) = doc.flush()? {
            doc.ack(4, batch.revision, true)?;
        }
        let input = plan::Plan::prepare(doc, 0)?;
        Ok(input.bytes[40..]
            .chunks_exact(88)
            .map(|row| {
                let id = u64::from_le_bytes(row[..8].try_into().unwrap());
                let flags = u32::from_le_bytes(row[16..20].try_into().unwrap());
                (id, flags)
            })
            .collect())
    };
    let first = flags(&mut doc)?;
    assert_eq!(first[&panel], plan::SKIP_HIT | plan::CLIP_X);
    assert_eq!(first[&child] & (plan::SKIP_HIT | plan::FIXED), 0);
    assert_ne!(first[&fixed] & plan::FIXED, 0);

    doc.set_style(panel, "transform", "none")?;
    doc.set_style(panel, "overflow-x", "visible")?;
    doc.set_style(panel, "overflow-y", "clip")?;
    doc.set_style(panel, "visibility", "visible")?;
    let text = doc.create_text("inherited")?;
    doc.append_child(panel, text)?;
    let second = flags(&mut doc)?;
    assert_eq!(second[&panel], plan::SKIP_HIT | (plan::CLIP_X << 1));
    assert_ne!(second[&child] & plan::FIXED, 0);
    assert_eq!(second[&text], plan::SKIP_HIT);

    doc.set_style(panel, "pointer-events", "auto")?;
    doc.set_style(panel, "overflow-y", "visible")?;
    let third = flags(&mut doc)?;
    assert!(!third.contains_key(&panel) && !third.contains_key(&text));
    Ok(())
}

#[test]
fn short_scroll_containers_retain_per_axis_overscroll_boundaries() -> PortResult<()> {
    let (mut doc, sample) = mounted()?;
    let panel = sample.hit.view_id;
    let containment = |doc: &mut Document| -> PortResult<u32> {
        if let Some(batch) = doc.flush()? {
            doc.ack(4, batch.revision, true)?;
        }
        let input = plan::Plan::prepare(doc, 0)?;
        let flags = input.bytes[40..]
            .chunks_exact(88)
            .find(|row| u64::from_le_bytes(row[..8].try_into().unwrap()) == panel)
            .map_or(0, |row| u32::from_le_bytes(row[16..20].try_into().unwrap()));
        Ok((flags >> 9) & 3)
    };
    doc.set_style(panel, "overflow", "auto")?;
    doc.set_style(panel, "overscroll-behavior", "contain")?;
    assert_eq!(containment(&mut doc)?, 3);
    doc.set_style(panel, "overscroll-behavior", "auto NONE")?;
    assert_eq!(containment(&mut doc)?, 2);
    doc.set_style(panel, "overscroll-behavior-y", "auto")?;
    assert_eq!(containment(&mut doc)?, 0);
    doc.set_style(panel, "overscroll-behavior", "none auto")?;
    assert_eq!(containment(&mut doc)?, 1);
    doc.set_style(panel, "overscroll-behavior", "auto auto contain")?;
    assert_eq!(containment(&mut doc)?, 1);
    doc.set_style(panel, "overscroll-behavior-y", "contain auto")?;
    assert_eq!(containment(&mut doc)?, 1);
    doc.set_style(panel, "overflow", "clip")?;
    assert_eq!(containment(&mut doc)?, 0);
    doc.set_style(panel, "overflow", "visible")?;
    assert_eq!(containment(&mut doc)?, 0);
    doc.set_style(panel, "overflow", "hidden")?;
    assert_eq!(containment(&mut doc)?, 1);
    Ok(())
}
