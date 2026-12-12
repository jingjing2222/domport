//! Synchronous CSS-pixel block layout. Intrinsic text and replaced-element
//! measurement belong to the host text and layout integrations. This baseline
//! never waits for platform views and never rounds geometry to device pixels.
mod values;

use crate::contract::*;
use crate::dom::{HOST_ROOT, Tree};
use crate::mount::Scene;
use std::collections::HashMap;
use values::{BoxStyle, Edges, color};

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
}

struct Block {
    available: f32,
    frame: Frame,
    margin: Edges,
    visible: bool,
    background: Option<u32>,
}

enum Task {
    Enter(NodeId, f32),
    Finish(NodeId, f32, BoxStyle),
}

impl BlockLayout {
    pub fn stats(&self) -> LayoutStats {
        self.stats
    }
    pub fn dirty(&self) -> bool {
        self.dirty
    }

    pub fn invalidate(&mut self, tree: &Tree, node: NodeId) {
        self.dirty = true;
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
        viewport: Viewport,
    ) -> PortResult<()> {
        self.body = body;
        let Some(root) = body else {
            self.dirty = false;
            return Ok(());
        };
        let mut tasks = vec![Task::Enter(root, viewport.width)];
        self.stats.passes += 1;
        while let Some(task) = tasks.pop() {
            match task {
                Task::Enter(id, available) => {
                    if self
                        .boxes
                        .get(&id)
                        .is_some_and(|b| b.available == available)
                    {
                        continue;
                    }
                    self.stats.visits += 1;
                    let node = &tree.nodes[&id];
                    if hidden(tree, node) {
                        self.boxes.insert(
                            id,
                            Block {
                                available,
                                frame: Frame::default(),
                                margin: Edges::default(),
                                visible: false,
                                background: None,
                            },
                        );
                        continue;
                    }
                    let style = BoxStyle::resolve(tree, id, available);
                    let inner = style.content_width;
                    tasks.push(Task::Finish(id, available, style));
                    tasks.extend(
                        node.children
                            .iter()
                            .rev()
                            .map(|child| Task::Enter(*child, inner)),
                    );
                }
                Task::Finish(id, available, style) => {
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
                            frame,
                            margin: style.margin,
                            visible: true,
                            background,
                        },
                    );
                }
            }
        }
        self.dirty = false;
        Ok(())
    }

    pub fn frame(&self, tree: &Tree, node: NodeId) -> Frame {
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
                        "input" => (ViewKind::Editor, node.attributes.get("value").cloned()),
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

fn hidden(tree: &Tree, node: &NodeSnapshot) -> bool {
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
                || node.attributes.contains_key("hidden")
                || tree.style(node.id, "display").eq_ignore_ascii_case("none")
        }
        NodeKind::Text(data) => data.is_empty(),
        _ => true,
    }
}
