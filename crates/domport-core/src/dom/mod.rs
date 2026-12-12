//! One document-thread owner for the DOM, synchronous layout and native diffs.
//! Node handles are scoped by DocumentId. A detached subtree still has the same
//! DOM identities, attributes and listeners, even if its views were destroyed.
mod attributes;
mod controls;
mod limits;
mod tree;
pub use limits::DomLimits;
use limits::Usage;
pub use tree::TextAppend;

use crate::block::{BlockLayout, LayoutStats};
use crate::contract::*;
use crate::events::Listeners;
use crate::mount::MountState;
use crate::style::{ComputedStyle, DeclarationBlock as Declarations, StyleEngine, StyleStats};
use crate::text::{NativeTextBackend, NativeTextPort, ParagraphLayout, TextStats};
use std::collections::HashMap;
use std::rc::Rc;

#[cfg(test)]
#[path = "../../tests/base/mod.rs"]
mod tests;

// Keep the script source's existing host root at 1 and the first authored
// node at 2. Synthetic nodes remain exact in both JS numbers and a u32.
pub const DOCUMENT_NODE: NodeId = u32::MAX as u64;
const HTML: NodeId = DOCUMENT_NODE - 1;
const HEAD: NodeId = HTML - 1;
pub(crate) const HOST_ROOT: NodeId = 1;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Mutation {
    pub sequence: u64,
    pub target: NodeId,
    pub kind: MutationKind,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum MutationKind {
    Attributes {
        namespace: Option<String>,
        name: String,
        old_value: Option<String>,
        value: Option<String>,
    },
    CharacterData {
        old_value: String,
        value: String,
    },
    /// Consecutive parser appends share their growing history.
    CharacterDataAppend(TextAppend),
    ChildList {
        added: Vec<NodeId>,
        removed: Vec<NodeId>,
        previous_sibling: Option<NodeId>,
        next_sibling: Option<NodeId>,
    },
}

#[derive(Default)]
pub(crate) struct Tree {
    pub nodes: HashMap<NodeId, NodeSnapshot>,
    explicit_radios: HashMap<NodeId, Option<NodeId>>,
    dirty_controls: std::collections::HashSet<NodeId>,
    attribute_order: HashMap<NodeId, Vec<attributes::Entry>>,
    styles: HashMap<NodeId, Declarations>,
    computed: StyleEngine,
}

impl Tree {
    pub fn style(&self, id: NodeId, name: &str) -> &str {
        self.computed.cached(id).map_or("", |style| style.get(name))
    }

    pub fn ancestors(&self, id: NodeId) -> impl Iterator<Item = NodeId> + '_ {
        std::iter::successors(Some(id), |node| self.nodes[node].parent)
    }
}

pub struct Document {
    id: DocumentId,
    viewport: Viewport,
    closed: bool,
    next_id: NodeId,
    tree: Tree,
    listeners: Listeners,
    limits: DomLimits,
    usage: Usage,
    mutations: Vec<Mutation>,
    sequence: u64,
    layout: BlockLayout,
    mount: MountState,
    render_dirty: bool,
    text: NativeTextPort,
    font_revision: u64,
}

impl Document {
    /// A script entry starts with an empty standards-mode HTML document.
    pub fn new(id: DocumentId, viewport: Viewport) -> PortResult<Self> {
        let mut d = Self::empty(id, viewport)?;
        for (node, name, parent) in [
            (HTML, "html", DOCUMENT_NODE),
            (HEAD, "head", HTML),
            (HOST_ROOT, "body", HTML),
        ] {
            d.install_node(node, NodeKind::Element(name.into()), Some(parent));
        }
        d.invalidate(HOST_ROOT);
        Ok(d)
    }

    /// Parser entry. No html, head or body exists before the tree builder
    /// inserts it, so scripts cannot observe a synthetic later element.
    pub fn empty(id: DocumentId, viewport: Viewport) -> PortResult<Self> {
        if id.surface == 0 || id.generation == 0 || !viewport.valid() {
            return Err(PortError::Invalid);
        }
        let mut result = Self {
            id,
            viewport,
            closed: false,
            next_id: 2,
            tree: Tree::default(),
            listeners: Listeners::default(),
            limits: DomLimits::default(),
            usage: Usage::default(),
            mutations: Vec::new(),
            sequence: 0,
            layout: BlockLayout::default(),
            mount: MountState::default(),
            render_dirty: false,
            text: NativeTextPort::default(),
            font_revision: 0,
        };
        result.install_node(DOCUMENT_NODE, NodeKind::Document, None);
        Ok(result)
    }

    /// Leave any old SharedDocument permanently closed when advancing a
    /// script source. Parser-driven navigation can instead prepare empty()
    /// separately and close the old generation only on commit.
    pub fn replacement(&mut self, generation: Generation) -> PortResult<Self> {
        self.check()?;
        if generation <= self.id.generation {
            return Err(PortError::Stale);
        }
        let mut new = Self::new(
            DocumentId {
                generation,
                ..self.id
            },
            self.viewport,
        )?;
        new.text = self.text.next_document();
        new.font_revision = self.font_revision;
        self.close();
        Ok(new)
    }

    pub fn set_text_backend(&mut self, backend: Option<&NativeTextBackend>) -> PortResult<()> {
        self.check()?;
        self.text = backend.map(NativeTextBackend::port).unwrap_or_default();
        self.layout = BlockLayout::default();
        self.invalidate(self.body().unwrap_or(DOCUMENT_NODE));
        Ok(())
    }
    pub fn measure_paragraph(&mut self, paragraph: &Paragraph) -> PortResult<Rc<ParagraphLayout>> {
        self.check()?;
        self.text.layout(paragraph)
    }
    pub fn set_font_revision(&mut self, revision: u64) -> PortResult<()> {
        self.check()?;
        if revision < self.font_revision {
            return Err(PortError::Stale);
        }
        if revision != self.font_revision {
            self.font_revision = revision;
            self.text.clear();
            self.layout = BlockLayout::default();
            self.invalidate(self.body().unwrap_or(DOCUMENT_NODE));
        }
        Ok(())
    }
    pub fn text_layout(&mut self, node: NodeId) -> PortResult<Rc<ParagraphLayout>> {
        if self.frame(node)?.height == 0. {
            return Err(PortError::NotFound);
        }
        self.layout.paragraph(node).ok_or(PortError::NotFound)
    }
    pub fn text_stats(&self) -> TextStats {
        self.text.stats()
    }

    pub fn viewport(&self) -> Viewport {
        self.viewport
    }
    pub fn applied_revision(&self) -> Revision {
        self.mount.revision()
    }
    pub fn layout_stats(&self) -> LayoutStats {
        self.layout.stats()
    }
    pub fn mutation_version(&self) -> u64 {
        self.sequence
    }
    pub fn mutations(&self) -> &[Mutation] {
        &self.mutations
    }

    /// Deliver to observers and style invalidation consumers at the document
    /// checkpoint. A native flush/ACK must never consume DOM observations.
    pub fn take_mutations(&mut self) -> Vec<Mutation> {
        self.usage.journal = 0;
        std::mem::take(&mut self.mutations)
    }

    fn check(&self) -> PortResult<()> {
        if self.closed {
            Err(PortError::Closed)
        } else {
            Ok(())
        }
    }

    fn invalidate(&mut self, node: NodeId) {
        self.layout.invalidate(&self.tree, node);
        self.render_dirty = true;
    }

    fn record(&mut self, target: NodeId, kind: MutationKind) {
        self.usage.journal += self.change_size(target, &kind);
        debug_assert!(self.usage.journal <= self.limits.journal);
        debug_assert!(self.mutations.len() < self.limits.records);
        self.update_controls(target, &kind);
        self.sequence += 1;
        self.mutations.push(Mutation {
            sequence: self.sequence,
            target,
            kind,
        });
        self.invalidate(target);
    }

    /// Test immediately before invoking a listener from a path snapshot.
    /// The VM removes a once registration before entering the JS callback.
    pub fn has_listener(&self, kind: &str, listener: &Listener) -> bool {
        self.listeners.contains(kind, listener)
    }

    pub fn inline_style(&self, id: NodeId) -> Option<&Declarations> {
        self.tree.styles.get(&id)
    }

    pub fn set_style_property(
        &mut self,
        node: NodeId,
        name: &str,
        value: &str,
        priority: &str,
    ) -> PortResult<()> {
        self.require_element(node)?;
        let mut styles = self.tree.styles.get(&node).cloned().unwrap_or_default();
        if styles.set_property(name, value, priority) {
            let serialized = styles.serialize();
            self.attribute_room(node, "style", Some(&serialized))?;
            self.tree.styles.insert(node, styles);
            self.store_attribute(node, "style".into(), Some(serialized));
        }
        Ok(())
    }

    pub fn set_style_base_url(&mut self, url: &str) -> PortResult<()> {
        self.check()?;
        self.tree.computed.set_base_url(url)?;
        self.render_dirty = true;
        Ok(())
    }

    /// The caller of createElementNS supplies a local name with its original case.
    /// Only the HTML createElement path performs ASCII case folding.
    pub fn create_element_ns(&mut self, namespace: &str, name: &str) -> PortResult<NodeId> {
        self.check()?;
        let mut chars = name.chars();
        if !chars
            .next()
            .is_some_and(|c| c.is_alphabetic() || c == '_' || c == ':')
            || !chars
                .all(|c| c.is_alphanumeric() || matches!(c, '-' | '.' | '_' | ':') || !c.is_ascii())
        {
            return Err(PortError::Syntax);
        }
        self.allocate_element(name, namespace, false)
    }

    /// Charge the name and every retained foreign namespace together. The
    /// parser keeps its own metadata copy in addition to the style map.
    /// Reject before publishing an ID, even for detached JS-created nodes.
    pub(crate) fn allocate_element(
        &mut self,
        name: &str,
        namespace: &str,
        parser: bool,
    ) -> PortResult<NodeId> {
        let foreign = namespace != "http://www.w3.org/1999/xhtml";
        let extra = if foreign {
            namespace
                .len()
                .checked_mul(1 + usize::from(parser))
                .ok_or(PortError::Quota)?
        } else {
            0
        };
        let id = self.allocate_with_extra(NodeKind::Element(name.into()), extra)?;
        if foreign {
            self.tree.computed.set_namespace(id, namespace)
        }
        Ok(id)
    }

    pub(crate) fn parser_quirks(&mut self, mode: selectors::context::QuirksMode) {
        self.tree.computed.set_quirks_mode(mode)
    }

    pub fn style_stats(&self) -> StyleStats {
        self.tree.computed.stats()
    }

    /// Keep the CSSOM and caches inside their owning generation. Matching
    /// borrows the existing DOM only for the duration of the update.
    fn resolve_styles(&mut self, viewport: Viewport) -> PortResult<()> {
        self.check()?;
        if self.tree.computed.is_current(self, viewport) {
            return Ok(());
        }
        let mut engine = std::mem::take(&mut self.tree.computed);
        let updates = engine.update(self, viewport);
        self.tree.computed = engine;
        for node in updates? {
            self.invalidate(node);
        }
        Ok(())
    }

    pub fn styles(&mut self) -> PortResult<&StyleEngine> {
        self.resolve_styles(self.viewport)?;
        Ok(&self.tree.computed)
    }
    pub fn styles_mut(&mut self) -> PortResult<&mut StyleEngine> {
        self.resolve_styles(self.viewport)?;
        self.render_dirty = true;
        Ok(&mut self.tree.computed)
    }
    pub fn computed_style(&mut self, id: NodeId) -> PortResult<&ComputedStyle> {
        self.require_element(id)?;
        self.styles()?.cached(id).ok_or(PortError::NotFound)
    }
    pub fn pseudo_style(&mut self, id: NodeId, pseudo: &str) -> PortResult<ComputedStyle> {
        self.require_element(id)?;
        self.resolve_styles(self.viewport)?;
        self.tree.computed.pseudo(self, id, pseudo)
    }
    pub fn query_selector_all(&self, root: NodeId, text: &str) -> PortResult<Vec<NodeId>> {
        self.tree.computed.query(self, root, text, false)
    }
    pub fn query_selector(&self, root: NodeId, text: &str) -> PortResult<Option<NodeId>> {
        Ok(self
            .tree
            .computed
            .query(self, root, text, true)?
            .into_iter()
            .next())
    }
    pub fn matches(&self, id: NodeId, text: &str) -> PortResult<bool> {
        Ok(self.tree.computed.matches(self, id, text, false)?.is_some())
    }
    pub fn closest(&self, id: NodeId, text: &str) -> PortResult<Option<NodeId>> {
        self.tree.computed.matches(self, id, text, true)
    }

    fn update_layout(&mut self) -> PortResult<()> {
        self.resolve_styles(self.viewport)?;
        if self.layout.dirty() {
            let body = self.body().ok();
            self.layout.update(
                &self.tree,
                body,
                self.viewport,
                &mut self.text,
                self.font_revision,
            )?;
        }
        Ok(())
    }
}

impl DocumentPort for Document {
    fn root_document_node(&self) -> Option<NodeId> {
        Some(self.document_node())
    }

    fn identity(&self) -> DocumentId {
        self.id
    }

    fn body(&self) -> PortResult<NodeId> {
        let html = self.document_element()?.ok_or(PortError::NotFound)?;
        self.node_ref(html)?.children.iter().copied().find(|child| {
            matches!(&self.tree.nodes[child].kind, NodeKind::Element(name) if name == "body" || name == "frameset")
        }).ok_or(PortError::NotFound)
    }

    fn node(&self, id: NodeId) -> PortResult<NodeSnapshot> {
        self.node_ref(id).cloned()
    }

    fn create_element(&mut self, name: &str) -> PortResult<NodeId> {
        self.create_element_ns("http://www.w3.org/1999/xhtml", &name.to_ascii_lowercase())
    }

    fn create_text(&mut self, data: &str) -> PortResult<NodeId> {
        self.allocate(NodeKind::Text(data.into()))
    }

    fn insert_before(
        &mut self,
        parent: NodeId,
        child: NodeId,
        before: Option<NodeId>,
    ) -> PortResult<()> {
        self.pre_insert(parent, child, before)
    }

    fn remove_child(&mut self, parent: NodeId, child: NodeId) -> PortResult<()> {
        self.detach(parent, child)
    }

    fn set_attribute(&mut self, node: NodeId, name: &str, value: Option<&str>) -> PortResult<()> {
        self.write_attribute(node, name, value)
    }

    fn set_text(&mut self, node: NodeId, data: &str) -> PortResult<()> {
        self.write_text(node, data)
    }

    fn set_style(&mut self, node: NodeId, name: &str, value: &str) -> PortResult<()> {
        self.set_style_property(node, name, value, "")
    }
    fn style(&self, node: NodeId, name: &str) -> PortResult<String> {
        self.require_element(node)?;
        Ok(self
            .inline_style(node)
            .map_or_else(String::new, |style| style.property_value(name)))
    }

    fn frame(&mut self, node: NodeId) -> PortResult<Frame> {
        self.node_ref(node)?;
        self.update_layout()?;
        Ok(self.layout.frame(&self.tree, node))
    }

    fn add_listener(
        &mut self,
        node: NodeId,
        kind: &str,
        id: ListenerId,
        options: ListenerOptions,
    ) -> PortResult<()> {
        self.node_ref(node)?;
        self.listeners.add(kind, Listener { id, node, options });
        Ok(())
    }

    fn remove_listener(&mut self, node: NodeId, kind: &str, id: ListenerId) -> PortResult<()> {
        self.node_ref(node)?;
        self.listeners.remove(node, kind, id);
        Ok(())
    }

    fn event_path(&self, node: NodeId, kind: &str) -> PortResult<EventPath> {
        self.node_ref(node)?;
        Ok(self
            .listeners
            .snapshot(self.tree.ancestors(node).collect(), kind))
    }

    fn click(&self, tap: Tap) -> PortResult<EventPath> {
        self.check()?;
        if !tap.x.is_finite() || !tap.y.is_finite() {
            return Err(PortError::Invalid);
        }
        if tap.surface_id != self.id.surface || tap.generation != self.id.generation {
            return Err(PortError::Stale);
        }
        let target = self.mount.target(tap.revision, tap.view_id)?;
        let body = self.body().map_err(|_| PortError::Stale)?;
        if !self.contains(body, target)? {
            return Err(PortError::Stale);
        }
        self.event_path(target, "click")
    }

    fn resize(&mut self, viewport: Viewport) -> PortResult<()> {
        self.check()?;
        if !viewport.valid() {
            return Err(PortError::Invalid);
        }
        if viewport != self.viewport {
            self.viewport = viewport;
            self.invalidate(self.body().unwrap_or(DOCUMENT_NODE));
        }
        Ok(())
    }

    fn flush(&mut self) -> PortResult<Option<MountBatch>> {
        self.check()?;
        if !self.render_dirty || self.mount.busy() {
            return Ok(None);
        }
        self.update_layout()?;
        let batch = self.mount.submit(self.id, self.layout.scene(&self.tree))?;
        self.render_dirty = false;
        Ok(batch)
    }

    fn ack(&mut self, generation: Generation, revision: Revision, applied: bool) -> PortResult<()> {
        self.check()?;
        if generation != self.id.generation {
            return Err(PortError::Stale);
        }
        self.mount.ack(revision, applied)?;
        self.render_dirty |= !applied;
        Ok(())
    }

    fn close(&mut self) {
        self.closed = true;
        self.tree = Tree::default();
        self.text = NativeTextPort::default();
        self.listeners = Listeners::default();
        self.layout = BlockLayout::default();
        self.mount = MountState::default();
        self.mutations = Vec::new();
        self.render_dirty = false;
    }
}

impl StylePort for Document {
    fn invalidate(&mut self, node: NodeId, attribute: Option<&str>) {
        if self.node_ref(node).is_ok() {
            self.tree.computed.invalidate(node, attribute);
            self.render_dirty = true;
        }
    }
    fn computed(&mut self, node: NodeId, property: &str, viewport: Viewport) -> PortResult<String> {
        self.require_element(node)?;
        self.resolve_styles(viewport)?;
        Ok(self
            .tree
            .computed
            .cached(node)
            .map_or_else(String::new, |style| style.property_value(property)))
    }
}
