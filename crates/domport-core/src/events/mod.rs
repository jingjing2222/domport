//! Listener registrations live with the document. Paths are owned snapshots so
//! the VM can release the document borrow before invoking any callback.
use crate::contract::{EventPath, Listener, ListenerId, NodeId};
use std::collections::HashMap;

#[derive(Default)]
pub(crate) struct Listeners {
    entries: HashMap<NodeId, HashMap<String, Vec<Listener>>>,
}

impl Listeners {
    pub fn add(&mut self, kind: &str, listener: Listener) {
        let list = self
            .entries
            .entry(listener.node)
            .or_default()
            .entry(kind.into())
            .or_default();
        // once and passive are not part of the registration key.
        if !list
            .iter()
            .any(|l| l.id == listener.id && l.options.capture == listener.options.capture)
        {
            list.push(listener);
        }
    }

    pub fn remove(&mut self, node: NodeId, kind: &str, id: ListenerId) {
        if let Some(events) = self.entries.get_mut(&node) {
            if let Some(list) = events.get_mut(kind) {
                list.retain(|l| l.id != id);
                if list.is_empty() {
                    events.remove(kind);
                }
            }
            if events.is_empty() {
                self.entries.remove(&node);
            }
        }
    }

    fn for_event(&self, node: NodeId, kind: &str) -> &[Listener] {
        self.entries
            .get(&node)
            .and_then(|events| events.get(kind))
            .map_or(&[], Vec::as_slice)
    }

    pub fn contains(&self, kind: &str, listener: &Listener) -> bool {
        self.for_event(listener.node, kind).contains(listener)
    }

    pub fn snapshot(&self, nodes: Vec<NodeId>, kind: &str) -> EventPath {
        let mut listeners = Vec::new();
        // Ancestors capture from the root. At-target capture precedes at-target
        // bubble even if the latter was registered first.
        for (node, capture) in nodes
            .iter()
            .rev()
            .map(|n| (*n, true))
            .chain(nodes.iter().map(|n| (*n, false)))
        {
            listeners.extend(
                self.for_event(node, kind)
                    .iter()
                    .filter(|l| l.options.capture == capture)
                    .cloned(),
            );
        }
        EventPath {
            target: nodes[0],
            nodes,
            listeners,
        }
    }
}
