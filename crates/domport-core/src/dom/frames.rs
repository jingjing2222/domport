use super::*;
use crate::mount::{FrameScene, Scene};

/// A reusable factory for fresh per-document caches. It retains only weak
/// references to the surface's synchronous native callbacks.
#[derive(Default)]
pub struct DocumentBackends {
    text: NativeTextPort,
    images: Images,
}
impl DocumentBackends {
    pub fn new(text: Option<&NativeTextBackend>, images: Option<&ImageBackend>) -> Self {
        let mut slots = Images::default();
        slots.register(images);
        Self {
            text: text.map(NativeTextBackend::port).unwrap_or_default(),
            images: slots,
        }
    }
    pub fn empty(&self, id: DocumentId, viewport: Viewport) -> PortResult<Document> {
        let mut doc = Document::empty(id, viewport)?;
        doc.text = self.text.next_document();
        doc.images = self.images.next_document();
        Ok(doc)
    }
}
impl Document {
    fn embedded_box(&self, owner: NodeId) -> Option<Frame> {
        self.layout.complex.as_ref()?.content_box(owner)
    }
    pub fn iframe_box(&mut self, owner: NodeId) -> PortResult<Option<Frame>> {
        self.node_ref(owner)?;
        self.update_layout()?;
        Ok(self.embedded_box(owner))
    }
    pub fn iframe_offset(&mut self, owner: NodeId, x: f32, y: f32) -> PortResult<[f32; 2]> {
        let frame = self.iframe_box(owner)?.ok_or(PortError::Stale)?;
        let inverse = self
            .world_transform(owner)?
            .and_then(|m| m.inverse())
            .ok_or(PortError::Stale)?;
        let (x, y) = inverse.apply(x, y);
        Ok([x - frame.x, y - frame.y])
    }
    pub(super) fn composite_scene(&mut self, typography: bool) -> PortResult<Scene> {
        let mut scene = self.layout.scene(&self.tree);
        self.project_list_markers(&mut scene)?;
        // Text nodes use the computed style of their nearest element. Apply
        // the resolved foreground even without a downloadable font registry.
        scene.project_text(|node, props| {
            if let Some(css) = self.mounted_text_style(node) {
                props.foreground = crate::block::color(css.get("color"));
                if self.web_scope != 0 || typography {
                    props.font = Some(self.mounted_font(node, css));
                }
            }
        });
        for (&owner, child) in &self.frames {
            if let Some(frame) = self.embedded_box(owner)
                && frame.width > 0.
                && frame.height > 0.
            {
                scene.embed(owner, child, frame)?;
            }
        }
        Ok(scene)
    }
    /// Capture a changed child without opening a second ACK transaction.
    /// The outer document owns the single native commit for the whole tree.
    pub fn take_frame_scene(&mut self) -> PortResult<Option<FrameScene>> {
        self.check()?;
        if !self.render_dirty {
            return Ok(None);
        }
        self.update_layout()?;
        let scene = FrameScene::capture(self.id, self.composite_scene(false)?, |key| {
            self.images.bytes(key)
        })?;
        self.render_dirty = false;
        Ok(Some(scene))
    }
    pub fn publish_frame(&mut self, owner: NodeId, frame: FrameScene) -> PortResult<()> {
        if !matches!(&self.node_ref(owner)?.kind,NodeKind::Element(tag) if tag=="iframe")
            || !self.is_connected(owner)?
        {
            return Err(PortError::Hierarchy);
        }
        if frame.document.surface != self.id.surface
            || frame.document.generation <= self.id.generation
            || self
                .frames
                .iter()
                .any(|(&id, other)| id != owner && other.document == frame.document)
            || self
                .frames
                .get(&owner)
                .is_some_and(|prior| prior.document.generation > frame.document.generation)
        {
            return Err(PortError::Stale);
        }
        self.frames.insert(owner, frame);
        self.render_dirty = true;
        Ok(())
    }
    pub fn unpublish_frame(&mut self, owner: NodeId, document: DocumentId) -> PortResult<()> {
        self.check()?;
        if let Some(child) = self.frames.get(&owner) {
            if child.document != document {
                return Err(PortError::Stale);
            }
            self.frames.remove(&owner);
            self.render_dirty = true;
        }
        Ok(())
    }
    /// Only views in the accepted composite can participate in native input.
    /// A child VM never receives its own native acknowledgment.
    pub fn frame_views(&self) -> PortResult<HashMap<DocumentId, HashMap<NodeId, NodeId>>> {
        self.check()?;
        let mut frames = HashMap::<DocumentId, HashMap<NodeId, NodeId>>::new();
        for (&view, &(document, node)) in self.mount.embedded_views() {
            frames.entry(document).or_default().insert(node, view);
        }
        Ok(frames)
    }
    pub fn frame_target(&self, tap: Tap) -> PortResult<Option<(DocumentId, NodeId)>> {
        self.check()?;
        if !tap.x.is_finite() || !tap.y.is_finite() {
            return Err(PortError::Invalid);
        }
        if tap.surface_id != self.id.surface || tap.generation != self.id.generation {
            return Err(PortError::Stale);
        }
        self.mount.embedded(tap.revision, tap.view_id)
    }
}
