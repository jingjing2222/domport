//! One document-thread owner for the DOM, synchronous layout and native diffs.
//! Node handles are scoped by DocumentId. A detached subtree still has the same
//! DOM identities, attributes and listeners, even if its views were destroyed.
mod attributes;
mod controls;
mod frames;
mod limits;
mod lists;
#[cfg(feature = "web-scene")]
mod observation;
mod style_policy;
mod tree;
pub use frames::DocumentBackends;
pub use limits::DomLimits;
use limits::Usage;
pub use style_policy::{InlineKind, InlineStyle};
pub use tree::TextAppend;

use crate::block::{BlockLayout, LayoutStats};
use crate::contract::*;
use crate::events::Listeners;
use crate::layout::{Affine, ImageBackend, ImageRequest, ImageSize, Images, Inputs};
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
    // Ordinary nodes belong to DOCUMENT_NODE. Keep only exceptions for inert
    // HTML documents, including nodes retained after their removal.
    detached_owners: HashMap<NodeId, NodeId>,
    template_contents: HashMap<NodeId, NodeId>,
    explicit_radios: HashMap<NodeId, Option<NodeId>>,
    dirty_controls: std::collections::HashSet<NodeId>,
    attribute_order: HashMap<NodeId, Vec<attributes::Entry>>,
    styles: HashMap<NodeId, Declarations>,
    style_policy: style_policy::StylePolicy,
    computed: StyleEngine,
    font_data: HashMap<String, Rc<[u8]>>,
}

impl Tree {
    pub fn css(&self, id: NodeId) -> Option<&ComputedStyle> {
        self.computed.cached(id)
    }
    pub fn is_svg(&self, id: NodeId) -> bool {
        self.computed.is_svg_element(id)
    }
    pub fn font_face(&self, family: &str) -> Option<ttf_parser::Face<'_>> {
        family.split(',').find_map(|part| {
            let name = part.trim().trim_matches(['\'', '"']).to_lowercase();
            ttf_parser::Face::parse(self.font_data.get(&name)?, 0).ok()
        })
    }
    pub fn style(&self, id: NodeId, name: &str) -> &str {
        self.computed.cached(id).map_or("", |style| style.get(name))
    }

    // Empty or malformed lang explicitly resets inheritance. Never reject a
    // document because an author supplied a tag larger than the native wire.
    pub fn language(&self, id: NodeId) -> &str {
        self.ancestors(id)
            .find_map(|node| self.nodes[&node].attributes.get("lang"))
            .map_or("", |tag| Self::language_tag(tag))
    }
    pub fn language_tag(tag: &str) -> &str {
        if crate::contract::valid_text_language(tag) {
            tag
        } else {
            ""
        }
    }
    pub fn ancestors(&self, id: NodeId) -> impl Iterator<Item = NodeId> + '_ {
        std::iter::successors(Some(id), |node| self.nodes[node].parent)
    }
}

pub struct Document {
    id: DocumentId,
    presentation: Generation,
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
    frames: std::collections::BTreeMap<NodeId, crate::mount::FrameScene>,
    render_dirty: bool,
    text: NativeTextPort,
    images: Images,
    native_scroll: bool,
    scroll_version: u64,
    pub(crate) semantics_version: u64,
    font_revision: u64,
    web_scope: u32,
    web_fonts: HashMap<String, u64>,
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
            presentation: id.generation,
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
            frames: Default::default(),
            render_dirty: false,
            text: NativeTextPort::default(),
            images: Images::default(),
            native_scroll: false,
            scroll_version: 0,
            semantics_version: 0,
            font_revision: 0,
            web_scope: 0,
            web_fonts: Default::default(),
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
        new.images = self.images.next_document();
        new.native_scroll = self.native_scroll;
        if self.web_scope == 0 {
            new.font_revision = self.font_revision;
        }
        self.close();
        Ok(new)
    }

    /// Include system fonts on unscoped local documents for DPM2, independently
    /// of which text measurement callback the host has registered.
    pub fn flush_with_typography(&mut self) -> PortResult<Option<MountBatch>> {
        self.flush_for_host(true)
    }

    fn flush_for_host(&mut self, typography: bool) -> PortResult<Option<MountBatch>> {
        self.check()?;
        #[cfg(feature = "engine-probe")]
        crate::counters::record(|c| c.flushes += 1);
        if !self.render_dirty || self.mount.busy() {
            return Ok(None);
        }
        self.update_layout()?;
        let scene = self.composite_scene(typography)?;
        let batch = self.mount.submit(self.id, scene)?;
        #[cfg(feature = "engine-probe")]
        crate::counters::record(|c| c.mounts += u64::from(batch.is_some()));
        self.render_dirty = false;
        Ok(batch)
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
    pub fn set_web_font_scope(&mut self, scope: u32) -> PortResult<()> {
        if scope == 0 || self.web_scope != 0 || self.tree.nodes.len() != 1 {
            return Err(PortError::Invalid);
        }
        self.set_font_revision(u64::from(scope) << 32)?;
        self.web_scope = scope;
        Ok(())
    }
    pub fn publish_web_font(&mut self, family: &str, revision: u64) -> PortResult<()> {
        if self.web_scope == 0
            || revision >> 32 != u64::from(self.web_scope)
            || revision as u32 == 0
            || family.is_empty()
        {
            return Err(PortError::Invalid);
        }
        self.set_font_revision(revision)?;
        self.web_fonts.insert(family.to_lowercase(), revision);
        Ok(())
    }
    /// Validate the exact bytes before invoking an external registrar.
    pub fn validate_font_metrics(&self, scope: u32, family: &str, data: &[u8]) -> PortResult<()> {
        self.check()?;
        if scope == 0 || scope != self.web_scope {
            return Err(PortError::Stale);
        }
        if family.is_empty() || family.len() > 4096 || data.len() > (8 << 20) {
            return Err(PortError::Invalid);
        }
        ttf_parser::Face::parse(data, 0)
            .map(|_| ())
            .map_err(|_| PortError::Invalid)
    }
    /// Supply bounded, decoded SFNT bytes for scalable vector text. The
    /// owning page charges the retained copy to its response-data budget.
    /// The corresponding publication revision invalidates layout.
    pub fn retain_font_metrics(&mut self, scope: u32, family: &str, data: &[u8]) -> PortResult<()> {
        self.validate_font_metrics(scope, family, data)?;
        self.tree
            .font_data
            .insert(family.to_lowercase(), Rc::from(data));
        Ok(())
    }
    fn mounted_text_style(&self, node: NodeId) -> Option<&ComputedStyle> {
        let source = &self.tree.nodes[&node];
        let styled = if matches!(source.kind, NodeKind::Text(_)) {
            source.parent?
        } else {
            node
        };
        self.tree.css(styled)
    }
    fn mounted_font(&self, node: NodeId, css: &ComputedStyle) -> TextFont {
        let locale = self.tree.language(node).to_owned();
        let size = css.font_size().clamp(0., 16384.);
        let list = css.native_families();
        let mut prefix = String::new();
        if !self.web_fonts.is_empty() && list.len() <= 4096 && !list.contains('\0') {
            for candidate in crate::style::font_families(&list) {
                // These generic families are guaranteed by both hosts. A
                // named family before a downloaded one must be tried on the
                // actual device, where its availability can be determined.
                if candidate.generic {
                    break;
                }
                candidate.append_to(&mut prefix);
                if let Some(&revision) = self.web_fonts.get(&candidate.name.to_lowercase()) {
                    if prefix.len() > 4096 {
                        break;
                    }
                    return TextFont {
                        revision,
                        size,
                        family: prefix,
                        locale,
                        style: css.font_style(),
                    };
                }
            }
        }
        let family = if list.is_empty() || list.len() > 4096 || list.contains('\0') {
            "serif".to_owned()
        } else {
            list
        };
        TextFont {
            revision: self.font_revision & (!0u64 << 32),
            size,
            family,
            locale,
            style: css.font_style(),
        }
    }
    pub fn text_layout(&mut self, node: NodeId) -> PortResult<Rc<ParagraphLayout>> {
        // Explicit zero leading can leave a shaped run with positive
        // advance. An absent or hidden cached box has neither dimension.
        let frame = self.frame(node)?;
        if frame.height == 0. && frame.width == 0. {
            return Err(PortError::NotFound);
        }
        self.layout.paragraph(node).ok_or(PortError::NotFound)
    }
    pub fn text_stats(&self) -> TextStats {
        self.text.stats()
    }

    pub fn set_image_backend(&mut self, backend: Option<&ImageBackend>) -> PortResult<()> {
        self.check()?;
        self.images.register(backend);
        self.invalidate(self.body().unwrap_or(DOCUMENT_NODE));
        Ok(())
    }
    pub fn begin_image(&mut self, node: NodeId) -> PortResult<ImageRequest> {
        if !matches!(&self.node_ref(node)?.kind, NodeKind::Element(tag) if tag=="img") {
            return Err(PortError::Invalid);
        }
        if !self.is_connected(node)? {
            return Err(PortError::Stale);
        }
        let source = self
            .attribute(node, "src")?
            .ok_or(PortError::NotFound)?
            .to_string();
        let request = self.images.begin(self.id, node, &source)?;
        self.invalidate(node);
        Ok(request)
    }
    /// Begin an image selected by the source-set algorithm. The authored
    /// fallback remains available to script. The slot serial and all source
    /// attribute mutations guard against late responses after reselection.
    pub fn begin_selected_image(
        &mut self,
        node: NodeId,
        source: &str,
        density: f32,
    ) -> PortResult<ImageRequest> {
        if !matches!(&self.node_ref(node)?.kind, NodeKind::Element(tag) if tag=="img") {
            return Err(PortError::Invalid);
        }
        // new Image() can start before its node is inserted. Removing a
        // connected subtree still invalidates every slot in that subtree.
        let request = self.images.select(self.id, node, source, Some(density))?;
        self.invalidate(node);
        Ok(request)
    }
    pub fn clear_image(&mut self, node: NodeId) -> PortResult<()> {
        if !matches!(&self.node_ref(node)?.kind, NodeKind::Element(tag) if tag=="img") {
            return Err(PortError::Invalid);
        }
        self.images.invalidate(node);
        self.invalidate(node);
        Ok(())
    }
    /// Return the decoded pixel size for quota accounting. Layout uses the
    /// density-corrected intrinsic size exposed through image_size().
    pub fn finish_image(&mut self, request: &ImageRequest, data: &[u8]) -> PortResult<ImageSize> {
        self.check()?;
        if request.document != self.id
            || (request.density.is_none() && !self.is_connected(request.node)?)
            || (request.density.is_none()
                && self.attribute(request.node, "src")? != Some(request.source.as_str()))
        {
            return Err(PortError::Stale);
        }
        let size = self.images.finish(request, data)?;
        self.invalidate(request.node);
        Ok(size)
    }
    pub fn cancel_image(&mut self, request: &ImageRequest) -> PortResult<()> {
        self.check()?;
        if request.document != self.id {
            return Err(PortError::Stale);
        }
        self.images.cancel(request)
    }
    pub fn image_bytes(&self, key: u64) -> PortResult<Rc<[u8]>> {
        self.check()?;
        if crate::mount::is_frame_id(key) {
            return self
                .frames
                .values()
                .find_map(|frame| frame.image(key))
                .ok_or(PortError::Stale);
        }
        self.images.bytes(key)
    }
    pub fn image_size(&mut self, node: NodeId) -> PortResult<Option<ImageSize>> {
        self.node_ref(node)?;
        self.update_layout()?;
        Ok(self.images.intrinsic(node).map(|(_, s)| s))
    }
    pub fn loaded_image_size(&self, node: NodeId) -> PortResult<Option<ImageSize>> {
        self.node_ref(node)?;
        Ok(self.images.intrinsic(node).map(|(_, size)| size))
    }
    pub fn world_transform(&mut self, node: NodeId) -> PortResult<Option<Affine>> {
        let frame = self.frame(node)?;
        Ok(match &self.layout.complex {
            Some(engine) => engine.transform(node),
            None => (frame.width > 0. || frame.height > 0.)
                .then(|| Affine::translation(frame.x, frame.y)),
        })
    }
    pub fn applied_view(&self, node: NodeId) -> PortResult<Option<NodeId>> {
        self.check()?;
        Ok(self.mount.applied_view(node))
    }
    pub fn applied_node(&self, view: NodeId) -> PortResult<Option<NodeId>> {
        self.check()?;
        Ok(self.mount.applied_node(view))
    }
    /// Restoring the native hierarchy does not replace the JavaScript realm.
    /// Only the active presentation may supply native input and plan replies.
    pub fn presentation_id(&self) -> DocumentId {
        DocumentId {
            generation: self.presentation,
            ..self.id
        }
    }
    pub fn resume_presentation(&mut self, generation: Generation) -> PortResult<()> {
        self.check()?;
        if generation <= self.presentation {
            return Err(PortError::Stale);
        }
        self.presentation = generation;
        Ok(())
    }
    pub fn set_native_scroll(&mut self, enabled: bool) -> PortResult<()> {
        self.check()?;
        if self.native_scroll != enabled {
            self.native_scroll = enabled;
            self.invalidate(self.body().unwrap_or(DOCUMENT_NODE));
        }
        Ok(())
    }
    pub fn scroll_version(&self) -> u64 {
        self.scroll_version
    }
    /// Only viewport-fixed views need compensation for native root scrolling.
    /// A transformed containing block scrolls its fixed descendants normally.
    pub fn is_viewport_fixed(&mut self, node: NodeId) -> PortResult<bool> {
        self.node_ref(node)?;
        self.update_layout()?;
        Ok(self
            .layout
            .complex
            .as_ref()
            .is_some_and(|engine| engine.is_viewport_fixed(node)))
    }
    pub fn layout_parent(&mut self, node: NodeId) -> PortResult<Option<NodeId>> {
        self.node_ref(node)?;
        self.update_layout()?;
        if let Some(engine) = &self.layout.complex {
            return Ok(engine.parent(node));
        }
        if self.body() == Ok(node) {
            return Ok(None);
        }
        self.parent(node)
    }
    /// CSSOM exposes used margins and padding. Retain percentages in the
    /// cascade so resizing the containing block also changes later reads.
    pub fn resolved_property(&mut self, node: NodeId, name: &str) -> PortResult<String> {
        use crate::style::used_length;
        let value = self.computed_style(node)?.property_value(name);
        if !(name.starts_with("margin-") || name.starts_with("padding-")) || !value.contains('%') {
            return Ok(value);
        }
        let mut width = self.viewport().width;
        if let Some(parent) = self.layout_parent(node)? {
            let frame = self.frame(parent)?;
            let style = self.computed_style(parent)?;
            let inset: f32 = [
                "border-left-width",
                "border-right-width",
                "padding-left",
                "padding-right",
            ]
            .into_iter()
            .filter_map(|key| used_length(style.get(key), frame.width))
            .sum();
            width = (frame.width - inset).max(0.);
        }
        Ok(used_length(&value, width).map_or(value, |px| format!("{px}px")))
    }
    pub(crate) fn client_origin(&mut self, node: NodeId) -> PortResult<[f32; 2]> {
        self.node_ref(node)?;
        self.update_layout()?;
        Ok(self
            .layout
            .complex
            .as_ref()
            .map_or([0.; 2], |layout| layout.client_origin(node)))
    }
    pub fn clip_axes(&mut self, node: NodeId) -> PortResult<[bool; 2]> {
        self.node_ref(node)?;
        self.update_layout()?;
        Ok(self
            .layout
            .complex
            .as_ref()
            .map_or([false; 2], |engine| engine.clip_axes(node)))
    }
    /// CSS pixels in left, top, right, bottom order. Auto edges are absent.
    pub fn sticky_insets(&mut self, node: NodeId) -> PortResult<Option<[Option<f32>; 4]>> {
        self.node_ref(node)?;
        self.update_layout()?;
        Ok(self
            .layout
            .complex
            .as_ref()
            .and_then(|engine| engine.sticky_insets(node)))
    }
    pub fn sticky_offset(&mut self, node: NodeId) -> PortResult<(f32, f32)> {
        self.node_ref(node)?;
        self.update_layout()?;
        Ok(self
            .layout
            .complex
            .as_ref()
            .map_or((0., 0.), |engine| engine.sticky_offset(node)))
    }
    pub fn scroll_ancestor(&mut self, node: NodeId) -> PortResult<Option<NodeId>> {
        self.node_ref(node)?;
        self.update_layout()?;
        Ok(self
            .layout
            .complex
            .as_ref()
            .and_then(|engine| engine.scroll_ancestor(node)))
    }
    pub fn hit_test(&mut self, x: f32, y: f32) -> PortResult<Option<NodeId>> {
        if !x.is_finite() || !y.is_finite() {
            return Err(PortError::Invalid);
        }
        self.update_layout()?;
        if let Some(engine) = &self.layout.complex {
            return Ok(engine.hit(x, y));
        }
        let Some(body) = self.body().ok() else {
            return Ok(None);
        };
        let mut hit = None;
        for node in self.subtree(body)? {
            let frame = self.layout.frame(&self.tree, node.id);
            if x >= frame.x
                && y >= frame.y
                && x < frame.x + frame.width
                && y < frame.y + frame.height
                && self.tree.style(node.id, "pointer-events") != "none"
            {
                hit = Some(node.id)
            }
        }
        Ok(hit)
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
    /// Discard both cache layers without altering the document, its mutations
    /// or the last native scene. Only the differential probe has this API.
    #[cfg(feature = "engine-probe")]
    pub fn cold_layout_for_probe(&mut self) {
        self.tree.computed.force_recompute();
        self.layout = Default::default();
        self.invalidate(self.body().unwrap_or(DOCUMENT_NODE));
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
        if matches!(&kind, MutationKind::Attributes { namespace: None, name, .. }
            if matches!(name.as_str(), "src" | "srcset" | "sizes"))
        {
            self.images.invalidate(target)
        }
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
            .is_some_and(|c| !c.is_ascii() || c.is_ascii_alphabetic() || matches!(c, '_' | ':'))
            || !chars.all(|c| !matches!(c, '\0' | '\t' | '\n' | '\x0c' | '\r' | ' ' | '/' | '>'))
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
        self.semantics_version = self.semantics_version.wrapping_add(1);
        self.render_dirty = true;
        Ok(&mut self.tree.computed)
    }
    pub fn attached_styles(&self, node: NodeId) -> PortResult<StyleEngine> {
        let owner = self.node_document(node)?;
        if owner == self.document_node() || !self.contains(owner, node)? {
            return Err(PortError::NotFound);
        }
        StyleEngine::snapshot(self, owner)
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

    fn scroll_target(&mut self, node: NodeId) -> PortResult<NodeId> {
        self.node_ref(node)?;
        let Ok(body) = self.body() else {
            return Ok(node);
        };
        if node != body && self.document_element()? != Some(node) {
            return Ok(node);
        }
        // The lightweight block path has no scrolling state. A viewport
        // read or write needs the same extents and clamping as native scroll,
        // including when the document has no explicit overflow declaration.
        if self.layout.complex.is_none() {
            self.layout.complex = Some(crate::layout::Engine::default());
            self.invalidate(body);
        }
        Ok(body)
    }

    fn update_layout(&mut self) -> PortResult<()> {
        self.resolve_styles(self.viewport)?;
        if self.layout.dirty() {
            let body = self.body().ok();
            self.layout.update(
                &self.tree,
                body,
                Inputs {
                    document: self.id,
                    viewport: self.viewport,
                    text: &mut self.text,
                    revision: self.font_revision,
                    images: &mut self.images,
                    native_scroll: self.native_scroll,
                },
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
        let node = self.node_ref(id)?;
        #[cfg(feature = "engine-probe")]
        crate::counters::record(|c| c.node_copies += 1);
        Ok(node.clone())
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
        self.detach(parent, child)?;
        self.images.discard_subtree(&self.tree, child);
        Ok(())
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
    fn bounding_rect(&mut self, node: NodeId) -> PortResult<Frame> {
        let frame = self.frame(node)?;
        Ok(self
            .layout
            .complex
            .as_ref()
            .map_or(frame, |engine| engine.bounds(node)))
    }
    fn scroll_metrics(&mut self, node: NodeId) -> PortResult<[f32; 6]> {
        let node = self.scroll_target(node)?;
        let f = self.frame(node)?;
        Ok(self
            .layout
            .complex
            .as_ref()
            .map_or([0., 0., f.width, f.height, f.width, f.height], |engine| {
                engine.scroll_metrics(node)
            }))
    }
    fn set_scroll(&mut self, node: NodeId, x: f32, y: f32) -> PortResult<()> {
        if !x.is_finite() || !y.is_finite() {
            return Err(PortError::Invalid);
        }
        let node = self.scroll_target(node)?;
        self.update_layout()?;
        if let Some(engine) = &mut self.layout.complex {
            engine.set_scroll(node, x, y)?;
            self.scroll_version = self.scroll_version.checked_add(1).ok_or(PortError::Quota)?;
            self.render_dirty |= !self.native_scroll;
        }
        Ok(())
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
        self.flush_for_host(false)
    }

    fn ack(&mut self, generation: Generation, revision: Revision, applied: bool) -> PortResult<()> {
        self.check()?;
        #[cfg(feature = "engine-probe")]
        crate::counters::record(|c| c.acknowledgements += 1);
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
        self.images = Images::default();
        self.listeners = Listeners::default();
        self.layout = BlockLayout::default();
        self.mount = MountState::default();
        self.frames.clear();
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
