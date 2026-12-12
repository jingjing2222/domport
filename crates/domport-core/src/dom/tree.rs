use super::*;
use std::{cell::RefCell, collections::BTreeMap, rc::Rc};

/// Each immutable range covers the value before and after one parser append.
/// A run of N character tokens requires linear storage. Materialize snapshots
/// only for observers that request characterDataOldValue.
#[derive(Clone)]
pub struct TextAppend {
    history: Rc<RefCell<String>>,
    start: usize,
    end: usize,
}

impl TextAppend {
    pub(super) fn retained_bytes(&self, continued: bool) -> usize {
        if continued {
            self.end - self.start
        } else {
            self.end
        }
    }
    pub fn old_value(&self) -> String {
        self.history.borrow()[..self.start].to_owned()
    }

    pub fn value(&self) -> String {
        self.history.borrow()[..self.end].to_owned()
    }

    pub fn appended(&self) -> String {
        self.history.borrow()[self.start..self.end].to_owned()
    }
}

impl std::fmt::Debug for TextAppend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TextAppend")
            .field("bytes", &(self.start..self.end))
            .finish()
    }
}

impl PartialEq for TextAppend {
    fn eq(&self, other: &Self) -> bool {
        self.start == other.start
            && self.end == other.end
            && self.history.borrow()[..self.end] == other.history.borrow()[..other.end]
    }
}
impl Eq for TextAppend {}

impl Document {
    pub fn document_node(&self) -> NodeId {
        DOCUMENT_NODE
    }

    pub fn document_element(&self) -> PortResult<Option<NodeId>> {
        Ok(self
            .node_ref(DOCUMENT_NODE)?
            .children
            .iter()
            .copied()
            .find(|id| matches!(self.tree.nodes[id].kind, NodeKind::Element(_))))
    }

    pub fn node_ref(&self, id: NodeId) -> PortResult<&NodeSnapshot> {
        self.check()?;
        self.tree.nodes.get(&id).ok_or(PortError::NotFound)
    }

    pub fn parent(&self, id: NodeId) -> PortResult<Option<NodeId>> {
        Ok(self.node_ref(id)?.parent)
    }

    pub fn children(&self, id: NodeId) -> PortResult<&[NodeId]> {
        Ok(&self.node_ref(id)?.children)
    }

    pub fn first_child(&self, id: NodeId) -> PortResult<Option<NodeId>> {
        Ok(self.children(id)?.first().copied())
    }

    pub fn last_child(&self, id: NodeId) -> PortResult<Option<NodeId>> {
        Ok(self.children(id)?.last().copied())
    }

    pub fn previous_sibling(&self, id: NodeId) -> PortResult<Option<NodeId>> {
        self.sibling(id, -1)
    }

    pub fn next_sibling(&self, id: NodeId) -> PortResult<Option<NodeId>> {
        self.sibling(id, 1)
    }

    fn sibling(&self, id: NodeId, delta: isize) -> PortResult<Option<NodeId>> {
        let Some(parent) = self.parent(id)? else {
            return Ok(None);
        };
        let siblings = self.children(parent)?;
        Ok(siblings
            .iter()
            .position(|n| *n == id)
            .and_then(|at| at.checked_add_signed(delta))
            .and_then(|i| siblings.get(i))
            .copied())
    }

    pub fn is_connected(&self, id: NodeId) -> PortResult<bool> {
        self.contains(DOCUMENT_NODE, id)
    }

    pub fn contains(&self, parent: NodeId, child: NodeId) -> PortResult<bool> {
        self.node_ref(parent)?;
        self.node_ref(child)?;
        Ok(self.tree.ancestors(child).any(|node| node == parent))
    }

    /// A stack-based walk keeps user-controlled tree depth off the thread stack.
    pub fn subtree(&self, root: NodeId) -> PortResult<impl Iterator<Item = &NodeSnapshot>> {
        self.node_ref(root)?;
        let mut stack = vec![root];
        Ok(std::iter::from_fn(move || {
            let node = &self.tree.nodes[&stack.pop()?];
            stack.extend(node.children.iter().rev().copied());
            Some(node)
        }))
    }

    pub fn get_element_by_id(&self, value: &str) -> PortResult<Option<NodeId>> {
        self.check()?;
        if value.is_empty() {
            return Ok(None);
        }
        Ok(self
            .subtree(DOCUMENT_NODE)?
            .find(|n| n.attributes.get("id").is_some_and(|v| v == value))
            .map(|n| n.id))
    }

    /// HTML defines textarea default values, titles and inline sheets by
    /// their direct text children, excluding descendants of other elements.
    pub fn child_text(&self, id: NodeId) -> PortResult<String> {
        let mut text = String::new();
        for &child in &self.node_ref(id)?.children {
            if let NodeKind::Text(value) = &self.node_ref(child)?.kind {
                text.push_str(value);
            }
        }
        Ok(text)
    }
    pub fn text_content(&self, id: NodeId) -> PortResult<String> {
        if let NodeKind::Comment(data) | NodeKind::Text(data) = &self.node_ref(id)?.kind {
            return Ok(data.clone());
        }
        let mut text = String::new();
        for node in self.subtree(id)? {
            if let NodeKind::Text(value) = &node.kind {
                text.push_str(value);
            }
        }
        Ok(text)
    }

    pub fn create_comment(&mut self, data: &str) -> PortResult<NodeId> {
        self.allocate(NodeKind::Comment(data.into()))
    }

    /// An inert document shares the node arena and allocation budget, but is
    /// never a navigation target, rendering root or script execution context.
    pub fn create_inert_document(&mut self) -> PortResult<NodeId> {
        let id = self.allocate(NodeKind::Document)?;
        self.tree.detached_owners.insert(id, id);
        Ok(id)
    }

    /// Parser and DOM-created templates share a single contents fragment.
    pub fn template_contents(&mut self, id: NodeId) -> PortResult<NodeId> {
        if !matches!(&self.node_ref(id)?.kind,NodeKind::Element(tag) if tag=="template") {
            return Err(PortError::Invalid);
        }
        if let Some(&fragment) = self.tree.template_contents.get(&id) {
            return Ok(fragment);
        }
        let fragment = self.create_fragment()?;
        let owner = self.node_document(id)?;
        self.assign_document(owner, fragment);
        self.tree.template_contents.insert(id, fragment);
        Ok(fragment)
    }

    pub fn node_document(&self, id: NodeId) -> PortResult<NodeId> {
        self.node_ref(id)?;
        Ok(self
            .tree
            .detached_owners
            .get(&id)
            .copied()
            .unwrap_or(DOCUMENT_NODE))
    }

    pub fn adopt_node(&mut self, owner: NodeId, id: NodeId) -> PortResult<()> {
        if !matches!(self.node_ref(owner)?.kind, NodeKind::Document)
            || matches!(self.node_ref(id)?.kind, NodeKind::Document)
        {
            return Err(PortError::Unsupported);
        }
        if let Some(parent) = self.parent(id)? {
            self.remove_child(parent, id)?;
        }
        self.assign_document(owner, id);
        Ok(())
    }

    fn assign_document(&mut self, owner: NodeId, id: NodeId) {
        let owners = &mut self.tree.detached_owners;
        if owners.get(&id).copied().unwrap_or(DOCUMENT_NODE) == owner {
            return;
        }
        let mut pending = vec![id];
        while let Some(current) = pending.pop() {
            if owner == DOCUMENT_NODE {
                owners.remove(&current);
            } else {
                owners.insert(current, owner);
            }
            pending.extend(self.tree.nodes[&current].children.iter().copied());
        }
    }

    pub fn create_fragment(&mut self) -> PortResult<NodeId> {
        self.allocate(NodeKind::Fragment)
    }

    pub(super) fn install_node(&mut self, id: NodeId, kind: NodeKind, parent: Option<NodeId>) {
        self.tree.nodes.insert(
            id,
            NodeSnapshot {
                id,
                kind,
                parent,
                children: vec![],
                attributes: BTreeMap::new(),
            },
        );
        if let Some(p) = parent {
            self.tree.nodes.get_mut(&p).unwrap().children.push(id);
        }
    }

    pub(crate) fn allocate(&mut self, kind: NodeKind) -> PortResult<NodeId> {
        self.allocate_with_extra(kind, 0)
    }

    pub(super) fn allocate_with_extra(
        &mut self,
        kind: NodeKind,
        extra: usize,
    ) -> PortResult<NodeId> {
        self.check()?;
        if self.next_id >= HEAD || self.tree.nodes.len() >= self.limits.nodes {
            return Err(PortError::Quota);
        }
        match &kind {
            NodeKind::Element(s) | NodeKind::Comment(s) | NodeKind::Text(s) => {
                self.resize_strings(0, s.len().checked_add(extra).ok_or(PortError::Quota)?)?
            }
            _ => {}
        }
        let id = self.next_id;
        self.next_id += 1;
        self.install_node(id, kind, None);
        Ok(id)
    }

    pub(super) fn require_element(&self, id: NodeId) -> PortResult<()> {
        if matches!(self.node_ref(id)?.kind, NodeKind::Element(_)) {
            Ok(())
        } else {
            Err(PortError::Invalid)
        }
    }

    pub(super) fn store_attribute(&mut self, id: NodeId, name: String, value: Option<String>) {
        let attrs = &mut self.tree.nodes.get_mut(&id).unwrap().attributes;
        let old_value = match &value {
            Some(v) => attrs.insert(name.clone(), v.clone()),
            None => {
                let Some(old) = attrs.remove(&name) else {
                    return;
                };
                Some(old)
            }
        };
        if value.is_some() != old_value.is_some() {
            self.plain_order(id, &name, value.is_some());
        }
        self.record(
            id,
            MutationKind::Attributes {
                namespace: None,
                name,
                old_value,
                value,
            },
        );
    }

    pub(crate) fn append_parser_text(&mut self, id: NodeId, value: &str) -> PortResult<()> {
        let NodeKind::Text(text) = &self.node_ref(id)?.kind else {
            return Err(PortError::Invalid);
        };
        if value.is_empty() {
            return Ok(());
        }
        let prefix = if self.continued_text(id) {
            0
        } else {
            text.len()
        };
        self.check_journal(1, prefix + value.len())?;
        self.resize_strings(0, value.len())?;
        let NodeKind::Text(text) = &mut self.tree.nodes.get_mut(&id).unwrap().kind else {
            unreachable!()
        };
        let history = match self.mutations.last() {
            Some(Mutation {
                target,
                kind: MutationKind::CharacterDataAppend(change),
                ..
            }) if *target == id => change.history.clone(),
            _ => Rc::new(RefCell::new(text.clone())),
        };
        let start = text.len();
        history.borrow_mut().push_str(value);
        text.push_str(value);
        let end = text.len();
        self.record(
            id,
            MutationKind::CharacterDataAppend(TextAppend {
                history,
                start,
                end,
            }),
        );
        Ok(())
    }

    pub(super) fn write_text(&mut self, id: NodeId, data: &str) -> PortResult<()> {
        let prior = self.node_ref(id)?;
        match &prior.kind {
            NodeKind::Text(old) | NodeKind::Comment(old) => {
                self.check_journal(1, old.len() + data.len())?;
                self.resize_strings(old.len(), data.len())?;
            }
            NodeKind::Element(_) | NodeKind::Fragment => {
                let count = prior.children.len() + usize::from(!data.is_empty());
                if count != 0 {
                    self.check_journal(1, count * size_of::<NodeId>())?;
                }
            }
            NodeKind::Document => {}
        }
        let node = self.tree.nodes.get_mut(&id).unwrap();
        match &mut node.kind {
            NodeKind::Text(text) | NodeKind::Comment(text) => {
                let old_value = std::mem::replace(text, data.to_owned());
                self.record(
                    id,
                    MutationKind::CharacterData {
                        old_value,
                        value: data.into(),
                    },
                );
            }
            NodeKind::Element(_) | NodeKind::Fragment => {
                let added = if data.is_empty() {
                    vec![]
                } else {
                    vec![self.create_text(data)?]
                };
                let removed = std::mem::replace(
                    &mut self.tree.nodes.get_mut(&id).unwrap().children,
                    added.clone(),
                );
                for child in &removed {
                    self.tree.nodes.get_mut(child).unwrap().parent = None;
                    self.images.discard_subtree(&self.tree, *child);
                }
                let owner = self.node_document(id)?;
                for child in &added {
                    self.assign_document(owner, *child);
                    self.tree.nodes.get_mut(child).unwrap().parent = Some(id);
                }
                if !added.is_empty() || !removed.is_empty() {
                    self.record(
                        id,
                        MutationKind::ChildList {
                            added,
                            removed,
                            previous_sibling: None,
                            next_sibling: None,
                        },
                    );
                }
            }
            NodeKind::Document => {} // Setting document.textContent has no effect.
        }
        Ok(())
    }

    /// Validate the entire insertion first, including all children of a
    /// fragment. Failure must not detach any part of the source tree.
    pub(super) fn pre_insert(
        &mut self,
        parent: NodeId,
        child: NodeId,
        before: Option<NodeId>,
    ) -> PortResult<()> {
        let destination = self.node_ref(parent)?;
        let source = self.node_ref(child)?;
        if matches!(destination.kind, NodeKind::Text(_) | NodeKind::Comment(_))
            || matches!(source.kind, NodeKind::Document)
            || parent == child
            || (!source.children.is_empty() && self.contains(child, parent)?)
        {
            return Err(PortError::Hierarchy);
        }
        if let Some(reference) = before
            && self.parent(reference)? != Some(parent)
        {
            return Err(PortError::NotFound);
        }
        let fragment = matches!(source.kind, NodeKind::Fragment);
        let added = if fragment {
            source.children.clone()
        } else {
            vec![child]
        };
        if matches!(destination.kind, NodeKind::Document) {
            let mut has_element = destination
                .children
                .iter()
                .any(|id| *id != child && matches!(self.tree.nodes[id].kind, NodeKind::Element(_)));
            for id in &added {
                match self.tree.nodes[id].kind {
                    NodeKind::Comment(_) => {}
                    NodeKind::Element(_) if !has_element => has_element = true,
                    _ => return Err(PortError::Hierarchy),
                }
            }
        }
        let owner = self.node_document(parent)?;
        if added.is_empty() {
            self.assign_document(owner, child);
            return Ok(());
        }
        // Reserve room for both sides of a move before exposing either mutation.
        let records = 1 + usize::from(fragment || source.parent.is_some());
        self.check_journal(records, records * added.len() * size_of::<NodeId>())?;
        let before = if before == Some(child) {
            self.next_sibling(child)?
        } else {
            before
        };
        if fragment {
            self.assign_document(owner, child);
            self.tree.nodes.get_mut(&child).unwrap().children.clear();
            self.record(
                child,
                MutationKind::ChildList {
                    removed: added.clone(),
                    added: vec![],
                    previous_sibling: None,
                    next_sibling: None,
                },
            );
        } else if let Some(old) = source.parent {
            self.detach(old, child)?;
            // A connected move preserves the image and outstanding fetch.
            // Entering a detached fragment retires them like removeChild.
            if self.images.enabled() && !self.is_connected(parent)? {
                self.images.discard_subtree(&self.tree, child);
            }
        }
        let children = &mut self.tree.nodes.get_mut(&parent).unwrap().children;
        let index = before.map_or(children.len(), |sibling| {
            children.iter().position(|id| *id == sibling).unwrap()
        });
        let previous_sibling = index.checked_sub(1).map(|i| children[i]);
        children.splice(index..index, added.iter().copied());
        for node in &added {
            self.assign_document(owner, *node);
            self.tree.nodes.get_mut(node).unwrap().parent = Some(parent);
        }
        self.record(
            parent,
            MutationKind::ChildList {
                added,
                removed: vec![],
                previous_sibling,
                next_sibling: before,
            },
        );
        Ok(())
    }

    pub(super) fn detach(&mut self, parent: NodeId, child: NodeId) -> PortResult<()> {
        self.node_ref(parent)?;
        if self.parent(child)? != Some(parent) {
            return Err(PortError::NotFound);
        }
        self.check_journal(1, size_of::<NodeId>())?;
        let children = &mut self.tree.nodes.get_mut(&parent).unwrap().children;
        let index = children.iter().position(|id| *id == child).unwrap();
        children.remove(index);
        let previous_sibling = index.checked_sub(1).map(|i| children[i]);
        let next_sibling = children.get(index).copied();
        self.tree.nodes.get_mut(&child).unwrap().parent = None;
        self.record(
            parent,
            MutationKind::ChildList {
                added: vec![],
                removed: vec![child],
                previous_sibling,
                next_sibling,
            },
        );
        Ok(())
    }
}
