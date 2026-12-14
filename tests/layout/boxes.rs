use super::*;
use crate::{dom::Document, html::HtmlParser};
use std::cell::RefCell;

const ID: DocumentId = DocumentId {
    surface: 43,
    generation: 7,
};
const VP: Viewport = Viewport {
    width: 360.,
    height: 720.,
    scale: 3.,
};
fn parse(source: &str) -> PortResult<Document> {
    let doc = Rc::new(RefCell::new(Document::empty(ID, VP)?));
    let mut parser = HtmlParser::new(doc.clone(), Some("utf-8"))?;
    assert_eq!(
        parser.feed(ID, source.as_bytes(), true)?,
        ParserState::Complete
    );
    drop(parser);
    Ok(Rc::try_unwrap(doc).ok().unwrap().into_inner())
}
fn find(doc: &Document, name: &str) -> NodeId {
    doc.get_element_by_id(name).unwrap().unwrap()
}
fn approx(frame: Frame, want: [f32; 4]) {
    let actual = [frame.x, frame.y, frame.width, frame.height];
    for (v, w) in actual.into_iter().zip(want) {
        assert!((v - w).abs() < 0.01, "expected {want:?}, got {actual:?}");
    }
}
#[test]
fn negotiated_typography_tracks_inheritance_and_style_only_mounts() -> PortResult<()> {
    let mut doc =
        parse("<!doctype html><button id=b style='font:italic 650 16px serif'>Hello</button>")?;
    let batch = doc.flush_with_typography()?.unwrap();
    let font = match batch.ops.first().unwrap() {
        MountOp::Create { initial, .. } => initial.font.as_ref().unwrap(),
        _ => panic!("expected button creation"),
    };
    assert_eq!(font.revision, 0);
    assert_eq!(
        font.style,
        FontStyle {
            weight: 650,
            italic: true
        }
    );
    let packet = batch.encode_with_typography(false, false)?;
    assert_eq!(&packet[..4], b"DPM2");
    assert!(packet.windows(8).any(|s| s == b"serif\x8a\x02\x01"));
    for display in ["block", "flex"] {
        let mut doc = parse(&format!(
            r#"<!doctype html><main id=wrap style="display:{display};font-weight:625.5;font-style:oblique 7deg"><span>ink</span><button style="font-weight:bold;font-style:normal">Go</button><input style="font-weight:1000;font-style:normal"></main>"#
        ))?;
        let wrap = find(&doc, "wrap");
        let batch = doc.flush_with_typography()?.unwrap();
        let mut text = None;
        let mut count = 0;
        for op in &batch.ops {
            if let MountOp::Create { id, view, initial } = op {
                let expected = match view {
                    ViewKind::Text => {
                        text = Some(*id);
                        FontStyle {
                            weight: 626,
                            italic: true,
                        }
                    }
                    ViewKind::Button => FontStyle {
                        weight: 700,
                        italic: false,
                    },
                    ViewKind::Editor => FontStyle {
                        weight: 1000,
                        italic: false,
                    },
                    _ => {
                        assert!(initial.font.is_none());
                        continue;
                    }
                };
                assert_eq!(initial.font.as_ref().unwrap().style, expected);
                count += 1;
            }
        }
        assert_eq!(count, 3);
        doc.ack(ID.generation, batch.revision, true)?;
        for (name, value, weight, italic) in [
            ("font-weight", "675", 675, true),
            ("font-style", "normal", 675, false),
            ("font-weight", "normal", 400, false),
        ] {
            doc.set_style(wrap, name, value)?;
            let changed = doc.flush_with_typography()?.unwrap();
            let [MountOp::Update { id, patch }] = changed.ops.as_slice() else {
                panic!(
                    "expected only the inherited text to update: {:?}",
                    changed.ops
                )
            };
            assert_eq!(Some(*id), text);
            assert_eq!(
                patch.font.as_ref().unwrap().style,
                FontStyle { weight, italic }
            );
            assert_eq!(
                *patch,
                Props {
                    font: patch.font.clone(),
                    ..Default::default()
                }
            );
            let bytes = changed.encode_with_typography(false, false)?;
            assert_eq!(bytes[49], 32);
            assert_eq!(
                &bytes[bytes.len() - 3..],
                &[weight as u8, (weight >> 8) as u8, u8::from(italic)]
            );
            doc.ack(ID.generation, changed.revision, true)?;
        }
    }
    Ok(())
}

#[test]
fn mounted_language_follows_inheritance_resets_and_acknowledged_patches() -> PortResult<()> {
    for display in ["block", "flex"] {
        let mut doc = parse(&format!(
            r#"<!doctype html><html lang=ko-KR><main style="display:{display}"><span id=wrap lang=ja>ink</span><button lang="">Go</button><input></main></html>"#
        ))?;
        let wrap = find(&doc, "wrap");
        let batch = doc.flush_with_typography()?.unwrap();
        let mut text = None;
        let mut count = 0;
        for op in &batch.ops {
            if let MountOp::Create { id, view, initial } = op {
                let expected = match view {
                    ViewKind::Text => {
                        text = Some(*id);
                        "ja"
                    }
                    ViewKind::Button => "",
                    ViewKind::Editor => "ko-KR",
                    _ => continue,
                };
                assert_eq!(initial.font.as_ref().unwrap().locale, expected);
                count += 1;
            }
        }
        assert_eq!(count, 3);
        doc.ack(ID.generation, batch.revision, true)?;
        let oversized = format!("en{}", "-ab".repeat(85));
        for (value, expected) in [
            (Some(""), ""),
            (None, "ko-KR"),
            (Some("zh-Hant-TW"), "zh-Hant-TW"),
            (Some(oversized.as_str()), ""),
            (Some("de-1996"), "de-1996"),
            (Some("ko--KR"), ""),
            (None, "ko-KR"),
        ] {
            doc.set_attribute(wrap, "lang", value)?;
            let changed = doc.flush_with_typography()?.expect("language-only patch");
            let [MountOp::Update { id, patch }] = changed.ops.as_slice() else {
                panic!("unexpected language patch {:?}", changed.ops);
            };
            assert_eq!(Some(*id), text);
            assert_eq!(patch.font.as_ref().unwrap().locale, expected);
            assert_eq!(
                *patch,
                Props {
                    font: patch.font.clone(),
                    ..Default::default()
                }
            );
            let modern = changed.encode_with_language(false, false)?;
            let previous = changed.encode_with_typography(false, false)?;
            assert_eq!(&modern[..4], b"DPM3");
            assert_eq!(&previous[..4], b"DPM2");
            assert_eq!(modern.len(), previous.len() + 1 + expected.len());
            assert_eq!(&modern[4..previous.len()], &previous[4..]);
            assert_eq!(modern[previous.len()] as usize, expected.len());
            assert_eq!(&modern[previous.len() + 1..], expected.as_bytes());
            doc.ack(ID.generation, changed.revision, true)?;
        }
    }
    Ok(())
}

#[test]
fn dpm3_rejects_nonportable_tags_without_altering_older_payloads() -> PortResult<()> {
    let mut doc = parse("<!doctype html><button>Go</button>")?;
    let mut batch = doc.flush_with_typography()?.unwrap();
    let previous = batch.encode_with_typography(false, false)?;
    let boundary = format!("eng{}", "-ab".repeat(84));
    assert_eq!(boundary.len(), 255);
    for tag in [
        "",
        "ko",
        "es-419",
        boundary.as_str(),
        "-ab",
        "a-",
        "abc--d",
        "ab_b",
        "a\0b",
        "한",
        "12",
        "abcdefghi",
        &format!("{boundary}-c"),
    ] {
        let font = batch
            .ops
            .iter_mut()
            .find_map(|op| match op {
                MountOp::Create { initial, .. } => initial.font.as_mut(),
                _ => None,
            })
            .unwrap();
        font.locale = tag.into();
        assert_eq!(batch.encode_with_typography(false, false)?, previous);
        if ["", "ko", "es-419", boundary.as_str()].contains(&tag) {
            assert_eq!(
                batch.encode_with_language(false, false).map(|_| ()),
                Ok(()),
                "{tag:?}"
            );
        } else {
            assert_eq!(
                batch.encode_with_language(false, false),
                Err(PortError::Invalid),
                "{tag:?}"
            );
        }
    }
    Ok(())
}

#[test]
fn malformed_typography_never_crosses_the_mount_boundary() {
    let encode = |weight, revision| {
        MountBatch {
            surface_id: 1,
            generation: 1,
            base_revision: 0,
            revision: 1,
            ops: vec![MountOp::Update {
                id: 2,
                patch: Props {
                    font: Some(TextFont {
                        family: "Test".into(),
                        locale: String::new(),
                        size: 17.,
                        revision,
                        style: FontStyle {
                            weight,
                            italic: true,
                        },
                    }),
                    ..Default::default()
                },
            }],
        }
        .encode_with_typography(false, false)
    };
    for weight in [0, 1001, u16::MAX] {
        assert_eq!(encode(weight, 0), Err(PortError::Invalid));
    }
    for rev in [1, u64::from(u32::MAX)] {
        assert_eq!(encode(400, rev), Err(PortError::Invalid));
    }
    for rev in [0, 1 << 32, (1 << 32) + 1] {
        for weight in [1, 400, 1000] {
            assert!(encode(weight, rev).is_ok());
        }
    }
}

#[test]
fn foreground_inherits_and_updates_without_remounting_either_layout() -> PortResult<()> {
    for display in ["block", "flex"] {
        let mut doc = parse(&format!(
            r#"<!doctype html><main id=wrap style="display:{display};color:#3b75a980"><span>ink</span><button id=button style="color:#e34b28">Go</button><input id=editor style="color:transparent"></main>"#
        ))?;
        let button = find(&doc, "button");
        let editor = find(&doc, "editor");
        let wrap = find(&doc, "wrap");
        let batch = doc.flush()?.unwrap();
        let mut count = 0;
        let mut text_id = None;
        for op in &batch.ops {
            if let MountOp::Create { id, view, initial } = op {
                let expected = match view {
                    ViewKind::Text => {
                        assert_eq!(initial.text.as_deref(), Some("ink"));
                        text_id = Some(*id);
                        Some(0x3b75_a980)
                    }
                    ViewKind::Button => {
                        assert_eq!(button, *id);
                        Some(0xe34b_28ff)
                    }
                    ViewKind::Editor => {
                        assert_eq!(editor, *id);
                        Some(0)
                    }
                    _ => None,
                };
                assert_eq!(initial.foreground, expected);
                count += usize::from(expected.is_some());
            }
        }
        assert_eq!(count, 3);
        doc.ack(ID.generation, batch.revision, true)?;
        doc.set_style(wrap, "color", "hsl(120 100% 50%)")?;
        let next = doc.flush()?.unwrap();
        let [MountOp::Update { id, patch }] = next.ops.as_slice() else {
            panic!(
                "expected a single inherited foreground update: {:?}",
                next.ops
            )
        };
        assert_eq!(Some(*id), text_id);
        assert_eq!(
            *patch,
            Props {
                foreground: Some(0x00ff_00ff),
                ..Default::default()
            }
        );
        doc.ack(ID.generation, next.revision, true)?;
        doc.set_style(wrap, "color", "")?;
        let cleared = doc.flush()?.unwrap();
        assert!(
            matches!(cleared.ops.as_slice(),[MountOp::Update {patch, ..}] if patch.foreground==Some(0x0000_00ff))
        );
    }
    Ok(())
}

#[test]
fn empty_inline_follows_the_last_inline_atom_in_the_current_line() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html><style>
        #host {position:absolute;left:11px;top:12px;width:60px}
        #line {height:17px}
        #atom {display:inline-block;height:13px;width:32px}
        </style><div id=host><div id=line></div><span id=atom></span><span id=end></span><span id=next></span></div>"#,
    )?;
    let [atom, end, next] = ["atom", "end", "next"].map(|n| find(&doc, n));
    for (display, width, y) in [
        ("inline-block", 32., 17.),
        ("block", 0., 30.),
        ("inline-flex", 32., 17.),
    ] {
        doc.set_style(atom, "display", display)?;
        for marker in [end, next] {
            let f = doc.bounding_rect(marker)?;
            assert_eq!((f.x, f.y), (11. + width, 12. + y));
        }
    }
    Ok(())
}

#[test]
fn initially_hidden_html_keeps_the_dom_and_allows_an_explicit_author_display() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html><html hidden><body><div id=target style="width:70px;height:18px"></div></body></html>"#,
    )?;
    let root = doc.document_element()?.unwrap();
    let target = find(&doc, "target");
    assert!(doc.is_connected(target)?);
    assert_eq!(doc.frame(target)?, Frame::default());
    assert!(doc.flush()?.is_none());
    doc.set_style(root, "display", "block")?;
    approx(doc.frame(target)?, [0., 0., 70., 18.]);
    let mount = doc.flush()?.unwrap();
    assert!(
        mount
            .ops
            .iter()
            .any(|op| matches!(op, MountOp::Create { .. }))
    );
    doc.ack(ID.generation, mount.revision, true)?;
    doc.set_style(root, "display", "")?;
    assert_eq!(doc.frame(target)?, Frame::default());
    assert!(doc.flush()?.is_some());
    Ok(())
}

#[test]
fn hiding_the_document_element_suppresses_all_body_boxes_and_unmounts_applied_views()
-> PortResult<()> {
    for (mechanism, display) in [
        ("hidden", "block"),
        ("display", "block"),
        ("hidden", "grid"),
        ("display", "flex"),
    ] {
        let mut doc = parse(&format!(
            "<!doctype html><body style='display:{display}'><div id=target style='width:70px;height:18px'></div></body>"
        ))?;
        let html = doc.document_element()?.unwrap();
        let body = doc.body()?;
        let target = find(&doc, "target");
        let batch = doc.flush()?.unwrap();
        doc.ack(ID.generation, batch.revision, true)?;
        let view = doc.applied_view(target)?.unwrap();
        approx(doc.frame(target)?, [0., 0., 70., 18.]);
        if mechanism == "hidden" {
            doc.set_attribute(html, "hidden", Some(""))?;
        } else {
            doc.set_style(html, "display", "none")?;
        }
        for id in [body, target] {
            approx(doc.frame(id)?, [0.; 4]);
            approx(doc.bounding_rect(id)?, [0.; 4]);
        }
        assert_eq!(doc.hit_test(5., 5.)?, None);
        let removal = doc.flush()?.unwrap();
        assert!(
            removal
                .ops
                .iter()
                .any(|op| matches!(op,MountOp::Destroy{id} if *id==view))
        );
        doc.ack(ID.generation, removal.revision, true)?;
        assert_eq!(doc.applied_view(target)?, None);
        doc.set_style(target, "width", "80px")?;
        assert!(doc.flush()?.is_none());
        assert_eq!(doc.offset_width(target)?, 0);
        if mechanism == "hidden" {
            doc.set_attribute(html, "hidden", None)?;
        } else {
            doc.set_style(html, "display", "")?;
        }
        approx(doc.frame(target)?, [0., 0., 80., 18.]);
        let remount = doc.flush()?.unwrap();
        assert!(
            remount
                .ops
                .iter()
                .any(|op| matches!(op, MountOp::Create { .. }))
        );
        doc.ack(ID.generation, remount.revision, true)?;
        assert!(doc.applied_view(target)?.is_some());
    }
    Ok(())
}

#[test]
fn flex_growth_contents_order_and_rotation_update_the_live_scene() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html><style>
    #flex{display:flex;gap:10px;align-items:center;height:100px}
    #slot{display:contents} #a{width:60px;height:30px}
    #b{flex:1;height:40px} #c{flex:2;height:20px}
    @media (orientation:landscape){#a{order:3;width:100px}}
    </style><main id=flex><div id=slot><div id=a></div><div id=b></div></div><div id=c></div></main>"#,
    )?;
    let [flex, slot, a, b, c] = ["flex", "slot", "a", "b", "c"].map(|n| find(&doc, n));
    approx(doc.frame(slot)?, [0.; 4]);
    approx(doc.frame(a)?, [0., 35., 60., 30.]);
    approx(doc.frame(b)?, [70., 30., 280. / 3., 40.]);
    approx(doc.frame(c)?, [80. + 280. / 3., 40., 560. / 3., 20.]);
    let first = doc.flush()?.unwrap();
    assert!(
        !first
            .ops
            .iter()
            .any(|op| matches!(op,MountOp::Create{id,..}if *id==slot))
    );
    assert!(
        first
            .ops
            .iter()
            .any(|op| matches!(op,MountOp::Insert{id,parent,..}if *id==b&&*parent==flex))
    );
    doc.ack(ID.generation, first.revision, true)?;
    let stats = doc.layout_stats();
    for _ in 0..100 {
        doc.frame(b)?;
        doc.bounding_rect(c)?;
    }
    assert_eq!(doc.layout_stats(), stats);
    doc.resize(Viewport {
        width: 720.,
        height: 360.,
        ..VP
    })?;
    approx(doc.frame(b)?, [0., 30., 200., 40.]);
    approx(doc.frame(c)?, [210., 40., 400., 20.]);
    approx(doc.frame(a)?, [620., 35., 100., 30.]);
    doc.resize(VP)?;
    approx(doc.frame(a)?, [0., 35., 60., 30.]);
    doc.set_style(a, "width", "120px")?;
    approx(doc.frame(b)?, [130., 30., 220. / 3., 40.]);
    assert!(
        doc.flush()?
            .unwrap()
            .ops
            .iter()
            .all(|op| matches!(op, MountOp::Update { .. }))
    );
    Ok(())
}

#[test]
fn grid_tracks_wrap_and_fractional_edges() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html><style>
    #g{display:grid;box-sizing:border-box;width:350px;padding:10px;column-gap:10px;row-gap:4px;
       grid-template-columns:100px repeat(2,minmax(0,1fr)); grid-auto-rows:35px}
    #b{grid-column:span 2} #c{grid-row:span 2}
    </style><div id=g><div id=a></div><div id=b></div><div id=c></div><div id=d></div></div>"#,
    )?;
    let [g, a, b, c, d] = ["g", "a", "b", "c", "d"].map(|n| find(&doc, n));
    approx(doc.frame(a)?, [10., 10., 100., 35.]);
    approx(doc.frame(b)?, [120., 10., 220., 35.]);
    approx(doc.frame(c)?, [10., 49., 100., 74.]);
    approx(doc.frame(d)?, [120., 49., 105., 35.]);
    approx(doc.frame(g)?, [0., 0., 350., 133.]);
    doc.set_style(g, "width", "349.5px")?;
    approx(doc.frame(d)?, [120., 49., 104.75, 35.]);
    doc.set_style(g, "grid-template-columns", "repeat(2000,1fr)")?;
    assert_eq!(doc.frame(g), Err(PortError::Quota));
    doc.set_style(g, "grid-template-columns", "100px 1fr 1fr")?;
    approx(doc.frame(d)?, [120., 49., 104.75, 35.]);
    Ok(())
}

#[test]
fn transforms_compose_with_scrolling_position_origin_and_hit_testing() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html><style>
    #scroll{width:150px;height:80px;overflow:auto;transform-origin:top left;transform:translate(8px,12px) scale(2)}
    #p{height:300px;position:relative}
    #child{position:absolute;top:60px;left:40px;width:30px;height:10px;transform-origin:0 0;transform:rotate(90deg)}
    </style><div id=scroll><div id=p><div id=child></div></div></div>"#,
    )?;
    let [scroll, child] = ["scroll", "child"].map(|n| find(&doc, n));
    approx(doc.frame(child)?, [40., 60., 30., 10.]);
    approx(doc.bounding_rect(child)?, [68., 132., 20., 60.]);
    assert_eq!(doc.hit_test(78., 140.)?, Some(child));
    assert_ne!(doc.hit_test(78., 180.)?, Some(child));
    assert_eq!(doc.scroll_metrics(scroll)?[5], 300.);
    doc.set_scroll(scroll, 30., 50.)?;
    assert_eq!(doc.scroll_metrics(scroll)?[..2], [0., 50.]);
    approx(doc.bounding_rect(child)?, [68., 32., 20., 60.]);
    approx(doc.frame(child)?, [40., 60., 30., 10.]);
    assert_eq!(doc.hit_test(78., 80.)?, Some(child));
    doc.set_style(child, "transform", "scale(0)")?;
    assert_eq!(doc.world_transform(child)?.unwrap().inverse(), None);
    assert_ne!(doc.hit_test(88., 32.)?, Some(child));
    assert_eq!(
        doc.set_scroll(scroll, f32::INFINITY, 0.),
        Err(PortError::Invalid)
    );
    Ok(())
}

#[test]
fn independent_clipping_updates_without_frame_or_view_replacement() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html><div id=panel style="width:45px;height:33px;transform:translateX(4px);overflow-x:clip"><div id=child style="width:100px;height:100px"></div></div>"#,
    )?;
    let backend = ImageBackend::new(|_| Err(PortError::Invalid));
    doc.set_image_backend(Some(&backend))?;
    let [panel, child] = ["panel", "child"].map(|n| find(&doc, n));
    for axes in [1, 2, 3, 0] {
        doc.set_style(
            panel,
            "overflow-x",
            if axes & 1 == 0 { "visible" } else { "clip" },
        )?;
        doc.set_style(
            panel,
            "overflow-y",
            if axes & 2 == 0 { "visible" } else { "clip" },
        )?;
        assert_eq!(doc.hit_test(13., 8.)?, Some(child));
        assert_eq!(doc.hit_test(77., 8.)? == Some(child), axes & 1 == 0);
        assert_eq!(doc.hit_test(13., 54.)? == Some(child), axes & 2 == 0);
        let mut batch = doc.flush()?.unwrap();
        let props = batch
            .ops
            .iter()
            .find_map(|op| match op {
                MountOp::Create { id, initial, .. } if *id == panel => Some(initial),
                MountOp::Update { id, patch } if *id == panel => Some(patch),
                _ => None,
            })
            .unwrap();
        assert_eq!(props.clipping, Some(axes));
        if axes != 1 {
            assert_eq!(batch.ops.len(), 1);
            assert!(props.frame.is_none())
        }
        assert_eq!(
            batch.encode_with_clipping(true, true)?.len(),
            batch.encode_with_layout(true)?.len() + 1
        );
        doc.ack(ID.generation, batch.revision, true)?;
        for op in &mut batch.ops {
            if let MountOp::Create { initial, .. } | MountOp::Update { patch: initial, .. } = op {
                initial.clipping = Some(4);
            }
        }
        assert_eq!(
            batch.encode_with_clipping(true, true),
            Err(PortError::Invalid)
        );
        assert_eq!(
            batch.encode_with_clipping(false, true),
            Err(PortError::Invalid)
        );
    }
    Ok(())
}

#[test]
fn image_delivery_is_generation_and_source_scoped_and_size_is_intrinsic() -> PortResult<()> {
    let backend = ImageBackend::new(|data| ImageSize::checked(data[0] as u32, data[1] as u32));
    let mut doc = parse("<!doctype html><img id=pic src='a.png'>")?;
    doc.set_image_backend(Some(&backend))?;
    let pic = find(&doc, "pic");
    let a = doc.begin_image(pic)?;
    doc.set_attribute(pic, "src", Some("b.png"))?;
    assert_eq!(doc.finish_image(&a, &[60, 20]), Err(PortError::Stale));
    let b = doc.begin_image(pic)?;
    doc.cancel_image(&b)?;
    assert_eq!(doc.finish_image(&b, &[60, 20]), Err(PortError::Stale));
    let b = doc.begin_image(pic)?;
    assert_eq!(doc.finish_image(&b, &[]), Err(PortError::Invalid));
    assert_eq!(doc.finish_image(&b, &[0, 20]), Err(PortError::Invalid));
    assert_eq!(ImageSize::checked(5000, 5000), Err(PortError::Quota));
    doc.finish_image(&b, &[60, 20])?;
    approx(doc.frame(pic)?, [0., 0., 60., 20.]);
    assert_eq!(doc.finish_image(&b, &[60, 20]), Err(PortError::Stale));
    doc.set_style(pic, "width", "120px")?;
    approx(doc.frame(pic)?, [0., 0., 120., 40.]);
    let batch = doc.flush()?.unwrap();
    let key = batch
        .ops
        .iter()
        .find_map(|op| match op {
            MountOp::Create { initial, .. } => initial.image,
            _ => None,
        })
        .unwrap();
    assert_eq!(doc.image_bytes(key)?.as_ref(), &[60, 20]);
    assert_eq!(
        batch.encode_with_layout(true)?.len(),
        batch.encode()?.len() + 8
    );
    doc.ack(ID.generation, batch.revision, true)?;
    doc.set_attribute(pic, "src", Some("c.png"))?;
    assert_eq!(doc.image_bytes(key), Err(PortError::Stale));
    assert!(
        doc.flush()?
            .unwrap()
            .ops
            .iter()
            .any(|op| matches!(op,MountOp::Update{patch,..}if patch.image==Some(0)))
    );
    let mut next = doc.replacement(ID.generation + 1)?;
    assert_eq!(next.finish_image(&b, &[60, 20]), Err(PortError::Stale));
    Ok(())
}

#[test]
fn native_scrolling_keeps_mount_coordinates_and_exposes_resolved_sticky_geometry() -> PortResult<()>
{
    let mut doc = parse(
        "<!doctype html><div id=top style='height:50px'></div><div id=bar style='height:30px'></div><div id=tail style='height:1200px'></div>",
    )?;
    let root = doc.body()?;
    let bar = find(&doc, "bar");
    approx(doc.frame(bar)?, [0., 50., 360., 30.]);
    doc.set_native_scroll(true)?;
    assert_eq!(doc.scroll_metrics(root)?, [0., 0., 360., 720., 360., 1280.]);
    assert_eq!(doc.scroll_ancestor(bar)?, Some(root));
    assert_eq!(doc.sticky_insets(bar)?, None);
    doc.set_style(bar, "position", "sticky")?;
    doc.set_style(bar, "top", "11px")?;
    assert_eq!(doc.sticky_insets(bar)?, Some([None, Some(11.), None, None]));
    let batch = doc.flush()?.unwrap();
    doc.ack(ID.generation, batch.revision, true)?;
    let view = doc.applied_view(bar)?.unwrap();
    assert_eq!(doc.applied_node(view)?, Some(bar));
    let before = doc.scroll_version();
    doc.set_scroll(root, 0., 100.)?;
    assert!(doc.scroll_version() > before);
    assert_eq!(doc.sticky_offset(bar)?, (0., 61.));
    approx(doc.frame(bar)?, [0., 50., 360., 30.]);
    approx(doc.bounding_rect(bar)?, [0., 11., 360., 30.]);
    assert!(doc.flush()?.is_none());
    Ok(())
}

#[test]
fn detached_subtrees_cancel_requests_and_retire_decoded_image_keys() -> PortResult<()> {
    let backend = ImageBackend::new(|_| ImageSize::checked(42, 30));
    let mut doc = parse(
        "<!doctype html><main id=group><img id=pic src='asset.png'></main><aside id=other></aside>",
    )?;
    doc.set_image_backend(Some(&backend))?;
    let [group, pic, other] = ["group", "pic", "other"].map(|s| find(&doc, s));
    let root = doc.body()?;
    let previous = doc.begin_image(pic)?;
    doc.remove_child(root, group)?;
    assert_eq!(doc.begin_image(pic), Err(PortError::Stale));
    doc.append_child(root, group)?;
    assert_eq!(doc.finish_image(&previous, &[1]), Err(PortError::Stale));
    let request = doc.begin_image(pic)?;
    doc.append_child(other, group)?;
    doc.finish_image(&request, &[1])?;
    let batch = doc.flush()?.unwrap();
    let key = batch
        .ops
        .iter()
        .find_map(|op| match op {
            MountOp::Create { initial, .. } => initial.image,
            _ => None,
        })
        .unwrap();
    assert_eq!(doc.image_bytes(key)?.as_ref(), &[1]);
    doc.set_text(other, "")?;
    assert_eq!(doc.image_bytes(key), Err(PortError::Stale));
    Ok(())
}

#[test]
fn deep_native_grid_tree_preserves_every_descendant() -> PortResult<()> {
    let mut doc = Document::new(ID, VP)?;
    let mut parent = doc.body()?;
    for _ in 0..80 {
        let node = doc.create_element("div")?;
        doc.set_attribute(
            node,
            "style",
            Some("display:grid;grid-template-columns:1fr;grid-auto-rows:20px"),
        )?;
        doc.append_child(parent, node)?;
        parent = node;
    }
    assert_eq!(doc.offset_width(parent)?, 360);
    assert_eq!(doc.flush()?.unwrap().ops.len(), 160);
    Ok(())
}

/// Deterministic DPL1 advances isolate line placement from platform fonts.
/// The two app probes independently use the actual native text engines.
fn four_glyphs(input: &[u8]) -> Vec<u8> {
    let width = f32::from_le_bytes(input[16..20].try_into().unwrap());
    let per_line = if width < 40. { 2 } else { 4 };
    let mut bytes = b"DPL1".to_vec();
    bytes.extend(&input[4..12]);
    let mut put = |n: u32| bytes.extend(n.to_le_bytes());
    put(4 / per_line);
    for line in 0..4 / per_line {
        let y = (line * 18) as f32;
        for value in [0., y, (10 * per_line) as f32, 18., y + 14.] {
            put(value.to_bits());
        }
        put(per_line);
        for glyph in 0..per_line {
            put(((glyph * 10) as f32).to_bits());
            put(((glyph * 10 + 10) as f32).to_bits());
            put(0);
            put(1);
            put(10 + glyph);
            put(0);
        }
    }
    put(1);
    put(4);
    bytes.extend(b"face");
    bytes
}

#[test]
fn used_line_height_follows_the_host_without_changing_computed_style_or_shaping() -> PortResult<()>
{
    use crate::text::{LineProfile, NativeTextBackend};
    for (profile, fractional) in [(LineProfile::WebKit, 25.), (LineProfile::Fractional, 25.65)] {
        let backend = NativeTextBackend::with_profile(|request| Ok(four_glyphs(request)), profile);
        let mut doc = Document::new(ID, VP)?;
        doc.set_text_backend(Some(&backend))?;
        let body = doc.body()?;
        let block = doc.create_element("div")?;
        let text = doc.create_text("abcd")?;
        doc.append_child(body, block)?;
        doc.append_child(block, text)?;
        doc.set_style(block, "font-size", "18px")?;
        for display in ["grid", "block"] {
            doc.set_style(body, "display", display)?;
            doc.set_style(block, "width", "25px")?;
            for (value, used) in [
                ("25.65px", fractional),
                ("26px", 26.),
                ("0px", 0.),
                ("1.425", fractional),
            ] {
                doc.set_style(block, "line-height", value)?;
                let layout = doc.text_layout(text)?;
                assert_eq!(layout.lines.len(), 2);
                approx(layout.lines[1].frame, [0., used, 20., used]);
                assert!((layout.lines[1].baseline - (used * 1.5 + 5.)).abs() < 0.01);
                assert!((doc.frame(block)?.height - used * 2.).abs() < 0.01);
                assert_eq!(doc.computed_style(block)?.get("line-height"), value);
                let stats = doc.text_stats();
                assert_eq!(doc.text_layout(text)?.lines.len(), 2);
                assert_eq!(doc.text_stats(), stats);
            }
            doc.set_style(block, "width", "60px")?;
            assert!((doc.frame(block)?.height - fractional).abs() < 0.01);
            for value in ["142.5%", "1.425em"] {
                doc.set_style(block, "line-height", value)?;
                let computed = doc.computed_style(block)?.get("line-height").to_owned();
                let px: f32 = computed.strip_suffix("px").unwrap().parse().unwrap();
                assert!((px - 25.65).abs() < 0.01);
                assert!((doc.frame(block)?.height - fractional).abs() < 0.01);
            }
            doc.set_style(block, "line-height", "normal")?;
            assert_eq!(doc.frame(block)?.height, 18.);
        }
    }
    Ok(())
}

#[test]
fn iframe_is_an_atomic_inline_box_with_intrinsic_dimensions_and_css_priority() -> PortResult<()> {
    let backend = crate::text::NativeTextBackend::new(|packet| Ok(four_glyphs(packet)));
    let mut doc = parse(
        "<!doctype html><div id=host style='width:306px'><span id=label>walk</span><iframe width='180' height='52' id=f></iframe><iframe id=default></iframe></div>",
    )?;
    doc.set_text_backend(Some(&backend))?;
    let [host, label, frame, default] =
        ["host", "label", "f", "default"].map(|key| find(&doc, key));
    approx(doc.frame(frame)?, [40., 0., 180., 52.]);
    approx(doc.frame(default)?, [0., 52., 300., 150.]);
    assert_eq!(doc.frame(host)?.height, 202.);
    doc.set_style(frame, "width", "90px")?;
    doc.set_style(frame, "height", "30px")?;
    doc.set_attribute(frame, "width", Some("50"))?;
    approx(doc.frame(label)?, [0., 6., 40., 18.]);
    approx(doc.frame(frame)?, [40., 0., 90., 30.]);
    doc.set_style(frame, "width", "")?;
    doc.set_attribute(frame, "height", Some("-10"))?;
    doc.set_style(frame, "height", "")?;
    approx(doc.frame(frame)?, [40., 0., 50., 150.]);
    Ok(())
}

#[test]
fn inline_flow_collapses_an_intervening_space_without_starting_a_line_with_it() -> PortResult<()> {
    let backend = crate::text::NativeTextBackend::new(|packet| {
        if packet.ends_with(&[1, 0, 0, 0, 1, 0, 0, 0]) {
            let mut bytes = b"DPL1".to_vec();
            bytes.extend(&packet[4..12]);
            let px = f32::to_bits;
            for n in [
                1,
                0,
                0,
                px(5.),
                px(18.),
                px(14.),
                1,
                0,
                px(5.),
                0,
                1,
                3,
                0,
                1,
                4,
            ] {
                bytes.extend(n.to_le_bytes())
            }
            bytes.extend(b"face");
            Ok(bytes)
        } else {
            Ok(four_glyphs(packet))
        }
    });
    let mut doc = parse(
        "<!doctype html><div id=root style='width:90px'><a id=l>walk</a>  \n  <a id=r>road</a></div>",
    )?;
    doc.set_text_backend(Some(&backend))?;
    let [parent, l, r] = ["root", "l", "r"].map(|key| find(&doc, key));
    let separator = doc.children(parent)?[1];
    approx(doc.frame(r)?, [45., 0., 40., 18.]);
    assert_eq!(doc.frame(separator)?, Frame::default());
    doc.set_style(parent, "width", "83px")?;
    approx(doc.frame(r)?, [0., 18., 40., 18.]);
    doc.remove_child(parent, separator)?;
    approx(doc.frame(r)?, [40., 0., 40., 18.]);
    assert_eq!(doc.frame(l)?.width, 40.);
    Ok(())
}

#[test]
fn inline_flow_uses_native_advances_when_wrapping_and_returns_to_block_or_grid() -> PortResult<()> {
    let backend = crate::text::NativeTextBackend::new(|packet| Ok(four_glyphs(packet)));
    let mut doc = parse(
        "<!doctype html><div id=stack style='width:96px'><div id=lead style='height:14px'></div><a id=a href='/walk'>walk</a><span id=b><i id=c>road</i></span><div id=tail style='height:10px'></div></div>",
    )?;
    doc.set_text_backend(Some(&backend))?;
    let [stack, lead, a, b, c, tail] =
        ["stack", "lead", "a", "b", "c", "tail"].map(|key| find(&doc, key));
    approx(doc.frame(a)?, [0., 14., 40., 18.]);
    approx(doc.frame(b)?, [40., 14., 40., 18.]);
    approx(doc.frame(c)?, [40., 14., 40., 18.]);
    approx(doc.frame(tail)?, [0., 32., 96., 10.]);
    assert_eq!(doc.layout_parent(a)?, Some(stack));
    assert_eq!(doc.layout_parent(c)?, Some(b));
    doc.set_style(stack, "width", "60px")?;
    approx(doc.frame(b)?, [0., 32., 40., 18.]);
    approx(doc.frame(tail)?, [0., 50., 60., 10.]);
    doc.set_style(a, "display", "block")?;
    approx(doc.frame(a)?, [0., 14., 60., 18.]);
    doc.set_style(a, "display", "inline")?;
    doc.set_style(stack, "width", "96px")?;
    doc.set_style(lead, "display", "none")?;
    doc.set_style(tail, "display", "none")?;
    doc.set_style(stack, "display", "grid")?;
    doc.set_style(stack, "grid-template-columns", "48px 48px")?;
    approx(doc.frame(a)?, [0., 0., 48., 18.]);
    approx(doc.frame(b)?, [48., 0., 48., 18.]);
    doc.set_style(stack, "display", "flex")?;
    doc.set_style(a, "flex-grow", "1")?;
    approx(doc.frame(a)?, [0., 0., 56., 18.]);
    doc.set_style(stack, "display", "block")?;
    approx(doc.frame(a)?, [0., 0., 40., 18.]);
    approx(doc.frame(b)?, [40., 0., 40., 18.]);
    Ok(())
}

#[test]
fn inline_flow_clicks_respect_the_scrolled_transformed_line_and_clip() -> PortResult<()> {
    let backend = crate::text::NativeTextBackend::new(|packet| Ok(four_glyphs(packet)));
    let mut doc = parse(
        "<!doctype html><div id=s style='width:90px;height:24px;overflow:auto;transform:translate(6px,8px)'><div style='height:40px'></div><a id=link href='/'>walk</a><button id=go style='width:32px;height:18px;margin-left:4px'>open</button><div style='height:42px'></div></div>",
    )?;
    doc.set_text_backend(Some(&backend))?;
    doc.set_native_scroll(true)?;
    let [s, a, go] = ["s", "link", "go"].map(|key| find(&doc, key));
    let child = doc.children(a)?[0];
    assert_eq!(doc.scroll_ancestor(a)?, Some(s));
    approx(doc.frame(a)?, [0., 40., 40., 18.]);
    approx(doc.frame(go)?, [44., 40., 32., 18.]);
    assert_ne!(doc.hit_test(11., 52.)?, Some(child));
    doc.set_scroll(s, 0., 40.)?;
    approx(doc.bounding_rect(a)?, [6., 8., 40., 18.]);
    assert_eq!(doc.hit_test(11., 12.)?, Some(child));
    assert_ne!(doc.hit_test(48., 12.)?, Some(child));
    let target = doc.hit_test(57., 12.)?.unwrap();
    assert!(doc.contains(go, target)?);
    let batch = doc.flush()?.unwrap();
    doc.ack(ID.generation, batch.revision, true)?;
    let tap = Tap {
        surface_id: ID.surface,
        generation: ID.generation,
        revision: batch.revision,
        view_id: doc.applied_view(child)?.unwrap(),
        x: 11.,
        y: 12.,
        monotonic_ns: 500,
    };
    assert_eq!(doc.click(tap)?.nodes[1], a);
    Ok(())
}

#[test]
fn native_text_stays_on_the_document_stack_and_line_fragments_follow_grid_reflow() -> PortResult<()>
{
    let marker = 0u8;
    let original = std::ptr::addr_of!(marker) as usize;
    let backend = crate::text::NativeTextBackend::new(move |request| {
        let here = 0u8;
        let address = std::ptr::addr_of!(here) as usize;
        assert!(
            address.abs_diff(original) < 512 * 1024,
            "foreign callback on a switched stack"
        );
        Ok(four_glyphs(request))
    });
    let mut doc = Document::new(ID, VP)?;
    doc.set_text_backend(Some(&backend))?;
    let mut parent = doc.body()?;
    // Well beyond the test runner's stack, even with optimized native code.
    for _ in 0..80 {
        let grid = doc.create_element("div")?;
        doc.set_attribute(
            grid,
            "style",
            Some("display:grid;grid-template-columns:minmax(0,1fr);grid-auto-rows:80px"),
        )?;
        doc.append_child(parent, grid)?;
        parent = grid;
    }
    let block = doc.create_element("div")?;
    doc.set_attribute(
        block,
        "style",
        Some("width:25px;line-height:24px;align-self:start"),
    )?;
    doc.append_child(parent, block)?;
    let text = doc.create_text("abcd")?;
    doc.append_child(block, text)?;
    let narrow = doc.text_layout(text)?;
    assert_eq!(narrow.lines.len(), 2);
    assert_eq!(narrow.lines[0].utf16, 0..2);
    assert_eq!(narrow.lines[1].utf16, 2..4);
    approx(narrow.lines[0].frame, [0., 0., 20., 24.]);
    approx(narrow.lines[1].frame, [0., 24., 20., 24.]);
    assert_eq!(narrow.lines[1].baseline, 41.);
    assert_eq!(doc.frame(block)?.height, 48.);
    doc.set_style(block, "width", "60px")?;
    let wide = doc.text_layout(text)?;
    assert_eq!(wide.lines.len(), 1);
    approx(wide.lines[0].frame, [0., 0., 40., 24.]);
    assert_eq!(doc.frame(block)?.height, 24.);
    Ok(())
}

#[test]
fn named_grid_areas_and_incremental_style_changes_match_full_layout() -> PortResult<()> {
    let page = |mode: &str| {
        parse(&format!(
            r#"<!doctype html><style>
        #grid {{ display:grid; grid-template:"head head" 24px "nav body" 70px / 64px 1fr; gap:4px; }}
        #grid.wide {{ grid-template-columns:100px 1fr }}
        #content {{ grid-area:body }}
        #nav {{ grid-area:nav }} #head {{ grid-area:head }}
        </style><section id=grid class='{mode}'><div id=content></div><div id=nav></div><div id=head></div></section>"#
        ))
    };
    let mut doc = page("")?;
    let [grid, head, nav, body] = ["grid", "head", "nav", "content"].map(|n| find(&doc, n));
    approx(doc.frame(head)?, [0., 0., 360., 24.]);
    approx(doc.frame(nav)?, [0., 28., 64., 70.]);
    approx(doc.frame(body)?, [68., 28., 292., 70.]);
    doc.set_attribute(grid, "class", Some("wide"))?;
    let mut fresh = page("wide")?;
    for node in [grid, head, nav, body] {
        assert_eq!(doc.frame(node)?, fresh.frame(node)?);
    }
    approx(doc.frame(body)?, [104., 28., 256., 70.]);
    let before = doc.layout_stats();
    for _ in 0..20 {
        assert_eq!(doc.offset_width(body)?, 256);
    }
    assert_eq!(doc.layout_stats(), before);
    Ok(())
}

#[test]
fn intrinsic_controls_keep_labels_editable_without_author_dimensions() -> PortResult<()> {
    for container in ["", "main{position:relative}"] {
        let mut doc = parse(&format!(
            r#"<!doctype html><style>{container}</style><body><main>
            <form action=visit method=post><label id=label>Walk <input id=walk name=walk></label><button id=save>Save</button></form>
            <textarea id=notes rows=3 cols=10></textarea><input id=check type=checkbox>
            <select id=list size=2><option>One</option><option>Two</option></select>
            <input id=hidden type=hidden><input id=sized size=8>
            <input id=styled style="width:93px;height:18px">
            <input id=zero style="height:0;width:0">
            <input id=limit style="max-height:27px;max-width:101px">
            <input id=larger style="font-size:20px;line-height:28px">
        </main>"#
        ))?;
        let ids = [
            "label", "walk", "save", "notes", "check", "list", "hidden", "sized", "styled", "zero",
            "limit", "larger",
        ]
        .map(|name| find(&doc, name));
        let [
            label,
            walk,
            save,
            notes,
            check,
            list,
            hidden,
            sized,
            styled,
            zero,
            limit,
            larger,
        ] = ids;
        let mut size = |id| -> PortResult<[f32; 2]> {
            let frame = doc.frame(id)?;
            Ok([frame.width, frame.height])
        };
        assert_eq!(size(walk)?, [176., 40.]);
        assert!(size(label)?[1] >= 40.);
        assert!(size(save)?[1] >= 40.);
        assert_eq!(size(notes)?, [96., 80.]);
        assert_eq!(size(check)?, [16., 16.]);
        assert_eq!(size(list)?[1], 60.);
        assert_eq!(size(hidden)?, [0., 0.]);
        assert_eq!(size(sized)?, [80., 40.]);
        assert_eq!(size(styled)?, [93., 18.]);
        assert_eq!(size(zero)?, [0., 0.]);
        assert_eq!(size(limit)?, [101., 27.]);
        assert_eq!(size(larger)?, [220., 53.]);
        assert!(doc.frame(save)?.y >= doc.frame(label)?.height);
        let batch = doc.flush()?.unwrap();
        assert!(batch.ops.iter().any(|op|matches!(op,MountOp::Create{id,view:ViewKind::Editor,initial} if *id==walk && initial.frame.is_some_and(|f|f.height==40.))));
        doc.ack(ID.generation, batch.revision, true)?;
        doc.set_attribute(walk, "size", Some("12"))?;
        doc.set_attribute(notes, "rows", Some("5"))?;
        assert_eq!(doc.frame(walk)?.width, 112.);
        assert_eq!(doc.frame(notes)?.height, 120.);
        let patch = doc.flush()?.unwrap();
        assert!(
            !patch
                .ops
                .iter()
                .any(|op| matches!(op, MountOp::Create { .. }))
        );
    }
    Ok(())
}

#[test]
fn stable_order_values_follow_the_current_formatting_context() -> PortResult<()> {
    for (first, next) in [
        ("block", "flex"),
        ("block", "grid"),
        ("flex", "block"),
        ("grid", "block"),
    ] {
        let mut doc = parse(&format!(
            r#"<!doctype html><style>
          #host{{display:{first};overflow:hidden;grid-template-columns:20px 20px}}
          #host div{{height:12px;width:20px}}
          #a{{order:2}}#b{{order:1}}
          </style><div id=host><div id=a></div><div id=b></div></div>"#
        ))?;
        let [host, a, b] = ["host", "a", "b"].map(|name| find(&doc, name));
        for mode in [first, next, first] {
            doc.set_style(host, "display", mode)?;
            if mode == "block" {
                approx(doc.frame(a)?, [0., 0., 20., 12.]);
                approx(doc.frame(b)?, [0., 12., 20., 12.]);
            } else {
                approx(doc.frame(a)?, [20., 0., 20., 12.]);
                approx(doc.frame(b)?, [0., 0., 20., 12.]);
            }
        }
    }
    Ok(())
}

#[test]
fn paint_order_grid_subtrees_follow_stable_order_and_live_reordering() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html><style>
          #grid{display:grid;grid-template-columns:90px;grid-template-rows:60px}
          #grid>div{grid-column:1;grid-row:1}
          #a{order:2} #b{order:1}
          #a div,#b div{height:25px;width:50px}
          </style><div id=grid><div id=a><div id=aa></div></div><div id=b><div id=bb></div></div></div>"#,
    )?;
    let [grid, a, aa, b, bb] = ["grid", "a", "aa", "b", "bb"].map(|n| find(&doc, n));
    for (order, front, descendant) in [("2", a, aa), ("1", b, bb), ("3", a, aa)] {
        doc.set_style(a, "order", order)?;
        assert_eq!(doc.hit_test(5., 5.)?, Some(descendant));
        assert_eq!(doc.hit_test(70., 40.)?, Some(front));
        let batch = doc.flush()?.unwrap();
        let back = if front == a { b } else { a };
        assert!(batch.ops.iter().any(|op| matches!(op,
            MountOp::Insert{parent,id,index:0} | MountOp::Move{parent,id,index:0} if *parent==grid && *id==back
        )), "unexpected paint edits {:?}", batch.ops);
        doc.ack(ID.generation, batch.revision, true)?;
    }
    Ok(())
}

#[test]
fn paint_order_pointer_override_preserves_ancestor_clips_and_transforms() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html><style>
          #panel{pointer-events:none;overflow:hidden;transform:translateX(40px);height:50px;width:60px}
          #panel div{height:20px;width:100px}
          #enabled{pointer-events:auto}
          </style><div id=panel><div id=enabled></div><div id=disabled></div></div>"#,
    )?;
    let [panel, enabled, disabled] = ["panel", "enabled", "disabled"].map(|n| find(&doc, n));
    assert_eq!(doc.hit_test(43., 7.)?, Some(enabled));
    assert_ne!(doc.hit_test(110., 7.)?, Some(enabled));
    assert_ne!(doc.hit_test(43., 27.)?, Some(disabled));
    assert_ne!(doc.hit_test(43., 47.)?, Some(panel));
    doc.set_style(panel, "transform", "scale(0)")?;
    assert_ne!(doc.hit_test(30., 25.)?, Some(enabled));
    Ok(())
}

#[test]
fn viewport_fixed_escapes_scrolled_wrappers_and_their_clips() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html><style>
      #offset{height:70px}
      #panel{height:110px;overflow:auto}
      #wrapper{height:500px;position:relative}
      #fixed{position:fixed;left:11px;top:29px;width:40px;height:19px}
      #tail{height:1500px}
      </style><div id=offset></div><div id=panel><div id=wrapper><div id=fixed></div></div></div><div id=tail></div>"#,
    )?;
    let [panel, fixed] = ["panel", "fixed"].map(|n| find(&doc, n));
    let root = doc.body()?;
    for (page, inside) in [(0., 0.), (0., 90.), (110., 90.), (130., 0.)] {
        doc.set_scroll(root, 0., page)?;
        doc.set_scroll(panel, 0., inside)?;
        approx(doc.frame(fixed)?, [11., 29., 40., 19.]);
        approx(doc.bounding_rect(fixed)?, [11., 29., 40., 19.]);
        assert!(doc.is_viewport_fixed(fixed)?);
        assert_eq!(doc.layout_parent(fixed)?, Some(root));
        assert_eq!(doc.hit_test(14., 34.)?, Some(fixed));
    }
    let batch = doc.flush()?.unwrap();
    assert!(
        batch
            .ops
            .iter()
            .any(|op| matches!(op,MountOp::Insert{parent:HOST_ROOT,id,..} if *id==fixed))
    );
    let frame = batch
        .ops
        .iter()
        .find_map(|op| match op {
            MountOp::Create { id, initial, .. } if *id == fixed => initial.frame,
            _ => None,
        })
        .unwrap();
    approx(frame, [11., 29., 40., 19.]);
    Ok(())
}

#[test]
fn reviewed_visibility_override_paints_only_visible_descendants_with_clips() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html><style>
        #panel {visibility:hidden; background:red;transform:translate(13px,4px);overflow:hidden;width:65px;height:42px}
        #mask {height:40px;background:blue}
        #visible {visibility:visible;background:green;width:120px;height:18px}
        #hidden {background:orange;height:12px}
        </style><div id=panel><div id=mask><div id=visible></div><div id=hidden>secret</div></div></div>"#,
    )?;
    let [panel, mask, visible, hidden] =
        ["panel", "mask", "visible", "hidden"].map(|n| find(&doc, n));
    assert_eq!(doc.hit_test(19., 7.)?, Some(visible));
    assert_ne!(doc.hit_test(85., 7.)?, Some(visible));
    assert_ne!(doc.hit_test(19., 27.)?, Some(hidden));
    assert_ne!(doc.hit_test(19., 41.)?, Some(mask));
    let first = doc.flush()?.unwrap();
    for (id, parent) in [(panel, HOST_ROOT), (mask, panel), (visible, mask)] {
        assert!(
            first
                .ops
                .iter()
                .any(|op| matches!(op,MountOp::Insert{id:n,parent:p,..} if *n==id && *p==parent))
        );
        let initial = first
            .ops
            .iter()
            .find_map(|op| match op {
                MountOp::Create { id: n, initial, .. } if *n == id => Some(initial),
                _ => None,
            })
            .unwrap();
        assert_eq!(initial.background.is_some(), id == visible);
    }
    assert!(!first.ops.iter().any(|op|matches!(op,MountOp::Create{id,initial,..} if *id==hidden || initial.text.as_deref()==Some("secret"))));
    doc.ack(ID.generation, first.revision, true)?;
    doc.set_style(visible, "visibility", "hidden")?;
    assert_ne!(doc.hit_test(19., 7.)?, Some(visible));
    let removed = doc.flush()?.unwrap();
    doc.ack(ID.generation, removed.revision, true)?;
    doc.set_style(visible, "visibility", "visible")?;
    assert_eq!(doc.hit_test(19., 7.)?, Some(visible));
    assert!(doc.flush()?.is_some());
    Ok(())
}

#[test]
fn visibility_hidden_plain_blocks_and_button_titles_respect_inheritance() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html><style>
        .mask{visibility:hidden;background:red}
        .reveal{visibility:visible;height:15px;width:20px}
        </style><main class=mask id=main><div id=child class=reveal></div></main><button id=button>One<span class=mask>secret<span class=reveal>Two</span></span></button>"#,
    )?;
    let [child, button] = ["child", "button"].map(|n| find(&doc, n));
    assert_eq!(doc.hit_test(1., 1.)?, Some(child));
    let first = doc.flush()?.unwrap();
    assert!(first.ops.iter().any(|op|matches!(op,MountOp::Create{id,initial,..} if *id==button && initial.text.as_deref()==Some("OneTwo"))));
    Ok(())
}

#[test]
fn transformed_fixed_static_position_tracks_flex_alignment_and_dynamic_size() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html><style>
        #box{transform:translate(2px,3px);height:170px;width:220px}
        #line{display:flex;align-items:center;justify-content:center;width:180px;height:120px}
        #item{position:fixed;width:20px;height:30px}
        </style><div id=box><div id=line><div id=item></div></div></div>"#,
    )?;
    let [item, line] = ["item", "line"].map(|n| find(&doc, n));
    approx(doc.bounding_rect(item)?, [82., 48., 20., 30.]);
    doc.set_style(item, "width", "60px")?;
    approx(doc.bounding_rect(item)?, [62., 48., 60., 30.]);
    doc.set_style(line, "justify-content", "end")?;
    approx(doc.bounding_rect(item)?, [122., 48., 60., 30.]);
    Ok(())
}

#[test]
fn reviewed_fixed_auto_axes_keep_the_static_anchor_across_wrappers() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html><style>
        #offset{height:30px}
        #anchor{transform:translate(3px,4px);overflow:auto;margin-left:20px;width:200px;height:140px}
        #wrapper{position:relative;margin-left:15px;padding:21px 0 0 13px;width:230px;height:300px}
        #prefix{height:17px}#child{position:fixed;width:25%;height:12px}
        #tail{height:1200px}
        </style><div id=offset></div><div id=anchor><div id=wrapper><div id=prefix></div><div id=child></div></div></div><div id=tail></div>"#,
    )?;
    let [anchor, child, wrapper] = ["anchor", "child", "wrapper"].map(|n| find(&doc, n));
    assert_eq!(doc.layout_parent(child)?, Some(anchor));
    for (right, bottom, x, y) in [
        ("auto", "auto", 48., 68.),
        ("7px", "auto", 163., 68.),
        ("auto", "9px", 48., 149.),
        ("7px", "9px", 163., 149.),
        ("auto", "auto", 48., 68.),
    ] {
        doc.set_style(child, "right", right)?;
        doc.set_style(child, "bottom", bottom)?;
        approx(doc.frame(child)?, [x, y, 50., 12.]);
        approx(doc.bounding_rect(child)?, [x + 3., y + 4., 50., 12.]);
    }
    doc.set_style(wrapper, "padding-left", "17px")?;
    doc.set_style(child, "top", "14px")?;
    approx(doc.frame(child)?, [52., 44., 50., 12.]);
    doc.set_style(child, "top", "auto")?;
    doc.set_style(child, "left", "18px")?;
    doc.set_scroll(anchor, 0., 10.)?;
    doc.set_scroll(doc.body()?, 0., 14.)?;
    approx(doc.frame(child)?, [38., 68., 50., 12.]);
    approx(doc.bounding_rect(child)?, [41., 48., 50., 12.]);
    assert_eq!(doc.hit_test(43., 50.)?, Some(child));
    Ok(())
}

#[test]
fn a_transform_claims_fixed_descendants_across_positioned_wrappers() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html><style>
      #offset{height:50px}
      #anchor{margin-left:20px;width:160px;height:120px;overflow:auto;transform:translate(7px,11px)}
      #wrapper{width:310px;height:260px;position:relative}
      #fixed{position:fixed;left:10px;top:20px;width:50%;height:19px}
      #tail{height:1500px}
      </style><div id=offset></div><div id=anchor><div id=wrapper><div id=fixed></div></div></div><div id=tail></div>"#,
    )?;
    let [anchor, fixed] = ["anchor", "fixed"].map(|n| find(&doc, n));
    let root = doc.body()?;
    approx(doc.frame(fixed)?, [30., 70., 80., 19.]);
    assert!(!doc.is_viewport_fixed(fixed)?);
    assert_eq!(doc.layout_parent(fixed)?, Some(anchor));
    approx(doc.bounding_rect(fixed)?, [37., 81., 80., 19.]);
    doc.set_scroll(root, 0., 30.)?;
    doc.set_scroll(anchor, 0., 15.)?;
    approx(doc.bounding_rect(fixed)?, [37., 36., 80., 19.]);
    assert_eq!(doc.hit_test(45., 39.)?, Some(fixed));
    let batch = doc.flush()?.unwrap();
    assert!(
        batch
            .ops
            .iter()
            .any(|op| matches!(op,MountOp::Insert{parent,id,..} if *parent==anchor && *id==fixed))
    );
    doc.set_style(anchor, "transform", "none")?;
    assert!(doc.is_viewport_fixed(fixed)?);
    approx(doc.bounding_rect(fixed)?, [10., 20., 180., 19.]);
    assert_eq!(doc.hit_test(15., 25.)?, Some(fixed));
    doc.set_style(anchor, "transform", "translate(0px)")?;
    assert!(!doc.is_viewport_fixed(fixed)?);
    approx(doc.bounding_rect(fixed)?, [30., 25., 80., 19.]);
    Ok(())
}

fn digit_measurement(packet: &[u8], android: bool) -> PortResult<Vec<u8>> {
    assert_eq!(&packet[..4], b"DPT2");
    let mut read = 27;
    for _ in 0..2 {
        read += 4 + u32::from_le_bytes(packet[read..read + 4].try_into().unwrap()) as usize;
    }
    assert_eq!(&packet[read + 4..], b"0\x01\0\0\0\x01\0\0\0");
    let mut bytes = b"DPL2".to_vec();
    bytes.extend(&packet[4..12]);
    let (width, height, baseline) = if android {
        (7.49f32, 41. / 2.625, 32. / 2.625)
    } else {
        (6.993164, 14., 11.)
    };
    let f = f32::to_bits;
    for n in [
        1u32,
        0,
        0,
        f(width),
        f(height),
        f(baseline),
        0,
        0,
        1,
        0,
        f(width),
        0,
        0,
        0,
    ] {
        bytes.extend(n.to_le_bytes());
    }
    if android {
        bytes.extend(b"DPC1");
        bytes.extend((1161f32 / 2048.).to_le_bytes());
        bytes.extend((6013f32 / 2048.).to_le_bytes());
    }
    Ok(bytes)
}

#[test]
fn dpc1_field_geometry_tracks_font_revision_scale_and_shares_one_digit_measurement()
-> PortResult<()> {
    let backend = crate::text::NativeTextBackend::with_typography(|p| digit_measurement(p, true));
    let mut doc = parse(
        "<!doctype html><style>input{font:13.333333px Arial; padding:1px 2px;border:2px solid}#b{box-sizing:border-box}#c{width:65px;height:20px;box-sizing:border-box}</style><input id=a><input type=search id=b><input id=c>",
    )?;
    doc.set_text_backend(Some(&backend))?;
    doc.resize(Viewport { scale: 2.625, ..VP })?;
    let [a, b, c] = ["a", "b", "c"].map(|id| find(&doc, id));
    for id in [a, b] {
        let r = doc.frame(id)?;
        assert!((r.width - 191.80952).abs() < 0.01, "{r:?}");
        assert!((r.height - 21.42857).abs() < 0.01, "{r:?}");
    }
    let r = doc.frame(c)?;
    assert_eq!([r.width, r.height], [65., 20.]);
    let calls = doc.text_stats();
    let stats = doc.layout_stats();
    assert_eq!(calls.backend_calls, 1);
    for _ in 0..10 {
        doc.frame(a)?;
        doc.frame(b)?;
    }
    assert_eq!(doc.layout_stats(), stats);
    assert_eq!(doc.text_stats(), calls);
    doc.set_attribute(a, "size", Some("10"))?;
    assert!((doc.frame(a)?.width - 115.61905).abs() < 0.01);
    assert_eq!(doc.text_stats().backend_calls, 1);
    doc.set_font_revision(8)?;
    doc.frame(a)?;
    assert_eq!(doc.text_stats().backend_calls, 2);
    doc.resize(Viewport { scale: 3., ..VP })?;
    let width = doc.frame(a)?.width;
    assert!(
        (width - ((117. + 23. * 9.) / 3. + 8.)).abs() < 0.01,
        "{width}"
    );
    Ok(())
}

#[test]
fn dpc1_absence_uses_native_digit_and_preserves_author_overrides() -> PortResult<()> {
    let backend = crate::text::NativeTextBackend::with_typography(|p| digit_measurement(p, false));
    let mut doc = parse(
        "<!doctype html><input id=a style='font:11px system-ui;border:1px solid;padding:2px 5px'>",
    )?;
    doc.set_text_backend(Some(&backend))?;
    let a = find(&doc, "a");
    let frame = doc.frame(a)?;
    assert!((frame.width - 153.875).abs() < 0.02, "{frame:?}");
    assert_eq!(frame.height, 20.);
    doc.set_style(a, "width", "80px")?;
    doc.set_style(a, "line-height", "19px")?;
    let frame = doc.frame(a)?;
    assert_eq!([frame.width, frame.height], [92., 25.]);
    Ok(())
}

#[test]
fn control_line_height_keeps_webkit_layout_units_and_single_line_font_minimum() -> PortResult<()> {
    use crate::text::{LineProfile, NativeTextBackend};
    for (profile, search, narrow, area, fractional) in [
        (LineProfile::WebKit, 56.59375, 40., 28.6875, 51.625),
        (LineProfile::Fractional, 56.6, 27.8, 28.7, 51.650017),
    ] {
        let backend = NativeTextBackend::with_profile(|p| digit_measurement(p, false), profile);
        let mut doc = parse(
            "<!doctype html><input id=term type=search><textarea id=note rows=2></textarea>",
        )?;
        doc.set_text_backend(Some(&backend))?;
        let input = find(&doc, "term");
        let note = find(&doc, "note");
        for id in [input, note] {
            doc.set_style(id, "display", "block")?;
            doc.set_style(id, "box-sizing", "border-box")?;
            doc.set_style(id, "border", "1px solid black")?;
            doc.set_style(id, "padding", "12px 10px")?;
            doc.set_style(id, "font-size", "18px")?;
        }
        let height = |doc: &mut Document, id, value, expected: f32| -> PortResult<()> {
            doc.set_style(id, "line-height", value)?;
            let actual = doc.frame(id)?.height;
            assert!(
                (actual - expected).abs() < 0.001,
                "{id} at {value}: {actual} expected {expected}"
            );
            Ok(())
        };
        for display in ["grid", "block"] {
            doc.set_style(doc.body()?, "display", display)?;
            doc.set_style(input, "font-size", "18px")?;
            height(&mut doc, input, "1.7", search)?;
            height(&mut doc, input, "0.1", narrow)?;
            height(&mut doc, input, "normal", 40.)?;
            height(&mut doc, note, "1.35px", area)?;
            doc.set_style(input, "font-size", "18.32144px")?;
            height(&mut doc, input, "1.4", fractional)?;
        }
    }
    Ok(())
}

fn mixed_metrics(packet: &[u8]) -> PortResult<Vec<u8>> {
    assert_eq!(&packet[..4], b"DPT2");
    let size = f32::from_le_bytes(packet[12..16].try_into().unwrap());
    let mut offset = 27;
    for _ in 0..3 {
        offset += 4 + u32::from_le_bytes(packet[offset..offset + 4].try_into().unwrap()) as usize;
    }
    let count = u32::from_le_bytes(packet[offset..offset + 4].try_into().unwrap());
    let (ascent, descent, step) = if size < 16. {
        (32f32 / 2.625, 9. / 2.625, 7f32)
    } else {
        (50f32 / 2.625, 15. / 2.625, 10f32)
    };
    let mut bytes = b"DPL2".to_vec();
    bytes.extend(&packet[4..12]);
    let f = f32::to_bits;
    for n in [
        1,
        0,
        0,
        f(count as f32 * step),
        f(ascent + descent),
        f(ascent),
        0,
        0,
        count,
    ] {
        bytes.extend(n.to_le_bytes());
    }
    for i in 0..count {
        for n in [f(i as f32 * step), f((i + 1) as f32 * step), 0, 0] {
            bytes.extend(n.to_le_bytes());
        }
    }
    bytes.extend(0u32.to_le_bytes());
    Ok(bytes)
}

#[test]
fn nested_inline_struts_follow_reflow_without_changing_the_authored_line_height() -> PortResult<()>
{
    use crate::text::{LineProfile, NativeTextBackend};
    for (profile, outer) in [(LineProfile::WebKit, 34.), (LineProfile::Fractional, 34.75)] {
        let backend = NativeTextBackend::with_profile(|request| Ok(four_glyphs(request)), profile);
        let mut doc = Document::new(ID, VP)?;
        doc.set_text_backend(Some(&backend))?;
        let body = doc.body()?;
        let block = doc.create_element("div")?;
        let label = doc.create_element("label")?;
        let inner = doc.create_element("span")?;
        let text = doc.create_text("abcd")?;
        doc.append_child(body, block)?;
        doc.append_child(block, label)?;
        doc.append_child(label, inner)?;
        doc.append_child(inner, text)?;
        doc.set_style(block, "width", "25px")?;
        doc.set_style(block, "line-height", "34.75px")?;
        doc.set_style(label, "line-height", "20px")?;
        doc.set_style(inner, "line-height", "normal")?;
        let check = |doc: &mut Document, height: f32, count: usize| -> PortResult<()> {
            let layout = doc.text_layout(text)?;
            assert_eq!(layout.lines.len(), count);
            for (i, line) in layout.lines.iter().enumerate() {
                let y = i as f32 * height;
                assert!(line.frame.x.abs() < 0.01);
                assert!((line.frame.y - y).abs() < 0.01);
                assert!((line.frame.width - 40. / count as f32).abs() < 0.01);
                assert!((line.frame.height - height).abs() < 0.01);
                assert!((line.baseline - y - height * 0.5 - 5.).abs() < 0.01);
            }
            assert_eq!(doc.computed_style(inner)?.get("line-height"), "normal");
            Ok(())
        };
        check(&mut doc, outer, 2)?;
        doc.set_style(label, "line-height", "41px")?;
        check(&mut doc, 41., 2)?;
        doc.set_style(label, "line-height", "20px")?;
        doc.set_style(label, "display", "inline-block")?;
        check(&mut doc, 20., 2)?;
        doc.set_style(inner, "display", "block")?;
        check(&mut doc, 18., 2)?;
        doc.set_style(inner, "display", "inline")?;
        doc.set_style(label, "display", "inline")?;
        doc.set_style(block, "width", "60px")?;
        check(&mut doc, outer, 1)?;
        doc.set_style(block, "width", "25px")?;
        check(&mut doc, outer, 2)?;
    }
    Ok(())
}

#[test]
fn wrapped_inline_label_keeps_outer_strut_on_each_text_line() -> PortResult<()> {
    let backend = crate::text::NativeTextBackend::with_typography(mixed_metrics);
    let mut doc = parse(
        r#"<!doctype html><style>
        form{width:190px;font:20px/1.7 sans-serif}
        label{font:18px/1.7 sans-serif}
        input{display:inline-block;box-sizing:border-box;width:170px;height:56px}
        button{display:inline-block;width:90px;height:50px;margin:4px}
        </style><form id=f><label id=l>Walk <input id=i type=search></label> <button id=b>Go</button></form>"#,
    )?;
    doc.set_text_backend(Some(&backend))?;
    doc.resize(Viewport {
        scale: 2.8125,
        ..VP
    })?;
    let [form, label, input, button] = ["f", "l", "i", "b"].map(|id| find(&doc, id));
    let position = |doc: &mut Document, line: f32| -> PortResult<()> {
        let field = doc.frame(input)?;
        let action = doc.frame(button)?;
        assert!((field.y - line).abs() < 0.01);
        assert!((field.height - 56.).abs() < 0.01);
        assert!((action.y - line - 60.).abs() < 0.01);
        Ok(())
    };
    position(&mut doc, 34.)?;
    doc.set_style(label, "display", "inline-block")?;
    position(&mut doc, 30.6)?;
    doc.set_style(label, "display", "block")?;
    position(&mut doc, 30.6)?;
    doc.set_style(label, "display", "inline")?;
    doc.set_style(form, "line-height", "2")?;
    position(&mut doc, 40.)?;
    doc.set_style(form, "line-height", "1")?;
    position(&mut doc, 30.6)?;
    doc.set_style(form, "line-height", "1.7")?;
    position(&mut doc, 34.)?;
    Ok(())
}

#[test]
fn non_replaced_inline_labels_ignore_vertical_margins_and_keep_parent_line_height() -> PortResult<()>
{
    let backend = crate::text::NativeTextBackend::with_typography(mixed_metrics);
    let mut doc = parse(
        "<!doctype html><style>form{width:190px;font:20px/1.7 sans-serif}label{font:18px/1.7 sans-serif;margin-bottom:calc(30px / 3);margin-left:2px}input{display:inline-block;box-sizing:border-box;width:100px;height:32px}button{display:inline-block;width:90px;height:50px;margin:4px}</style><form id=f><label id=l>Walk<input id=i></label> <button id=b>Go</button></form>",
    )?;
    doc.set_text_backend(Some(&backend))?;
    let [form, label, input, button] = ["f", "l", "i", "b"].map(|id| find(&doc, id));
    assert_eq!(doc.frame(label)?.x, 2.);
    assert_eq!(doc.frame(button)?.y, 38.);
    assert_eq!(doc.frame(form)?.height, 92.);
    doc.set_style(input, "height", "56px")?;
    assert_eq!(doc.frame(button)?.y, 60.);
    doc.set_style(label, "display", "inline-block")?;
    assert_eq!(doc.frame(button)?.y, 70.);
    doc.set_style(label, "display", "inline")?;
    assert_eq!(doc.frame(button)?.y, 60.);
    Ok(())
}

#[test]
fn dpl2_mixed_inline_runs_use_the_native_text_baseline_and_respect_middle() -> PortResult<()> {
    let backend = crate::text::NativeTextBackend::with_typography(mixed_metrics);
    let mut doc = parse(
        "<!doctype html><style>div {font:18px/25.7px sans-serif}button {font:13px Arial;display:inline-block;padding:8px;margin:4px;border:2px solid}input{font:13px Arial;display:inline-block;min-height:32px;box-sizing:border-box}</style><div id=row><button id=b>Press</button> <output id=o>2</output></div><div id=fields><span id=txt>Field</span><input id=q></div>",
    )?;
    doc.set_text_backend(Some(&backend))?;
    doc.resize(Viewport { scale: 2.625, ..VP })?;
    let [row, button, output, fields, txt, input] =
        ["row", "b", "o", "fields", "txt", "q"].map(|id| find(&doc, id));
    let b = doc.frame(button)?;
    let o = doc.frame(output)?;
    let baseline = b.y + 8. + 5. / 2.625 + 32. / 2.625;
    assert!(
        (o.y + 50. / 2.625 - baseline).abs() < 0.01,
        "button {b:?}, output {o:?}"
    );
    assert!((doc.frame(row)?.height - (b.height + 8.)).abs() < 0.01);
    let t = doc.frame(txt)?;
    let i = doc.frame(input)?;
    assert!(
        (i.y + i.height / 2. + 11.5 / 2.625 - t.y - 50. / 2.625).abs() < 0.01,
        "field {i:?}, text {t:?}"
    );
    assert_eq!(doc.frame(fields)?.height, 32.);
    let calls = doc.text_stats();
    doc.frame(row)?;
    doc.frame(fields)?;
    assert_eq!(doc.text_stats(), calls);
    doc.set_style(output, "vertical-align", "middle")?;
    let centered = doc.frame(output)?;
    assert!((centered.y + centered.height / 2. - b.y - b.height / 2.).abs() < 0.01);
    doc.set_style(output, "vertical-align", "baseline")?;
    assert_eq!(doc.frame(output)?, o);
    Ok(())
}
