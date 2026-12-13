use super::*;
use crate::{
    contract::{DocumentId, DocumentPort, Viewport},
    dom::Document,
};
use std::cell::Cell;

fn paragraph() -> Paragraph {
    Paragraph {
        text: "한👨‍👩‍👧‍👦אב".into(),
        family: "sans-serif".into(),
        size: 16.,
        width: 200.,
        locale: "ko-KR".into(),
        rtl: false,
        font_revision: 9,
    }
}

// A deliberately tiny, independently encoded packet for wire validation only.
// The integration runner gets all paragraph measurements from native shapers.
fn reply(revision: u64) -> Vec<u8> {
    let mut bytes = b"DPL1".to_vec();
    bytes.extend(revision.to_le_bytes());
    let mut put = |n: u32| bytes.extend(n.to_le_bytes());
    put(1);
    for n in [0_f32, 0., 50., 20., 15.] {
        put(n.to_bits())
    }
    put(4);
    for (i, (a, b, rtl)) in [
        (0_f32, 12_f32, false),
        (12., 28., false),
        (50., 38., true),
        (38., 28., true),
    ]
    .into_iter()
    .enumerate()
    {
        put(a.to_bits());
        put(b.to_bits());
        put(u32::from(rtl));
        put(1);
        put(i as u32 + 10);
        put(0);
    }
    put(1);
    put(4);
    bytes.extend(b"face");
    bytes
}

fn metrics(revision: u64, top: f32, bottom: f32) -> Vec<u8> {
    let mut bytes = reply(revision);
    bytes[3] = b'2';
    bytes.splice(36..36, [top.to_le_bytes(), bottom.to_le_bytes()].concat());
    bytes
}

#[test]
fn dpl2_leading_requires_typography_and_a_positive_span_containing_the_baseline() -> PortResult<()>
{
    let p = paragraph();
    let v2 = wire::Request::styled(&p, Default::default())?;
    let v1 = wire::Request::new(&p)?;
    let good = metrics(9, 1., 2.);
    let old = reply(9);
    assert_eq!(v2.decode(&old)?, v1.decode(&old)?);
    assert_eq!(v1.decode(&good), Err(PortError::Incompatible));
    assert_eq!(v2.decode(&metrics(8, 0., 0.)), Err(PortError::Stale));
    for (a, b) in [
        (f32::NAN, 1.),
        (1., f32::INFINITY),
        (-1., 0.),
        (0., -1.),
        (15.01, 0.),
        (0., 5.01),
        (15., 5.),
    ] {
        assert_eq!(v2.decode(&metrics(9, a, b)), Err(PortError::Invalid));
    }
    for end in 0..good.len() {
        assert!(v2.decode(&good[..end]).is_err());
    }
    let layout = v2.decode(&good)?;
    assert_eq!(layout.lines, v1.decode(&old)?.lines);
    assert_eq!(layout.hit_test(49., 0.)?.utf16, 14);
    Ok(())
}

#[test]
fn dpl2_inline_font_bounds_preserve_line_flow_and_mixed_script_positions() -> PortResult<()> {
    let backend = NativeTextBackend::with_typography(|request| {
        Ok(metrics(
            u64::from_le_bytes(request[4..12].try_into().unwrap()),
            1.,
            2.,
        ))
    });
    let mut doc = Document::new(
        DocumentId {
            surface: 9,
            generation: 1,
        },
        Viewport {
            width: 300.,
            height: 500.,
            scale: 3.,
        },
    )?;
    doc.set_text_backend(Some(&backend))?;
    let body = doc.body()?;
    let link = doc.create_element("a")?;
    let span = doc.create_element("span")?;
    let text = doc.create_text(&paragraph().text)?;
    let next = doc.create_element("div")?;
    doc.append_child(body, link)?;
    doc.append_child(link, span)?;
    doc.append_child(span, text)?;
    doc.append_child(body, next)?;
    doc.set_style(next, "height", "8px")?;
    for (height, top, bottom) in [("normal", 1., 20.), ("30px", 6., 30.), ("12px", -3., 12.)] {
        doc.set_style(link, "line-height", height)?;
        for node in [link, span] {
            let frame = doc.frame(node)?;
            assert_eq!([frame.y, frame.width, frame.height], [top, 50., 17.]);
        }
        assert_eq!(doc.frame(next)?.y, bottom);
        assert_eq!(doc.text_layout(text)?.height(), bottom);
        assert_eq!(doc.text_layout(text)?.lines[0].baseline, top + 14.);
    }
    doc.set_style(link, "display", "block")?;
    assert_eq!(doc.frame(link)?.height, 12.);
    Ok(())
}

#[test]
fn shared_geometry_tracks_utf16_graphemes_direction_and_selection() -> PortResult<()> {
    let p = paragraph();
    let layout = wire::Request::new(&p)?.decode(&reply(9))?;
    assert_eq!(layout.utf16_length, 16);
    assert_eq!(layout.lines[0].caret_x.len(), 17);
    assert_eq!(layout.cluster_at(1).unwrap().utf16, 0..3);
    assert_eq!(layout.cluster_at(10).unwrap().utf16, 3..14);
    assert_eq!(
        layout.glyphs_at(10).unwrap()[0],
        Glyph { index: 11, font: 0 }
    );
    assert_eq!(
        layout
            .caret_rect(TextPosition {
                utf16: 14,
                affinity: Affinity::Upstream
            })?
            .x,
        28.
    );
    assert_eq!(
        layout
            .caret_rect(TextPosition {
                utf16: 14,
                affinity: Affinity::Downstream
            })?
            .x,
        50.
    );
    assert_eq!(layout.hit_test(49., 0.)?.utf16, 14);
    assert_eq!(layout.hit_test(36., 0.)?.utf16, 15);
    let selection = layout.selection_rects(4..15)?;
    assert_eq!(selection.len(), 2);
    assert_eq!((selection[0].x, selection[0].width), (12., 16.));
    assert_eq!((selection[1].x, selection[1].width), (38., 12.));
    assert_eq!(layout.selection_rects(0..17), Err(PortError::Invalid));
    assert_eq!(layout.hit_test(f32::NAN, 0.), Err(PortError::Invalid));
    assert_eq!(
        layout
            .snap(TextPosition {
                utf16: 8,
                affinity: Affinity::Downstream
            })?
            .utf16,
        14
    );
    Ok(())
}

#[test]
fn malformed_truncated_and_stale_responses_are_never_cached() -> PortResult<()> {
    let mut p = paragraph();
    let packet = reply(9);
    let request = wire::Request::new(&p)?;
    for end in 0..packet.len() {
        assert!(request.decode(&packet[..end]).is_err(), "byte {end}");
    }
    assert_eq!(request.decode(&reply(10)), Err(PortError::Stale));
    for at in [12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 52, 60] {
        let mut corrupted = packet.clone();
        corrupted[at..at + 4].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(request.decode(&corrupted).is_err(), "bad field at {at}");
    }
    let backend = NativeTextBackend::new(|_| Ok(reply(10)));
    let mut port = backend.port();
    for _ in 0..2 {
        assert_eq!(port.layout(&p), Err(PortError::Stale))
    }
    assert_eq!(port.stats().backend_calls, 2);
    p.width = -1.;
    assert_eq!(port.layout(&p), Err(PortError::Invalid));
    assert_eq!(port.stats().backend_calls, 2);
    Ok(())
}

#[test]
fn dpt2_font_style_changes_remeasure_and_legacy_requests_stay_byte_identical() -> PortResult<()> {
    use crate::contract::FontStyle;
    let p = paragraph();
    let initial = wire::Request::new(&p)?.bytes;
    let mut extended = initial.clone();
    extended[3] = b'2';
    extended.splice(24..24, [0x8a, 0x02, 1]);
    let face = FontStyle {
        weight: 650,
        italic: true,
    };
    assert_eq!(wire::Request::styled(&p, face)?.bytes, extended);
    for weight in [0, 1001, u16::MAX] {
        assert!(matches!(
            wire::Request::styled(&p, FontStyle { weight, ..face }),
            Err(PortError::Invalid)
        ));
    }
    let expected = initial.clone();
    let old = NativeTextBackend::new(move |bytes| {
        assert_eq!(bytes, expected);
        Ok(reply(9))
    });
    let mut legacy = old.port();
    legacy.layout(&p)?;
    legacy.layout_styled(&p, face)?;
    assert_eq!(legacy.stats().backend_calls, 1);
    let requests = Rc::new(std::cell::RefCell::new(Vec::new()));
    let log = requests.clone();
    let current = NativeTextBackend::with_typography(move |bytes| {
        assert_eq!(&bytes[..4], b"DPT2");
        log.borrow_mut().push(bytes[24..27].to_vec());
        Ok(reply(9))
    });
    let mut port = current.port();
    let a = port.layout_styled(&p, face)?;
    port.layout_styled(
        &p,
        FontStyle {
            italic: false,
            ..face
        },
    )?;
    port.layout_styled(
        &p,
        FontStyle {
            weight: 651,
            ..face
        },
    )?;
    assert!(Rc::ptr_eq(&a, &port.layout_styled(&p, face)?));
    assert_eq!(port.stats().backend_calls, 3);
    port.next_document().layout_styled(&p, face)?;
    assert_eq!(
        *requests.borrow(),
        vec![[138, 2, 1], [138, 2, 0], [139, 2, 1], [138, 2, 1]]
    );
    Ok(())
}

#[test]
fn native_cache_covers_width_family_locale_direction_and_font_version() -> PortResult<()> {
    let count = Rc::new(Cell::new(0));
    let calls = count.clone();
    let backend = NativeTextBackend::new(move |request| {
        calls.set(calls.get() + 1);
        assert_eq!(&request[..4], b"DPT1");
        Ok(reply(u64::from_le_bytes(
            request[4..12].try_into().unwrap(),
        )))
    });
    let mut port = backend.port();
    let mut p = paragraph();
    let a = port.layout(&p)?;
    assert!(Rc::ptr_eq(&a, &port.layout(&p)?));
    assert_eq!(port.measure(&p)?, a.lines);
    assert_eq!(count.get(), 1);
    p.width += 1.;
    port.layout(&p)?;
    p.family = "monospace".into();
    port.layout(&p)?;
    p.font_revision += 1;
    port.layout(&p)?;
    p.locale = "en-US".into();
    port.layout(&p)?;
    p.rtl = true;
    port.layout(&p)?;
    p.size = 28.;
    port.layout(&p)?;
    assert_eq!(count.get(), 7);
    assert_eq!(port.stats().cache_hits, 2);
    drop(backend);
    assert_eq!(port.layout(&p), Err(PortError::Closed));
    assert_eq!(
        NativeTextPort::default().layout(&p),
        Err(PortError::Unsupported)
    );
    Ok(())
}

#[test]
fn document_provides_the_identical_layout_to_input_accessibility_and_mount() -> PortResult<()> {
    let backend = NativeTextBackend::new(|request| {
        Ok(reply(u64::from_le_bytes(
            request[4..12].try_into().unwrap(),
        )))
    });
    let mut doc = Document::new(
        DocumentId {
            surface: 4,
            generation: 1,
        },
        Viewport {
            width: 200.,
            height: 400.,
            scale: 2.,
        },
    )?;
    doc.set_text_backend(Some(&backend))?;
    let node = doc.create_text(&paragraph().text)?;
    doc.append_child(doc.body()?, node)?;
    assert_eq!(doc.frame(node)?.height, 20.);
    let first = doc.text_layout(node)?;
    assert!(Rc::ptr_eq(&first, &doc.text_layout(node)?));
    assert_eq!(doc.text_stats().backend_calls, 1);
    assert!(doc.flush()?.is_some());
    doc.set_font_revision(10)?;
    assert_eq!(doc.text_layout(node)?.font_revision, 10);
    assert_eq!(doc.set_font_revision(9), Err(PortError::Stale));
    assert_eq!(doc.text_stats().backend_calls, 2);
    let mut next = doc.replacement(2)?;
    assert_eq!(doc.measure_paragraph(&paragraph()), Err(PortError::Closed));
    assert_eq!(next.text_stats(), TextStats::default());
    let new_text = next.create_text(&paragraph().text)?;
    next.append_child(next.body()?, new_text)?;
    assert_eq!(next.text_layout(new_text)?.font_revision, 10);
    assert_eq!(next.text_stats().backend_calls, 1);
    next.close();
    Ok(())
}

#[test]
fn rtl_and_inherited_language_follow_current_css_and_subtree_parent() -> PortResult<()> {
    let recorded = Rc::new(std::cell::RefCell::new(vec![]));
    let requests = recorded.clone();
    let backend = NativeTextBackend::new(move |request| {
        let rtl = request[20] == 1;
        let word = |at: usize| u32::from_le_bytes(request[at..at + 4].try_into().unwrap()) as usize;
        let lang = 28 + word(24);
        let locale = String::from_utf8(request[lang + 4..lang + 4 + word(lang)].to_vec()).unwrap();
        requests.borrow_mut().push((rtl, locale));
        Ok(reply(u64::from_le_bytes(
            request[4..12].try_into().unwrap(),
        )))
    });
    let mut doc = Document::new(
        DocumentId {
            surface: 8,
            generation: 1,
        },
        Viewport {
            width: 200.,
            height: 400.,
            scale: 2.,
        },
    )?;
    doc.set_text_backend(Some(&backend))?;
    let html = doc.document_element()?.unwrap();
    doc.set_attribute(html, "lang", Some("ko"))?;
    doc.set_attribute(html, "dir", Some("rtl"))?;
    let wrapper = doc.create_element("div")?;
    doc.set_style(wrapper, "direction", "ltr")?;
    let other = doc.create_element("div")?;
    doc.set_attribute(other, "lang", Some("ja"))?;
    let text = doc.create_text(&paragraph().text)?;
    doc.append_child(doc.body()?, wrapper)?;
    doc.append_child(doc.body()?, other)?;
    doc.append_child(wrapper, text)?;
    doc.text_layout(text)?;
    doc.set_attribute(html, "lang", Some("he"))?;
    doc.text_layout(text)?;
    doc.append_child(other, wrapper)?;
    doc.text_layout(text)?;
    doc.set_style(wrapper, "direction", "rtl")?;
    doc.text_layout(text)?;
    doc.set_attribute(wrapper, "lang", Some(&"x".repeat(256)))?;
    doc.text_layout(text)?;
    doc.set_attribute(wrapper, "lang", Some("ko-KR"))?;
    doc.text_layout(text)?;
    doc.set_attribute(wrapper, "lang", Some(""))?;
    doc.text_layout(text)?;
    assert_eq!(
        *recorded.borrow(),
        vec![
            (false, "ko".into()),
            (false, "he".into()),
            (false, "ja".into()),
            (true, "ja".into()),
            (true, "".into()),
            (true, "ko-KR".into())
        ]
    );
    Ok(())
}

#[test]
fn dpc1_is_optional_bounded_and_exclusive_to_styled_metric_replies() -> PortResult<()> {
    let p = paragraph();
    let v2 = wire::Request::styled(&p, Default::default())?;
    let v1 = wire::Request::new(&p)?;
    let mut good = metrics(9, 1., 2.);
    let offset = good.len();
    good.extend(b"DPC1");
    good.extend(0.55_f32.to_le_bytes());
    good.extend(2.75_f32.to_le_bytes());
    assert!(v2.decode(&good).is_ok());
    assert!(v1.decode(&good).is_err());
    assert!(v2.decode(&good[..offset]).is_ok());
    for end in offset + 1..good.len() {
        assert!(v2.decode(&good[..end]).is_err());
    }
    let mut legacy = reply(9);
    legacy.extend(&good[offset..]);
    assert!(v1.decode(&legacy).is_err() && v2.decode(&legacy).is_err());
    for extra in [&good[offset..], &[1][..]] {
        let mut invalid = good.clone();
        invalid.extend(extra);
        assert!(v2.decode(&invalid).is_err());
    }
    let mut unknown = good.clone();
    unknown[offset + 3] = b'2';
    assert!(v2.decode(&unknown).is_err());
    for [mean, max] in [
        [0., 1.],
        [-1., 1.],
        [1.5, 1.],
        [0.5, 65.],
        [f32::NAN, 1.],
        [0.5, f32::INFINITY],
    ] {
        let mut invalid = good.clone();
        invalid[offset + 4..].copy_from_slice(&[mean.to_le_bytes(), max.to_le_bytes()].concat());
        assert!(v2.decode(&invalid).is_err());
    }
    Ok(())
}
