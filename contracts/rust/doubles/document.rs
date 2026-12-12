use super::*;

/// Minimal, observable single-block model for the QuickJS adapter tests.
pub struct DocumentDouble {
    pub id: DocumentId,
    pub nodes: BTreeMap<NodeId, NodeSnapshot>,
    pub styles: HashMap<(NodeId, String), String>,
    pub writes: Vec<(NodeId, String, String)>,
    pub listeners: Vec<(String, Listener)>,
    pub closed: bool,
}
impl Default for DocumentDouble {
    fn default() -> Self {
        let mut d = Self {
            id: DocumentId {
                surface: 7,
                generation: 1,
            },
            nodes: BTreeMap::new(),
            styles: HashMap::new(),
            writes: vec![],
            listeners: vec![],
            closed: false,
        };
        d.create_element("body").unwrap();
        d
    }
}
impl DocumentDouble {
    fn check(&self) -> PortResult<()> {
        if self.closed {
            Err(PortError::Closed)
        } else {
            Ok(())
        }
    }
    fn allocate(&mut self, kind: NodeKind) -> PortResult<NodeId> {
        self.check()?;
        let id = self.nodes.len() as u64 + 1;
        self.nodes.insert(
            id,
            NodeSnapshot {
                id,
                kind,
                parent: None,
                children: vec![],
                attributes: BTreeMap::new(),
            },
        );
        Ok(id)
    }
}
impl DocumentPort for DocumentDouble {
    fn identity(&self) -> DocumentId {
        self.id
    }
    fn body(&self) -> PortResult<NodeId> {
        self.check()?;
        Ok(1)
    }
    fn node(&self, id: NodeId) -> PortResult<NodeSnapshot> {
        self.check()?;
        self.nodes.get(&id).cloned().ok_or(PortError::NotFound)
    }
    fn create_element(&mut self, name: &str) -> PortResult<NodeId> {
        self.allocate(NodeKind::Element(name.to_ascii_lowercase()))
    }
    fn create_text(&mut self, data: &str) -> PortResult<NodeId> {
        self.allocate(NodeKind::Text(data.into()))
    }
    fn insert_before(&mut self, p: NodeId, c: NodeId, before: Option<NodeId>) -> PortResult<()> {
        let parent = self.node(p)?;
        let child = self.node(c)?;
        if self.event_path(p, "")?.nodes.contains(&c) {
            return Err(PortError::Hierarchy);
        }
        if before.is_some_and(|b| !parent.children.contains(&b)) {
            return Err(PortError::NotFound);
        }
        if Some(c) == before {
            return Ok(());
        }
        if let Some(old) = child.parent {
            self.remove_child(old, c)?;
        }
        let v = &mut self.nodes.get_mut(&p).unwrap().children;
        let at = before
            .and_then(|b| v.iter().position(|i| *i == b))
            .unwrap_or(v.len());
        v.insert(at, c);
        self.nodes.get_mut(&c).unwrap().parent = Some(p);
        Ok(())
    }
    fn remove_child(&mut self, p: NodeId, c: NodeId) -> PortResult<()> {
        if self.node(c)?.parent != Some(p) {
            return Err(PortError::NotFound);
        }
        self.nodes
            .get_mut(&p)
            .unwrap()
            .children
            .retain(|id| *id != c);
        self.nodes.get_mut(&c).unwrap().parent = None;
        Ok(())
    }
    fn set_attribute(&mut self, id: NodeId, n: &str, v: Option<&str>) -> PortResult<()> {
        self.node(id)?;
        let attrs = &mut self.nodes.get_mut(&id).unwrap().attributes;
        if let Some(v) = v {
            attrs.insert(n.into(), v.into());
        } else {
            attrs.remove(n);
        }
        Ok(())
    }
    fn set_style(&mut self, id: NodeId, k: &str, v: &str) -> PortResult<()> {
        self.node(id)?;
        self.writes.push((id, k.into(), v.into()));
        self.styles.insert((id, k.into()), v.into());
        Ok(())
    }
    fn style(&self, id: NodeId, k: &str) -> PortResult<String> {
        self.node(id)?;
        Ok(self
            .styles
            .get(&(id, k.to_owned()))
            .cloned()
            .unwrap_or_default())
    }
    fn frame(&mut self, id: NodeId) -> PortResult<Frame> {
        let px = |key: &str| -> PortResult<f32> {
            Ok(self
                .style(id, key)?
                .strip_suffix("px")
                .and_then(|s| s.parse().ok())
                .unwrap_or(0.))
        };
        Ok(Frame {
            width: px("width")?,
            height: px("height")?,
            ..Default::default()
        })
    }
    fn add_listener(
        &mut self,
        node: NodeId,
        kind: &str,
        id: ListenerId,
        options: ListenerOptions,
    ) -> PortResult<()> {
        self.node(node)?;
        self.listeners
            .push((kind.into(), Listener { id, node, options }));
        Ok(())
    }
    fn remove_listener(&mut self, node: NodeId, kind: &str, id: ListenerId) -> PortResult<()> {
        self.node(node)?;
        self.listeners
            .retain(|(k, l)| k != kind || l.node != node || l.id != id);
        Ok(())
    }
    fn event_path(&self, node: NodeId, kind: &str) -> PortResult<EventPath> {
        let mut nodes = vec![];
        let mut next = Some(node);
        while let Some(n) = next {
            nodes.push(n);
            next = self.node(n)?.parent;
        }
        let mut listeners = vec![];
        for (capture, id) in nodes
            .iter()
            .rev()
            .map(|n| (true, n))
            .chain(nodes.iter().map(|n| (false, n)))
        {
            for (k, l) in &self.listeners {
                if k == kind && l.node == *id && l.options.capture == capture {
                    listeners.push(l.clone());
                }
            }
        }
        Ok(EventPath {
            target: node,
            nodes,
            listeners,
        })
    }
    fn click(&self, t: Tap) -> PortResult<EventPath> {
        if t.generation != self.id.generation || t.surface_id != self.id.surface || t.revision != 1
        {
            return Err(PortError::Stale);
        }
        let path = self.event_path(t.view_id, "click")?;
        if path.nodes.last() != Some(&1) {
            return Err(PortError::Stale);
        }
        Ok(path)
    }
    fn close(&mut self) {
        self.closed = true;
        self.nodes.clear();
        self.listeners.clear();
        self.styles.clear();
    }
}
