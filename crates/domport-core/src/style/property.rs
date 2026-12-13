//! Longhand mapping is performed after custom property substitution, while
//! keeping the shorthand's original cascade rank.
use super::declaration::{components, wide};
use cssparser::{Parser, ToCss};
use cssparser_color::Color;

pub(super) fn color(value: &str) -> Option<String> {
    let mut p = Parser::new(value);
    let color = Color::parse(&mut p).ok()?;
    p.is_exhausted().then(|| color.to_css_string())
}

pub(super) fn inherits(name: &str) -> bool {
    matches!(
        name,
        "color"
            | "cursor"
            | "direction"
            | "visibility"
            | "line-height"
            | "line-break"
            | "letter-spacing"
            | "word-spacing"
            | "word-break"
            | "white-space"
            | "overflow-wrap"
            | "word-wrap"
            | "hyphens"
            | "tab-size"
            | "text-align"
            | "text-align-last"
            | "text-decoration-skip-ink"
            | "text-indent"
            | "text-justify"
            | "text-orientation"
            | "text-rendering"
            | "text-shadow"
            | "text-transform"
            | "text-wrap"
            | "writing-mode"
            | "pointer-events"
            | "list-style-type"
            | "list-style-image"
            | "list-style-position"
            | "border-collapse"
            | "border-spacing"
            | "caption-side"
            | "empty-cells"
            | "quotes"
            | "color-scheme"
            | "accent-color"
            | "caret-color"
            | "fill"
            | "fill-opacity"
            | "fill-rule"
            | "stroke"
            | "stroke-width"
            | "stroke-opacity"
            | "user-select"
            | "orphans"
            | "widows"
    ) || name.starts_with("font-")
}

pub(super) fn initial(name: &str) -> &'static str {
    match name {
        "display" => "inline",
        "position" => "static",
        "box-sizing" => "content-box",
        "direction" => "ltr",
        "color" | "fill" => "rgb(0, 0, 0)",
        "background-color" => "rgba(0, 0, 0, 0)",
        "font-family" => "serif",
        "font-size" => "16px",
        "font-weight" => "400",
        "line-height" | "font-style" | "font-variant" | "font-stretch" | "letter-spacing"
        | "word-spacing" | "white-space" | "word-break" | "overflow-wrap" | "row-gap"
        | "column-gap" | "content" | "align-items" | "align-content" | "justify-items"
        | "justify-content" => "normal",
        "text-align" => "start",
        "vertical-align" => "baseline",
        "writing-mode" => "horizontal-tb",
        "opacity" | "flex-shrink" | "fill-opacity" | "stroke-opacity" => "1",
        "flex-grow" | "order" => "0",
        "flex-direction" => "row",
        "flex-wrap" => "nowrap",
        "overflow" | "overflow-x" | "overflow-y" | "visibility" => "visible",
        "width"
        | "height"
        | "min-width"
        | "min-height"
        | "inline-size"
        | "block-size"
        | "min-inline-size"
        | "min-block-size"
        | "flex-basis"
        | "top"
        | "right"
        | "bottom"
        | "left"
        | "z-index"
        | "cursor"
        | "pointer-events"
        | "align-self"
        | "justify-self"
        | "aspect-ratio"
        | "grid-template"
        | "grid-auto-columns"
        | "grid-auto-rows"
        | "grid-row-start"
        | "grid-row-end"
        | "grid-column-start"
        | "grid-column-end"
        | "user-select"
        | "touch-action"
        | "overscroll-behavior-x"
        | "overscroll-behavior-y" => "auto",
        "max-width"
        | "max-height"
        | "max-inline-size"
        | "max-block-size"
        | "float"
        | "clear"
        | "background-image"
        | "transform"
        | "box-shadow"
        | "filter"
        | "text-decoration-line"
        | "text-transform"
        | "list-style-image"
        | "grid-template-rows"
        | "grid-template-columns"
        | "grid-template-areas"
        | "text-shadow"
        | "outline-style"
        | "stroke" => "none",
        "grid-auto-flow" => "row",
        "object-fit" => "fill",
        "transform-origin" | "object-position" => "50% 50%",
        "list-style-type" => "disc",
        "list-style-position" => "outside",
        "margin" | "padding" | "text-indent" | "border-width" | "border-radius" => "0px",
        name if name.starts_with("margin-") || name.starts_with("padding-") => "0px",
        name if name.starts_with("border-")
            && (name.ends_with("-width") || name.ends_with("-radius")) =>
        {
            "0px"
        }
        name if name.starts_with("border-") && name.ends_with("-style") => "none",
        name if name.ends_with("-color") => "currentcolor",
        _ => "",
    }
}
pub(super) fn display(tag: &str) -> &'static str {
    match tag {
        "head" | "style" | "link" | "script" | "template" | "meta" | "title" | "base"
        | "noscript" => "none",
        "html" | "body" | "main" | "article" | "section" | "aside" | "header" | "footer"
        | "nav" | "div" | "p" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "form" | "fieldset"
        | "legend" | "hr" | "ul" | "ol" | "dl" | "dt" | "dd" | "blockquote" | "figure"
        | "figcaption" | "address" | "pre" | "details" | "summary" | "dialog" | "menu"
        | "search" => "block",
        "input" | "button" | "textarea" | "select" => "inline-block",
        "li" => "list-item",
        "table" => "table",
        "tr" => "table-row",
        "td" | "th" => "table-cell",
        "tbody" => "table-row-group",
        "thead" => "table-header-group",
        "tfoot" => "table-footer-group",
        _ => "inline",
    }
}

fn sides<'a>(parts: &[&'a str]) -> Option<[&'a str; 4]> {
    match parts {
        [a] => Some([*a; 4]),
        [a, b] => Some([a, b, a, b]),
        [a, b, c] => Some([a, b, c, b]),
        [a, b, c, d] => Some([a, b, c, d]),
        _ => None,
    }
}
fn font(value: &str, parts: &[&str], emit: &mut impl FnMut(&str, &str)) {
    if wide(value) {
        for property in [
            "font-style",
            "font-weight",
            "font-family",
            "font-size",
            "line-height",
        ] {
            emit(property, value)
        }
        return;
    }
    let mut weight = "normal";
    let mut style = "normal";
    for (index, token) in parts.iter().copied().enumerate() {
        match token {
            "normal" | "small-caps" => continue,
            "italic" | "oblique" => style = token,
            "bold" | "bolder" | "lighter" => weight = token,
            _ if token.parse::<u16>().is_ok() => weight = token,
            _ => {
                let mut next = index + 1;
                let mut line = "normal";
                if parts.get(next) == Some(&"/") {
                    let Some(height) = parts.get(next + 1) else {
                        return;
                    };
                    line = height;
                    next += 2;
                }
                if next >= parts.len() {
                    return;
                }
                emit("font-style", style);
                emit("font-weight", weight);
                emit("font-size", token);
                emit("line-height", line);
                emit("font-family", &parts[next..].join(" ").replace(" ,", ","));
                return;
            }
        }
    }
}
fn border(name: &str, value: &str, parts: &[&str], emit: &mut impl FnMut(&str, &str)) {
    let mut width = "medium";
    let mut style = "none";
    let mut shade = "currentcolor";
    if wide(value) {
        width = value;
        style = value;
        shade = value
    } else {
        for token in parts.iter().copied() {
            match token {
                "none" | "hidden" | "dotted" | "dashed" | "solid" | "double" | "groove"
                | "ridge" | "inset" | "outset" => style = token,
                _ if color(token).is_some() => shade = token,
                _ => width = token,
            }
        }
    }
    for side in ["border-top", "border-right", "border-bottom", "border-left"] {
        if name == "border" || name == side {
            emit(&format!("{side}-width"), width);
            emit(&format!("{side}-style"), style);
            emit(&format!("{side}-color"), shade);
        }
    }
}

fn omitted_grid_line(start: &str) -> &str {
    let mut parser = Parser::new(start);
    if parser.expect_ident().is_ok() && parser.is_exhausted() && !start.eq_ignore_ascii_case("span")
    {
        start
    } else {
        "auto"
    }
}

fn grid_template(value: &str, emit: &mut impl FnMut(&str, &str)) {
    if wide(value) || value == "none" {
        for name in ["rows", "columns", "areas"] {
            emit(&format!("grid-template-{name}"), value);
        }
        return;
    }
    let parts = components(value);
    let split = parts.iter().position(|s| *s == "/").unwrap_or(parts.len());
    let columns = if split < parts.len() {
        parts[split + 1..].join(" ")
    } else {
        "none".into()
    };
    let mut areas = vec![];
    let mut rows = vec![];
    let mut index = 0;
    while index < split {
        let item = parts[index];
        if item.starts_with(['"', '\'']) {
            areas.push(item);
            let next = parts.get(index + 1).copied().unwrap_or("/");
            if next.starts_with(['"', '\'', '[', '/']) {
                rows.push("auto");
            } else {
                rows.push(next);
                index += 1;
            }
        } else {
            rows.push(item);
        }
        index += 1;
    }
    if !rows.is_empty() && !columns.is_empty() && (split < parts.len() || !areas.is_empty()) {
        emit("grid-template-rows", &rows.join(" "));
        emit("grid-template-columns", &columns);
        let areas = if areas.is_empty() {
            "none".into()
        } else {
            areas.join(" ")
        };
        emit("grid-template-areas", &areas);
    }
}

pub(super) fn expand(name: &str, value: &str, mut emit: impl FnMut(&str, &str)) {
    let parts = || components(value);
    match name {
        "list-style" => {
            let mut kind = "disc";
            let mut position = "outside";
            let mut image = "none";
            for token in parts() {
                match token {
                    "inherit" | "initial" | "unset" | "revert" | "revert-layer" => {
                        kind = token;
                        position = token;
                        image = token;
                    }
                    "inside" | "outside" => position = token,
                    _ if token.starts_with("url(") => image = token,
                    _ => kind = token,
                }
            }
            emit("list-style-type", kind);
            emit("list-style-position", position);
            emit("list-style-image", image);
        }
        "margin" | "padding" | "inset" | "border-width" | "border-style" | "border-color" => {
            if let Some(values) = sides(&parts()) {
                for (side, token) in ["top", "right", "bottom", "left"].into_iter().zip(values) {
                    if name == "inset" {
                        emit(side, token)
                    } else if let Some(kind) = name.strip_prefix("border-") {
                        emit(&format!("border-{side}-{kind}"), token)
                    } else {
                        emit(&format!("{name}-{side}"), token)
                    }
                }
            }
        }
        "margin-inline" | "padding-inline" | "margin-block" | "padding-block" | "inset-inline"
        | "inset-block" => {
            let parts = parts();
            if let Some(first) = parts.first() {
                emit(&format!("{name}-start"), first);
                emit(&format!("{name}-end"), parts.get(1).unwrap_or(first));
            }
        }
        "border" | "border-top" | "border-right" | "border-bottom" | "border-left" => {
            border(name, value, &parts(), &mut emit)
        }
        "font" => font(value, &parts(), &mut emit),
        "background" => {
            let mut background_color = "transparent";
            let mut image = "none";
            if wide(value) {
                background_color = value;
                image = value
            } else {
                for token in parts() {
                    if color(token).is_some() {
                        background_color = token
                    } else if token.starts_with("url(")
                        || token.contains("gradient(")
                        || token.starts_with("image-set(")
                    {
                        image = token
                    }
                }
            }
            emit("background-color", background_color);
            emit("background-image", image);
        }
        "gap"
        | "overflow"
        | "overscroll-behavior"
        | "place-items"
        | "place-content"
        | "place-self" => {
            let parts = parts();
            let Some(first) = parts.first() else { return };
            let second = parts.get(1).unwrap_or(first);
            let (x, y) = match name {
                "gap" => ("row-gap", "column-gap"),
                "overflow" => ("overflow-x", "overflow-y"),
                "overscroll-behavior" => ("overscroll-behavior-x", "overscroll-behavior-y"),
                "place-content" => ("align-content", "justify-content"),
                "place-self" => ("align-self", "justify-self"),
                _ => ("align-items", "justify-items"),
            };
            emit(x, first);
            emit(y, second);
        }
        "flex" => {
            let parts = parts();
            let (grow, shrink, basis) = match parts.as_slice() {
                _ if wide(value) => (value, value, value),
                ["none"] => ("0", "0", "auto"),
                ["auto"] => ("1", "1", "auto"),
                [n] if n.parse::<f32>().is_ok() => (*n, "1", "0%"),
                [basis] => ("1", "1", *basis),
                [a, b] if b.parse::<f32>().is_ok() => (*a, *b, "0%"),
                [a, b] => (*a, "1", *b),
                [a, b, c] => (*a, *b, *c),
                _ => return,
            };
            emit("flex-grow", grow);
            emit("flex-shrink", shrink);
            emit("flex-basis", basis);
        }
        "flex-flow" => {
            let mut direction = if wide(value) { value } else { "row" };
            let mut wrap = if wide(value) { value } else { "nowrap" };
            for part in parts() {
                if matches!(part, "nowrap" | "wrap" | "wrap-reverse") {
                    wrap = part
                } else {
                    direction = part
                }
            }
            emit("flex-direction", direction);
            emit("flex-wrap", wrap);
        }
        "grid-template" => grid_template(value, &mut emit),
        "grid-area" => {
            let parts: Vec<_> = value.split('/').map(str::trim).collect();
            if parts.len() > 4 || parts.iter().any(|s| s.is_empty()) {
                return;
            }
            let row = parts[0];
            let col = parts
                .get(1)
                .copied()
                .unwrap_or_else(|| omitted_grid_line(row));
            emit("grid-row-start", row);
            emit("grid-column-start", col);
            emit(
                "grid-row-end",
                parts
                    .get(2)
                    .copied()
                    .unwrap_or_else(|| omitted_grid_line(row)),
            );
            emit(
                "grid-column-end",
                parts
                    .get(3)
                    .copied()
                    .unwrap_or_else(|| omitted_grid_line(col)),
            );
        }
        "grid-row" | "grid-column" => {
            let (a, b) = value
                .split_once('/')
                .unwrap_or_else(|| (value, omitted_grid_line(value)));
            emit(&format!("{name}-start"), a.trim());
            emit(&format!("{name}-end"), b.trim());
        }
        _ => emit(name, value),
    }
}

pub(super) fn physical(name: &str, rtl: bool) -> Option<String> {
    let (start, end) = if rtl {
        ("right", "left")
    } else {
        ("left", "right")
    };
    for (suffix, side) in [
        ("-inline-start", start),
        ("-inline-end", end),
        ("-block-start", "top"),
        ("-block-end", "bottom"),
    ] {
        if let Some(prefix) = name.strip_suffix(suffix) {
            if prefix == "inset" {
                return Some(side.into());
            }
            if matches!(prefix, "margin" | "padding") {
                return Some(format!("{prefix}-{side}"));
            }
        }
    }
    match name {
        "inline-size" => Some("width".into()),
        "block-size" => Some("height".into()),
        "min-inline-size" => Some("min-width".into()),
        "max-inline-size" => Some("max-width".into()),
        "min-block-size" => Some("min-height".into()),
        "max-block-size" => Some("max-height".into()),
        _ => None,
    }
}
