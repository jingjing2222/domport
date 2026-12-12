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
fn touch_action_intersects_parent_and_target_constraints() {
    assert_eq!(touch_action("none"), 0);
    assert_eq!(touch_action("manipulation"), AUTO);
    assert_eq!(touch_action("pan-y") & touch_action("pan-x"), 0);
    assert_eq!(
        touch_action("pan-up pan-x") & touch_action("pan-y pinch-zoom"),
        UP
    );
    assert_eq!(touch_action("pan-right pan-y"), RIGHT | PAN_Y);
}
