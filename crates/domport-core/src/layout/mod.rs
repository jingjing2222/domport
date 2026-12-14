//! CSS box generation, intrinsic measurement and viewport geometry. Taffy
//! retains its caches across style edits. DOM identity stays with Document.
mod images;
mod inline;
mod measure;
mod style;
mod svg;
mod transform;

use crate::{
    block::{color, hidden, input_view},
    contract::*,
    dom::{HOST_ROOT, Tree},
    mount::Scene,
    text::{NativeTextPort, ParagraphLayout},
};
pub(crate) use images::Images;
pub use images::{ImageBackend, ImageRequest, ImageSize, MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS};
pub(crate) use measure::Content;
use std::{
    collections::{HashMap, HashSet},
    rc::Rc,
};
pub(crate) use style::{EditorMetrics, control_size, editor_metrics};
use taffy::{
    TaffyTree,
    geometry::Size,
    style::{AvailableSpace, Dimension, Display, Position, Style},
};
pub use transform::Affine;

#[cfg(test)]
#[path = "../../../../tests/layout/boxes.rs"]
mod tests;

pub(crate) fn required(tree: &Tree, id: NodeId) -> bool {
    tree.is_svg(id)
        || tree
            .css(id)
            .is_some_and(|css| style::needs_boxes(&tree.nodes[&id], css))
}

pub(crate) struct Inputs<'a> {
    pub document: DocumentId,
    pub viewport: Viewport,
    pub text: &'a mut NativeTextPort,
    pub revision: u64,
    pub images: &'a mut Images,
    pub native_scroll: bool,
}
pub(crate) struct Engine {
    layout: TaffyTree<Content>,
    keys: HashMap<NodeId, taffy::NodeId>,
    anchors: HashMap<NodeId, taffy::NodeId>,
    topology: Vec<Topology>,
    order: Vec<NodeId>,
    boxes: HashMap<NodeId, BoxRecord>,
    scroll: HashMap<NodeId, (f32, f32)>,
    root: Option<NodeId>,
    extended: bool,
    native_scroll: bool,
}
impl Default for Engine {
    fn default() -> Self {
        Self {
            layout: TaffyTree::new(),
            keys: HashMap::new(),
            anchors: HashMap::new(),
            topology: Vec::new(),
            order: Vec::new(),
            boxes: HashMap::new(),
            scroll: HashMap::new(),
            root: None,
            extended: false,
            native_scroll: false,
        }
    }
}
#[derive(PartialEq)]
struct Topology {
    id: NodeId,
    parent: Option<NodeId>,
    anchor: Option<NodeId>,
    order: i32,
    display: Display,
    line: Option<NodeId>,
}
struct Plan {
    id: NodeId,
    parent: Option<NodeId>,
    space_before: bool,
    anchor: Option<NodeId>,
    order: i32,
    style: Style,
    content: Option<Content>,
    children: Vec<usize>,
}

/// A non-painting out-of-flow placeholder at the authored insertion point.
/// Taffy computes its static position in the original formatting context,
/// in viewport coordinates, independent of intermediate scroll positions.
fn static_anchor(style: &Style, size: Size<f32>) -> Style {
    Style {
        position: Position::Fixed,
        direction: style.direction,
        align_self: style.align_self,
        justify_self: style.justify_self,
        margin: style.margin,
        size: Size {
            width: Dimension::length(size.width),
            height: Dimension::length(size.height),
        },
        ..Default::default()
    }
}
fn auto_axes(style: &Style) -> [bool; 2] {
    let i = style.inset;
    [
        i.left.is_auto() && i.right.is_auto(),
        i.top.is_auto() && i.bottom.is_auto(),
    ]
}
#[derive(Default)]
struct BoxRecord {
    parent: Option<NodeId>,
    // Both offsets and local transforms are relative to the nearest box parent.
    frame: Frame,
    local: Frame,
    matrix: Affine,
    world: Affine,
    client: [f32; 2],
    client_origin: [f32; 2],
    extent: [f32; 2],
    clipped: [bool; 2],
    scrollable: [bool; 2],
    sticky: Option<[Option<f32>; 4]>,
    correction: (f32, f32),
    fixed: bool,
    visible: bool,
    pointer: bool,
    image: Option<u64>,
    paragraph: Option<Rc<ParagraphLayout>>,
}

fn internal(_: taffy::TaffyError) -> PortError {
    PortError::Invalid
}
fn finite(frame: Frame) -> bool {
    [frame.x, frame.y, frame.width, frame.height]
        .iter()
        .all(|x| x.is_finite())
        && frame.width >= 0.
        && frame.height >= 0.
}
impl Engine {
    pub(crate) fn update(
        &mut self,
        tree: &Tree,
        root: NodeId,
        inputs: &mut Inputs<'_>,
    ) -> PortResult<usize> {
        let profile = inputs.text.line_profile();
        let viewport = Size {
            width: inputs.viewport.width,
            height: inputs.viewport.height,
        };
        let mut plan = vec![Plan {
            id: 0,
            parent: None,
            space_before: false,
            anchor: None,
            order: 0,
            style: Style {
                display: Display::Block,
                size: Size {
                    width: Dimension::length(viewport.width),
                    height: Dimension::length(viewport.height),
                },
                ..Default::default()
            },
            content: None,
            children: Vec::new(),
        }];
        let lang = tree
            .ancestors(root)
            .skip(1)
            .find_map(|id| tree.nodes[&id].attributes.get("lang"))
            .map_or("", |tag| Tree::language_tag(tag));
        let mut pending = vec![(root, 0_usize, lang, 1_usize, None::<usize>)];
        let mut depth = 1;
        let mut adjustable = vec![];
        let mut adjustable_editors = HashMap::new();
        let mut pending_spaces = HashSet::new();
        while let Some((id, parent, language, level, mut fixed_block)) = pending.pop() {
            #[cfg(feature = "engine-probe")]
            crate::counters::record(|c| c.layout_visits += 1);
            let node = &tree.nodes[&id];
            if hidden(tree, node) {
                continue;
            }
            let locale = node
                .attributes
                .get("lang")
                .map_or(language, |tag| Tree::language_tag(tag));
            let css = tree.css(id);
            let contents = id != root && css.is_some_and(|s| s.get("display") == "contents");
            let mut index = parent;
            if !contents {
                let mut content = None;
                let fixed = css.is_some_and(|s| s.get("position") == "fixed");
                // Viewport-fixed candidates keep their static-position anchor
                // in Taffy, which resolves their final location at the root.
                // A transformed ancestor instead claims the box, even across
                // intervening positioned or scrolling elements.
                let basis_index = if fixed {
                    fixed_block.unwrap_or(0)
                } else {
                    parent
                };
                let authored_parent = parent;
                let parent = if fixed {
                    fixed_block.unwrap_or(parent)
                } else {
                    parent
                };
                let mut style = if let Some(css) = css {
                    let basis = self
                        .boxes
                        .get(&plan[basis_index].id)
                        .map_or(viewport, |b| Size {
                            width: b.client[0],
                            height: b.client[1],
                        });
                    let editor = editor_metrics(
                        node,
                        css,
                        locale,
                        inputs.revision,
                        inputs.viewport,
                        inputs.text,
                    )?;
                    if let Some(metrics) = editor
                        && matches!(&node.kind, NodeKind::Element(tag) if tag == "input")
                    {
                        content = Some(Content::Editor {
                            center_to_baseline: metrics.center_to_baseline,
                        });
                    }
                    if css.properties().any(|(_, v)| v.starts_with("calc(")) {
                        adjustable.push((plan.len(), basis_index));
                        if let Some(metrics) = editor {
                            adjustable_editors.insert(id, metrics);
                        }
                    }
                    style::resolve(node, css, basis, editor, profile)?
                } else {
                    Style {
                        display: Display::Block,
                        ..Default::default()
                    }
                };
                if fixed && fixed_block.is_some() {
                    style.position = Position::Absolute;
                }
                match &node.kind {
                    NodeKind::Text(value) => {
                        let css = node
                            .parent
                            .and_then(|n| tree.css(n))
                            .ok_or(PortError::Hierarchy)?;
                        if value
                            .bytes()
                            .all(|b| matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 12))
                            && !matches!(
                                css.get("white-space"),
                                "pre" | "pre-wrap" | "break-spaces"
                            )
                        {
                            pending_spaces.insert(parent);
                            continue;
                        }
                        if inputs.text.available() {
                            content = Content::text(value, css, locale, inputs.revision, profile)
                        }
                    }
                    NodeKind::Element(tag) if tag == "img" => {
                        if let Some(source) = node.attributes.get("src") {
                            inputs.images.local(inputs.document, id, source);
                        }
                        if let Some((_, size)) = inputs.images.intrinsic(id) {
                            style
                                .aspect_ratio
                                .get_or_insert(size.width as f32 / size.height as f32);
                            if style.size.width.is_auto() && style.size.height.is_auto() {
                                style.size.width = Dimension::length(size.width as f32);
                            }
                            content = Some(Content::Image(size));
                        }
                    }
                    _ => {}
                }
                let order = css
                    .and_then(|s| s.get("order").parse::<i32>().ok())
                    .unwrap_or(0);
                index = plan.len();
                if css.is_some_and(style::establishes_fixed_block) {
                    fixed_block = Some(index);
                }
                let anchor = if parent != authored_parent && auto_axes(&style).contains(&true) {
                    plan[authored_parent].children.push(index);
                    Some(plan[authored_parent].id)
                } else {
                    None
                };
                plan[parent].children.push(index);
                plan.push(Plan {
                    id,
                    parent: Some(plan[parent].id),
                    space_before: pending_spaces.remove(&parent),
                    anchor,
                    style,
                    order,
                    content,
                    children: vec![],
                });
                depth = depth.max(level);
            }
            let next_level = level + usize::from(!contents);
            pending.extend(
                node.children
                    .iter()
                    .rev()
                    .map(|id| (*id, index, locale, next_level, fixed_block)),
            );
        }
        if plan.len() == 1 {
            self.boxes.clear();
            self.root = None;
            self.order.clear();
            self.topology.clear();
            return Ok(1);
        }
        let lines = inline::Lines::collect(&mut plan, tree, inputs)?;
        // Each anonymous row adds at most one stack frame on a DOM edge.
        depth += lines.styles.len().min(depth);
        // Grid has the largest stack frames. Measurements of an unoptimized
        // arm64 build give 25 KiB/level. Leave headroom for a native measure.
        let stack = (depth + 2)
            .checked_mul(40 * 1024)
            .and_then(|n| n.checked_add(256 * 1024))
            .ok_or(PortError::Quota)?;
        if stack > 64 << 20 {
            return Err(PortError::Quota);
        }
        // Child order is conditional on the parent's display. A mode change
        // must also unsort previously ordered children when returning to block.
        let topology: Vec<_> = plan
            .iter()
            .enumerate()
            .map(|(index, p)| Topology {
                id: p.id,
                parent: p.parent,
                anchor: p.anchor,
                order: p.order,
                display: p.style.display,
                line: lines.member[index],
            })
            .collect();
        let rebuild = topology != self.topology;
        let mut visits = 0;
        // Updating a leaf also walks Taffy's parent cache chain.
        stacker::maybe_grow(stack, stack, || -> PortResult<()> {
            if rebuild {
                self.layout.clear();
                self.layout.disable_rounding();
                self.keys.clear();
                self.anchors.clear();
                for (&line, style) in &lines.styles {
                    let key = self.layout.new_leaf(style.clone()).map_err(internal)?;
                    self.keys.insert(line, key);
                }
                for p in &plan {
                    let key = self.layout.new_leaf(p.style.clone()).map_err(internal)?;
                    if let Some(content) = p.content.clone() {
                        self.layout
                            .set_node_context(key, Some(content))
                            .map_err(internal)?
                    }
                    self.keys.insert(p.id, key);
                    if p.anchor.is_some() {
                        let marker = self
                            .layout
                            .new_leaf(static_anchor(&p.style, Size::ZERO))
                            .map_err(internal)?;
                        self.anchors.insert(p.id, marker);
                    }
                }
                for index in (0..plan.len()).rev() {
                    if plan[index].children.is_empty() {
                        continue;
                    }
                    let mut children = std::mem::take(&mut plan[index].children);
                    if matches!(plan[index].style.display, Display::Flex | Display::Grid) {
                        children.sort_by_key(|idx| plan[*idx].order);
                    }
                    let keys: Vec<_> = children
                        .iter()
                        .map(|idx| {
                            let child = &plan[*idx];
                            if child.anchor == Some(plan[index].id) {
                                self.anchors[&child.id]
                            } else {
                                self.keys[&child.id]
                            }
                        })
                        .collect();
                    let grouped = if children.iter().any(|&i| lines.member[i].is_some()) {
                        lines.group(&children, &keys, &self.keys, &mut self.layout)?
                    } else {
                        keys
                    };
                    self.layout
                        .set_children(self.keys[&plan[index].id], &grouped)
                        .map_err(internal)?;
                    children.retain(|idx| plan[*idx].parent == Some(plan[index].id));
                    plan[index].children = children;
                }
                // Traverse the same stable sibling order used for layout.
                // Keep each subtree intact so a descendant cannot escape
                // its parent's paint position. The synthetic root has no view.
                self.order.clear();
                let mut pending = vec![0usize];
                while let Some(index) = pending.pop() {
                    if index != 0 {
                        self.order.push(plan[index].id);
                    }
                    pending.extend(plan[index].children.iter().rev());
                }
                visits = plan.len() - 1;
                self.topology = topology;
            } else {
                for (&line, style) in &lines.styles {
                    let key = self.keys[&line];
                    if self.layout.style(key).map_err(internal)? != style {
                        self.layout
                            .set_style(key, style.clone())
                            .map_err(internal)?;
                    }
                }
                for p in &plan {
                    let key = self.keys[&p.id];
                    let mut changed = false;
                    if self.layout.style(key).map_err(internal)? != &p.style {
                        self.layout
                            .set_style(key, p.style.clone())
                            .map_err(internal)?;
                        changed = true;
                    }
                    if self.layout.get_node_context(key) != p.content.as_ref() {
                        self.layout
                            .set_node_context(key, p.content.clone())
                            .map_err(internal)?;
                        changed = true;
                    }
                    visits += usize::from(changed);
                }
            }
            Ok(())
        })?;
        let dimensions = Size {
            width: AvailableSpace::Definite(viewport.width),
            height: AvailableSpace::Definite(viewport.height),
        };
        let mut measurements = measure::Measurements::default();
        for pass in 0..=adjustable.len().min(8) {
            if let Err(error) = measurements.solve(
                &mut self.layout,
                self.keys[&0],
                dimensions,
                stack,
                inputs.text,
            ) {
                self.topology.clear();
                return Err(error);
            }
            if pass >= adjustable.len().min(8) {
                break;
            }
            let mut changed = false;
            for &(idx, parent) in &adjustable {
                let basis = self
                    .layout
                    .layout(self.keys[&plan[parent].id])
                    .map_err(internal)?
                    .content_box_size();
                let id = plan[idx].id;
                let key = self.keys[&id];
                let css = tree.css(id).ok_or(PortError::NotFound)?;
                let mut resolved = style::resolve(
                    &tree.nodes[&id],
                    css,
                    basis,
                    adjustable_editors.get(&id).copied(),
                    profile,
                )?;
                resolved.position = plan[idx].style.position;
                if lines.member[idx].is_some() {
                    inline::Lines::prepare(
                        &mut resolved,
                        tree,
                        id,
                        plan[idx].content.is_some(),
                        profile,
                    );
                }
                if *self.layout.style(key).map_err(internal)? != resolved {
                    stacker::maybe_grow(stack, stack, || self.layout.set_style(key, resolved))
                        .map_err(internal)?;
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }
        // Static alignment (center, end, or RTL) needs the actual used size.
        // Re-solve only when that size or the alignment of an anchor changes.
        let mut realign = false;
        for (&id, &marker) in &self.anchors {
            let key = self.keys[&id];
            let anchor = static_anchor(
                self.layout.style(key).map_err(internal)?,
                self.layout.layout(key).map_err(internal)?.size,
            );
            if self.layout.style(marker).map_err(internal)? != &anchor {
                stacker::maybe_grow(stack, stack, || self.layout.set_style(marker, anchor))
                    .map_err(internal)?;
                realign = true;
            }
        }
        if realign
            && let Err(error) = measurements.solve(
                &mut self.layout,
                self.keys[&0],
                dimensions,
                stack,
                inputs.text,
            )
        {
            self.topology.clear();
            return Err(error);
        }
        self.root = Some(root);
        self.boxes.clear();
        self.extended = inputs.images.enabled();
        self.native_scroll = inputs.native_scroll;
        let mut has_metrics = false;
        for (index, p) in plan.iter().enumerate().skip(1) {
            let id = p.id;
            let key = self.keys[&id];
            let layout = *self.layout.layout(key).map_err(internal)?;
            let mut local = Frame {
                x: layout.location.x,
                y: layout.location.y,
                width: layout.size.width,
                height: layout.size.height,
            };
            // Anonymous line boxes participate in layout only. Fold their
            // offset into the authored parent's coordinate space once.
            if let Some(row) = lines.member[index] {
                let origin = self
                    .layout
                    .layout(self.keys[&row])
                    .map_err(internal)?
                    .location;
                local.x += origin.x;
                local.y += origin.y;
            }
            if let Some(&marker) = self.anchors.get(&id) {
                let anchor = self.layout.layout(marker).map_err(internal)?.location;
                let base = self.boxes[&p.parent.ok_or(PortError::Hierarchy)?].frame;
                let [x, y] = auto_axes(&p.style);
                if x {
                    local.x = anchor.x - base.x
                }
                if y {
                    local.y = anchor.y - base.y
                }
            }
            if !finite(local) {
                return Err(PortError::Invalid);
            }
            let css = tree.css(id);
            let fixed = p.style.position == Position::Fixed;
            let parent = if fixed && id != root {
                Some(root)
            } else {
                p.parent.filter(|n| *n != 0)
            };
            let mut frame = local;
            if !fixed && let Some(parent) = parent {
                frame.x += self.boxes[&parent].frame.x;
                frame.y += self.boxes[&parent].frame.y;
            }
            let matrix = css.map_or(Affine::IDENTITY, |s| Affine::for_style(s, local));
            let mut clipped = ["overflow-x", "overflow-y"]
                .map(|name| css.is_some_and(|s| !matches!(s.get(name), "visible" | "")));
            let mut scrollable = ["overflow-x", "overflow-y"].map(|name| {
                css.is_some_and(|s| matches!(s.get(name), "auto" | "hidden" | "scroll" | "overlay"))
            });
            let mut client = [
                (local.width - layout.border.left - layout.border.right).max(0.),
                (local.height - layout.border.top - layout.border.bottom).max(0.),
            ];
            let mut extent = [
                client[0] + layout.scroll_width(),
                client[1] + layout.scroll_height(),
            ];
            if id == root {
                clipped = [true; 2];
                scrollable = [true; 2];
                client = [viewport.width, viewport.height];
                extent = [extent[0].max(client[0]), extent[1].max(client[1])];
            }
            let sticky = css
                .filter(|_| p.style.position == Position::Sticky)
                .map(|s| {
                    let axis = parent.map_or(client, |n| self.boxes[&n].client);
                    ["left", "top", "right", "bottom"].map(|k| {
                        crate::style::used_length(
                            s.get(k),
                            axis[usize::from(k == "top" || k == "bottom")],
                        )
                    })
                });
            let paragraph = match self.layout.get_node_context_mut(key) {
                Some(content) => content.shape(layout.content_box_width(), inputs.text)?,
                None => None,
            };
            has_metrics |= paragraph
                .as_ref()
                .is_some_and(|p| p.font_bounds(0).is_some());
            let image = inputs.images.intrinsic(id).map(|(key, _)| key);
            let inherited = css.or_else(|| tree.nodes[&id].parent.and_then(|p| tree.css(p)));
            self.boxes.insert(
                id,
                BoxRecord {
                    frame,
                    local,
                    parent,
                    client,
                    client_origin: if id == root {
                        [0.; 2]
                    } else {
                        [layout.border.left, layout.border.top]
                    },
                    extent,
                    clipped,
                    scrollable,
                    sticky,
                    paragraph,
                    image,
                    matrix,
                    fixed,
                    visible: inherited
                        .is_none_or(|s| !matches!(s.get("visibility"), "hidden" | "collapse")),
                    pointer: inherited.is_none_or(|s| s.get("pointer-events") != "none"),
                    ..Default::default()
                },
            );
        }
        if has_metrics {
            self.inline_bounds(tree, &plan, &lines)?;
        }
        self.inline_markers(tree);
        self.svg_text(tree)?;
        self.scroll.retain(|k, _| self.boxes.contains_key(k));
        self.project()?;
        Ok(visits)
    }

    fn project(&mut self) -> PortResult<()> {
        for &id in &self.order {
            let item = &self.boxes[&id];
            if let Some(scroll) = self.scroll.get_mut(&id) {
                scroll.0 = if item.scrollable[0] {
                    scroll
                        .0
                        .clamp(0., (item.extent[0] - item.client[0]).max(0.))
                } else {
                    0.
                };
                scroll.1 = if item.scrollable[1] {
                    scroll
                        .1
                        .clamp(0., (item.extent[1] - item.client[1]).max(0.))
                } else {
                    0.
                };
            }
            let (base, offset) = if !item.fixed
                && let Some(p) = item.parent
            {
                let offset = self.scroll.get(&p).copied().unwrap_or_default();
                (self.boxes[&p].world, offset)
            } else {
                (Affine::IDENTITY, (0., 0.))
            };
            let correction = self.stick(id);
            let world = base
                .compose(Affine::translation(
                    item.local.x - offset.0 + correction.0,
                    item.local.y - offset.1 + correction.1,
                ))
                .compose(item.matrix);
            if !world.finite() {
                return Err(PortError::Invalid);
            }
            let output = self.boxes.get_mut(&id).unwrap();
            output.world = world;
            output.correction = correction;
        }
        Ok(())
    }
    fn stick(&self, id: NodeId) -> (f32, f32) {
        let item = &self.boxes[&id];
        let Some(insets) = item.sticky else {
            return (0., 0.);
        };
        let Some(parent) = item.parent else {
            return (0., 0.);
        };
        let Some(scroller) = self.scroll_ancestor(id) else {
            return (0., 0.);
        };
        let container = &self.boxes[&scroller];
        let block = &self.boxes[&parent];
        let scroll = self.scroll.get(&scroller).copied().unwrap_or_default();
        let axis = |n: usize| {
            let (at, sz, origin, start, length, delta) = if n == 0 {
                (
                    item.frame.x,
                    item.frame.width,
                    container.frame.x,
                    block.frame.x,
                    block.frame.width,
                    scroll.0,
                )
            } else {
                (
                    item.frame.y,
                    item.frame.height,
                    container.frame.y,
                    block.frame.y,
                    block.frame.height,
                    scroll.1,
                )
            };
            let origin = origin + container.client_origin[n];
            let start = if parent == scroller { origin } else { start };
            let mut value = 0_f32;
            if let Some(end) = insets[n + 2] {
                value = value.min(origin + delta + container.client[n] - end - at - sz)
            }
            if let Some(before) = insets[n] {
                value = value.max(origin + delta + before - at)
            }
            let length = if parent == scroller {
                container.extent[n]
            } else {
                length
            };
            value.clamp((start - at).min(0.), (start + length - at - sz).max(0.))
        };
        (axis(0), axis(1))
    }
    pub fn parent(&self, id: NodeId) -> Option<NodeId> {
        self.boxes.get(&id)?.parent
    }
    pub fn clip_axes(&self, id: NodeId) -> [bool; 2] {
        self.boxes.get(&id).map_or([false; 2], |b| b.clipped)
    }
    pub fn sticky_offset(&self, id: NodeId) -> (f32, f32) {
        self.boxes.get(&id).map_or((0., 0.), |b| b.correction)
    }
    pub fn is_viewport_fixed(&self, id: NodeId) -> bool {
        self.boxes.get(&id).is_some_and(|item| item.fixed)
    }
    pub fn sticky_insets(&self, id: NodeId) -> Option<[Option<f32>; 4]> {
        self.boxes.get(&id)?.sticky
    }
    pub fn scroll_ancestor(&self, id: NodeId) -> Option<NodeId> {
        let mut current = self.parent(id);
        while let Some(parent) = current {
            if self.boxes[&parent].scrollable.contains(&true) {
                return Some(parent);
            }
            current = self.parent(parent)
        }
        None
    }
    pub fn frame(&self, node: NodeId) -> Frame {
        self.boxes
            .get(&node)
            .map_or_else(Frame::default, |b| b.frame)
    }
    /// Local content rectangle before transforms. A nested browsing context
    /// does not include the embedding element's border or padding.
    pub fn content_box(&self, node: NodeId) -> Option<Frame> {
        let layout = self.layout.layout(*self.keys.get(&node)?).ok()?;
        let size = layout.content_box_size();
        Some(Frame {
            x: layout.border.left + layout.padding.left,
            y: layout.border.top + layout.padding.top,
            width: size.width.max(0.),
            height: size.height.max(0.),
        })
    }
    pub fn bounds(&self, node: NodeId) -> Frame {
        self.boxes.get(&node).map_or_else(Frame::default, |b| {
            b.world.bounds(b.frame.width, b.frame.height)
        })
    }
    pub fn paragraph(&self, node: NodeId) -> Option<Rc<ParagraphLayout>> {
        self.boxes.get(&node)?.paragraph.clone()
    }
    pub fn transform(&self, node: NodeId) -> Option<Affine> {
        self.boxes.get(&node).map(|b| b.world)
    }
    pub fn client_origin(&self, node: NodeId) -> [f32; 2] {
        self.boxes
            .get(&node)
            .map_or([0.; 2], |item| item.client_origin)
    }
    pub fn scroll_metrics(&self, node: NodeId) -> [f32; 6] {
        let Some(item) = self.boxes.get(&node) else {
            return [0.; 6];
        };
        let (x, y) = self.scroll.get(&node).copied().unwrap_or_default();
        [
            x,
            y,
            item.client[0],
            item.client[1],
            item.extent[0],
            item.extent[1],
        ]
    }
    pub fn set_scroll(&mut self, node: NodeId, x: f32, y: f32) -> PortResult<()> {
        if self.boxes.contains_key(&node) {
            self.scroll.insert(node, (x, y));
            self.project()?;
        }
        Ok(())
    }
    pub fn hit(&self, x: f32, y: f32) -> Option<NodeId> {
        self.order.iter().rev().copied().find(|id| {
            let mut current = Some(*id);
            while let Some(n) = current {
                let item = &self.boxes[&n];
                // pointer-events is inherited and can be explicitly reset.
                // The ancestor chain still constrains the candidate's clip.
                if n == *id && (!item.visible || !item.pointer) {
                    return false;
                }
                let Some(inverse) = item.world.inverse() else {
                    return false;
                };
                let (a, b) = inverse.apply(x, y);
                // A border is part of the element's own hit box. It is
                // outside the padding box that clips its descendants.
                let ([left, top], [width, height]) = if n == *id && item.parent.is_some() {
                    ([0., 0.], [item.local.width, item.local.height])
                } else {
                    (item.client_origin, item.client)
                };
                if ((n == *id || item.clipped[0]) && (a < left || a >= left + width))
                    || ((n == *id || item.clipped[1]) && (b < top || b >= top + height))
                {
                    return false;
                }
                current = item.parent;
            }
            true
        })
    }
    pub fn scene(&self, tree: &Tree) -> Scene {
        let Some(root) = self.root else {
            return Scene::default();
        };
        let background = |id| {
            color(tree.style(id, "background-color")).filter(|v| *v != 0 && self.boxes[&id].visible)
        };
        let mut scene = Scene::new(Some(root), background(root));
        let mut native = HashMap::from([(root, HOST_ROOT)]);
        // visibility is inherited, but a descendant can explicitly restore
        // it. Preserve only the transparent ancestors needed to carry its
        // transforms and scroll/clip chain, never hidden leaf content.
        let mut containers = HashSet::new();
        for &id in self.order.iter().rev() {
            let item = &self.boxes[&id];
            if (item.visible || containers.contains(&id))
                && let Some(parent) = item.parent
                && !self.boxes[&parent].visible
            {
                containers.insert(parent);
            }
        }
        for &id in &self.order {
            let item = &self.boxes[&id];
            let Some(parent) = item.parent else { continue };
            let Some(&view) = native.get(&parent) else {
                continue;
            };
            if !item.visible && !containers.contains(&id) {
                continue;
            }
            let node = &tree.nodes[&id];
            let (kind, text) = match &node.kind {
                // Native controls and replaced images are leaves. Never
                // turn a mounted editor or button into a container.
                NodeKind::Element(tag)
                    if !item.visible
                        && matches!(tag.as_str(), "img" | "input" | "textarea" | "button") =>
                {
                    continue;
                }
                NodeKind::Text(value) => (ViewKind::Text, Some(value.clone())),
                NodeKind::Element(tag) => match tag.as_str() {
                    "img" => (ViewKind::Image, None),
                    "input" => input_view(node),
                    "textarea" => (
                        ViewKind::Editor,
                        Some(
                            node.attributes
                                .get("value")
                                .cloned()
                                .unwrap_or_else(|| self.control_text(tree, node, false)),
                        ),
                    ),
                    "button" => (ViewKind::Button, Some(self.control_text(tree, node, true))),
                    _ => (ViewKind::Box, None),
                },
                _ => continue,
            };
            let mut frame = item.local;
            if let Some(&(x, y)) = self.scroll.get(&parent)
                && !item.fixed
                && !self.native_scroll
            {
                frame.x -= x;
                frame.y -= y
            }
            if !self.native_scroll {
                frame.x += item.correction.0;
                frame.y += item.correction.1
            }
            let mut matrix = item.matrix;
            if view == HOST_ROOT && !item.fixed {
                let body = &self.boxes[&root];
                frame.x += body.frame.x;
                frame.y += body.frame.y;
                if body.matrix != Affine::IDENTITY {
                    matrix = Affine::translation(-frame.x, -frame.y)
                        .compose(body.world)
                        .compose(Affine::translation(
                            frame.x - body.frame.x,
                            frame.y - body.frame.y,
                        ))
                        .compose(item.matrix);
                }
            }
            let native_id = scene.push(
                view,
                id,
                kind,
                Props {
                    frame: Some(frame),
                    background: background(id),
                    text,
                    image: if self.extended && item.visible {
                        item.image
                    } else {
                        None
                    },
                    transform: (self.extended && matrix != Affine::IDENTITY).then_some(matrix.0),
                    font: None,
                    foreground: None,
                    clipping: (self.extended
                        && kind == ViewKind::Box
                        && item.clipped != [false; 2])
                        .then_some(u8::from(item.clipped[0]) | (u8::from(item.clipped[1]) << 1)),
                },
            );
            if kind == ViewKind::Box {
                native.insert(id, native_id);
            }
        }
        scene
    }
    fn control_text(&self, tree: &Tree, node: &NodeSnapshot, visible: bool) -> String {
        let mut text = String::new();
        let mut pending: Vec<_> = node.children.iter().rev().copied().collect();
        while let Some(id) = pending.pop() {
            let child = &tree.nodes[&id];
            if visible && hidden(tree, child) {
                continue;
            }
            let painted = !visible || self.boxes.get(&id).is_none_or(|b| b.visible);
            match &child.kind {
                NodeKind::Text(value) if painted => text.push_str(value),
                NodeKind::Element(tag) if visible && painted && tag == "br" => text.push('\n'),
                NodeKind::Element(_) => pending.extend(child.children.iter().rev().copied()),
                _ => {}
            }
        }
        text
    }
}
