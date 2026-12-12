use super::*;
use crate::{contract::*, dom::Document, html::HtmlParser};
use std::{cell::RefCell, collections::BTreeMap, rc::Rc};

const ID: DocumentId = DocumentId {
    surface: 83,
    generation: 7,
};
const VP: Viewport = Viewport {
    width: 375.,
    height: 780.,
    scale: 3.,
};
const FIXTURE: &str = include_str!("fixture.html");

fn parse(text: &str) -> PortResult<Document> {
    let doc = Rc::new(RefCell::new(Document::empty(ID, VP)?));
    let mut parser = HtmlParser::new(doc.clone(), Some("UTF-8"))?;
    assert_eq!(
        parser.feed(ID, text.as_bytes(), true)?,
        ParserState::Complete
    );
    drop(parser);
    Ok(Rc::try_unwrap(doc).ok().unwrap().into_inner())
}
fn find(doc: &Document, id: &str) -> NodeId {
    doc.get_element_by_id(id).unwrap().unwrap()
}
fn computed(doc: &mut Document, id: NodeId, property: &str) -> String {
    doc.computed(id, property, doc.viewport()).unwrap()
}
fn snapshot(doc: &Document, engine: &StyleEngine) -> BTreeMap<NodeId, ComputedStyle> {
    doc.subtree(doc.document_node())
        .unwrap()
        .filter_map(|n| engine.cached(n.id).cloned().map(|s| (n.id, s)))
        .collect()
}
fn compare(doc: &mut Document) -> PortResult<()> {
    // The reference has no previous entries, match cache or invalidation
    // indices, and reparses every live author sheet from the original DOM.
    let mut fresh = StyleEngine::default();
    fresh.update(doc, doc.viewport())?;
    let expected = snapshot(doc, &fresh);
    for (&id, style) in &expected {
        assert_eq!(doc.computed_style(id)?, style, "node {id}");
    }
    Ok(())
}

#[test]
fn class_siblings_has_and_inherited_variables_match_fresh_walks() -> PortResult<()> {
    let mut doc = parse(FIXTURE)?;
    let root = doc.document_element()?.unwrap();
    let [cards, a, b, c, side] = ["cards", "a", "b", "c", "sidebar"].map(|id| find(&doc, id));
    let labels = doc.query_selector_all(cards, ":scope > .card .label")?;
    assert_eq!(labels.len(), 3);
    compare(&mut doc)?;
    assert_eq!(computed(&mut doc, a, "width"), "96px");
    assert_eq!(computed(&mut doc, b, "margin-top"), "3px");
    assert_eq!(computed(&mut doc, labels[0], "color"), "rgb(34, 51, 68)");
    assert_eq!(computed(&mut doc, c, "padding-right"), "18px");
    assert_eq!(computed(&mut doc, side, "padding"), "8px");
    let baseline = doc.style_stats();
    doc.set_attribute(b, "class", Some("card selected"))?;
    compare(&mut doc)?;
    assert_eq!(computed(&mut doc, b, "width"), "120px");
    assert_eq!(computed(&mut doc, a, "margin-bottom"), "6px");
    assert_eq!(computed(&mut doc, c, "height"), "54px");
    assert_eq!(computed(&mut doc, labels[2], "font-weight"), "700");
    let after_class = doc.style_stats();
    assert_eq!(after_class.full_passes, baseline.full_passes);
    assert!(after_class.elements_matched - baseline.elements_matched < baseline.elements_matched);
    doc.set_style(root, "--wp--preset--spacing--40", "13px")?;
    compare(&mut doc)?;
    assert_eq!(
        doc.style_stats().elements_matched,
        after_class.elements_matched
    );
    assert_eq!(computed(&mut doc, a, "width"), "156px");
    assert_eq!(computed(&mut doc, side, "padding-top"), "13px");
    doc.insert_before(cards, c, Some(a))?;
    compare(&mut doc)?;
    assert_eq!(computed(&mut doc, c, "height"), "40px");
    assert_eq!(computed(&mut doc, c, "padding-left"), "3px");
    assert_eq!(computed(&mut doc, b, "padding-right"), "18px");
    let flag = doc.create_element("i")?;
    doc.set_attribute(flag, "class", Some("flag"))?;
    doc.append_child(b, flag)?;
    compare(&mut doc)?;
    assert_eq!(computed(&mut doc, labels[0], "color"), "rgb(255, 0, 0)");
    doc.append_child(cards, flag)?;
    compare(&mut doc)?;
    assert_eq!(computed(&mut doc, labels[0], "color"), "rgb(34, 51, 68)");
    assert_eq!(computed(&mut doc, side, "width"), "64px");
    doc.remove_child(cards, flag)?;
    compare(&mut doc)?;
    assert_eq!(computed(&mut doc, side, "width"), "auto");
    assert!(doc.styles()?.cached(flag).is_none());
    assert_eq!(doc.style_stats().full_passes, baseline.full_passes);
    Ok(())
}

#[test]
fn empty_text_reparent_root_units_and_missing_journal_are_consistent() -> PortResult<()> {
    let mut doc = parse(FIXTURE)?;
    let cards = find(&doc, "cards");
    let side = find(&doc, "sidebar");
    let c = find(&doc, "c");
    let label = doc.query_selector(c, ".label")?.unwrap();
    let text = doc.first_child(label)?.unwrap();
    compare(&mut doc)?;
    doc.set_text(text, "")?;
    compare(&mut doc)?;
    assert_eq!(computed(&mut doc, label, "text-align"), "right");
    doc.set_text(text, "한글")?;
    compare(&mut doc)?;
    assert_eq!(computed(&mut doc, label, "text-align"), "center");
    let root = doc.document_element()?.unwrap();
    doc.set_style(cards, "font-size", "11px")?;
    doc.set_style(root, "font-size", "22px")?;
    compare(&mut doc)?;
    assert_eq!(computed(&mut doc, c, "padding-right"), "22px");
    doc.set_style(side, "color", "green")?;
    doc.append_child(side, c)?;
    compare(&mut doc)?;
    assert_eq!(computed(&mut doc, label, "color"), "rgb(0, 128, 0)");
    let old = doc.style_stats();
    doc.set_attribute(c, "class", Some("card selected"))?;
    let observed = doc.take_mutations();
    assert!(!observed.is_empty());
    compare(&mut doc)?;
    assert_eq!(doc.style_stats().full_passes, old.full_passes + 1);
    assert_eq!(computed(&mut doc, c, "width"), "120px");
    Ok(())
}

#[test]
fn unchanged_tree_and_unobserved_attributes_do_no_style_or_layout_work() -> PortResult<()> {
    let mut doc = parse(FIXTURE)?;
    let a = find(&doc, "a");
    assert_eq!(doc.offset_width(a)?, 99);
    let styles = doc.style_stats();
    let layout = doc.layout_stats();
    for _ in 0..1000 {
        assert_eq!(computed(&mut doc, a, "width"), "96px");
        assert_eq!(doc.offset_width(a)?, 99)
    }
    assert_eq!(doc.style_stats(), styles);
    assert_eq!(doc.layout_stats(), layout);
    doc.set_attribute(a, "data-unobserved", Some("changed"))?;
    assert_eq!(computed(&mut doc, a, "width"), "96px");
    assert_eq!(doc.style_stats(), styles);
    Ok(())
}

#[test]
fn mixed_mutation_batches_match_independent_reparsing() -> PortResult<()> {
    let mut doc = parse(FIXTURE)?;
    let cards = find(&doc, "cards");
    let side = find(&doc, "sidebar");
    let root = doc.document_element()?.unwrap();
    let nodes = ["a", "b", "c"].map(|id| find(&doc, id));
    let mut state = 0x12345678_u32;
    for step in 0..90 {
        for _ in 0..=step % 4 {
            state = state.wrapping_mul(1664525).wrapping_add(1013904223);
            let node = nodes[(state % 3) as usize];
            match (state >> 16) % 8 {
                0 => doc.set_attribute(node, "class", Some("card selected"))?,
                1 => doc.set_attribute(node, "class", Some("card"))?,
                2 => doc.set_style(
                    root,
                    "--wp--preset--spacing--40",
                    &format!("{}px", state % 20),
                )?,
                3 => doc.append_child(cards, node)?,
                4 => doc.append_child(side, node)?,
                5 => {
                    if let Some(parent) = doc.parent(node)? {
                        doc.remove_child(parent, node)?
                    }
                }
                6 => doc.set_attribute(node, "class", Some("flag card"))?,
                _ => doc.insert_before(cards, node, doc.first_child(cards)?)?,
            }
        }
        compare(&mut doc)?;
    }
    assert_eq!(doc.style_stats().full_passes, 1);
    Ok(())
}
