//! Rank declarations by origin, importance, layer, inline status, specificity
//! and source order. Inherited custom properties are already computed at the
//! parent, so a descendant cannot retroactively change an inherited reference.
use super::{
    Declaration, DeclarationBlock, Origin,
    declaration::{normalize, valid, wide},
    length::Units,
    property::{color, display, expand, inherits, initial, physical},
    variables::{Variables, absolute_urls, resolve, substitute},
};
use crate::contract::{NodeKind, NodeSnapshot, Viewport};
use std::collections::{BTreeMap, HashSet};
use url::Url;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ComputedStyle {
    values: BTreeMap<String, String>,
    variables: Variables,
    pub(super) explicit_inherit: bool,
}
impl ComputedStyle {
    /// Lowercase longhand names use the allocation-free path. CSS custom
    /// properties retain their original case.
    pub fn get(&self, name: &str) -> &str {
        if name.starts_with("--") {
            return self.variables.get(name).map_or("", AsRef::as_ref);
        }
        let name = if name.bytes().any(|b| b.is_ascii_uppercase()) {
            &normalize(name)
        } else {
            name
        };
        let val = self
            .values
            .get(name)
            .map_or_else(|| initial(name), String::as_str);
        if val == "currentcolor" {
            self.get("color")
        } else {
            val
        }
    }
    pub fn property_value(&self, name: &str) -> String {
        let name = normalize(name);
        if matches!(
            name.as_str(),
            "margin" | "padding" | "inset" | "border-width" | "border-style" | "border-color"
        ) {
            let mut parts = vec![];
            expand(&name, "initial", |prop, _| parts.push(self.get(prop)));
            if let [top, right, bottom, left] = parts.as_slice() {
                let len = if right != left {
                    4
                } else if top != bottom {
                    3
                } else if top != right {
                    2
                } else {
                    1
                };
                return parts[..len].join(" ");
            }
        }
        if let Some(physical) = physical(&name, self.get("direction") == "rtl") {
            return self.get(&physical).into();
        }
        self.get(&name).into()
    }
    pub fn properties(&self) -> impl Iterator<Item = (&str, &str)> {
        self.values
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .chain(
                self.variables
                    .iter()
                    .map(|(name, value)| (name.as_str(), value.as_ref())),
            )
    }
    /// CSS permits fractional weights. Native face requests use the nearest
    /// supported integer and represent both slanted styles with the italic bit.
    pub fn font_style(&self) -> crate::contract::FontStyle {
        let weight = self
            .get("font-weight")
            .parse::<f32>()
            .ok()
            .filter(|weight| (1.0..=1000.0).contains(weight))
            .unwrap_or(400.0)
            .round() as u16;
        let italic = self
            .get("font-style")
            .split_ascii_whitespace()
            .next()
            .is_some_and(|style| {
                style.eq_ignore_ascii_case("italic") || style.eq_ignore_ascii_case("oblique")
            });
        crate::contract::FontStyle { weight, italic }
    }
    pub fn font_size(&self) -> f32 {
        self.get("font-size")
            .strip_suffix("px")
            .and_then(|n| n.parse().ok())
            .unwrap_or(16.)
    }
    pub(super) fn inheritance_changed(&self, other: &Self) -> bool {
        self.variables != other.variables
            || self
                .values
                .iter()
                .filter(|(key, _)| inherits(key))
                .ne(other.values.iter().filter(|(key, _)| inherits(key)))
    }
}

pub(super) struct Match<'a> {
    pub origin: Origin,
    pub layer: Option<u32>,
    pub specificity: u32,
    pub inline: bool,
    pub declarations: &'a DeclarationBlock,
    pub base: Option<&'a Url>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Rank(u8, bool, u32, u32, usize);
struct Candidate<'a> {
    declaration: &'a Declaration,
    origin: Origin,
    layer: Option<u32>,
    rank: Rank,
    base: Option<&'a Url>,
}
impl<'a> Candidate<'a> {
    fn new(rule: &Match<'a>, declaration: &'a Declaration, order: usize) -> Self {
        let important = declaration.important;
        let origin = match (rule.origin, important) {
            (Origin::UserAgent, false) => 0,
            (Origin::User, false) => 1,
            (Origin::Author, false) => 2,
            (Origin::Author, true) => 3,
            (Origin::User, true) => 4,
            (Origin::UserAgent, true) => 5,
        };
        let layer = rule.layer.unwrap_or(u32::MAX);
        let priority = if important { u32::MAX - layer } else { layer };
        Self {
            declaration,
            origin: rule.origin,
            layer: rule.layer,
            rank: Rank(origin, rule.inline, priority, rule.specificity, order),
            base: rule.base,
        }
    }
}

#[derive(Default)]
struct Winners {
    values: BTreeMap<String, String>,
    ua_foreground: bool,
    custom_surface: bool,
    reverted: HashSet<(String, Origin)>,
    reverted_layers: HashSet<(String, Origin, Option<u32>, bool)>,
}
impl Winners {
    fn consider(&mut self, name: &str, value: &str, source: &Candidate<'_>) {
        if self.values.contains_key(name) {
            return;
        }
        if !self.reverted.is_empty() && self.reverted.contains(&(name.into(), source.origin)) {
            return;
        }
        if !self.reverted_layers.is_empty()
            && self.reverted_layers.contains(&(
                name.into(),
                source.origin,
                source.layer,
                source.rank.1,
            ))
        {
            return;
        }
        if value.eq_ignore_ascii_case("revert") {
            self.reverted.insert((name.into(), source.origin));
        } else if value.eq_ignore_ascii_case("revert-layer") {
            self.reverted_layers
                .insert((name.into(), source.origin, source.layer, source.rank.1));
        } else {
            if name == "color" {
                self.ua_foreground = source.origin == Origin::UserAgent;
            }
            self.custom_surface |= source.origin != Origin::UserAgent
                && (name.starts_with("background-")
                    || (name.starts_with("border-") && !name.ends_with("-radius")));
            self.values.insert(name.into(), value.into());
        }
    }
}

pub(super) fn compute<'a>(
    node: &NodeSnapshot,
    parent: Option<&ComputedStyle>,
    root_font: f32,
    viewport: Viewport,
    matched: impl IntoIterator<Item = Match<'a>>,
    pseudo: bool,
    svg: bool,
) -> ComputedStyle {
    let empty = ComputedStyle::default();
    let root = parent.is_none();
    let parent = parent.unwrap_or(&empty);
    let mut style = ComputedStyle {
        values: parent
            .values
            .iter()
            .filter(|(name, _)| inherits(name))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
        variables: parent.variables.clone(),
        explicit_inherit: false,
    };
    if !pseudo && let NodeKind::Element(tag) = &node.kind {
        let display = if node.attributes.contains_key("hidden") {
            "none"
        } else {
            display(tag)
        };
        if display != "inline" {
            style.values.insert("display".into(), display.into());
        }
        if let Some(dir) = node
            .attributes
            .get("dir")
            .map(|v| v.to_ascii_lowercase())
            .filter(|s| matches!(s.as_str(), "rtl" | "ltr"))
        {
            style.values.insert("direction".into(), dir);
        }
        if matches!(
            tag.as_str(),
            "b" | "strong" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
        ) {
            style.values.insert("font-weight".into(), "700".into());
        }
        if matches!(tag.as_str(), "em" | "i") {
            style.values.insert("font-style".into(), "italic".into());
        }
        if tag == "pre" {
            style.values.insert("white-space".into(), "pre".into());
        }
        if matches!(tag.as_str(), "ol" | "ul" | "li") {
            let kind = match node.attributes.get("type").map(String::as_str) {
                Some("I") => Some("upper-roman"),
                Some("i") => Some("lower-roman"),
                Some("A") => Some("upper-alpha"),
                Some("a") => Some("lower-alpha"),
                Some("1") => Some("decimal"),
                Some(kind @ ("disc" | "circle" | "square")) => Some(kind),
                _ if tag == "ol" => Some("decimal"),
                _ if tag == "ul" => Some("disc"),
                _ => None,
            };
            if let Some(kind) = kind {
                style.values.insert("list-style-type".into(), kind.into());
            }
        }
    }
    let mut candidates = vec![];
    for rule in matched {
        for d in rule.declarations.iter() {
            candidates.push(Candidate::new(&rule, d, candidates.len()))
        }
    }
    if candidates.is_empty() && !svg {
        return style;
    }
    candidates.sort_unstable_by_key(|c| std::cmp::Reverse(c.rank));

    let mut custom = Winners::default();
    for c in &candidates {
        if c.declaration.name.starts_with("--") {
            custom.consider(&c.declaration.name, &c.declaration.value, c)
        }
    }
    style.variables = resolve(
        &parent.variables,
        custom.values.iter().map(|(k, v)| (k.as_str(), v.as_str())),
    );

    let mut winners = Winners::default();
    for c in &candidates {
        let name = c.declaration.name.as_str();
        if name == "direction" {
            let direction = substitute(&c.declaration.value, &style.variables)
                .unwrap_or_else(|| "unset".into());
            winners.consider(name, &direction, c)
        }
    }
    let rtl = match winners
        .values
        .get("direction")
        .map(|v| v.to_ascii_lowercase())
        .as_deref()
    {
        Some("rtl") => true,
        Some("ltr" | "initial") => false,
        _ => style.get("direction") == "rtl",
    };
    let mut all = None;
    for c in &candidates {
        let name = c.declaration.name.as_str();
        if name.starts_with("--") || name == "direction" {
            continue;
        }
        let raw = c.declaration.value.as_str();
        let value = if raw.contains('(') {
            substitute(raw, &style.variables)
                .filter(|val| valid(name, val))
                .unwrap_or_else(|| "unset".into())
        } else {
            raw.to_string()
        };
        let value = absolute_urls(&value, c.base);
        if name == "all" {
            if all.is_none() {
                for prop in style
                    .values
                    .keys()
                    .filter(|n| !matches!(n.as_str(), "direction" | "unicode-bidi"))
                {
                    winners.consider(prop, &value, c)
                }
                all = Some((value, c));
            }
            continue;
        }
        expand(name, &value, |longhand, val| {
            let mapped = physical(longhand, rtl);
            let prop = mapped.as_deref().unwrap_or(longhand);
            if let Some((value, source)) = &all
                && prop != "unicode-bidi"
            {
                winners.consider(prop, value, source)
            }
            winners.consider(prop, val, c)
        });
    }

    // UIKit changes the default padding and minimum height with the
    // control's appearance. Only supply dimensions absent from the cascade.
    if candidates.iter().any(|c| {
        c.origin == Origin::UserAgent
            && c.declaration.name == "appearance"
            && c.declaration.value == "auto"
    }) {
        let plain = ["appearance", "-webkit-appearance"].iter().any(|p| {
            winners
                .values
                .get(*p)
                .is_some_and(|value| value.eq_ignore_ascii_case("none"))
        });
        let button = matches!(&node.kind,NodeKind::Element(tag) if tag=="button" || tag=="input");
        let custom = plain || (button && winners.custom_surface);
        if button {
            for edge in ["padding-left", "padding-right"] {
                winners
                    .values
                    .entry(edge.into())
                    .or_insert_with(|| if custom { "6px" } else { "1em" }.into());
            }
            winners
                .values
                .entry("min-height".into())
                .or_insert_with(|| if custom { "0px" } else { "1.8181818em" }.into());
        }
        if custom
            && winners.ua_foreground
            && winners.values.get("color").is_some_and(|v| v == "#000")
        {
            winners.values.insert("color".into(), "#0088ff".into());
        }
    }
    for (name, value) in &mut winners.values {
        if wide(value) {
            let inherit = value.eq_ignore_ascii_case("inherit")
                || value.eq_ignore_ascii_case("unset") && inherits(name);
            if inherit {
                style.explicit_inherit |= !inherits(name);
                *value = parent.get(name).into();
            } else {
                *value = initial(name).into();
            }
        }
    }
    // SVG presentation attributes rank below author rules and supply
    // inherited values to text runs, including nested tspan elements.
    if svg {
        if let Some(family) = node
            .attributes
            .get("font-family")
            .filter(|s| valid("font-family", s))
        {
            winners
                .values
                .entry("font-family".into())
                .or_insert_with(|| family.clone());
        }
        if let Some(size) = node.attributes.get("font-size") {
            let mut value = size.trim().to_owned();
            if value.parse::<f32>().is_ok_and(|x| x.is_finite() && x >= 0.) {
                value.push_str("px");
            }
            if valid("font-size", &value) {
                winners.values.entry("font-size".into()).or_insert(value);
            }
        }
    }
    let parent_font = parent.font_size();
    let mut units = Units {
        viewport,
        root: root_font,
        font: parent_font,
        basis: Some(parent_font),
    };
    if let Some(font) = winners.values.remove("font-size") {
        let size = match font.to_ascii_lowercase().as_str() {
            "xx-small" => 9.,
            "x-small" => 10.,
            "small" => 13.,
            "medium" => 16.,
            "large" => 18.,
            "x-large" => 24.,
            "xx-large" => 32.,
            "smaller" => parent_font / 1.2,
            "larger" => parent_font * 1.2,
            _ => units
                .pixels(&font)
                .filter(|n| *n >= 0.)
                .unwrap_or(parent_font),
        };
        style.values.insert("font-size".into(), format!("{size}px"));
        units.font = size;
    }
    if root {
        units.root = units.font
    }
    units.basis = None;
    if let Some(text) = winners.values.remove("color") {
        let text = color(&text)
            .filter(|c| c != "currentcolor")
            .unwrap_or_else(|| parent.get("color").into());
        style.values.insert("color".into(), text);
    }
    for (name, mut value) in winners.values {
        if name.ends_with("-color") {
            value = color(&value).unwrap_or_else(|| initial(&name).into());
            if value == "currentcolor" {
                value = style.get("color").into()
            }
        } else if name == "line-height" {
            if let Some(n) = (Units {
                basis: Some(units.font),
                ..units
            })
            .pixels(&value)
            {
                value = format!("{}px", n.max(0.))
            }
        } else if name == "font-weight" {
            value = match value.to_ascii_lowercase().as_str() {
                "normal" => "400".into(),
                "bold" => "700".into(),
                "lighter" | "bolder" => {
                    let weight = parent.get("font-weight").parse::<u16>().unwrap_or(400);
                    match (value == "bolder", weight) {
                        (true, 0..350) => "400",
                        (true, 350..550) => "700",
                        (true, _) => "900",
                        (false, 0..550) => "100",
                        (false, 550..750) => "400",
                        (false, _) => "700",
                    }
                    .into()
                }
                _ => value,
            }
        } else if name == "opacity" {
            value = super::length::opacity(&value).unwrap_or(1.).to_string();
        } else if name.starts_with("border-") && name.ends_with("-width") {
            value = match value.as_str() {
                "thin" => "1px".into(),
                "medium" => "3px".into(),
                "thick" => "5px".into(),
                _ => units.css(&value).unwrap_or(value),
            }
        } else if is_length(&name) {
            value = units.css(&value).unwrap_or(value);
        } else if matches!(
            name.as_str(),
            "display"
                | "position"
                | "direction"
                | "box-sizing"
                | "overflow-x"
                | "overflow-y"
                | "overscroll-behavior-x"
                | "overscroll-behavior-y"
                | "touch-action"
                | "pointer-events"
                | "visibility"
                | "flex-direction"
                | "flex-wrap"
        ) {
            value.make_ascii_lowercase()
        }
        style.values.insert(name, value);
    }
    for side in ["top", "right", "bottom", "left"] {
        let key = format!("border-{side}-style");
        let width = format!("border-{side}-width");
        if style.values.contains_key(&key) {
            if matches!(style.get(&key), "none" | "hidden") {
                style.values.insert(width.clone(), "0px".into());
            } else {
                style
                    .values
                    .entry(width.clone())
                    .or_insert_with(|| "3px".into());
            }
        }
        // CSS border widths are snapped to whole device pixels. A positive
        // hairline remains visible at fractional display densities.
        if let Some(value) = style.values.get_mut(&width)
            && let Some(n) = value.strip_suffix("px").and_then(|s| s.parse::<f32>().ok())
            && n > 0.
            && viewport.scale > 0.
        {
            let pixels = n * viewport.scale;
            if pixels.is_finite() && pixels.fract() != 0. {
                *value = format!("{}px", pixels.floor().max(1.) / viewport.scale);
            }
        }
    }
    style
}

fn is_length(name: &str) -> bool {
    matches!(
        name,
        "width"
            | "height"
            | "top"
            | "bottom"
            | "left"
            | "right"
            | "flex-basis"
            | "letter-spacing"
            | "word-spacing"
            | "text-indent"
            | "row-gap"
            | "column-gap"
            | "outline-width"
    ) || name.starts_with("padding-")
        || name.starts_with("margin-")
        || name.starts_with("max-")
        || name.starts_with("min-")
        || name.ends_with("-radius")
}
