//! Build this native harness against the exact core under test. The measurement
//! closure invokes one real OS process for each cache miss and returns the
//! platform bytes to the production decoder and layout APIs.
use domport_core::{
    contract::{FontStyle, Paragraph, PortResult, TextPort},
    text::{Affinity, NativeTextBackend, ParagraphLayout, TextPosition},
};
use std::{env, fmt::Write, process::Command, rc::Rc};

fn run(program: &[String], input: &str, prefix: &str) -> String {
    let output = Command::new(&program[0])
        .args(&program[1..])
        .arg(input)
        .output()
        .unwrap();
    let log = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success(),
        "native shaping failed {log} {}",
        String::from_utf8_lossy(&output.stderr)
    );
    log.lines()
        .find_map(|line| line.strip_prefix(prefix))
        .unwrap_or_else(|| panic!("missing native record: {log}"))
        .to_owned()
}
fn call(program: &[String], request: &[u8]) -> PortResult<Vec<u8>> {
    let mut input = String::new();
    for byte in request {
        write!(input, "{byte:02x}").unwrap()
    }
    let raw = run(program, &input, "DPL1:");
    assert_eq!(raw.len() % 2, 0);
    Ok((0..raw.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&raw[i..i + 2], 16).unwrap())
        .collect())
}
fn check(name: &str, p: &Paragraph, layout: &ParagraphLayout) -> PortResult<()> {
    let len = p.text.encode_utf16().count() as u32;
    assert_eq!(layout.utf16_length, len);
    assert_eq!(layout.font_revision, p.font_revision);
    assert!(layout.height() > 0.);
    assert!(!layout.lines.is_empty());
    let mut end = 0;
    for (i, line) in layout.lines.iter().enumerate() {
        assert_eq!(line.utf16.start, end);
        end = line.utf16.end;
        assert_eq!(line.caret_x.len(), line.utf16.len() + 1);
        assert!(line.frame.y <= line.baseline && line.baseline <= line.frame.y + line.frame.height);
        for cluster in layout.clusters_on_line(i).unwrap() {
            assert!(line.utf16.contains(&cluster.utf16.start));
            assert_eq!(layout.cluster_at(cluster.utf16.start), Some(cluster));
            let lead = layout.caret_rect(TextPosition {
                utf16: cluster.utf16.start,
                affinity: Affinity::Downstream,
            })?;
            let tail = layout.caret_rect(TextPosition {
                utf16: cluster.utf16.end,
                affinity: Affinity::Upstream,
            })?;
            assert!((lead.x - cluster.leading).abs() < 0.02);
            assert!((tail.x - cluster.trailing).abs() < 0.02);
            assert_eq!(lead.y, line.frame.y);
            assert_eq!(tail.y, line.frame.y);
            if (cluster.leading - cluster.trailing).abs() < 0.02 {
                continue;
            }
            let boxes = layout.selection_rects(cluster.utf16.clone())?;
            assert_eq!(boxes.len(), 1);
            assert!((boxes[0].width - (cluster.leading - cluster.trailing).abs()).abs() < 0.02);
            for x in [cluster.leading, cluster.trailing] {
                let hit = layout.hit_test(x, line.frame.y + line.frame.height / 2.)?;
                let caret = layout.caret_rect(hit)?;
                assert!(
                    (x - caret.x).abs() < 0.02,
                    "{name} hit {hit:?} expected {x} got {}",
                    caret.x
                );
                assert!(
                    hit.utf16 == len
                        || layout.cluster_at(hit.utf16).unwrap().utf16.start == hit.utf16
                )
            }
        }
    }
    assert_eq!(end, len);
    println!(
        "{name}: {} lines {:?} utf16={len} glyphs={} faces={:?} advance={:.3} height={:.3} revision={}",
        layout.lines.len(),
        layout
            .lines
            .iter()
            .map(|l| l.utf16.clone())
            .collect::<Vec<_>>(),
        layout.glyphs.len(),
        layout.fonts,
        layout.width(),
        layout.height(),
        layout.font_revision
    );
    Ok(())
}
fn main() -> PortResult<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let reference = args.clone();
    let backend = NativeTextBackend::new(move |bytes| call(&args, bytes));
    let mut port = backend.port();
    let mut p = Paragraph {
        text: "한글 English 가나다 ABC 👨‍👩‍👧‍👦 다음 문장입니다. 한글 and Latin".into(),
        family: "monospace".into(),
        size: 18.,
        width: 104.5,
        locale: "ko-KR".into(),
        rtl: false,
        font_revision: (1 << 40) + 1,
    };
    let narrow = port.layout(&p)?;
    check("hangul-jamo-mixed-narrow", &p, &narrow)?;
    assert_eq!(narrow.cluster_at(1).unwrap().utf16, 0..3);
    assert!(narrow.glyphs_at(1).is_some_and(|g| !g.is_empty()));
    assert!(narrow.fonts.len() >= 2, "no native fallback fonts");
    assert!(
        narrow
            .clusters
            .iter()
            .any(|c| c.utf16.len() == 11 && !c.glyphs.is_empty())
    );
    assert_eq!(port.measure(&p)?, narrow.lines);
    assert!(Rc::ptr_eq(&narrow, &port.layout(&p)?));
    assert_eq!(port.stats().backend_calls, 1);
    p.width = 410.25;
    let wide = port.layout(&p)?;
    check("hangul-jamo-mixed-wide", &p, &wide)?;
    assert!(wide.lines.len() < narrow.lines.len() && wide.height() < narrow.height());
    p.width = 600.;
    p.text = "iiiWWWWiiii MMM".into();
    let fixed = port.layout(&p)?;
    check("monospace", &p, &fixed)?;
    p.family = "missing family, serif".into();
    p.font_revision += 1;
    let serif = port.layout(&p)?;
    check("font-swap", &p, &serif)?;
    assert_ne!(fixed.fonts, serif.fonts);
    assert!((fixed.width() - serif.width()).abs() > 0.5);
    p.font_revision += 1;
    let reloaded = port.layout(&p)?;
    assert_eq!(serif.lines, reloaded.lines);
    assert_eq!(port.stats().backend_calls, 5);
    p.family = "sans-serif".into();
    p.text = "abc אבג xyz".into();
    p.locale = "he-IL".into();
    let mixed = port.layout(&p)?;
    check("bidi", &p, &mixed)?;
    assert!(
        mixed
            .clusters
            .iter()
            .any(|c| c.rtl && c.leading > c.trailing)
    );
    assert!(
        mixed
            .clusters
            .iter()
            .any(|c| !c.rtl && c.leading < c.trailing)
    );
    assert!(mixed.selection_rects(1..5)?.len() >= 2);
    p.rtl = true;
    p.text = "שלום مرحبا English 가나다".into();
    let rtl = port.layout(&p)?;
    check("right-to-left", &p, &rtl)?;
    assert!(rtl.lines[0].frame.x > 0.);
    p.rtl = false;
    p.text = "한\r\n\nA😀\n".into();
    let breaks = port.layout(&p)?;
    check("hard-breaks", &p, &breaks)?;
    assert_eq!(breaks.lines.len(), 4);
    assert_eq!(breaks.lines.last().unwrap().utf16.len(), 0);
    p.text = String::new();
    let empty = port.layout(&p)?;
    check("empty", &p, &empty)?;
    assert_eq!(empty.lines.len(), 1);
    p.text = "Ab한글0123".into();
    p.width = 480.;
    p.locale = "ko-KR".into();
    for family in ["sans-serif", "serif"] {
        p.family = family.into();
        p.font_revision += 1;
        let measured = port.layout(&p)?;
        let result = run(&reference, &format!("reference-{family}"), "REF1:");
        let fields: Vec<_> = result.split_whitespace().collect();
        assert_eq!(fields.len(), 4);
        let selection = measured.selection_rects(1..5)?;
        assert_eq!(selection.len(), 1);
        let rect = selection[0];
        let left: f32 = fields[0].parse().unwrap();
        let right: f32 = fields[1].parse().unwrap();
        let x = fields[2].parse().unwrap();
        let hit: u32 = fields[3].parse().unwrap();
        assert!(
            (rect.x - left).abs() < 0.25,
            "{family} left {left} vs {rect:?}"
        );
        assert!(
            (rect.x + rect.width - right).abs() < 0.25,
            "{family} right {right} vs {rect:?}"
        );
        assert_eq!(measured.hit_test(x, rect.y + rect.height / 2.)?.utf16, hit);
        assert_eq!(hit, 2);
        println!("native reference {family} selection={left}..{right} x={x} hit={hit}");
    }
    if reference.iter().any(|a| a.ends_with("instrument.sh")) {
        p.family = "sans-serif".into();
        p.text = "a\tb\t한글".into();
        let measured = port.layout(&p)?;
        let offsets = run(&reference, "reference-tabs", "TABS:");
        let expected: Vec<f32> = offsets
            .split_whitespace()
            .map(|v| v.parse().unwrap())
            .collect();
        assert_eq!(expected.len(), 7);
        for (index, x) in expected.iter().enumerate() {
            let caret = measured.caret_rect(TextPosition {
                utf16: index as u32,
                affinity: Affinity::Downstream,
            })?;
            assert!(
                (caret.x - x).abs() < 0.25,
                "tab caret {index}: {} vs {x}",
                caret.x
            );
            assert_eq!(measured.hit_test(*x, 1.)?.utf16, index as u32);
        }
        let rects = measured.selection_rects(1..5)?;
        assert_eq!(rects.len(), 1);
        assert!((rects[0].width - (expected[5] - expected[1])).abs() < 0.25);
        println!("Android tab boundaries {offsets}");
    }
    p.width = 1.;
    p.text = "한👨‍👩‍👧‍👦a".into();
    let overflow = port.layout(&p)?;
    check("oversized graphemes", &p, &overflow)?;
    assert_eq!(overflow.lines.len(), 3);
    let android = reference.iter().any(|a| a.ends_with("instrument.sh"));
    let styled = NativeTextBackend::with_typography(move |bytes| {
        let reply = call(&reference, bytes)?;
        if android && bytes.ends_with(b"0\x01\0\0\0\x01\0\0\0") {
            assert_eq!(&reply[reply.len() - 12..reply.len() - 8], b"DPC1");
        }
        Ok(reply)
    });
    let mut styled_port = styled.port();
    p.width = 640.;
    p.family = "sans-serif".into();
    p.text = "Variable AV WMWi 012345".into();
    let regular = styled_port.layout_styled(&p, FontStyle::default())?;
    check("dpt2-regular", &p, &regular)?;
    let heavy = styled_port.layout_styled(
        &p,
        FontStyle {
            weight: 750,
            italic: false,
        },
    )?;
    check("dpt2-heavy", &p, &heavy)?;
    let italic = styled_port.layout_styled(
        &p,
        FontStyle {
            weight: 650,
            italic: true,
        },
    )?;
    check("dpt2-italic", &p, &italic)?;
    assert!(
        (regular.width() - heavy.width()).abs() > 0.05 || regular.fonts != heavy.fonts,
        "weight did not change the native run"
    );
    assert_eq!(styled_port.stats().backend_calls, 3);
    assert!(Rc::ptr_eq(&regular, &styled_port.layout(&p)?));
    p.text = "Ridge 한👨‍👩‍👧‍👦אב\nMixed runs".into();
    let mixed = styled_port.layout(&p)?;
    check("dpt2-mixed-lines", &p, &mixed)?;
    for (index, line) in mixed.lines.iter().enumerate() {
        if let Some(bounds) = mixed.font_bounds(index) {
            assert!(bounds.height > 0. && bounds.y >= line.frame.y);
            assert!(bounds.y <= line.baseline && line.baseline <= bounds.y + bounds.height);
            assert!(bounds.y + bounds.height <= line.frame.y + line.frame.height + 0.001);
        }
    }
    if android {
        p.family = "Arial".into();
        p.size = 13.333333;
        p.text = "0".into();
        let digit = styled_port.layout(&p)?;
        assert!(digit.font_bounds(0).is_some());
        for (size, weight) in [(13.333333, 400), (20., 500)] {
            p.size = size;
            p.text = "Take one step".into();
            p.width = 1_000_000.;
            let face = FontStyle {
                weight,
                italic: false,
            };
            let natural = styled_port.layout_styled(&p, face)?;
            p.width = natural.width();
            assert_eq!(styled_port.layout_styled(&p, face)?.lines.len(), 1);
            p.width *= 0.6;
            assert!(styled_port.layout_styled(&p, face)?.lines.len() > 1);
        }
        println!("Android intrinsic width, constrained wrap and selected digit face verified");
    }
    println!(
        "PASS real backend UTF-16 clusters, selections, carets, hits, family, font revision and width changes {:?}",
        port.stats()
    );
    Ok(())
}
