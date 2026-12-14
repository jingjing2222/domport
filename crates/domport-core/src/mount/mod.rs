//! Diff the last *acknowledged* native hierarchy against the latest visual
//! snapshot. DOM writes during an outstanding transaction stay in the DOM.
use crate::contract::*;
use crate::dom::HOST_ROOT;
use std::collections::{HashMap, HashSet};
mod frames;
pub use frames::FrameScene;
pub(crate) use frames::is_frame_id;

// Local DOM handles occupy 32 bits. The exact value 2^32 belongs to a
// displaced host root. Its remaining high-half siblings are stable marker
// identities. A child frame prefixes the entire 33-bit local namespace.
const MARKER: NodeId = 1 << 32;
#[cfg(feature = "web-scene")]
pub(crate) fn is_marker(id: NodeId) -> bool {
    id & ((1 << frames::SHIFT) - 1) > MARKER
}

#[derive(Default)]
pub(crate) struct MountState {
    applied: Scene,
    revision: Revision,
    issued: Revision,
    pending: Option<(Revision, Scene)>,
}

impl MountState {
    pub fn revision(&self) -> Revision {
        self.revision
    }
    pub fn busy(&self) -> bool {
        self.pending.is_some()
    }
    #[cfg(feature = "web-scene")]
    pub(crate) fn scene_labels(&self) -> impl Iterator<Item = (NodeId, ViewKind, &str, usize)> {
        let scene = &self.applied;
        let mut depth = HashMap::<NodeId, usize>::new();
        scene.order.iter().filter_map(move |&id| {
            let view = &scene.views[&id];
            let mut level = view.parent.map_or(0, |p| depth[&p]);
            if is_frame_id(id)
                && view
                    .parent
                    .is_some_and(|p| p >> frames::SHIFT != id >> frames::SHIFT)
            {
                level += 1;
            }
            depth.insert(id, level);
            let label = view.props.text.as_deref()?;
            (!label.trim().is_empty() && matches!(view.kind, ViewKind::Text | ViewKind::Button))
                .then_some((id, view.kind, label, level))
        })
    }
    pub fn applied_node(&self, view: NodeId) -> Option<NodeId> {
        self.applied.views.get(&view)?.node
    }
    pub fn applied_view(&self, node: NodeId) -> Option<NodeId> {
        if self.applied_node(HOST_ROOT) == Some(node) {
            return Some(HOST_ROOT);
        }
        let view = if node == HOST_ROOT {
            u32::MAX as u64 + 1
        } else {
            node
        };
        (self.applied_node(view) == Some(node)).then_some(view)
    }

    pub fn target(&self, revision: Revision, view: NodeId) -> PortResult<NodeId> {
        if revision == 0 || revision != self.revision {
            return Err(PortError::Stale);
        }
        self.applied
            .views
            .get(&view)
            .and_then(|v| v.node)
            .ok_or(PortError::Stale)
    }

    pub fn submit(&mut self, id: DocumentId, target: Scene) -> PortResult<Option<MountBatch>> {
        if self.busy() {
            return Err(PortError::Busy);
        }
        let ops = target.diff(&self.applied)?;
        if ops.is_empty() {
            // A layout-neutral body replacement can change the root event target.
            self.applied = target;
            return Ok(None);
        }
        self.issued = self.issued.checked_add(1).ok_or(PortError::Quota)?;
        self.pending = Some((self.issued, target));
        Ok(Some(MountBatch {
            surface_id: id.surface,
            generation: id.generation,
            base_revision: self.revision,
            revision: self.issued,
            ops,
        }))
    }

    pub fn ack(&mut self, revision: Revision, applied: bool) -> PortResult<()> {
        let Some((issued, _)) = self.pending.as_ref() else {
            return Err(PortError::Stale);
        };
        if applied {
            if *issued != revision {
                return Err(PortError::Stale);
            }
            self.applied = self.pending.take().unwrap().1;
            self.revision = revision;
        } else {
            // Zero is a reset to a host with just the pre-mounted root. For an
            // unknown revision require the adapter to resync to that root. Do
            // not consume a valid in-flight batch on an unrelated/late ACK.
            if revision == 0 {
                self.applied = Scene::default();
                self.revision = 0;
            } else if revision != self.revision {
                return Err(PortError::Stale);
            }
            self.pending = None;
        }
        Ok(())
    }
}

#[derive(Clone)]
struct View {
    node: Option<NodeId>,
    parent: Option<NodeId>,
    children: Vec<NodeId>,
    kind: ViewKind,
    props: Props,
}

pub(crate) struct Scene {
    views: HashMap<NodeId, View>,
    embedded: HashMap<NodeId, (DocumentId, NodeId)>,
    bytes: HashMap<u64, std::rc::Rc<[u8]>>,
    // Stable traversal order with every parent before its children.
    order: Vec<NodeId>,
}

impl Default for Scene {
    fn default() -> Self {
        Self::new(None, None)
    }
}

impl Scene {
    pub(crate) fn list_items(&self, tree: &crate::dom::Tree) -> Vec<NodeId> {
        self.order
            .iter()
            .filter_map(|id| {
                let view = &self.views[id];
                let node = view.node?;
                (view.kind == ViewKind::Box && tree.style(node, "display") == "list-item")
                    .then_some(node)
            })
            .collect()
    }

    pub(crate) fn push_marker(&mut self, owner: NodeId, props: Props) -> PortResult<()> {
        if owner == 0 || owner >= MARKER || !self.views.contains_key(&owner) {
            return Err(PortError::Hierarchy);
        }
        let id = MARKER | owner;
        if self.views.contains_key(&id) {
            return Err(PortError::Hierarchy);
        }
        self.views.get_mut(&owner).unwrap().children.insert(0, id);
        self.views.insert(
            id,
            View {
                node: Some(owner),
                parent: Some(owner),
                children: vec![],
                kind: ViewKind::Text,
                props,
            },
        );
        self.order.push(id);
        Ok(())
    }
    pub(crate) fn project_text(&mut self, apply: impl Fn(NodeId, &mut Props)) {
        for view in self.views.values_mut() {
            if let Some(node) = view.node
                && matches!(
                    view.kind,
                    ViewKind::Text | ViewKind::Button | ViewKind::Editor
                )
            {
                apply(node, &mut view.props);
            }
        }
    }
    pub fn new(body: Option<NodeId>, background: Option<u32>) -> Self {
        let root = View {
            node: body,
            parent: None,
            children: vec![],
            kind: ViewKind::Box,
            props: Props {
                background,
                ..Default::default()
            },
        };
        Self {
            views: HashMap::from([(HOST_ROOT, root)]),
            embedded: Default::default(),
            bytes: Default::default(),
            order: vec![HOST_ROOT],
        }
    }

    pub fn push(&mut self, parent: NodeId, node: NodeId, kind: ViewKind, props: Props) -> NodeId {
        // If the original script body is itself moved inside a replacement
        // body, keep the host root ID reserved for the surface.
        let id = if node == HOST_ROOT {
            (u32::MAX as u64) + 1
        } else {
            node
        };
        self.views.get_mut(&parent).unwrap().children.push(id);
        self.views.insert(
            id,
            View {
                node: Some(node),
                parent: Some(parent),
                children: vec![],
                kind,
                props,
            },
        );
        self.order.push(id);
        id
    }

    fn diff(&self, old: &Self) -> PortResult<Vec<MountOp>> {
        let mut ops = Vec::new();
        let removed: Vec<_> = old
            .order
            .iter()
            .rev()
            .copied()
            .filter(|id| !self.views.contains_key(id))
            .collect();
        // Detach old subtrees first. A surviving child may be about to move
        // out of one, so delay destruction until after all reparenting.
        ops.extend(removed.iter().map(|&id| MountOp::Remove { id }));
        let mut children: HashMap<_, Vec<_>> = old
            .views
            .iter()
            .filter(|(_, view)| !view.children.is_empty())
            .map(|(id, view)| {
                (
                    *id,
                    view.children
                        .iter()
                        .copied()
                        .filter(|n| self.views.contains_key(n))
                        .collect(),
                )
            })
            .collect();
        for &parent in &self.order {
            let view = &self.views[&parent];
            if let Some(previous) = old.views.get(&parent) {
                let patch = patch(&previous.props, &view.props);
                if patch != Props::default() {
                    ops.push(MountOp::Update { id: parent, patch });
                }
            }
            let desired = &view.children;
            let present = children.get(&parent).map(Vec::as_slice).unwrap_or_default();
            if present == desired || desired.is_empty() {
                continue;
            }
            if present.is_empty() && desired.iter().all(|id| !old.views.contains_key(id)) {
                for (index, &id) in desired.iter().enumerate() {
                    self.insert(&mut ops, id, parent, index)?;
                }
                continue;
            }
            // Process target parents in topological order. An ancestor moving
            // under a former descendant is detached only after the descendant
            // has left its subtree. Indexes are after detaching, per DPM1.
            let keep = stable_children(present, desired);
            let mut before = None;
            for &id in desired.iter().rev() {
                if !keep.contains(&id) {
                    let previous = old.views.get(&id).and_then(|v| v.parent);
                    if let Some(from) = previous {
                        let siblings = children.get_mut(&from).ok_or(PortError::Invalid)?;
                        let index = siblings
                            .iter()
                            .position(|n| *n == id)
                            .ok_or(PortError::Invalid)?;
                        siblings.remove(index);
                    }
                    let dest = children.entry(parent).or_default();
                    let at = match before {
                        Some(next) => dest
                            .iter()
                            .position(|n| *n == next)
                            .ok_or(PortError::Invalid)?,
                        None => dest.len(),
                    };
                    dest.insert(at, id);
                    if previous.is_some() {
                        ops.push(MountOp::Move {
                            id,
                            parent,
                            index: u32::try_from(at).map_err(|_| PortError::Quota)?,
                        });
                    } else {
                        self.insert(&mut ops, id, parent, at)?;
                    }
                }
                before = Some(id);
            }
        }
        ops.extend(removed.into_iter().map(|id| MountOp::Destroy { id }));
        Ok(ops)
    }

    fn insert(
        &self,
        ops: &mut Vec<MountOp>,
        id: NodeId,
        parent: NodeId,
        at: usize,
    ) -> PortResult<()> {
        let view = &self.views[&id];
        ops.push(MountOp::Create {
            id,
            view: view.kind,
            initial: view.props.clone(),
        });
        ops.push(MountOp::Insert {
            parent,
            id,
            index: u32::try_from(at).map_err(|_| PortError::Quota)?,
        });
        Ok(())
    }
}

fn patch(old: &Props, new: &Props) -> Props {
    Props {
        frame: (old.frame != new.frame).then_some(new.frame).flatten(),
        // Absent patch fields mean preserve, so clearing needs explicit values.
        background: (old.background != new.background).then_some(new.background.unwrap_or(0)),
        text: (old.text != new.text).then(|| new.text.clone().unwrap_or_default()),
        image: (old.image != new.image).then_some(new.image.unwrap_or(0)),
        transform: (old.transform != new.transform)
            .then_some(new.transform.unwrap_or(crate::layout::Affine::IDENTITY.0)),
        font: (old.font != new.font).then(|| new.font.clone()).flatten(),
        clipping: (old.clipping != new.clipping).then_some(new.clipping.unwrap_or(0)),
        foreground: (old.foreground != new.foreground)
            .then_some(new.foreground.unwrap_or(0x0000_00ff)),
    }
}

/// Keep a longest increasing subsequence of prior sibling positions. Inserting
/// at the front or moving one child to the end must not move every sibling.
fn stable_children(current: &[NodeId], desired: &[NodeId]) -> HashSet<NodeId> {
    let positions: HashMap<_, _> = current.iter().enumerate().map(|(i, n)| (*n, i)).collect();
    let mut tails = Vec::<(usize, NodeId)>::new();
    let mut previous = HashMap::new();
    for id in desired {
        let Some(&pos) = positions.get(id) else {
            continue;
        };
        let i = tails.partition_point(|(old, _)| *old < pos);
        if i > 0 {
            previous.insert(*id, tails[i - 1].1);
        }
        if i == tails.len() {
            tails.push((pos, *id));
        } else {
            tails[i] = (pos, *id);
        }
    }
    let mut keep = HashSet::new();
    let mut cursor = tails.last().map(|(_, id)| *id);
    while let Some(id) = cursor {
        keep.insert(id);
        cursor = previous.get(&id).copied();
    }
    keep
}
