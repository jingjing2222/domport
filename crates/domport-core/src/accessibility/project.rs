use super::{action as a, names::*, state as s, *};
use crate::layout::Affine;
use std::collections::HashSet;

fn role(node: &NodeSnapshot, scroller: bool) -> Option<Role> {
    use Role::*;
    if let NodeKind::Text(value) = &node.kind {
        return (!value.trim().is_empty()).then_some(Text);
    }
    for token in attr(node, "role").split_ascii_whitespace() {
        return Some(match token {
            "none" | "presentation" if !node.attributes.contains_key("tabindex") => return None,
            "heading" => Heading,
            "button" => Button,
            "link" => Link,
            "img" => Image,
            "textbox" | "searchbox" => Editor,
            "checkbox" => Checkbox,
            "radio" => Radio,
            "switch" => Switch,
            "slider" | "spinbutton" => Slider,
            "progressbar" | "meter" => Progress,
            "group" | "navigation" | "region" | "main" | "form" | "dialog" => Group,
            "list" | "listbox" => List,
            "listitem" => ListItem,
            "status" => Status,
            "alert" => Alert,
            "tab" => Tab,
            "option" => Option,
            "combobox" => Combobox,
            _ => continue,
        });
    }
    Some(match tag(node) {
        "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => Heading,
        "button" | "summary" => Button,
        "a" if node.attributes.contains_key("href") => Link,
        "img" => Image,
        "textarea" => Editor,
        "input" => match attr(node, "type").to_ascii_lowercase().as_str() {
            "hidden" => return None,
            "checkbox" => Checkbox,
            "radio" => Radio,
            "range" => Slider,
            "button" | "submit" | "reset" | "image" | "file" => Button,
            _ => Editor,
        },
        "select" => Combobox,
        "option" => Option,
        "meter" | "progress" => Progress,
        "ul" | "ol" => List,
        "li" => ListItem,
        _ if scroller => Scroll,
        _ if attr(node, "aria-live") == "assertive" => Alert,
        _ if attr(node, "aria-live") == "polite" => Status,
        _ if node.attributes.contains_key("onclick") => Button,
        _ if node.attributes.contains_key("tabindex")
            || node.attributes.contains_key("aria-label")
            || node.attributes.contains_key("aria-labelledby") =>
        {
            Group
        }
        _ => return None,
    })
}

fn flags(doc: &Document, node: &NodeSnapshot, role: Role, disabled: bool) -> PortResult<u32> {
    let mut flags = 0;
    let has = |name| node.attributes.contains_key(name);
    let yes = |name| attr(node, name).eq_ignore_ascii_case("true");
    let input = tag(node) == "input";
    let checkbox = input && attr(node, "type").eq_ignore_ascii_case("checkbox");
    let native = checkbox || (input && attr(node, "type").eq_ignore_ascii_case("radio"));
    let option = tag(node) == "option" && doc.control_checked(node.id)?;
    // Native controls expose live properties. A checkbox can be both
    // checked and indeterminate, but the host must receive one state.
    let mixed = if native {
        checkbox && doc.control_indeterminate(node.id)?
    } else {
        match role {
            Role::Checkbox => attr(node, "aria-checked").eq_ignore_ascii_case("mixed"),
            Role::Button => attr(node, "aria-pressed").eq_ignore_ascii_case("mixed"),
            _ => false,
        }
    };
    let checked = if native {
        doc.control_checked(node.id)?
    } else {
        matches!(role, Role::Checkbox | Role::Radio | Role::Switch) && yes("aria-checked")
    };
    for (bit, active) in [
        (s::DISABLED, disabled),
        (
            s::SELECTED,
            yes("aria-selected") || (role == Role::Option && option),
        ),
        (s::CHECKED, checked && !mixed),
        (s::MIXED, mixed),
        (s::EXPANDED, yes("aria-expanded")),
        (s::COLLAPSED, attr(node, "aria-expanded") == "false"),
        (s::REQUIRED, has("required") || yes("aria-required")),
        (s::READ_ONLY, has("readonly") || yes("aria-readonly")),
        (
            s::SECURE,
            tag(node) == "input" && attr(node, "type").eq_ignore_ascii_case("password"),
        ),
        (
            s::MULTILINE,
            tag(node) == "textarea" || yes("aria-multiline"),
        ),
        (s::PRESSED, role == Role::Button && yes("aria-pressed")),
        (
            s::INVALID,
            !matches!(attr(node, "aria-invalid"), "" | "false"),
        ),
        (
            s::CURRENT,
            !matches!(attr(node, "aria-current"), "" | "false"),
        ),
        (
            s::POLITE,
            attr(node, "aria-live") == "polite" || role == Role::Status,
        ),
        (
            s::ASSERTIVE,
            attr(node, "aria-live") == "assertive" || role == Role::Alert,
        ),
    ] {
        if active {
            flags |= bit;
        }
    }
    if !tag(node).is_empty() && doc.matches(node.id, ":focus")? {
        flags |= s::FOCUSED;
    }
    Ok(flags)
}

fn actions(role: Role, flags: u32) -> u32 {
    if flags & s::DISABLED != 0 {
        return 0;
    }
    match role {
        Role::Editor => a::FOCUS,
        Role::Slider if flags & s::READ_ONLY == 0 => a::INCREMENT | a::DECREMENT,
        Role::Button
        | Role::Link
        | Role::Checkbox
        | Role::Radio
        | Role::Switch
        | Role::Tab
        | Role::Option
        | Role::Combobox => a::ACTIVATE,
        Role::Scroll => a::FORWARD | a::BACKWARD,
        _ => 0,
    }
}

fn value(
    doc: &Document,
    editors: &mut Editors,
    id: NodeId,
    role: Role,
    flags: u32,
) -> PortResult<String> {
    let node = doc.node_ref(id)?;
    // Keep secret text out of the accessibility transfer, even for controls
    // with an author-specified role. Native secure inputs own its display.
    if flags & s::SECURE != 0 {
        return Ok(String::new());
    }
    for key in ["aria-valuetext", "aria-valuenow"] {
        if let Some(value) = node.attributes.get(key) {
            return Ok(normalize(value));
        }
    }
    if matches!(role, Role::Editor | Role::Slider) && matches!(tag(node), "input" | "textarea") {
        return editors.value(doc, id);
    }
    if tag(node) == "select" {
        let mut selected = Vec::new();
        for option in doc.subtree(id)? {
            if tag(option) == "option" && doc.control_checked(option.id)? {
                selected.push(doc.text_content(option.id)?);
            }
        }
        return Ok(normalize(&selected.join(", ")));
    }
    if matches!(role, Role::Progress | Role::Slider) {
        return Ok(normalize(attr(node, "value")));
    }
    Ok(String::new())
}

fn union(left: Frame, right: Frame) -> Frame {
    if left.width <= 0. || left.height <= 0. {
        return right;
    }
    if right.width <= 0. || right.height <= 0. {
        return left;
    }
    let x = left.x.min(right.x);
    let y = left.y.min(right.y);
    Frame {
        x,
        y,
        width: (left.x + left.width).max(right.x + right.width) - x,
        height: (left.y + left.height).max(right.y + right.height) - y,
    }
}

fn fragments(doc: &mut Document, id: NodeId) -> PortResult<Vec<Frame>> {
    let Ok(layout) = doc.text_layout(id) else {
        return Ok(Vec::new());
    };
    let Some(transform) = doc.world_transform(id)? else {
        return Ok(Vec::new());
    };
    // W03's bidirectional fragments use UTF-16 offsets and CSS-local bounds.
    // Reuse that exact geometry, then apply the viewport transform once.
    Ok(layout
        .selection_rects(0..layout.utf16_length)?
        .into_iter()
        .take(4096)
        .map(|rect| {
            transform
                .compose(Affine::translation(rect.x, rect.y))
                .bounds(rect.width, rect.height)
        })
        .filter(|frame| frame.width > 0. && frame.height > 0.)
        .collect())
}

fn scroll_axes(root: bool, style: &crate::style::ComputedStyle) -> [bool; 2] {
    ["overflow-x", "overflow-y"].map(|axis| match style.get(axis) {
        "hidden" | "clip" => false,
        "auto" | "scroll" | "overlay" => true,
        _ => root,
    })
}

// Android's ScrollView rounds the range once in physical pixels. UIKit can
// move by fractional points. Never round the CSS endpoints separately.
fn scroll_page(
    doc: &mut Document,
    id: NodeId,
    axes: [bool; 2],
    integer_scroll: bool,
) -> PortResult<Option<[f32; 2]>> {
    if !axes[0] && !axes[1] {
        return Ok(None);
    }
    let [_, _, width, height, extent_x, extent_y] = doc.scroll_metrics(id)?;
    let scale = doc.viewport().scale;
    let reachable = |range: f32| range > 0. && (!integer_scroll || (range * scale).round() >= 1.);
    Ok(if axes[1] && height > 0. && reachable(extent_y - height) {
        Some([0., height])
    } else if axes[0] && width > 0. && reachable(extent_x - width) {
        Some([width, 0.])
    } else {
        None
    })
}

pub(super) fn page_for_action(
    doc: &mut Document,
    id: NodeId,
    integer_scroll: bool,
) -> PortResult<[f32; 2]> {
    let axes = scroll_axes(id == doc.body()?, doc.computed_style(id)?);
    scroll_page(doc, id, axes, integer_scroll)?.ok_or(PortError::Stale)
}

pub(super) fn entries(
    doc: &mut Document,
    editors: &mut Editors,
    integer_scroll: bool,
) -> PortResult<Vec<Entry>> {
    let Ok(body) = doc.body() else {
        return Ok(Vec::new());
    };
    let ids = doc.subtree(body)?.map(|node| node.id).collect::<Vec<_>>();
    let mut names = Names::index(doc, &ids)?;
    let mut aria_disabled = HashSet::new();
    let mut consumed = HashSet::new();
    let mut roles = Vec::new();
    let mut bounds = HashMap::new();
    let mut own = HashMap::new();
    // A pre-order walk sets inherited exclusions and semantic order. Mark
    // names as consumed without suppressing interactive descendants of labels.
    for &id in &ids {
        let node = doc.node_ref(id)?;
        let parent = node.parent.unwrap_or_default();
        let element = matches!(node.kind, NodeKind::Element(_));
        if names.hidden.contains(&parent)
            || node.attributes.contains_key("hidden")
            || node.attributes.contains_key("inert")
            || attr(node, "aria-hidden").eq_ignore_ascii_case("true")
            || matches!(tag(node), "script" | "style" | "template" | "noscript")
            || (tag(node) == "input" && attr(node, "type").eq_ignore_ascii_case("hidden"))
        {
            names.hidden.insert(id);
            continue;
        }
        let mut scroll = false;
        if element {
            let style = doc.computed_style(id)?;
            if style.get("display") == "none" {
                names.hidden.insert(id);
                continue;
            }
            if style.get("display") != "inline" {
                names.boundaries.insert(id);
            }
            if matches!(style.get("visibility"), "hidden" | "collapse") {
                names.invisible.insert(id);
            }
            let axes = scroll_axes(id == body, style);
            scroll = scroll_page(doc, id, axes, integer_scroll)?.is_some();
        }
        if !element && names.invisible.contains(&parent) {
            names.invisible.insert(id);
        }
        let frame = if names.invisible.contains(&id) {
            Frame::default()
        } else {
            doc.bounding_rect(id)?
        };
        own.insert(id, frame);
        bounds.insert(id, frame);
        let node = doc.node_ref(id)?;
        // ARIA describes the container's semantic state. HTML disabled
        // fieldsets instead affect form controls, with a first-legend
        // exception. Links and ordinary descendants remain actionable.
        let aria = attr(node, "aria-disabled");
        if aria.eq_ignore_ascii_case("true")
            || (aria_disabled.contains(&parent) && !aria.eq_ignore_ascii_case("false"))
        {
            aria_disabled.insert(id);
        }
        if names.invisible.contains(&id) {
            if consumed.contains(&parent) {
                consumed.insert(id);
            }
            continue;
        }
        let role = role(node, scroll);
        if consumed.contains(&parent)
            || tag(node) == "label"
            || role.is_some_and(|r| !matches!(r, Role::Group | Role::List | Role::Scroll))
        {
            consumed.insert(id);
        }
        let Some(role) = role else {
            continue;
        };
        if role == Role::Text && consumed.contains(&parent) {
            continue;
        }
        if role == Role::Option
            && node
                .parent
                .is_some_and(|p| doc.node_ref(p).is_ok_and(|n| tag(n) == "select"))
        {
            continue;
        }
        roles.push((id, role));
    }
    // A flattened element has no view. Its accessible rectangle is the union
    // of rendered descendants. This reverse walk also handles nested contents.
    for &id in ids.iter().rev() {
        if let Some(frame) = bounds.get(&id).copied()
            && let Some(parent) = doc.parent(id)?
            && let Some(old) = bounds.get_mut(&parent)
        {
            *old = union(*old, frame);
        }
    }
    let mut entries = Vec::new();
    for (id, role) in roles {
        let mut frame = own[&id];
        let view = doc.applied_view(id)?;
        if view.is_none() || frame.width <= 0. || frame.height <= 0. {
            frame = bounds[&id];
        }
        if frame.width <= 0. || frame.height <= 0. {
            continue;
        }
        let fragments = if role == Role::Text {
            fragments(doc, id)?
        } else {
            Vec::new()
        };
        if !fragments.is_empty() {
            frame = fragments.iter().copied().fold(Frame::default(), union);
        }
        let node = doc.node_ref(id)?;
        let name = names.name(doc, node, role)?;
        if name.is_empty() && matches!(role, Role::Text | Role::Image | Role::Group | Role::List) {
            continue;
        }
        let disabled = aria_disabled.contains(&id)
            || (!tag(node).is_empty() && doc.matches(id, ":disabled")?);
        let flags = flags(doc, node, role, disabled)?;
        let actions = actions(role, flags);
        entries.push(Entry {
            node: id,
            view,
            flags,
            actions,
            role,
            frame,
            fragments,
            value: value(doc, editors, id, role, flags)?,
            hint: names.hint(doc, node, &name)?,
            name,
        });
        if entries.len() > 16_384 {
            return Err(PortError::Quota);
        }
    }
    Ok(entries)
}
