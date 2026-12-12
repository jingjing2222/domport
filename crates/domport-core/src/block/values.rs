use crate::contract::{Frame, NodeId};
use crate::dom::Tree;
use cssparser::color::{clamp_unit_f32, parse_hash_color, parse_named_color};

#[derive(Clone, Copy, Default)]
pub(super) struct Edges {
    pub top: f32,
    pub right: f32,
    pub bottom: f32,
    pub left: f32,
}

impl Edges {
    fn horizontal(self) -> f32 {
        self.left + self.right
    }
    fn vertical(self) -> f32 {
        self.top + self.bottom
    }

    fn resolve(tree: &Tree, node: NodeId, property: &str, available: f32) -> Self {
        let mut values = [0.; 4];
        let mut count = 0;
        for word in tree.style(node, property).split_ascii_whitespace().take(4) {
            values[count] = length(word, available).unwrap_or(0.);
            count += 1;
        }
        let [top, right, bottom, left] = match count {
            1 => [values[0]; 4],
            2 => [values[0], values[1], values[0], values[1]],
            3 => [values[0], values[1], values[2], values[1]],
            _ => values,
        };
        let side = |name: &str, fallback| {
            let n = length(tree.style(node, name), available).unwrap_or(fallback);
            if property == "margin" { n } else { n.max(0.) }
        };
        let names = match property {
            "margin" => ["margin-top", "margin-right", "margin-bottom", "margin-left"],
            "padding" => [
                "padding-top",
                "padding-right",
                "padding-bottom",
                "padding-left",
            ],
            _ => [
                "border-top-width",
                "border-right-width",
                "border-bottom-width",
                "border-left-width",
            ],
        };
        Self {
            top: side(names[0], top),
            right: side(names[1], right),
            bottom: side(names[2], bottom),
            left: side(names[3], left),
        }
    }
}

pub(super) struct BoxStyle {
    pub margin: Edges,
    pub inset: Edges,
    pub content_width: f32,
    height: Option<f32>,
}

impl BoxStyle {
    pub fn resolve(tree: &Tree, id: NodeId, available: f32) -> Self {
        let margin = Edges::resolve(tree, id, "margin", available);
        let mut inset = Edges::resolve(tree, id, "padding", available);
        let border = Edges::resolve(tree, id, "border-width", available);
        inset.top += border.top;
        inset.right += border.right;
        inset.bottom += border.bottom;
        inset.left += border.left;
        let border_box = tree
            .style(id, "box-sizing")
            .eq_ignore_ascii_case("border-box");
        let mut width = length(tree.style(id, "width"), available).unwrap_or_else(|| {
            available - margin.horizontal() - if border_box { 0. } else { inset.horizontal() }
        });
        if let Some(max) = length(tree.style(id, "max-width"), available) {
            width = width.min(max);
        }
        if let Some(min) = length(tree.style(id, "min-width"), available) {
            width = width.max(min);
        }
        if border_box {
            width -= inset.horizontal();
        }
        let height = length(tree.style(id, "height"), f32::NAN).map(|height| {
            (if border_box {
                height
            } else {
                height + inset.vertical()
            })
            .max(inset.vertical())
        });
        Self {
            margin,
            inset,
            content_width: width.max(0.),
            height,
        }
    }

    pub fn frame(&self, end_y: f32) -> Frame {
        Frame {
            x: self.margin.left,
            y: self.margin.top,
            width: self.content_width + self.inset.horizontal(),
            height: self
                .height
                .unwrap_or_else(|| (end_y + self.inset.bottom).max(self.inset.vertical())),
        }
    }
}

fn length(value: &str, available: f32) -> Option<f32> {
    use cssparser::{Parser, Token};
    if value.is_empty() {
        return None;
    }
    let mut parser = Parser::new(value);
    let n = match parser.next().ok()? {
        Token::Number { value, .. } if *value == 0. => 0.,
        Token::Dimension { value, unit, .. } if unit.eq_ignore_ascii_case("px") => *value,
        Token::Percentage { unit_value, .. } => *unit_value * available,
        _ => return None,
    };
    (n.is_finite() && parser.is_exhausted()).then_some(n)
}

pub(super) fn color(value: &str) -> Option<u32> {
    if value.is_empty() {
        return None;
    }
    if value.eq_ignore_ascii_case("transparent") {
        return Some(0);
    }
    if let Some(hex) = value.strip_prefix('#') {
        let (r, g, b, a) = parse_hash_color(hex.as_bytes()).ok()?;
        return Some(u32::from_be_bytes([r, g, b, clamp_unit_f32(a)]));
    }
    if let Ok((r, g, b)) = parse_named_color(value) {
        return Some(u32::from_be_bytes([r, g, b, 255]));
    }
    let (name, body) = value.strip_suffix(')')?.split_once('(')?;
    if !name.eq_ignore_ascii_case("rgb") && !name.eq_ignore_ascii_case("rgba") {
        return None;
    }
    let mut parts = body
        .split([',', '/', ' ', '\t', '\n'])
        .filter(|s| !s.is_empty());
    let mut result = [255; 4];
    for (i, byte) in result.iter_mut().enumerate() {
        let Some(value) = parts.next() else {
            return (i == 3).then(|| u32::from_be_bytes(result));
        };
        let number = if let Some(p) = value.strip_suffix('%') {
            p.parse::<f32>().ok()? / 100.
        } else {
            value.parse::<f32>().ok()? / if i == 3 { 1. } else { 255. }
        };
        if !number.is_finite() {
            return None;
        }
        *byte = clamp_unit_f32(number);
    }
    parts.next().is_none().then(|| u32::from_be_bytes(result))
}
