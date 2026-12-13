use super::*;

pub(super) struct Child {
    pub page: Page,
    ticket: Option<Ticket>,
    body: Option<Rc<Response>>,
    offset: usize,
}
impl Child {
    pub(super) fn abort_loading(&mut self) -> PortResult<()> {
        self.ticket = None;
        self.body = None;
        self.page.abort_loading()
    }
    fn advance(&mut self, now: u64) -> PortResult<bool> {
        if let Some(response) = self.body.as_ref() {
            let page = &mut self.page;
            if self.offset < response.bytes().len() {
                let end = response.bytes().len().min(self.offset + (64 << 10));
                self.offset += page.stream.offer(
                    page.identity(),
                    page.request(),
                    &response.bytes()[self.offset..end],
                )?;
            }
            if self.offset == response.bytes().len() {
                page.stream.finish(page.identity(), page.request())?;
                self.body = None;
            }
        }
        let more = self.page.pump(now)?;
        Ok(more || self.body.is_some() && self.page.capacity() != 0)
    }
}

impl Page {
    fn frame_list(&self) -> PortResult<()> {
        let vm = self.vm()?;
        let ids = vm.with_document(|doc| doc.query_selector_all(doc.document_node(), "iframe"))?;
        vm.turn(|ctx| web::call(ctx, "frameList", (ids,)))
    }
    fn frame_viewport(&self, node: NodeId) -> PortResult<Viewport> {
        let viewport = self.realm.viewport.get();
        self.stream.vm().with_document(|doc| {
            let frame = doc.frame(node)?;
            let dimension = |name: &str, value: f32, fallback: f32| -> PortResult<f32> {
                let attr = doc
                    .attribute(node, name)?
                    .and_then(|v| v.parse::<f32>().ok());
                Ok(attr
                    .filter(|v| v.is_finite() && *v > 0.)
                    .unwrap_or(if value > 0. { value } else { fallback }))
            };
            Ok(Viewport {
                width: dimension("width", frame.width, 300.)?,
                height: dimension("height", frame.height, 150.)?,
                scale: viewport.scale,
            })
        })
    }
    pub(super) fn open_child(&mut self, node: NodeId, ticket: Ticket) -> PortResult<()> {
        let id = self.realm.host.allocate(self.identity())?;
        let (response, info, policy) = {
            let mut graph = self.graph.borrow_mut();
            let response = graph
                .outcome(ticket)
                .ok_or(PortError::Stale)?
                .map_err(|_| PortError::Io)?;
            let info = graph.frame_info(node, ticket)?;
            if !response.mime().eq_ignore_ascii_case("text/html") {
                return Err(PortError::Unsupported);
            }
            let policy = graph.admit_child(node, ticket, id)?;
            (response, info, policy)
        };
        let url = info.base.to_string();
        let mut headers = response.headers.clone();
        // Local responses inherit the embedding document's policies. Their
        // opaque principal and storage restrictions remain independent.
        if response.url == "about:srcdoc" || response.url.starts_with("data:") {
            headers.extend(
                self.realm
                    .headers
                    .iter()
                    .filter(|(name, _)| {
                        name.eq_ignore_ascii_case("content-security-policy")
                            || name.eq_ignore_ascii_case("content-security-policy-report-only")
                    })
                    .cloned(),
            );
        }
        let client = self
            .realm
            .client
            .fork(policy.clone(), &url, headers.clone())?;
        let endpoint = Endpoint::new(
            policy.clone(),
            Some((node, Rc::downgrade(&self.realm.endpoint))),
        );
        let page = Self::open(Rc::new(Realm {
            fonts: fonts::Fonts::new()?,
            retired: Default::default(),
            policy,
            client: Rc::new(client),
            endpoint,
            headers,
            url,
            request: ticket,
            viewport: Cell::new(self.frame_viewport(node)?),
            host: self.realm.host.clone(),
            scripting: self.realm.scripting && info.scripts,
            replacement: Default::default(),
            blocked_styles: Default::default(),
        }))?;
        self.children.insert(
            node,
            Child {
                page,
                ticket: Some(ticket),
                body: Some(response),
                offset: 0,
            },
        );
        self.frame_list()
    }
    pub(super) fn detach_child(&mut self, node: NodeId, id: DocumentId) -> PortResult<()> {
        if self
            .children
            .get(&node)
            .is_some_and(|child| child.page.identity() == id)
        {
            self.children.remove(&node);
            self.stream
                .vm()
                .with_document(|doc| doc.unpublish_frame(node, id))?;
            self.frame_list()?;
        }
        Ok(())
    }
    pub(super) fn advance_children(&mut self, now: u64) -> PortResult<bool> {
        let mut progress = false;
        let mut removed = vec![];
        for (&node, child) in &mut self.children {
            if child.page.check().is_err() {
                removed.push((node, child.page.identity()));
                continue;
            }
            match child.advance(now) {
                Ok(more) => {
                    progress |= more;
                    if child.page.complete()
                        && let Some(ticket) = child.ticket.take()
                    {
                        self.graph.borrow_mut().finish_frame(node, ticket, Ok(()))?;
                        progress = true;
                    }
                }
                Err(error) => {
                    if let Some(ticket) = child.ticket.take() {
                        self.graph
                            .borrow_mut()
                            .finish_frame(node, ticket, Err(error.into()))?;
                    }
                    removed.push((node, child.page.identity()));
                    progress = true;
                }
            }
        }
        for (node, id) in removed {
            self.detach_child(node, id)?
        }
        Ok(progress)
    }
    pub(super) fn render_children(&mut self, now: u64) -> PortResult<()> {
        let nodes: Vec<_> = self.children.keys().copied().collect();
        for node in nodes {
            if self.children[&node].page.check().is_err() {
                let id = self.children[&node].page.identity();
                self.detach_child(node, id)?;
                continue;
            }
            let viewport = self.frame_viewport(node)?;
            let child = self.children.get_mut(&node).unwrap();
            child.page.resize(viewport)?;
            if child.page.displayable(now)?
                && let Some(frame) = child
                    .page
                    .stream
                    .vm()
                    .with_document(Document::take_frame_scene)?
            {
                self.stream
                    .vm()
                    .with_document(|doc| doc.publish_frame(node, frame))?;
            }
        }
        Ok(())
    }
    // A frame's host root is in its owner's local CSS coordinate system.
    // Descend through each embedding viewport, including transformed owners.
    fn contains_document(&self, document: DocumentId) -> bool {
        self.identity() == document
            || self
                .children
                .values()
                .any(|child| child.page.check().is_ok() && child.page.contains_document(document))
    }
    pub(super) fn frame_input(
        &self,
        document: DocumentId,
        tap: &mut Tap,
    ) -> PortResult<Rc<Vm<Document>>> {
        if self.identity() == document {
            return self.vm();
        }
        let (&owner, child) = self
            .children
            .iter()
            .find(|(_, child)| child.page.check().is_ok() && child.page.contains_document(document))
            .ok_or(PortError::Stale)?;
        let [x, y] = self.vm()?.with_document(|doc| {
            if !doc.is_connected(owner)? {
                return Err(PortError::Stale);
            }
            doc.pointer_offset(owner, tap.x, tap.y)
        })?;
        tap.x = x;
        tap.y = y;
        child.page.frame_input(document, tap)
    }

    pub fn pointer(&self, sample: domport_core::pointer::Sample) -> PortResult<bool> {
        let vm = self.vm()?;
        let mut tap = sample.hit;
        let hit = vm
            .with_document(|doc| {
                if tap.generation != doc.presentation_id().generation {
                    return Err(PortError::Stale);
                }
                tap.generation = self.identity().generation;
                doc.frame_target(tap)
            })
            .and_then(|embedded| {
                if let Some((document, node)) = embedded {
                    let child = self.frame_input(document, &mut tap)?;
                    if !child.with_document(|doc| doc.is_connected(node))? {
                        return Err(PortError::Stale);
                    }
                }
                Ok(embedded)
            });
        let mut route = vm.route_pointer(sample, hit, |id| self.contains_document(id))?;
        let owner = self.frame_input(route.document, &mut route.sample.hit)?;
        owner.deliver_pointer(route)
    }
}
