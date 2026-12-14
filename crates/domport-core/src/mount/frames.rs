//! Child browsing contexts never share a DOM or native ID space. Translate
//! each visible view once, then diff the composite at the outermost surface.
use super::*;
use std::rc::Rc;

pub(super) const SHIFT: u32 = 33; // local DOM IDs plus the displaced host root (2^32)
pub(crate) fn is_frame_id(id: u64) -> bool {
    id >= 1 << SHIFT
}

pub struct FrameScene {
    pub(crate) document: DocumentId,
    scene: Scene,
}
impl FrameScene {
    pub(crate) fn capture(
        document: DocumentId,
        mut scene: Scene,
        mut image: impl FnMut(u64) -> PortResult<Rc<[u8]>>,
    ) -> PortResult<Self> {
        if document.generation >= 1 << (63 - SHIFT) {
            return Err(PortError::Quota);
        }
        for key in scene
            .views
            .values()
            .filter_map(|v| v.props.image)
            .filter(|&k| k != 0 && !is_frame_id(k))
        {
            scene.bytes.insert(key, image(key)?);
        }
        Ok(Self { document, scene })
    }
    fn key(&self, local: u64) -> u64 {
        if is_frame_id(local) {
            local
        } else {
            (self.document.generation << SHIFT) | local
        }
    }
    pub(crate) fn image(&self, key: u64) -> Option<Rc<[u8]>> {
        let local = if key >> SHIFT == self.document.generation {
            key & ((1 << SHIFT) - 1)
        } else {
            key
        };
        self.scene.bytes.get(&local).cloned()
    }
}
impl Scene {
    pub(crate) fn embed(
        &mut self,
        owner: NodeId,
        child: &FrameScene,
        viewport: Frame,
    ) -> PortResult<()> {
        let Some(frame) = self.views.get_mut(&owner) else {
            return Ok(());
        }; // display:none
        if frame.kind != ViewKind::Box {
            return Err(PortError::Hierarchy);
        }
        frame.children.push(child.key(HOST_ROOT));
        for &source in &child.scene.order {
            let key = child.key(source);
            let mut view = child.scene.views[&source].clone();
            if source == HOST_ROOT {
                view.parent = Some(owner);
                view.props.frame = Some(viewport);
                // The document viewport bounds its descendants even when
                // the owner allows overflow and no native scroll plan runs.
                view.props.clipping = Some(3);
            } else {
                view.parent = view.parent.map(|parent| child.key(parent))
            }
            for item in &mut view.children {
                *item = child.key(*item)
            }
            if let Some(image) = view.props.image.as_mut()
                && *image != 0
            {
                *image = child.key(*image);
            }
            if let Some(target) = child
                .scene
                .embedded
                .get(&source)
                .copied()
                .or_else(|| view.node.take().map(|id| (child.document, id)))
            {
                self.embedded.insert(key, target);
            }
            if self.views.insert(key, view).is_some() {
                return Err(PortError::Hierarchy);
            }
            self.order.push(key);
        }
        for (&key, bytes) in &child.scene.bytes {
            self.bytes.insert(child.key(key), bytes.clone());
        }
        Ok(())
    }
}
impl MountState {
    pub(crate) fn embedded_views(
        &self,
    ) -> &std::collections::HashMap<NodeId, (DocumentId, NodeId)> {
        &self.applied.embedded
    }
    pub(crate) fn embedded(
        &self,
        revision: Revision,
        view: NodeId,
    ) -> PortResult<Option<(DocumentId, NodeId)>> {
        if revision == 0 || revision != self.revision {
            return Err(PortError::Stale);
        }
        Ok(self.applied.embedded.get(&view).copied())
    }
}
