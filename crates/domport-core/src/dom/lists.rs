//! Generate a native marker without adding a text node or changing ranges,
//! selector matching, accessible names or the underlying list item identity.
use super::*;
use crate::mount::Scene;
use std::collections::HashSet;

fn alphabetic(mut value: i64) -> String {
    let mut digits = Vec::new();
    while value > 0 {
        value -= 1;
        digits.push((b'a' + (value % 26) as u8) as char);
        value /= 26;
    }
    digits.into_iter().rev().collect()
}

fn roman(mut value: i64) -> String {
    let mut out = String::new();
    for (amount, numeral) in [
        (1000, "m"),
        (900, "cm"),
        (500, "d"),
        (400, "cd"),
        (100, "c"),
        (90, "xc"),
        (50, "l"),
        (40, "xl"),
        (10, "x"),
        (9, "ix"),
        (5, "v"),
        (4, "iv"),
        (1, "i"),
    ] {
        while value >= amount {
            out.push_str(numeral);
            value -= amount;
        }
    }
    out
}

fn label(kind: &str, value: i64) -> Option<String> {
    let mut text = match kind {
        "none" => return None,
        "disc" => return Some("• ".into()),
        "circle" => return Some("◦ ".into()),
        "square" => return Some("▪ ".into()),
        "lower-alpha" | "lower-latin" | "upper-alpha" | "upper-latin" if value > 0 => {
            alphabetic(value)
        }
        "lower-roman" | "upper-roman" if (1..=3999).contains(&value) => roman(value),
        "decimal-leading-zero" if (-9..=9).contains(&value) => {
            format!("{}0{}", if value < 0 { "-" } else { "" }, value.abs())
        }
        _ => value.to_string(),
    };
    if kind.starts_with("upper-") {
        text.make_ascii_uppercase();
    }
    text.push_str(". ");
    Some(text)
}

fn number(node: &NodeSnapshot, name: &str) -> Option<i64> {
    node.attributes
        .get(name)?
        .trim()
        .parse::<i32>()
        .ok()
        .map(i64::from)
}

impl Document {
    pub(super) fn project_list_markers(&mut self, scene: &mut Scene) -> PortResult<()> {
        let visible = scene.list_items(&self.tree);
        if visible.is_empty() {
            return Ok(());
        }
        let rendered: HashSet<_> = visible.iter().copied().collect();
        let mut processed = HashSet::new();
        for first in visible {
            let Some(parent) = self.tree.nodes[&first].parent else {
                continue;
            };
            if !processed.insert(parent) {
                continue;
            }
            let list = &self.tree.nodes[&parent];
            let ordered = matches!(&list.kind,NodeKind::Element(name) if name=="ol");
            let reverse = ordered && list.attributes.contains_key("reversed");
            let members: Vec<_> = list
                .children
                .iter()
                .copied()
                .filter(|&id| self.tree.style(id, "display") == "list-item")
                .collect();
            let mut next = if ordered { number(list, "start") } else { None }
                .unwrap_or(if reverse { members.len() as i64 } else { 1 });
            for node in members {
                if ordered && let Some(value) = number(&self.tree.nodes[&node], "value") {
                    next = value;
                }
                let value = next;
                next += if reverse { -1 } else { 1 };
                if !rendered.contains(&node) {
                    continue;
                }
                let css = self.tree.css(node).ok_or(PortError::NotFound)?;
                if css.get("visibility") != "visible" || css.font_size() <= 0. {
                    continue;
                }
                let Some(text) = label(css.get("list-style-type"), value) else {
                    continue;
                };
                let frame = self.layout.frame(&self.tree, node);
                let rtl = css.get("direction") == "rtl";
                let inside = css.get("list-style-position") == "inside";
                let size = css.font_size().min(16384.);
                let (width, height) = if self.text.available() {
                    let p = Paragraph {
                        text: text.clone(),
                        size,
                        family: css.native_families(),
                        locale: self.tree.language(node).into(),
                        width: (size * 32.).clamp(1., 65536.),
                        rtl,
                        font_revision: self.font_revision,
                    };
                    let layout = self.text.layout_styled(&p, css.font_style())?;
                    (layout.width(), layout.height())
                } else {
                    (size * 0.6 * text.chars().count() as f32, size * 1.2)
                };
                let width = (width + 1. / self.viewport.scale).max(1.);
                let x = match (rtl, inside) {
                    (false, false) => -width,
                    (false, true) => 0.,
                    (true, false) => frame.width,
                    (true, true) => frame.width - width,
                };
                scene.push_marker(
                    node,
                    Props {
                        frame: Some(Frame {
                            x,
                            y: 0.,
                            width,
                            height,
                        }),
                        text: Some(text),
                        ..Default::default()
                    },
                )?;
            }
        }
        Ok(())
    }
}

#[test]
fn list_marker_counter_systems_have_decimal_fallbacks() {
    for (style, n, expected) in [
        ("upper-alpha", 27, "AA. "),
        ("lower-alpha", 0, "0. "),
        ("lower-roman", 14, "xiv. "),
        ("upper-roman", 4000, "4000. "),
        ("square", 1, "▪ "),
        ("decimal-leading-zero", -2, "-02. "),
    ] {
        assert_eq!(label(style, n).as_deref(), Some(expected));
    }
}
