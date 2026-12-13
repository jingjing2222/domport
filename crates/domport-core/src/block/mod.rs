//! Synchronous CSS-pixel block layout. Text measurement uses the registered
//! backend on the document thread. Geometry never waits for platform views.
mod values;

use crate::contract::*;
use crate::dom::{HOST_ROOT, Tree};
use crate::layout::{self, Inputs};
use crate::mount::Scene;
use crate::text::ParagraphLayout;
use std::collections::HashMap;
use std::rc::Rc;
pub(crate) use values::color;
use values::{BoxStyle, Edges};

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct LayoutStats {
    pub passes: u64,
    pub visits: u64,
}

#[derive(Default)]
pub(crate) struct BlockLayout {
    stats: LayoutStats,
    dirty: bool,
    body: Option<NodeId>,
    boxes: HashMap<NodeId, Block>,
    pub(crate) complex: Option<layout::Engine>,
    scanned: bool,
}

struct Block {
    available: f32,
    locale: Option<Rc<str>>,
    frame: Frame,
    margin: Edges,
    visible: bool,
    background: Option<u32>,
    paragraph: Option<Rc<ParagraphLayout>>,
}

enum Task {
    Enter(NodeId, f32, Option<Rc<str>>),
    Finish(NodeId, f32, BoxStyle, Option<Rc<str>>),
}

impl BlockLayout {
    pub fn paragraph(&self, node: NodeId) -> Option<Rc<ParagraphLayout>> {
        if let Some(engine) = &self.complex {
            return engine.paragraph(node);
        }
        self.boxes.get(&node)?.paragraph.clone()
    }
    pub fn stats(&self) -> LayoutStats {
        self.stats
    }
    pub fn dirty(&self) -> bool {
        self.dirty
    }

    pub fn invalidate(&mut self, tree: &Tree, node: NodeId) {
        self.dirty = true;
        if self.complex.is_none() && self.scanned && layout::required(tree, node) {
            self.complex = Some(layout::Engine::default());
        }
        // Width flows down, automatic block height flows up. Keep other
        // branches cached, including siblings that may only change position.
        for ancestor in tree.ancestors(node) {
            if self.boxes.remove(&ancestor).is_none() {
                break;
            }
        }
    }

    pub fn update(
        &mut self,
        tree: &Tree,
        body: Option<NodeId>,
        mut inputs: Inputs<'_>,
    ) -> PortResult<()> {
        // The host starts its scene at the body, but a document element
        // without a box tree suppresses every descendant. Check the actual
        // cascade so that an author display rule can override [hidden].
        self.body = body.filter(|&root| {
            !tree.ancestors(root).skip(1).any(|id| {
                let ancestor = &tree.nodes[&id];
                matches!(ancestor.kind, NodeKind::Element(_)) && hidden(tree, ancestor)
            })
        });
        let Some(root) = self.body else {
            self.boxes.clear();
            self.complex = None;
            self.scanned = false;
            self.dirty = false;
            return Ok(());
        };
        if !self.scanned {
            self.scanned = true;
            if tree.nodes.keys().any(|id| layout::required(tree, *id)) {
                self.complex = Some(layout::Engine::default())
            }
        }
        if inputs.native_scroll && self.complex.is_none() {
            self.complex = Some(layout::Engine::default())
        }
        if let Some(engine) = &mut self.complex {
            self.boxes.clear();
            self.stats.passes += 1;
            self.stats.visits += engine.update(tree, root, &mut inputs)? as u64;
            self.dirty = false;
            return Ok(());
        }
        let viewport = inputs.viewport;
        let text = inputs.text;
        let font_revision = inputs.revision;
        // The body may inherit its language from html, outside the box tree.
        let locale = tree
            .ancestors(root)
            .skip(1)
            .find_map(|n| tree.nodes[&n].attributes.get("lang"))
            .map(|value| Rc::from(value.as_str()));
        let mut tasks = vec![Task::Enter(root, viewport.width, locale)];
        self.stats.passes += 1;
        while let Some(task) = tasks.pop() {
            match task {
                Task::Enter(id, available, inherited) => {
                    #[cfg(feature = "engine-probe")]
                    crate::counters::record(|c| c.layout_visits += 1);
                    let node = &tree.nodes[&id];
                    let locale = node
                        .attributes
                        .get("lang")
                        .map(|value| Rc::from(value.as_str()))
                        .or(inherited);
                    // A parent's inherited font can change at a fixed width.
                    let shape = text.available() && matches!(node.kind, NodeKind::Text(_));
                    if !shape
                        && self
                            .boxes
                            .get(&id)
                            .is_some_and(|b| b.available == available && b.locale == locale)
                    {
                        continue;
                    }
                    self.stats.visits += 1;
                    if hidden(tree, node) {
                        self.boxes.insert(
                            id,
                            Block {
                                available,
                                locale,
                                frame: Frame::default(),
                                margin: Edges::default(),
                                visible: false,
                                background: None,
                                paragraph: None,
                            },
                        );
                        continue;
                    }
                    if shape
                        && let NodeKind::Text(data) = &node.kind
                        && !data.trim().is_empty()
                    {
                        let parent = node.parent.ok_or(PortError::Hierarchy)?;
                        let font = tree
                            .style(parent, "font-size")
                            .strip_suffix("px")
                            .and_then(|v| v.parse::<f32>().ok())
                            .unwrap_or(16.);
                        let paragraph = Paragraph {
                            text: data.clone(),
                            family: tree.style(parent, "font-family").into(),
                            size: font,
                            width: available,
                            locale: locale.as_deref().unwrap_or_default().into(),
                            rtl: tree.style(parent, "direction") == "rtl",
                            font_revision,
                        };
                        let layout = if font > 0. {
                            let style = tree
                                .css(parent)
                                .map(|css| css.font_style())
                                .unwrap_or_default();
                            Some(text.layout_styled(&paragraph, style)?)
                        } else {
                            None
                        };
                        let frame = Frame {
                            x: 0.,
                            y: 0.,
                            width: available,
                            height: layout.as_ref().map_or(0., |l| l.height()),
                        };
                        self.boxes.insert(
                            id,
                            Block {
                                available,
                                locale,
                                frame,
                                margin: Edges::default(),
                                visible: layout.is_some(),
                                background: None,
                                paragraph: layout,
                            },
                        );
                        continue;
                    }
                    let editor = if let Some(css) = tree.css(id) {
                        layout::editor_metrics(
                            node,
                            css,
                            locale.as_deref().unwrap_or_default(),
                            font_revision,
                            viewport,
                            text,
                        )?
                    } else {
                        None
                    };
                    let style = BoxStyle::resolve(tree, id, available, editor);
                    let inner = style.content_width;
                    tasks.push(Task::Finish(id, available, style, locale.clone()));
                    tasks.extend(
                        node.children
                            .iter()
                            .rev()
                            .map(|child| Task::Enter(*child, inner, locale.clone())),
                    );
                }
                Task::Finish(id, available, style, locale) => {
                    let mut y = style.inset.top;
                    for child in &tree.nodes[&id].children {
                        let child = self.boxes.get_mut(child).ok_or(PortError::Invalid)?;
                        if !child.visible {
                            continue;
                        }
                        child.frame.x = style.inset.left + child.margin.left;
                        child.frame.y = y + child.margin.top;
                        y = child.frame.y + child.frame.height + child.margin.bottom;
                    }
                    let frame = style.frame(y);
                    if ![frame.x, frame.y, frame.width, frame.height, y]
                        .into_iter()
                        .all(f32::is_finite)
                    {
                        return Err(PortError::Invalid);
                    }
                    let background = color(tree.style(id, "background-color"))
                        .or_else(|| color(tree.style(id, "background")))
                        .filter(|c| *c != 0);
                    self.boxes.insert(
                        id,
                        Block {
                            available,
                            locale,
                            frame,
                            margin: style.margin,
                            visible: true,
                            background,
                            paragraph: None,
                        },
                    );
                }
            }
        }
        self.dirty = false;
        Ok(())
    }

    pub fn frame(&self, tree: &Tree, node: NodeId) -> Frame {
        if let Some(engine) = &self.complex {
            return engine.frame(node);
        }
        // A removed or hidden ancestor makes even a previously cached box
        // non-observable to offsetWidth/getBoundingClientRect.
        let mut result = Frame::default();
        for id in tree.ancestors(node) {
            let Some(layout) = self.boxes.get(&id).filter(|b| b.visible) else {
                break;
            };
            if id == node {
                result = layout.frame;
            } else {
                result.x += layout.frame.x;
                result.y += layout.frame.y;
            }
            if Some(id) == self.body {
                return result;
            }
        }
        Frame::default()
    }

    // Buttons and editors are native leaves. Keep rich descendants in the DOM,
    // but project their text onto the control instead of attaching a TextView
    // to a platform widget that cannot contain children.
    fn control_text(&self, tree: &Tree, node: &NodeSnapshot, visible_only: bool) -> String {
        let mut text = String::new();
        let mut stack: Vec<_> = node.children.iter().rev().copied().collect();
        while let Some(id) = stack.pop() {
            if visible_only && self.boxes.get(&id).is_none_or(|b| !b.visible) {
                continue;
            }
            let child = &tree.nodes[&id];
            match &child.kind {
                NodeKind::Text(data) => text.push_str(data),
                NodeKind::Element(tag) if visible_only && tag == "br" => text.push('\n'),
                NodeKind::Element(_) => stack.extend(child.children.iter().rev().copied()),
                _ => {}
            }
        }
        text
    }

    pub fn scene(&self, tree: &Tree) -> Scene {
        if let Some(engine) = &self.complex {
            return engine.scene(tree);
        }
        let Some(body) = self.body.filter(|n| self.boxes[n].visible) else {
            return Scene::default();
        };
        let mut scene = Scene::new(Some(body), self.boxes[&body].background);
        let mut parents = vec![(body, HOST_ROOT)];
        while let Some((node, parent)) = parents.pop() {
            for &child in &tree.nodes[&node].children {
                let layout = &self.boxes[&child];
                if !layout.visible {
                    continue;
                }
                let node = &tree.nodes[&child];
                let (kind, text) = match &node.kind {
                    NodeKind::Text(data) => (ViewKind::Text, Some(data.clone())),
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
                // Child frames are local to the host parent. The body is
                // represented by an existing root, so fold its position into
                // its direct children rather than repositioning the host.
                let mut frame = layout.frame;
                if parent == HOST_ROOT {
                    frame.x += self.boxes[&body].frame.x;
                    frame.y += self.boxes[&body].frame.y;
                }
                let view = scene.push(
                    parent,
                    child,
                    kind,
                    Props {
                        frame: Some(frame),
                        background: layout.background,
                        text,
                        ..Default::default()
                    },
                );
                if kind == ViewKind::Box && !node.children.is_empty() {
                    parents.push((child, view));
                }
            }
        }
        scene
    }
}

// Use the same native kind for layout and editor delivery. An input button
// does not accept keyboard text and must never receive an editor command.
pub(crate) fn input_button(node: &NodeSnapshot) -> Option<&'static str> {
    let kind = node.attributes.get("type")?;
    if kind.eq_ignore_ascii_case("submit") {
        Some("Submit")
    } else if kind.eq_ignore_ascii_case("reset") {
        Some("Reset")
    } else if kind.eq_ignore_ascii_case("button") {
        Some("")
    } else {
        None
    }
}

pub(crate) fn input_view(node: &NodeSnapshot) -> (ViewKind, Option<String>) {
    let value = node.attributes.get("value").cloned();
    match input_button(node) {
        Some(label) => (
            ViewKind::Button,
            Some(value.unwrap_or_else(|| label.to_owned())),
        ),
        None => (ViewKind::Editor, value),
    }
}

pub(crate) fn hidden(tree: &Tree, node: &NodeSnapshot) -> bool {
    match &node.kind {
        NodeKind::Element(name) => {
            matches!(
                name.as_str(),
                "head" | "style" | "script" | "link" | "meta" | "title" | "template" | "base"
            ) || (name == "input"
                && node
                    .attributes
                    .get("type")
                    .is_some_and(|t| t.eq_ignore_ascii_case("hidden")))
                || tree.style(node.id, "display").eq_ignore_ascii_case("none")
        }
        NodeKind::Text(data) => data.is_empty(),
        _ => true,
    }
}
