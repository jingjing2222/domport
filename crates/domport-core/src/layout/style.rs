//! Conversion from W02's cascaded longhands to Taffy's CSS model.
use crate::{
    contract::{NodeKind, NodeSnapshot, Paragraph, PortError, PortResult, Viewport},
    style::{ComputedStyle, used_length},
    text::{LineProfile, NativeTextPort},
};
use std::collections::BTreeMap;
use taffy::prelude::{TaffyAuto, TaffyZero};
use taffy::{
    geometry::{Line, Point, Rect, Size},
    style::*,
};

impl LineProfile {
    fn resolved_height(css: &ComputedStyle, em: f32) -> Option<f32> {
        let raw = css.get("line-height");
        raw.parse::<f32>()
            .ok()
            .map(|n| n * em)
            .or_else(|| used_length(raw, em))
            .filter(|n| n.is_finite() && *n >= 0.)
    }

    /// Resolve only the line box. Normal leading comes from the shaped font.
    /// WK rounds down after resolving the CSS length, before device scaling.
    pub(super) fn line_height(self, css: &ComputedStyle) -> Option<f32> {
        let height = Self::resolved_height(css, css.font_size())?;
        Some(match self {
            Self::WebKit => height.floor(),
            Self::Fractional => height,
        })
    }

    // WebKit form controls use fractional layout units even when an ordinary
    // inline line box is integral. A unitless multiplier uses the font size
    // in those units. An already resolved CSS length is quantized just once.
    fn control_height(self, css: &ComputedStyle, minimum: f32) -> Option<f32> {
        match self {
            Self::Fractional => self.line_height(css),
            Self::WebKit => {
                let unit = |n: f32| (n * 64.).floor() / 64.;
                let line = Self::resolved_height(css, unit(css.font_size()))?;
                Some(unit(line).max(minimum))
            }
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) struct EditorMetrics {
    columns: f32,
    line: f32,
    pub(super) center_to_baseline: f32,
}

fn count(node: &NodeSnapshot, key: &str, default: u16) -> f32 {
    f32::from(
        node.attributes
            .get(key)
            .and_then(|s| s.trim().parse::<u16>().ok())
            .filter(|n| *n > 0)
            .unwrap_or(default),
    )
}

/// An input's preferred size comes from its typeface, not the current value
/// or placeholder. All fields in a document share the paragraph cache.
pub(crate) fn editor_metrics(
    node: &NodeSnapshot,
    css: &ComputedStyle,
    locale: &str,
    revision: u64,
    viewport: Viewport,
    text: &mut NativeTextPort,
) -> PortResult<Option<EditorMetrics>> {
    let NodeKind::Element(tag) = &node.kind else {
        return Ok(None);
    };
    if !matches!(tag.as_str(), "input" | "textarea")
        || !text.supports_typography()
        || css.font_size() <= 0.
        || (css.get("width") != "auto" && css.get("height") != "auto")
    {
        return Ok(None);
    }
    if tag == "input"
        && node.attributes.get("type").is_some_and(|kind| {
            matches!(
                kind.to_ascii_lowercase().as_str(),
                "hidden"
                    | "checkbox"
                    | "radio"
                    | "submit"
                    | "button"
                    | "reset"
                    | "range"
                    | "file"
                    | "image"
                    | "color"
            )
        })
    {
        return Ok(None);
    }
    let p = Paragraph {
        text: "0".into(),
        family: css.native_families(),
        size: css.font_size(),
        width: 1_000_000.,
        locale: locale.into(),
        rtl: css.get("direction") == "rtl",
        font_revision: revision,
    };
    let shape = text.layout_styled(&p, css.font_style())?;
    if shape.font_bounds(0).is_none() {
        return Ok(None);
    }
    let n = count(node, if tag == "textarea" { "cols" } else { "size" }, 20);
    let columns = if tag == "textarea" {
        shape.width() * n
    } else if let Some([average, maximum]) = shape.control_metrics {
        // Android fields reserve a full glyph box and (size - 1) advances.
        // Round the font's metrics at the actual pixel density before
        // converting back to the CSS coordinate system.
        let pixels = p.size * viewport.scale;
        let average = average * pixels;
        ((maximum * pixels).round() + (average.max(average.round()) * (n - 1.)).ceil())
            / viewport.scale
    } else {
        // The WebKit text field includes a pixel on either side of the
        // requested number of digit advances for caret movement.
        (shape.width() * n * 64.).ceil() / 64. + 2.
    };
    if !columns.is_finite() {
        return Err(PortError::Invalid);
    }
    Ok(Some(EditorMetrics {
        columns,
        line: shape.height(),
        center_to_baseline: shape.lines[0].baseline - shape.height() * 0.5,
    }))
}

/// Intrinsic dimensions for native controls with no authored size. A text
/// field's size is in average character widths, textarea rows use line boxes.
/// Leave buttons free to grow with their labels. Both layout paths use the
/// same metrics, independent of whether a native view is mounted yet.
pub(crate) fn control_size(
    node: &NodeSnapshot,
    css: &ComputedStyle,
    measured: Option<EditorMetrics>,
    basis: f32,
    profile: LineProfile,
) -> Option<(Option<f32>, f32)> {
    let NodeKind::Element(tag) = &node.kind else {
        return None;
    };
    if !matches!(tag.as_str(), "input" | "textarea" | "button" | "select") {
        return None;
    }
    let count = |key, default| count(node, key, default);
    let em = css.font_size().max(1.);
    let minimum = if tag == "input" {
        measured.map_or(0., |m| m.line)
    } else {
        0.
    };
    let line = profile.control_height(css, minimum).unwrap_or(1.25 * em);
    // Styled controls already specify their own chrome. Applying the host
    // fallback a second time makes a content-box input grow by two paddings.
    let inset: f32 = [
        "padding-top",
        "padding-bottom",
        "border-top-width",
        "border-bottom-width",
    ]
    .into_iter()
    .filter_map(|name| used_length(css.get(name), basis))
    .sum();
    let row_height = |rows: f32| {
        if inset == 0. && measured.is_none() {
            line * rows + 1.25 * em
        } else {
            let content = if css.get("line-height") == "normal" {
                measured.map_or(1.15 * em, |m| m.line)
            } else {
                line
            };
            content * rows
                + if css.get("box-sizing") == "border-box" {
                    inset
                } else {
                    0.
                }
        }
    };
    let columns = |n: f32| {
        measured.map_or((0.5 * n + 1.) * em, |m| {
            m.columns
                + if css.get("box-sizing") == "border-box" {
                    [
                        "padding-left",
                        "padding-right",
                        "border-left-width",
                        "border-right-width",
                    ]
                    .into_iter()
                    .filter_map(|name| used_length(css.get(name), basis))
                    .sum::<f32>()
                } else {
                    0.
                }
        })
    };
    match tag.as_str() {
        "input" => {
            let kind = node.attributes.get("type").map_or("", String::as_str);
            if kind.eq_ignore_ascii_case("checkbox") || kind.eq_ignore_ascii_case("radio") {
                Some((Some(em), em))
            } else {
                Some((Some(columns(count("size", 20))), row_height(1.)))
            }
        }
        "textarea" => Some((
            Some(columns(count("cols", 20))),
            row_height(count("rows", 2)),
        )),
        "select" => {
            let default = if node.attributes.contains_key("multiple") {
                4
            } else {
                1
            };
            Some((None, row_height(count("size", default))))
        }
        _ => Some((None, row_height(1.))),
    }
}

pub(super) fn needs_boxes(node: &NodeSnapshot, css: &ComputedStyle) -> bool {
    matches!(&node.kind,NodeKind::Element(name) if name=="img" || name=="iframe")
        || matches!(
            css.get("display"),
            "inline"
                | "inline-block"
                | "flex"
                | "inline-flex"
                | "inline flex"
                | "block flex"
                | "grid"
                | "inline-grid"
                | "inline grid"
                | "block grid"
                | "contents"
                | "-webkit-flex"
        )
        || css.get("position") != "static"
        || matches!(css.get("visibility"), "hidden" | "collapse")
        || !matches!(css.get("aspect-ratio"), "" | "auto")
        || !matches!(css.get("overflow-x"), "" | "visible")
        || !matches!(css.get("overflow-y"), "" | "visible")
        || establishes_fixed_block(css)
}

pub(super) fn establishes_fixed_block(css: &ComputedStyle) -> bool {
    // A specified transform, even an identity transform, establishes a new
    // containing block for fixed and absolutely positioned descendants.
    ["transform", "translate", "rotate", "scale"]
        .iter()
        .any(|k| !matches!(css.get(k), "" | "none"))
}

pub(super) fn resolve(
    node: &NodeSnapshot,
    css: &ComputedStyle,
    basis: Size<f32>,
    measured: Option<EditorMetrics>,
    profile: LineProfile,
) -> PortResult<Style> {
    let get = |name: &str| css.get(name);
    let dimension = |name: &str, axis: f32| {
        let raw = get(name);
        raw.parse()
            .ok()
            .or_else(|| used_length(raw, axis).map(Dimension::length))
            .unwrap_or(Dimension::AUTO)
    };
    let auto = |n: &str, axis: f32| {
        get(n)
            .parse()
            .ok()
            .or_else(|| used_length(get(n), axis).map(LengthPercentageAuto::length))
            .unwrap_or(LengthPercentageAuto::AUTO)
    };
    let length = |n: &str| {
        get(n)
            .parse()
            .ok()
            .or_else(|| used_length(get(n), basis.width).map(LengthPercentage::length))
            .unwrap_or(LengthPercentage::ZERO)
    };
    let overflow = |value: &str| match value {
        "auto" | "scroll" | "overlay" => Overflow::Scroll,
        "hidden" => Overflow::Hidden,
        "clip" => Overflow::Clip,
        _ => Overflow::Visible,
    };
    let ratio = |value: &str| {
        let raw = value.trim().strip_prefix("auto ").unwrap_or(value).trim();
        let (a, b) = raw.split_once('/').unwrap_or((raw, "1"));
        let n = a.trim().parse::<f32>().ok()? / b.trim().parse::<f32>().ok()?;
        (n.is_finite() && n > 0.).then_some(n)
    };
    let mut style = Style {
        display: match get("display") {
            "flex" | "inline-flex" | "inline flex" | "block flex" | "-webkit-flex" => Display::Flex,
            "grid" | "inline-grid" | "inline grid" | "block grid" => Display::Grid,
            "none" => Display::None,
            _ => Display::Block,
        },
        direction: if get("direction") == "rtl" {
            Direction::Rtl
        } else {
            Direction::Ltr
        },
        box_sizing: if get("box-sizing") == "border-box" {
            BoxSizing::BorderBox
        } else {
            BoxSizing::ContentBox
        },
        position: match get("position") {
            "absolute" => Position::Absolute,
            "fixed" => Position::Fixed,
            "relative" => Position::Relative,
            "sticky" => Position::Sticky,
            _ => Position::Static,
        },
        overflow: Point {
            x: overflow(get("overflow-x")),
            y: overflow(get("overflow-y")),
        },
        size: Size {
            width: dimension("width", basis.width),
            height: dimension("height", basis.height),
        },
        min_size: Size {
            width: auto("min-width", basis.width),
            height: auto("min-height", basis.height),
        },
        max_size: Size {
            width: auto("max-width", basis.width),
            height: auto("max-height", basis.height),
        },
        inset: Rect {
            left: auto("left", basis.width),
            right: auto("right", basis.width),
            top: auto("top", basis.height),
            bottom: auto("bottom", basis.height),
        },
        margin: Rect {
            left: auto("margin-left", basis.width),
            right: auto("margin-right", basis.width),
            top: auto("margin-top", basis.width),
            bottom: auto("margin-bottom", basis.width),
        },
        padding: Rect {
            left: length("padding-left"),
            right: length("padding-right"),
            top: length("padding-top"),
            bottom: length("padding-bottom"),
        },
        border: Rect {
            left: length("border-left-width"),
            right: length("border-right-width"),
            top: length("border-top-width"),
            bottom: length("border-bottom-width"),
        },
        aspect_ratio: ratio(get("aspect-ratio")),
        gap: Size {
            width: length("column-gap"),
            height: length("row-gap"),
        },
        align_items: get("align-items").parse().unwrap_or(AlignItems::NORMAL),
        align_self: get("align-self").parse().ok(),
        justify_items: get("justify-items").parse().unwrap_or(AlignItems::NORMAL),
        justify_self: get("justify-self").parse().ok(),
        align_content: get("align-content").parse().unwrap_or(AlignContent::NORMAL),
        justify_content: get("justify-content")
            .parse()
            .unwrap_or(AlignContent::NORMAL),
        flex_grow: get("flex-grow").parse().unwrap_or(0.),
        flex_shrink: get("flex-shrink").parse().unwrap_or(1.),
        flex_basis: dimension("flex-basis", basis.width),
        flex_direction: match get("flex-direction") {
            "column" => FlexDirection::Column,
            "column-reverse" => FlexDirection::ColumnReverse,
            "row-reverse" => FlexDirection::RowReverse,
            _ => FlexDirection::Row,
        },
        flex_wrap: get("flex-wrap").parse().unwrap_or(FlexWrap::NoWrap),
        grid_row: Line {
            start: placement(get("grid-row-start"))?,
            end: placement(get("grid-row-end"))?,
        },
        grid_column: Line {
            start: placement(get("grid-column-start"))?,
            end: placement(get("grid-column-end"))?,
        },
        ..Default::default()
    };
    if style.display == Display::Grid {
        let columns = tracks(get("grid-template-columns"))?;
        let rows = tracks(get("grid-template-rows"))?;
        style.grid_template_columns = columns.tracks;
        style.grid_template_column_names = columns.line_names;
        style.grid_template_rows = rows.tracks;
        style.grid_template_row_names = rows.line_names;
        style.grid_auto_columns = get("grid-auto-columns")
            .parse::<GridAutoTracks>()
            .unwrap_or_default()
            .0;
        style.grid_auto_rows = get("grid-auto-rows")
            .parse::<GridAutoTracks>()
            .unwrap_or_default()
            .0;
        style.grid_auto_flow = get("grid-auto-flow").parse().unwrap_or(GridAutoFlow::Row);
        style.grid_template_areas = areas(get("grid-template-areas"));
    }
    if let Some((width, height)) = control_size(node, css, measured, basis.width, profile) {
        if style.size.width.is_auto()
            && let Some(width) = width
        {
            style.size.width = Dimension::length(width);
        }
        if style.size.height.is_auto() {
            if matches!(&node.kind, NodeKind::Element(name) if name=="button") {
                if style.min_size.height.is_auto() {
                    style.min_size.height = LengthPercentageAuto::length(height);
                }
            } else {
                style.size.height = Dimension::length(height);
            }
        }
    }
    if matches!(&node.kind,NodeKind::Element(tag) if matches!(tag.as_str(),"img" | "svg" | "iframe"))
    {
        style.item_is_replaced = true;
        style.item_is_compressible_replaced = true;
        for (name, value) in [
            ("width", &mut style.size.width),
            ("height", &mut style.size.height),
        ] {
            if value.is_auto()
                && let Some(n) = node
                    .attributes
                    .get(name)
                    .and_then(|s| s.trim().parse::<f32>().ok())
                    .filter(|n| n.is_finite() && *n >= 0.)
            {
                *value = Dimension::length(n);
            }
        }
    }
    if matches!(&node.kind,NodeKind::Element(tag) if tag=="svg" || tag=="iframe") {
        if style.size.width.is_auto() {
            style.size.width = Dimension::length(300.);
        }
        if style.size.height.is_auto() {
            style.size.height = Dimension::length(150.);
        }
    }
    if style.position == Position::Static && establishes_fixed_block(css) {
        // Taffy's relative position establishes an absolute containing block.
        // Top/left declarations on a static CSS box still have no effect.
        style.position = Position::Relative;
        style.inset = Rect::AUTO;
    }
    Ok(style)
}

// Bound explicit and implicit grids before the occupancy allocation. The
// native algorithm uses signed 16-bit lines and multiplies both axis lengths.
const MAX_TRACKS: usize = 1024;
fn placement(raw: &str) -> PortResult<GridPlacement> {
    if raw
        .split_ascii_whitespace()
        .filter_map(|s| s.parse::<i64>().ok())
        .any(|n| n.unsigned_abs() > MAX_TRACKS as u64)
    {
        return Err(PortError::Quota);
    }
    Ok(raw.parse().unwrap_or_default())
}
type Tracks = GridTemplateTracks<String, GridTemplateComponent<String>>;
fn tracks(raw: &str) -> PortResult<Tracks> {
    if matches!(raw, "none" | "") {
        return Ok(Tracks::default());
    }
    // The Taffy parser accepts explicit units only, while CSS also permits a
    // unitless zero length in e.g. repeat(2, minmax(0, 1fr)).
    let mut normalized = String::new();
    let mut start = 0;
    for (at, ch) in raw.char_indices().chain(std::iter::once((raw.len(), ' '))) {
        if ch.is_ascii_whitespace() || matches!(ch, '(' | ')' | ',') {
            let token = &raw[start..at];
            normalized.push_str(if token == "0" { "0px" } else { token });
            normalized.push(ch);
            start = at + ch.len_utf8();
        }
    }
    let result: Tracks = normalized.parse().unwrap_or_default();
    let mut count = 0;
    let mut automatic = false;
    for track in &result.tracks {
        count += match track {
            GridTemplateComponent::Single(_) => 1,
            GridTemplateComponent::Repeat(repeat) => match repeat.count {
                RepetitionCount::Count(n) => usize::from(n) * repeat.tracks.len(),
                _ => {
                    if automatic {
                        return Ok(Tracks::default());
                    }
                    automatic = true;
                    repeat.tracks.len()
                }
            },
        };
        if count > MAX_TRACKS {
            return Err(PortError::Quota);
        }
    }
    Ok(result)
}
fn areas(raw: &str) -> Option<GridTemplateAreas<String>> {
    if !raw.contains(['\'', '"']) {
        return None;
    }
    let mut named = BTreeMap::<String, GridTemplateArea<String>>::new();
    let mut input = cssparser::Parser::new(raw);
    let mut width = 0;
    let mut height = 0;
    while !input.is_exhausted() {
        let row = input.expect_string().ok()?;
        let cells: Vec<_> = row.split_ascii_whitespace().collect();
        if cells.is_empty() || cells.len() > MAX_TRACKS || height >= MAX_TRACKS {
            return None;
        }
        if width != 0 && width != cells.len() {
            return None;
        }
        width = cells.len();
        for (idx, cell) in cells.into_iter().enumerate() {
            if cell.trim_matches('.').is_empty() {
                continue;
            }
            let x = idx as u16 + 1;
            let y = height as u16 + 1;
            let area = named
                .entry(cell.to_string())
                .or_insert_with(|| GridTemplateArea {
                    name: cell.into(),
                    row_start: y,
                    row_end: y + 1,
                    column_start: x,
                    column_end: x + 1,
                });
            area.row_end = area.row_end.max(y + 1);
            area.column_end = area.column_end.max(x + 1);
        }
        height += 1;
    }
    Some(GridTemplateAreas {
        areas: named.into_values().collect(),
        row_count: height as u16,
        column_count: width as u16,
    })
}
