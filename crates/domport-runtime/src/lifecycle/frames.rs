use super::*;

pub(super) struct Child {
    pub page: Page,
    ticket: Option<Ticket>,
    ended: bool,
    offset: usize,
}
impl Child {
    pub(super) fn abort_loading(&mut self) -> PortResult<()> {
        self.ticket = None;
        self.ended = true;
        self.page.abort_loading()
    }
    fn advance(&mut self, now: u64, graph: &SharedResources) -> PortResult<bool> {
        let mut remaining = false;
        if !self.ended
            && let Some(ticket) = self.ticket
        {
            let graph = graph.borrow();
            let (response, eof) = graph.frame_progress(ticket)?;
            let page = &mut self.page;
            if self.offset < response.bytes().len() {
                let end = response.bytes().len().min(self.offset + (64 << 10));
                self.offset += page.stream.offer(
                    page.identity(),
                    page.request(),
                    &response.bytes()[self.offset..end],
                )?;
            }
            remaining = self.offset < response.bytes().len();
            if eof && !remaining {
                page.stream.finish(page.identity(), page.request())?;
                self.ended = true;
            }
        }
        let more = self.page.pump(now)?;
        Ok(more || remaining && self.page.capacity() != 0)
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
        self.vm()?
            .turn(|ctx| web::call::<()>(ctx, "isolateFrame", (node,)))?;
        let (response_url, mime, mut headers, info, policy) = {
            let mut graph = self.graph.borrow_mut();
            let (response, _) = graph.frame_progress(ticket)?;
            let url = response.url.clone();
            let mime = response.mime().to_ascii_lowercase();
            let headers = response.headers.clone();
            let info = graph.frame_info(node, ticket)?;
            let policy = graph.admit_child(node, ticket, id)?;
            (url, mime, headers, info, policy)
        };
        let url = info.base.to_string();
        if !matches!(mime.as_str(), "text/html" | "text/plain") {
            let origin = &policy.principal().origin;
            if !matches!(
                mime.as_str(),
                "text/xml" | "application/xml" | "application/xhtml+xml" | "image/svg+xml"
            ) || self.realm.policy.realm() != crate::policy::Realm::Web
                || origin == "null"
                || *origin != self.realm.policy.principal().origin
            {
                return Err(PortError::Unsupported);
            }
            // The child has already passed response and sandbox checks. XML
            // documents are inert and live in the embedding document arena.
            let response = self
                .graph
                .borrow()
                .outcome(ticket)
                .ok_or(PortError::Stale)?
                .map_err(|_| PortError::Io)?;
            let source = std::str::from_utf8(response.bytes()).map_err(|_| PortError::Syntax)?;
            self.vm()?.turn(|ctx| {
                web::call::<()>(
                    ctx,
                    "attachResponse",
                    (node, id.generation, url, mime, source),
                )
            })?;
            self.frame_list()?;
            return self.graph.borrow_mut().finish_frame(node, ticket, Ok(()));
        }
        // Local responses inherit the embedding document's policies. Their
        // opaque principal and storage restrictions remain independent.
        if response_url == "about:srcdoc" || response_url.starts_with("data:") {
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
        let client = self.realm.client.fork_frame(
            policy.clone(),
            &url,
            headers.clone(),
            self.graph
                .borrow()
                .frame_progress(ticket)?
                .0
                .frame
                .as_deref(),
        )?;
        let endpoint = Endpoint::new(
            policy.clone(),
            Some((node, Rc::downgrade(&self.realm.endpoint))),
        );
        let page = Self::open(Rc::new(Realm {
            time_origin: std::time::Instant::now(),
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
                ended: false,
                offset: 0,
            },
        );
        self.frame_list()
    }
    pub(super) fn detach_child(&mut self, node: NodeId, id: DocumentId) -> PortResult<()> {
        self.vm()?
            .turn(|ctx| web::call::<()>(ctx, "detachResponse", (node, id.generation)))?;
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
            if child.page.realm.endpoint.stopped.take()
                && let Some(ticket) = child.ticket.take()
            {
                child.abort_loading()?;
                self.graph.borrow_mut().stop_frame(node, ticket)?;
                progress = true;
            }
            match child.advance(now, &self.graph) {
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
    pub(super) fn child_vm(&self, document: DocumentId) -> PortResult<Option<Rc<Vm<Document>>>> {
        for (&node, child) in &self.children {
            if child.page.check().is_err()
                || !self
                    .stream
                    .vm()
                    .with_document(|doc| doc.is_connected(node))?
            {
                continue;
            }
            if child.page.identity() == document {
                return child.page.vm().map(Some);
            }
            if let Some(vm) = child.page.child_vm(document)? {
                return Ok(Some(vm));
            }
        }
        Ok(None)
    }
}
