//! Parse same-origin XML and XHTML into a bounded sequence of document edits.
//! No entity resolver, external subset, DTD or script evaluation is enabled.
use roxmltree::{Document, NodeType, ParsingOptions};
use serde_json::{Value, json};

const MAX_SOURCE: usize = 1 << 20;
const MAX_RECORDS: usize = 16_384;
const MAX_DEPTH: usize = 128;
const MAX_EXPANDED: usize = 4 << 20;

fn parse(source: &str) -> Option<Vec<Value>> {
    if source.len() > MAX_SOURCE {
        return None;
    }
    let mut result = Vec::new();
    // An unadorned document type declaration is common in XHTML. Retain its
    // name as a DocumentType, never pass declarations to the XML resolver.
    let mut input = source.trim_start_matches('\u{feff}').trim_start();
    if input.starts_with("<?xml ") {
        input = input.split_once("?>")?.1.trim_start();
    }
    if let Some(decl) = input.strip_prefix("<!DOCTYPE") {
        if !decl.starts_with(char::is_whitespace) {
            return None;
        }
        let (name, rest) = decl.split_once('>')?;
        let name = name.trim();
        if name.is_empty()
            || name
                .chars()
                .any(|ch| !ch.is_alphanumeric() && !matches!(ch, '_' | ':' | '-' | '.'))
        {
            return None;
        }
        result.push(json!([10, 0, name]));
        input = rest;
    }
    let tree = Document::parse_with_options(
        input,
        ParsingOptions {
            allow_dtd: false,
            nodes_limit: MAX_RECORDS as u32,
            entity_resolver: None,
        },
    )
    .ok()?;
    let mut budget = MAX_EXPANDED;
    for node in tree.descendants().skip(1) {
        let depth = node.ancestors().take(MAX_DEPTH + 2).count() - 2;
        if depth >= MAX_DEPTH || result.len() >= MAX_RECORDS {
            return None;
        }
        match node.node_type() {
            NodeType::Root => return None,
            NodeType::Element => {
                let tag = node.tag_name();
                let name = input
                    .get(node.range())?
                    .strip_prefix('<')?
                    .split([' ', '\t', '\r', '\n', '/', '>'])
                    .next()?;
                let namespace = tag.namespace().unwrap_or_default();
                budget = budget.checked_sub(name.len() + namespace.len())?;
                result.push(json!([1, depth, namespace, name]));
                for attr in node.attributes() {
                    if result.len() >= MAX_RECORDS {
                        return None;
                    }
                    let name = input.get(attr.range_qname())?;
                    let namespace = attr.namespace().unwrap_or_default();
                    budget =
                        budget.checked_sub(name.len() + namespace.len() + attr.value().len())?;
                    result.push(json!([2, depth, namespace, name, attr.value()]));
                }
            }
            NodeType::Text | NodeType::Comment => {
                let text = node.text().unwrap_or_default();
                let kind = if node.is_text() { 3 } else { 8 };
                budget = budget.checked_sub(text.len())?;
                result.push(json!([kind, depth, text]));
            }
            NodeType::PI => {
                let pi = node.pi()?;
                budget =
                    budget.checked_sub(pi.target.len() + pi.value.unwrap_or_default().len())?;
                result.push(json!([7, depth, pi.target, pi.value.unwrap_or_default()]));
            }
        }
    }
    Some(result)
}

pub(super) fn decode(source: String) -> Option<String> {
    serde_json::to_string(&parse(&source)?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_xml_case_namespace_text_and_processing_instructions() {
        let edits = parse(r#"<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><p xmlns:x="urn:test" x:key="K">A &amp; B</p><?test data?></html>"#).unwrap();
        assert_eq!(edits[0], json!([10, 0, "html"]));
        assert_eq!(
            edits[1],
            json!([1, 0, "http://www.w3.org/1999/xhtml", "html"])
        );
        assert_eq!(edits[3], json!([2, 1, "urn:test", "x:key", "K"]));
        assert_eq!(edits[4], json!([3, 2, "A & B"]));
        assert_eq!(edits[5], json!([7, 1, "test", "data"]));
    }

    #[test]
    fn refuses_external_and_internal_dtd_depth_and_size() {
        for invalid in [
            "<x></y>",
            "<!DOCTYPE x SYSTEM 'x'><x/>",
            "<!DOCTYPE x [<!ENTITY t 'x'>]><x>&t;</x>",
        ] {
            assert!(parse(invalid).is_none());
        }
        for invalid in [
            format!("<a>{}</a>", "x".repeat(MAX_SOURCE)),
            format!("<a>{}</a>", "<x/>".repeat(MAX_RECORDS)),
            format!(
                "{}{}",
                "<a>".repeat(MAX_DEPTH + 1),
                "</a>".repeat(MAX_DEPTH + 1)
            ),
            format!(
                "<a xmlns='{}'>{}</a>",
                "x".repeat(65536),
                "<x/>".repeat(100)
            ),
        ] {
            assert!(parse(&invalid).is_none());
        }
    }
}
