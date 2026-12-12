use super::*;
#[derive(Clone, Debug, Default)]
pub struct MockView {
    pub parent: Option<NodeId>,
    pub children: Vec<NodeId>,
    pub props: Props,
}
#[derive(Clone)]
pub struct MockMount {
    pub document: DocumentId,
    pub revision: Revision,
    pub views: BTreeMap<NodeId, MockView>,
    pub creations: u64,
}
impl MockMount {
    pub fn new(document: DocumentId) -> Self {
        Self {
            document,
            revision: 0,
            views: BTreeMap::from([(1, MockView::default())]),
            creations: 0,
        }
    }
    fn detach(&mut self, id: NodeId) -> PortResult<()> {
        let parent = self
            .views
            .get_mut(&id)
            .and_then(|v| v.parent.take())
            .ok_or(PortError::Invalid)?;
        self.views
            .get_mut(&parent)
            .unwrap()
            .children
            .retain(|c| *c != id);
        Ok(())
    }
    fn op(&mut self, op: &MountOp) -> PortResult<()> {
        use MountOp::*;
        match op {
            Create { id, initial, .. } if *id > 1 && !self.views.contains_key(id) => {
                self.creations += 1;
                self.views.insert(
                    *id,
                    MockView {
                        props: initial.clone(),
                        ..Default::default()
                    },
                );
            }
            Update { id, patch } => {
                let p = &mut self.views.get_mut(id).ok_or(PortError::Invalid)?.props;
                if patch.frame.is_some() {
                    p.frame = patch.frame
                }
                if patch.background.is_some() {
                    p.background = patch.background
                }
                if patch.foreground.is_some() {
                    p.foreground = patch.foreground
                }
                if patch.font.is_some() {
                    p.font.clone_from(&patch.font)
                }
                if patch.text.is_some() {
                    p.text.clone_from(&patch.text)
                }
                if let Some(key) = patch.image {
                    p.image = (key != 0).then_some(key)
                }
                if patch.transform.is_some() {
                    p.transform = patch.transform
                }
                if let Some(axes) = patch.clipping {
                    p.clipping = (axes != 0).then_some(axes);
                }
            }
            Insert { parent, id, index } | Move { parent, id, index } if *id != 1 => {
                if matches!(op, Move { .. }) {
                    self.detach(*id)?;
                }
                if self.views.get(id).is_none_or(|v| v.parent.is_some()) {
                    return Err(PortError::Invalid);
                }
                let mut n = Some(*parent);
                while let Some(k) = n {
                    if k == *id {
                        return Err(PortError::Hierarchy);
                    }
                    n = self.views.get(&k).ok_or(PortError::Invalid)?.parent
                }
                let children = &mut self.views.get_mut(parent).unwrap().children;
                if *index as usize > children.len() {
                    return Err(PortError::Invalid);
                }
                children.insert(*index as usize, *id);
                self.views.get_mut(id).unwrap().parent = Some(*parent);
            }
            Remove { id } => self.detach(*id)?,
            Destroy { id }
                if *id != 1
                    && self
                        .views
                        .get(id)
                        .is_some_and(|v| v.parent.is_none() && v.children.is_empty()) =>
            {
                self.views.remove(id);
            }
            _ => return Err(PortError::Invalid),
        }
        Ok(())
    }
}
impl MountPort for MockMount {
    fn apply(&mut self, b: &MountBatch) -> PortResult<Revision> {
        if b.surface_id != self.document.surface
            || b.generation != self.document.generation
            || b.base_revision != self.revision
            || b.revision <= self.revision
        {
            return Err(PortError::Stale);
        }
        let mut draft = self.clone();
        for op in &b.ops {
            draft.op(op)?;
        }
        draft.revision = b.revision;
        *self = draft;
        Ok(self.revision)
    }
}
