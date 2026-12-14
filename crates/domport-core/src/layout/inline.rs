use super::*;
use taffy::prelude::TaffyAuto;
use taffy::style::{AlignContent, AlignItems, FlexWrap, LengthPercentageAuto};

/// A contiguous run of inline-level children in block flow participates
/// in one wrapping line context. These helpers are internal Taffy nodes.
/// They never become DOM nodes, native views, scroll parents or hit targets.
pub(super) struct Lines {
    pub member: Vec<Option<NodeId>>,
    pub styles: HashMap<NodeId, Style>,
}

impl Lines {
    pub fn collect(plan: &mut [Plan], tree: &Tree, inputs: &mut Inputs<'_>) -> PortResult<Self> {
        let can_shape = inputs.text.available();
        let mut lines = Self {
            member: vec![None; plan.len()],
            styles: HashMap::new(),
        };
        for parent in 1..plan.len() {
            if plan[parent].style.display != Display::Block || plan[parent].children.is_empty() {
                continue;
            }
            let pid = plan[parent].id;
            let inline = |idx: usize| {
                let child = &plan[idx];
                if child.parent != Some(pid)
                    || child.anchor.is_some()
                    || matches!(child.style.position, Position::Fixed | Position::Absolute)
                    // The legacy host has no intrinsic text advances. Keep
                    // the block fallback for unsized runs there instead of
                    // shrinking controls and links to zero-width tap targets.
                    || (!can_shape && child.style.size.width.is_auto())
                {
                    return false;
                }
                let node = &tree.nodes[&child.id];
                match &node.kind {
                    NodeKind::Text(_) => true,
                    NodeKind::Element(tag) => {
                        !matches!(tag.as_str(), "br" | "wbr" | "svg")
                            && matches!(
                                tree.style(node.id, "display"),
                                "inline"
                                    | "inline-block"
                                    | "inline-flex"
                                    | "inline-grid"
                                    | "inline flex"
                                    | "inline grid"
                            )
                    }
                    _ => false,
                }
            };
            for run in plan[parent].children.split(|&i| !inline(i)) {
                let Some(&first) = run.first() else { continue };
                // A lone paragraph already owns a native wrapping context.
                if run.len() == 1 && matches!(tree.nodes[&plan[first].id].kind, NodeKind::Text(_)) {
                    continue;
                }
                let key = u64::MAX - plan[first].id;
                let direction = plan[parent].style.direction;
                let justify_content = match tree.style(pid, "text-align") {
                    "center" => AlignContent::CENTER,
                    "end" => AlignContent::END,
                    "right" if tree.style(pid, "direction") != "rtl" => AlignContent::END,
                    "left" if tree.style(pid, "direction") == "rtl" => AlignContent::END,
                    _ => AlignContent::START,
                };
                let nowrap = matches!(tree.style(pid, "white-space"), "pre" | "nowrap");
                // The collapsed separator belongs between inline atoms.
                // Let the line breaker discard it at both edges of a wrap.
                let mut gap = Size {
                    width: taffy::style::LengthPercentage::length(0.),
                    height: taffy::style::LengthPercentage::length(0.),
                };
                if can_shape
                    && run.len() > 1
                    && run[1..].iter().all(|&idx| plan[idx].space_before)
                    && let Some(style) = tree.css(pid)
                    && style.font_size() > 0.
                {
                    let text = Paragraph {
                        text: " ".into(),
                        family: style.native_families(),
                        size: style.font_size(),
                        width: 1_000_000.,
                        locale: tree.language(pid).into(),
                        rtl: style.get("direction") == "rtl",
                        font_revision: inputs.revision,
                    };
                    let space = inputs.text.layout_styled(&text, style.font_style())?;
                    let advance = space
                        .clusters
                        .first()
                        .map_or(0., |glyph| (glyph.trailing - glyph.leading).abs());
                    gap.width = taffy::style::LengthPercentage::length(advance);
                }
                lines.styles.insert(
                    key,
                    Style {
                        display: Display::Flex,
                        gap,
                        direction,
                        justify_content,
                        align_items: if inputs.text.supports_typography() {
                            AlignItems::BASELINE
                        } else {
                            AlignItems::CENTER
                        },
                        align_content: AlignContent::START,
                        flex_wrap: if nowrap {
                            FlexWrap::NoWrap
                        } else {
                            FlexWrap::Wrap
                        },
                        ..Default::default()
                    },
                );
                for &idx in run {
                    lines.member[idx] = Some(key)
                }
            }
        }
        // A split inline participates in the outer line on every fragment.
        // A minimum on its box alone only protects the combined height.
        // Plans are parent-first. Atomic boxes and out-of-flow children
        // establish a boundary and never forward a strut to their text.
        let profile = inputs.text.line_profile();
        let mut struts = HashMap::<NodeId, f32>::new();
        for (index, p) in plan.iter_mut().enumerate() {
            let outer = p.parent.and_then(|id| struts.get(&id)).copied();
            if let Some(Content::Text { min_line, .. }) = &mut p.content {
                *min_line = outer.unwrap_or_default();
            }
            if lines.member[index].is_none() {
                continue;
            }
            if let NodeKind::Element(tag) = &tree.nodes[&p.id].kind
                && Self::ordinary_inline(tree, p.id, tag)
            {
                let parent = p
                    .parent
                    .and_then(|id| tree.css(id))
                    .and_then(|css| profile.line_height(css));
                if let Some(height) = outer.into_iter().chain(parent).reduce(f32::max) {
                    struts.insert(p.id, height);
                }
            }
            Self::prepare(&mut p.style, tree, p.id, p.content.is_some(), profile);
        }
        Ok(lines)
    }

    fn ordinary_inline(tree: &Tree, id: NodeId, tag: &str) -> bool {
        !tag.is_empty()
            && tree.style(id, "display") == "inline"
            && !matches!(
                tag,
                "img"
                    | "iframe"
                    | "object"
                    | "svg"
                    | "video"
                    | "input"
                    | "button"
                    | "select"
                    | "textarea"
                    | "canvas"
                    | "audio"
                    | "embed"
            )
    }

    pub fn prepare(
        style: &mut Style,
        tree: &Tree,
        id: NodeId,
        measured: bool,
        profile: crate::text::LineProfile,
    ) {
        let vertical_align = tree.style(id, "vertical-align");
        let tag = match &tree.nodes[&id].kind {
            NodeKind::Element(tag) => tag.as_str(),
            _ => "",
        };
        if Self::ordinary_inline(tree, id, tag) {
            // Vertical margins on non-replaced inlines do not advance
            // the line. Its minimum height comes from the parent strut.
            style.margin.top = LengthPercentageAuto::length(0.);
            style.margin.bottom = LengthPercentageAuto::length(0.);
            if style.min_size.height.is_auto()
                && let Some(parent) = tree.nodes[&id].parent.and_then(|p| tree.css(p))
                && let Some(h) = profile.line_height(parent)
            {
                style.min_size.height = LengthPercentageAuto::length(h);
                style.align_content = AlignContent::CENTER;
            }
        }
        // 'flex' on an inline sibling has no effect outside an authored
        // flex container. Replaced elements retain their intrinsic size.
        style.flex_grow = 0.;
        style.flex_basis = Dimension::AUTO;
        style.align_self = match vertical_align {
            "middle" => Some(AlignItems::CENTER),
            "top" => Some(AlignItems::START),
            "bottom" => Some(AlignItems::END),
            _ if tag == "input" && !measured => Some(AlignItems::CENTER),
            _ => None,
        };
        if style.size.width.is_auto() {
            style.flex_shrink = 1.;
            if style.min_size.width.is_auto() {
                style.min_size.width = LengthPercentageAuto::length(0.);
            }
        } else {
            style.flex_shrink = 0.;
        }
    }

    pub fn group(
        &self,
        children: &[usize],
        keys: &[taffy::NodeId],
        nodes: &HashMap<NodeId, taffy::NodeId>,
        layout: &mut TaffyTree<Content>,
    ) -> PortResult<Vec<taffy::NodeId>> {
        let mut result = Vec::with_capacity(keys.len());
        let mut start = 0;
        while start < children.len() {
            let Some(id) = self.member[children[start]] else {
                result.push(keys[start]);
                start += 1;
                continue;
            };
            let mut end = start + 1;
            while end < children.len() && self.member[children[end]] == Some(id) {
                end += 1
            }
            let row = nodes[&id];
            layout
                .set_children(row, &keys[start..end])
                .map_err(internal)?;
            result.push(row);
            start = end;
        }
        Ok(result)
    }
}

impl Engine {
    /// A non-replaced inline's own box wraps the native font metrics,
    /// while its parent still advances by complete CSS line boxes. Walk
    /// inner spans first so nested inline tags inherit the same edges.
    pub(super) fn inline_bounds(
        &mut self,
        tree: &Tree,
        plan: &[Plan],
        lines: &Lines,
    ) -> PortResult<()> {
        let mut spans = vec![false; plan.len()];
        for (index, node) in plan.iter().enumerate().rev() {
            if lines.member[index].is_none()
                || node.children.is_empty()
                || tree.style(node.id, "display") != "inline"
            {
                continue;
            }
            let mut top = f32::INFINITY;
            let mut bottom = f32::NEG_INFINITY;
            for &i in &node.children {
                let child = &plan[i];
                if child.parent != Some(node.id)
                    || matches!(child.style.position, Position::Absolute | Position::Fixed)
                {
                    continue;
                }
                let item = &self.boxes[&child.id];
                if let Some(text) = &item.paragraph
                    && text.font_bounds(0).is_some()
                {
                    for line in 0..text.lines.len() {
                        if let Some(bounds) = text.font_bounds(line) {
                            top = top.min(item.frame.y + bounds.y);
                            bottom = bottom.max(item.frame.y + bounds.y + bounds.height);
                        }
                    }
                } else if spans[i] {
                    top = top.min(item.frame.y);
                    bottom = bottom.max(item.frame.y + item.frame.height);
                }
            }
            if bottom <= top {
                continue;
            }
            let layout = self.layout.layout(self.keys[&node.id]).map_err(internal)?;
            top -= layout.padding.top + layout.border.top;
            bottom += layout.padding.bottom + layout.border.bottom;
            let item = self.boxes.get_mut(&node.id).unwrap();
            let dy = top - item.frame.y;
            let height = bottom - top;
            item.frame.y = top;
            item.frame.height = height;
            item.local.y += dy;
            item.local.height = height;
            item.client[1] = height - layout.border.top - layout.border.bottom;
            item.extent[1] = item.client[1] + layout.scroll_height();
            spans[index] = true;
            if let Some(style) = tree.css(node.id) {
                item.matrix = Affine::for_style(style, item.local);
            }
            // The children keep their natural line positions in the parent
            // formatting context, including when the leading is negative.
            for &i in &node.children {
                let child = self.boxes.get_mut(&plan[i].id).unwrap();
                if child.parent == Some(node.id) {
                    child.local.y -= dy;
                }
            }
        }
        Ok(())
    }

    /// An empty inline contributes an insertion position to its current
    /// line. Taffy's block fallback would put it below the preceding atom.
    pub(super) fn inline_markers(&mut self, tree: &Tree) {
        for &parent in &self.order {
            let content = &tree.nodes[&parent].children;
            if content.len() < 2
                || !matches!(
                    tree.style(parent, "display"),
                    "block" | "inline" | "inline-block" | "list-item"
                )
            {
                continue;
            }
            let mut end = None;
            for &id in content {
                let Some(item) = self.boxes.get(&id) else {
                    continue;
                };
                if item.parent != Some(parent)
                    || matches!(tree.style(id, "position"), "absolute" | "fixed")
                {
                    continue;
                }
                let node = &tree.nodes[&id];
                match tree.style(id, "display") {
                    "inline-block" | "inline-grid" | "inline-flex" => {
                        let rtl = tree.style(parent, "direction") == "rtl";
                        let offset = if rtl { 0. } else { item.local.width };
                        end = Some((item.local.x + offset, item.local.y));
                    }
                    "inline"
                        if node.children.is_empty()
                            && matches!(&node.kind, NodeKind::Element(tag) if !matches!(tag.as_str(),"img"|"svg"|"iframe"|"object"|"embed"|"canvas"|"video"|"audio"|"br"|"wbr")) =>
                    {
                        if let Some((x, y)) = end {
                            let base = self.boxes[&parent].frame;
                            let item = self.boxes.get_mut(&id).unwrap();
                            item.local = Frame {
                                x,
                                y,
                                width: 0.,
                                height: item.local.height,
                            };
                            item.frame = Frame {
                                x: base.x + x,
                                y: base.y + y,
                                ..item.local
                            };
                            item.client[0] = 0.;
                            item.extent[0] = 0.;
                        }
                    }
                    _ => end = None,
                }
            }
        }
    }
}
