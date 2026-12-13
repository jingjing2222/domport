//! CSSStyleDeclaration storage shared by style attributes and CSS rules.
use super::property::expand;
use cssparser::{ParseError, Parser, Token, parse_important};
use std::fmt::Write;

#[derive(Clone, Default, Debug, PartialEq, Eq)]
pub struct DeclarationBlock(Vec<Declaration>);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Declaration {
    pub name: String,
    pub value: String,
    pub important: bool,
}

pub(super) fn normalize(name: &str) -> String {
    if name.starts_with("--") {
        name.into()
    } else {
        name.to_ascii_lowercase()
    }
}

impl DeclarationBlock {
    pub fn get(&self, name: &str) -> &str {
        self.0
            .iter()
            .find(|d| {
                if name.starts_with("--") {
                    d.name == name
                } else {
                    d.name.eq_ignore_ascii_case(name)
                }
            })
            .map_or("", |d| &d.value)
    }

    pub fn iter(&self) -> impl Iterator<Item = &Declaration> {
        self.0.iter()
    }
    pub fn len(&self) -> usize {
        self.0.len()
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn item(&self, index: usize) -> Option<&str> {
        self.0.get(index).map(|d| d.name.as_str())
    }
    /// CSSOM reads see the winning longhand even when it was set by a
    /// shorthand. Keep cssText in authored order until an actual edit.
    fn specified(&self, name: &str) -> Option<(String, bool)> {
        let mut result = None;
        for decl in &self.0 {
            expand(&decl.name, &decl.value, |longhand, value| {
                if name == longhand && (decl.important || !matches!(result, Some((_, true)))) {
                    result = Some((value.to_owned(), decl.important));
                }
            });
        }
        result
    }
    pub fn property_value(&self, name: &str) -> String {
        let name = normalize(name);
        if matches!(
            name.as_str(),
            "margin" | "padding" | "inset" | "border-color" | "border-style" | "border-width"
        ) {
            let values: Option<Vec<_>> = longhands(&name)
                .iter()
                .map(|key| self.specified(key))
                .collect();
            if let Some(values) = values {
                if !values.iter().all(|v| v.1 == values[0].1) {
                    return String::new();
                }
                let len = if values[1] != values[3] {
                    4
                } else if values[0] != values[2] {
                    3
                } else if values[0] != values[1] {
                    2
                } else {
                    1
                };
                return values[..len]
                    .iter()
                    .map(|v| v.0.as_str())
                    .collect::<Vec<_>>()
                    .join(" ");
            }
            return String::new();
        }
        self.specified(&name)
            .map_or_else(|| self.get(&name).to_string(), |v| v.0)
    }
    pub fn priority(&self, name: &str) -> &'static str {
        if longhands(&normalize(name))
            .iter()
            .all(|key| self.specified(key).is_some_and(|v| v.1))
        {
            "important"
        } else {
            ""
        }
    }
    fn clear_overlapping(&mut self, name: &str) {
        let targets = longhands(name);
        let mut next = Vec::with_capacity(self.0.len());
        for decl in self.0.drain(..) {
            if targets.contains(&decl.name) || decl.name == name {
                continue;
            }
            let mut overlaps = false;
            expand(&decl.name, &decl.value, |key, _| {
                overlaps |= targets.iter().any(|v| v == key)
            });
            if overlaps {
                expand(&decl.name, &decl.value, |key, value| {
                    if !targets.iter().any(|v| v == key) {
                        next.push(Declaration {
                            name: key.into(),
                            value: value.into(),
                            important: decl.important,
                        })
                    }
                })
            } else {
                next.push(decl)
            }
        }
        self.0 = next;
    }
    pub fn remove_property(&mut self, name: &str) -> String {
        let name = normalize(name);
        let old = self.property_value(&name);
        self.clear_overlapping(&name);
        old
    }
    pub fn set(&mut self, name: &str, value: &str) -> bool {
        self.set_property(name, value, "")
    }
    pub fn set_property(&mut self, name: &str, value: &str, priority: &str) -> bool {
        let name = normalize(name);
        let value = value.trim();
        if value.is_empty() {
            let old = self.clone();
            self.clear_overlapping(&name);
            return old != *self;
        }
        let important = priority.eq_ignore_ascii_case("important");
        if (!priority.is_empty() && !important) || !valid(&name, value) {
            return false;
        }
        let mut parser = Parser::new(value);
        while let Ok(token) = parser.next() {
            if matches!(token, Token::Semicolon | Token::Delim('!')) || token.is_parse_error() {
                return false;
            }
        }
        let new = Declaration {
            name,
            value: value.into(),
            important,
        };
        if can_overlap(&new.name) {
            let mut next = self.clone();
            next.clear_overlapping(&new.name);
            next.0.push(new);
            if next == *self {
                return false;
            }
            *self = next;
        } else if let Some(old) = self.0.iter_mut().find(|d| d.name == new.name) {
            if *old == new {
                return false;
            }
            *old = new;
        } else {
            self.0.push(new)
        }
        true
    }
    pub fn set_css_text(&mut self, css: &str) -> bool {
        let replacement = Self::parse(css);
        if *self == replacement {
            return false;
        }
        *self = replacement;
        true
    }

    pub fn serialize(&self) -> String {
        let mut css = String::new();
        for d in &self.0 {
            if !css.is_empty() {
                css.push(' ');
            }
            let priority = if d.important { " !important" } else { "" };
            write!(&mut css, "{}: {}{};", d.name, d.value, priority).unwrap();
        }
        css
    }

    pub fn parse(css: &str) -> Self {
        let mut list = Self::default();
        let mut parser = Parser::new(css);
        while !parser.is_exhausted() {
            // cssparser skips nested blocks and quoted semicolons.
            let result = parser.parse_until_after(cssparser::Delimiter::Semicolon, |p| {
                let name = normalize(p.expect_ident()?);
                p.expect_colon()?;
                let start = p.position();
                let mut important = false;
                let value = loop {
                    let pos = p.position();
                    if p.try_parse(parse_important).is_ok() {
                        important = true;
                        p.expect_exhausted()?;
                        break p.slice(start..pos);
                    }
                    match p.next_including_whitespace_and_comments() {
                        Err(_) => break p.slice_from(start),
                        Ok(token) if token.is_parse_error() => {
                            return Err(ParseError::<()>::unexpected_token());
                        }
                        _ => {}
                    }
                }
                .trim();
                if !valid(&name, value) {
                    return Err(ParseError::<()>::unexpected_token());
                }
                Ok(Declaration {
                    name,
                    value: value.into(),
                    important,
                })
            });
            let Ok(decl) = result else { continue };
            if let Some(index) = list.0.iter().position(|d| d.name == decl.name) {
                if list.0[index].important && !decl.important {
                    continue;
                }
                list.0.remove(index);
            }
            list.0.push(decl);
        }
        list
    }
}

fn longhands(name: &str) -> Vec<String> {
    let mut result = vec![];
    expand(name, "initial", |key, _| result.push(key.into()));
    result
}
fn can_overlap(name: &str) -> bool {
    matches!(
        name,
        "top" | "right" | "bottom" | "left" | "gap" | "row-gap" | "column-gap"
    ) || [
        "margin",
        "padding",
        "inset",
        "border",
        "background",
        "font",
        "flex",
        "overflow",
        "overscroll-behavior",
        "place-",
        "align-",
        "justify-",
        "grid-",
    ]
    .iter()
    .any(|prefix| name.starts_with(prefix))
}

pub(super) fn wide(value: &str) -> bool {
    matches!(
        value.to_ascii_lowercase().as_str(),
        "inherit" | "initial" | "unset" | "revert" | "revert-layer"
    )
}
pub(super) fn valid(name: &str, value: &str) -> bool {
    if name.is_empty()
        || name == "--"
        || !name
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_') || !c.is_ascii())
        || !super::bounded_tokens(value)
    {
        return false;
    }
    if name.starts_with("--") {
        return true;
    }
    if value.is_empty() || !known(name) {
        return false;
    }
    if wide(value) || value.to_ascii_lowercase().contains("var(") {
        return true;
    }
    if name == "color" || name.ends_with("-color") && name != "border-color" {
        let mut parser = Parser::new(value);
        return cssparser_color::Color::parse(&mut parser).is_ok() && parser.is_exhausted();
    }
    let lower = value.to_ascii_lowercase();
    match name {
        "all" => false,
        "display" => matches!(
            lower.as_str(),
            "none"
                | "inline"
                | "block"
                | "inline-block"
                | "flow"
                | "flow-root"
                | "contents"
                | "flex"
                | "inline-flex"
                | "grid"
                | "inline-grid"
                | "table"
                | "inline-table"
                | "table-row"
                | "table-cell"
                | "table-row-group"
                | "table-column"
                | "table-column-group"
                | "table-header-group"
                | "table-footer-group"
                | "table-caption"
                | "list-item"
                | "ruby"
                | "inline flow-root"
                | "inline flex"
                | "inline grid"
                | "block flex"
                | "block grid"
                | "-webkit-box"
                | "-webkit-flex"
        ),
        "position" => matches!(
            lower.as_str(),
            "static" | "fixed" | "relative" | "absolute" | "sticky" | "-webkit-sticky"
        ),
        "touch-action" => crate::pointer::parse_touch_action(&lower).is_some(),
        "box-sizing" => matches!(lower.as_str(), "content-box" | "border-box"),
        "overscroll-behavior" | "overscroll-behavior-x" | "overscroll-behavior-y" => {
            let limit = if name == "overscroll-behavior" { 2 } else { 1 };
            let mut parts = lower.split_ascii_whitespace();
            (1..=limit).contains(&parts.clone().count())
                && parts.all(|v| matches!(v, "auto" | "none" | "contain"))
        }
        "overflow" | "overflow-x" | "overflow-y" => lower.split_ascii_whitespace().all(|v| {
            matches!(
                v,
                "auto" | "hidden" | "scroll" | "visible" | "clip" | "overlay"
            )
        }),
        "opacity" => super::length::opacity(value).is_some(),
        "flex-grow" | "flex-shrink" => {
            let mut p = Parser::new(value);
            matches!(p.next(), Ok(Token::Number { value, .. }) if value.is_finite() && *value >= 0.)
                && p.is_exhausted()
                || lower.starts_with("calc(")
        }
        "width" | "height" | "min-width" | "min-height" | "max-width" | "max-height"
        | "inline-size" | "block-size" | "min-inline-size" | "min-block-size"
        | "max-inline-size" | "max-block-size" | "flex-basis" => match lower.as_str() {
            "none" => name.starts_with("max-"),
            "auto" => !name.starts_with("max-"),
            "content" => name == "flex-basis",
            "min-content"
            | "max-content"
            | "fit-content"
            | "stretch"
            | "-webkit-fill-available" => true,
            _ => length(value, false),
        },
        "top" | "right" | "bottom" | "left" | "margin-top" | "margin-right" | "margin-bottom"
        | "margin-left" => lower == "auto" || length(value, true),
        "padding-top" | "padding-right" | "padding-bottom" | "padding-left" => length(value, false),
        "margin" | "padding" | "inset" | "gap" | "margin-inline" | "margin-block"
        | "padding-inline" | "padding-block" => {
            let parts = components(value);
            let max = if name.contains('-') || name == "gap" {
                2
            } else {
                4
            };
            let margin = name.starts_with("margin") || name == "inset";
            (1..=max).contains(&parts.len())
                && parts.iter().all(|part| {
                    length(part, margin)
                        || (margin && part.eq_ignore_ascii_case("auto"))
                        || (name == "gap" && part.eq_ignore_ascii_case("normal"))
                })
        }
        _ => true,
    }
}
fn length(value: &str, negative: bool) -> bool {
    let mut p = Parser::new(value);
    let valid = match p.next() {
        Ok(Token::Number { value, .. }) => *value == 0.,
        Ok(Token::Dimension { value, unit, .. }) => {
            (*value >= 0. || negative)
                && value.is_finite()
                && matches!(
                    unit.to_ascii_lowercase().as_str(),
                    "px" | "em"
                        | "rem"
                        | "vh"
                        | "vw"
                        | "vmin"
                        | "vmax"
                        | "pt"
                        | "pc"
                        | "cm"
                        | "mm"
                        | "in"
                        | "q"
                        | "ch"
                        | "ex"
                        | "lh"
                        | "rlh"
                        | "svh"
                        | "svw"
                        | "dvh"
                        | "dvw"
                        | "lvh"
                        | "lvw"
                        | "vi"
                        | "vb"
                )
        }
        Ok(Token::Percentage { unit_value, .. }) => {
            (*unit_value >= 0. || negative) && unit_value.is_finite()
        }
        Ok(Token::Function(name)) => matches!(
            name.to_ascii_lowercase().as_str(),
            "calc" | "min" | "max" | "clamp" | "fit-content" | "env"
        ),
        _ => false,
    };
    valid && p.is_exhausted()
}
/// Split component values without splitting strings, escapes or functions.
pub(super) fn components(value: &str) -> Vec<&str> {
    let mut p = Parser::new(value);
    let mut parts = Vec::new();
    while !p.is_exhausted() {
        p.skip_whitespace();
        let start = p.position();
        match p.next() {
            Err(_) => break,
            Ok(
                Token::Function(_)
                | Token::ParenthesisBlock
                | Token::CurlyBracketBlock
                | Token::SquareBracketBlock,
            ) => {
                let _ = p.parse_nested_block(|nested| {
                    while nested.next().is_ok() {}
                    Ok::<_, ParseError<()>>(())
                });
            }
            _ => {}
        }
        parts.push(p.slice_from(start));
    }
    parts
}
fn known(name: &str) -> bool {
    name.starts_with("-webkit-")
        || name.starts_with("-moz-")
        || matches!(
            name,
            "all"
                | "display"
                | "position"
                | "color"
                | "opacity"
                | "visibility"
                | "float"
                | "clear"
                | "box-sizing"
                | "box-shadow"
                | "width"
                | "height"
                | "min-width"
                | "min-height"
                | "max-width"
                | "max-height"
                | "inline-size"
                | "block-size"
                | "min-inline-size"
                | "min-block-size"
                | "max-inline-size"
                | "max-block-size"
                | "aspect-ratio"
                | "resize"
                | "top"
                | "right"
                | "bottom"
                | "left"
                | "z-index"
                | "order"
                | "gap"
                | "row-gap"
                | "column-gap"
                | "direction"
                | "line-height"
                | "line-break"
                | "letter-spacing"
                | "word-break"
                | "word-spacing"
                | "word-wrap"
                | "white-space"
                | "writing-mode"
                | "unicode-bidi"
                | "vertical-align"
                | "hyphens"
                | "tab-size"
                | "quotes"
                | "content"
                | "cursor"
                | "pointer-events"
                | "user-select"
                | "touch-action"
                | "appearance"
                | "accent-color"
                | "caret-color"
                | "isolation"
                | "mix-blend-mode"
                | "filter"
                | "backdrop-filter"
                | "clip"
                | "clip-path"
                | "will-change"
                | "object-fit"
                | "object-position"
                | "backface-visibility"
                | "perspective"
                | "perspective-origin"
                | "rotate"
                | "scale"
                | "translate"
                | "fill"
                | "fill-rule"
                | "fill-opacity"
                | "shape-rendering"
                | "table-layout"
                | "caption-side"
                | "empty-cells"
                | "border-collapse"
                | "border-spacing"
                | "contain"
                | "content-visibility"
                | "color-scheme"
                | "columns"
                | "break-before"
                | "break-after"
                | "break-inside"
                | "orphans"
                | "widows"
                | "src"
                | "unicode-range"
                | "size-adjust"
                | "ascent-override"
                | "descent-override"
                | "line-gap-override"
        )
        || [
            "background",
            "border",
            "padding",
            "margin",
            "inset",
            "flex",
            "grid",
            "overflow",
            "font",
            "text",
            "align",
            "justify",
            "place",
            "transform",
            "transition",
            "animation",
            "list-style",
            "outline",
            "scroll",
            "scrollbar",
            "overscroll",
            "container",
            "counter",
            "mask",
            "stroke",
            "column",
            "offset",
        ]
        .iter()
        .any(|base| {
            name == *base
                || name
                    .strip_prefix(base)
                    .is_some_and(|tail| tail.starts_with('-'))
        })
}
