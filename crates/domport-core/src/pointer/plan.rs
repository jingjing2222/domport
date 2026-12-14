//! The acknowledged scene is the only source of host IDs. Serialize immutable
//! gesture permissions and clamp constraints, never DOM or selector strings.
use super::{AUTO, touch_action};
use crate::{contract::*, dom::Document, style::ComputedStyle};
use std::collections::{HashMap, HashSet};

pub const OVERFLOW_X: u32 = 1;
pub const PAN_ALLOWED_X: u32 = 4;
pub const CLIP_X: u32 = 16;
pub const SKIP_HIT: u32 = 64;
pub const STICKY: u32 = 128;
pub const FIXED: u32 = 256;
pub const CONTAIN_X: u32 = 512;

fn skips_hit(style: &ComputedStyle) -> bool {
    style.get("pointer-events") == "none"
        || matches!(style.get("visibility"), "hidden" | "collapse")
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Version {
    revision: u64,
    layout: u64,
    mutation: u64,
    scroll: u64,
}
impl Version {
    pub fn current(doc: &Document) -> Self {
        Self {
            revision: doc.applied_revision(),
            layout: doc.layout_stats().passes,
            mutation: doc.mutation_version(),
            scroll: doc.scroll_version(),
        }
    }
    pub fn observe_native_position(&mut self, old: u64, new: u64) {
        if self.scroll == old {
            self.scroll = new
        }
    }
}

#[derive(Clone, Copy, Default)]
struct Projection<'a> {
    translated: Option<&'a HashMap<NodeId, NodeId>>,
    blocked: bool,
}
impl Projection<'_> {
    fn view(self, doc: &Document, node: NodeId) -> PortResult<Option<NodeId>> {
        match self.translated {
            Some(map) => Ok(map.get(&node).copied()),
            None => doc.applied_view(node),
        }
    }
}

#[derive(Default)]
pub struct Plan {
    pub bytes: Vec<u8>,
    pub scrollers: HashSet<NodeId>,
}

impl Plan {
    pub fn prepare(doc: &mut Document, sequence: u64) -> PortResult<Self> {
        let mut plan = Self::default();
        let id = doc.presentation_id();
        plan.bytes.extend(*b"DPS2");
        plan.bytes.extend(0u32.to_le_bytes());
        for value in [id.surface, id.generation, doc.applied_revision(), sequence] {
            plan.bytes.extend(value.to_le_bytes());
        }
        plan.append(doc, Projection::default())?;
        Ok(plan)
    }

    pub fn append_frame(
        &mut self,
        doc: &mut Document,
        views: &HashMap<NodeId, NodeId>,
        blocked: bool,
    ) -> PortResult<()> {
        self.append(
            doc,
            Projection {
                translated: Some(views),
                blocked,
            },
        )
    }

    fn append(&mut self, doc: &mut Document, projection: Projection<'_>) -> PortResult<()> {
        if let Ok(body) = doc.body() {
            let ids: Vec<_> = doc
                .subtree(body)?
                .filter_map(|node| match node.kind {
                    NodeKind::Element(_) => Some((node.id, None)),
                    NodeKind::Text(_) => Some((node.id, node.parent)),
                    _ => None,
                })
                .collect();
            for (node, text_parent) in ids {
                let Some(view) = projection.view(doc, node)? else {
                    continue;
                };
                if let Some(parent) = text_parent {
                    // A label has no CSS of its own. Preserve the parent's
                    // inherited rule without disabling its entire subtree.
                    let style = doc.computed_style(parent)?;
                    if projection.blocked || skips_hit(style) {
                        self.row(view, 0, SKIP_HIT, AUTO, [0.; 6], [0.; 10])?;
                    }
                } else {
                    self.push(doc, node, view, node == body, projection)?;
                }
            }
        }
        let count = u32::try_from((self.bytes.len() - 40) / 88).map_err(|_| PortError::Quota)?;
        self.bytes[4..8].copy_from_slice(&count.to_le_bytes());
        Ok(())
    }

    fn push(
        &mut self,
        doc: &mut Document,
        node: NodeId,
        view: NodeId,
        root: bool,
        projection: Projection<'_>,
    ) -> PortResult<()> {
        let clip = doc.clip_axes(node)?;
        let fixed = doc.is_viewport_fixed(node)?;
        // The viewport is mounted at the body. Its unmounted document
        // element still participates in the gesture's ancestor intersection.
        // Nested scrollers stop the walk before it reaches this row.
        let viewport_action = if root && let Some(html) = doc.document_element()? {
            touch_action(doc.computed_style(html)?.get("touch-action"))
        } else {
            AUTO
        };
        let style = doc.computed_style(node)?;
        let action = touch_action(style.get("touch-action")) & viewport_action;
        let mut flags = 0;
        for (axis, (overflow, behavior)) in [
            ("overflow-x", "overscroll-behavior-x"),
            ("overflow-y", "overscroll-behavior-y"),
        ]
        .into_iter()
        .enumerate()
        {
            let value = style.get(overflow);
            if root || matches!(value, "auto" | "scroll" | "overlay" | "hidden") {
                flags |= OVERFLOW_X << axis;
                if matches!(style.get(behavior), "none" | "contain") {
                    flags |= CONTAIN_X << axis;
                }
                if !matches!(value, "hidden" | "clip") {
                    flags |= PAN_ALLOWED_X << axis;
                }
            }
            if clip[axis] {
                flags |= CLIP_X << axis;
            }
        }
        if projection.blocked || skips_hit(style) {
            flags |= SKIP_HIT;
        }
        let sticky = style.get("position") == "sticky";
        if flags == 0 && action == AUTO && !sticky && !fixed {
            return Ok(());
        }

        let mut owner = 0;
        let mut constraints = [0f32; 10];
        constraints[8..].copy_from_slice(&doc.client_origin(node)?);
        if fixed
            && let Some(parent) = doc.layout_parent(node)?
            && let Some(id) = projection.view(doc, parent)?
        {
            owner = id;
            flags |= FIXED;
        } else if sticky
            && let Some(insets) = doc.sticky_insets(node)?
            && let Some(parent) = doc.layout_parent(node)?
            && let Some(scroller) = doc.scroll_ancestor(node)?
            && let Some(id) = projection.view(doc, scroller)?
        {
            flags |= STICKY;
            owner = id;
            let container = doc.frame(scroller)?;
            let block = doc.frame(parent)?;
            let frame = doc.frame(node)?;
            let metrics = doc.scroll_metrics(scroller)?;
            let client_origin = doc.client_origin(scroller)?;
            for axis in 0..2 {
                let (at, size, origin, start, length) = if axis == 0 {
                    (frame.x, frame.width, container.x, block.x, block.width)
                } else {
                    (frame.y, frame.height, container.y, block.y, block.height)
                };
                let origin = origin + client_origin[axis];
                let start = if parent == scroller { origin } else { start };
                let length = if parent == scroller {
                    metrics[axis + 4]
                } else {
                    length
                };
                constraints[axis] = (start - at).min(0.);
                constraints[axis + 2] = (start + length - at - size).max(0.);
                constraints[axis + 4] = insets[axis].map_or(f32::MIN, |x| origin + x - at);
                constraints[axis + 6] = insets[axis + 2]
                    .map_or(f32::MAX, |x| origin + metrics[axis + 2] - x - at - size);
            }
        }
        if flags & 3 != 0 {
            self.scrollers.insert(view);
        }
        self.row(
            view,
            owner,
            flags,
            action,
            doc.scroll_metrics(node)?,
            constraints,
        )
    }

    fn row(
        &mut self,
        view: NodeId,
        owner: NodeId,
        flags: u32,
        action: u32,
        metrics: [f32; 6],
        constraints: [f32; 10],
    ) -> PortResult<()> {
        self.bytes.extend(view.to_le_bytes());
        self.bytes.extend(owner.to_le_bytes());
        self.bytes.extend(flags.to_le_bytes());
        self.bytes.extend(action.to_le_bytes());
        for v in metrics.into_iter().chain(constraints) {
            if !v.is_finite() {
                return Err(PortError::Invalid);
            }
            self.bytes.extend(v.to_le_bytes());
        }
        Ok(())
    }
}
