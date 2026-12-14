use super::*;

use crate::navigation::{Action, EntryKey, Navigation};

struct Provisional {
    ticket: Ticket,
    navigation: Navigation,
    target: Option<EntryKey>,
}

pub(super) struct Child {
    provisional: Option<Provisional>,
    pub page: Page,
    ticket: Option<Ticket>,
    ended: bool,
    offset: usize,
}
impl Child {
    pub(super) fn cacheable(&self) -> bool {
        self.provisional.is_none() && self.page.cacheable()
    }
    pub(super) fn abort_loading(&mut self) -> PortResult<()> {
        self.ticket = None;
        self.provisional = None;
        self.ended = true;
        self.page.abort_loading()
    }
    fn navigate(&mut self, graph: &mut Resources, node: NodeId) -> PortResult<bool> {
        let client = &self.page.realm.client;
        let local = client.take_local_navigation();
        let mut latest = None;
        while let Some(next) = client.take_pinned_navigation()? {
            latest = Some(next);
        }
        let Some((navigation, target)) = latest else {
            if local && let Some(pending) = self.provisional.take() {
                graph.cancel_frame_navigation(node, pending.ticket);
                return Ok(true);
            }
            return Ok(false);
        };
        if navigation.form
            && client
                .check_reference("form", navigation.url.as_str())
                .is_err()
        {
            return Ok(true);
        }
        let ticket = match graph.navigate_frame(node, client, &navigation) {
            Ok(ticket) => ticket,
            Err(PortError::Stale) => return Ok(false),
            Err(PortError::Denied) => return Ok(true),
            Err(error) => return Err(error),
        };
        // This ticket now delays the parent load. Keep the current realm and
        // its visible scene until a complete replacement can be constructed.
        self.ticket = None;
        self.provisional = Some(Provisional {
            ticket,
            navigation,
            target,
        });
        Ok(true)
    }

    fn install_history(
        &self,
        ticket: Ticket,
        id: DocumentId,
        client: &Client,
        url: &str,
    ) -> PortResult<()> {
        let pending = self
            .provisional
            .as_ref()
            .filter(|p| p.ticket == ticket)
            .ok_or(PortError::Stale)?;
        let mut history = self.page.realm.client.history()?;
        let mut nav = pending.navigation.clone();
        if let Some(key) = &pending.target {
            let action = history.resolve(key)?;
            if nav.action != Action::Reload {
                nav.action = action;
            }
        }
        history.commit(id, nav, url)?;
        client.restore_history(history)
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
        self.realm.endpoint.retain_children(&ids);
        vm.turn(|ctx| web::call(ctx, "frameList", (ids,)))
    }
    fn frame_viewport(&self, node: NodeId) -> PortResult<Viewport> {
        let viewport = self.realm.viewport.get();
        self.stream.vm().with_document(|doc| {
            let frame = doc.iframe_box(node)?.unwrap_or_default();
            // Non-displayed frames can still load; never expose their
            // provisional viewport as an embedded native scene.
            Ok(Viewport {
                width: if frame.width > 0. { frame.width } else { 300. },
                height: if frame.height > 0. {
                    frame.height
                } else {
                    150.
                },
                scale: viewport.scale,
            })
        })
    }
    pub(super) fn open_child(&mut self, node: NodeId, ticket: Ticket) -> PortResult<()> {
        let previous = self.children.get(&node).map(|child| child.page.identity());
        let id = self.realm.host.allocate(self.identity())?;
        let (response_url, mime, mut headers, info, policy) = {
            let mut graph = self.graph.borrow_mut();
            let (response, _) = graph.frame_progress(ticket)?;
            if matches!(response.status, 204 | 205)
                && let Some(child) = self.children.get_mut(&node)
            {
                graph.cancel_frame_navigation(node, ticket);
                child.provisional = None;
                return Ok(());
            }
            if crate::remote::attachment(&response.headers) {
                return Err(PortError::Unsupported);
            }
            let url = response.url.clone();
            let mime = response.mime().to_ascii_lowercase();
            let headers = response.headers.clone();
            let info = graph.frame_info(node, ticket)?;
            let policy = graph.prepare_child(node, ticket, id, previous)?;
            (url, mime, headers, info, policy)
        };
        let srcdoc = response_url == "about:srcdoc";
        let url = if srcdoc {
            let mut owner = self.realm.client.document_url()?;
            owner.set_fragment(None);
            owner.to_string()
        } else {
            info.base.to_string()
        };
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
            if let Some(mut old) = self.children.remove(&node) {
                old.page
                    .hide(false, self.clock.previous.ok_or(PortError::Stale)?)?;
                self.stream
                    .vm()
                    .with_document(|doc| doc.unpublish_frame(node, old.page.identity()))?;
            }
            self.vm()?
                .turn(|ctx| web::call::<()>(ctx, "isolateFrame", (node,)))?;
            self.graph.borrow_mut().commit_child(node, policy);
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
        if srcdoc || response_url.starts_with("data:") {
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
        let mut client = self.realm.client.fork_frame(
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
        if srcdoc {
            client.srcdoc_base = Some(info.base);
        }
        if let Some(old) = self.children.get(&node) {
            old.install_history(ticket, id, &client, &url)?;
        }
        let endpoint = Endpoint::new(
            policy.clone(),
            Some((node, Rc::downgrade(&self.realm.endpoint))),
        );
        let page = Self::open(Rc::new(Realm {
            time_origin: Default::default(),
            fonts: fonts::Fonts::new()?,
            retired: Default::default(),
            policy: policy.clone(),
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
        if let Some(old) = self.children.get_mut(&node) {
            old.page
                .hide(false, self.clock.previous.ok_or(PortError::Stale)?)?;
        }
        self.vm()?
            .turn(|ctx| web::call::<()>(ctx, "isolateFrame", (node,)))?;
        self.graph.borrow_mut().commit_child(node, policy);
        page.realm.endpoint.publish();
        self.children.insert(
            node,
            Child {
                provisional: None,
                page,
                ticket: Some(ticket),
                ended: false,
                offset: 0,
            },
        );
        self.frame_list()
    }
    pub(super) fn reject_child(
        &mut self,
        node: NodeId,
        ticket: Ticket,
        error: PortError,
    ) -> PortResult<()> {
        if let Some(child) = self.children.get_mut(&node)
            && child
                .provisional
                .as_ref()
                .is_some_and(|p| p.ticket == ticket)
        {
            child.provisional = None;
            self.graph
                .borrow_mut()
                .cancel_frame_navigation(node, ticket);
            return Ok(());
        }
        self.graph
            .borrow_mut()
            .finish_frame(node, ticket, Err(error.into()))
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
    // User input can enqueue a newer navigation between pumps. Consume it
    // before delivering the old response, after observing changes to src.
    pub(super) fn pending_child_navigations(&mut self) -> PortResult<bool> {
        let mut progress = false;
        for (&node, child) in &mut self.children {
            if child.page.check().is_ok() && !child.page.stream.replacement_pending() {
                progress |= child.navigate(&mut self.graph.borrow_mut(), node)?;
            }
        }
        Ok(progress)
    }

    pub(super) fn clear_failed_navigation(&mut self, node: NodeId) {
        if let Some(child) = self.children.get_mut(&node) {
            child.provisional = None;
        }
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
                    progress |= child.navigate(&mut self.graph.borrow_mut(), node)?;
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
            if self.vm()?.native_scroll_enabled()? {
                self.children[&node].page.vm()?.enable_native_scroll()?;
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
            doc.iframe_offset(owner, tap.x, tap.y)
        })?;
        tap.x = x;
        tap.y = y;
        child.page.frame_input(document, tap)
    }

    fn collect_inputs(
        &self,
        blocked: bool,
        frames: &mut Vec<crate::pointer::FrameInput>,
    ) -> PortResult<()> {
        let vm = self.vm()?;
        for (&owner, child) in &self.children {
            if child.page.check().is_err() {
                continue;
            }
            let Some(suppressed) = vm.with_document(|doc| {
                if !doc.is_connected(owner)? {
                    return Ok(None);
                }
                let style = doc.computed_style(owner)?;
                Ok(Some(
                    blocked
                        || style.get("pointer-events") == "none"
                        || matches!(style.get("visibility"), "hidden" | "collapse"),
                ))
            })?
            else {
                continue;
            };
            frames.push(crate::pointer::FrameInput {
                vm: child.page.vm()?,
                blocked: suppressed,
            });
            child.page.collect_inputs(suppressed, frames)?;
        }
        Ok(())
    }
    pub fn input_plan<T>(
        &self,
        transfer: impl FnOnce(Vec<u8>) -> PortResult<T>,
    ) -> PortResult<Option<T>> {
        let vm = self.vm()?;
        if !vm.native_scroll_enabled()? {
            return Ok(None);
        }
        let mut frames = vec![];
        self.collect_inputs(false, &mut frames)?;
        vm.input_plan_with(&frames, transfer)
    }
    pub fn native_scroll(&self, position: Tap, sequence: u64, finished: bool) -> PortResult<()> {
        let mut frames = vec![];
        self.collect_inputs(false, &mut frames)?;
        self.vm()?
            .scroll_with_frames(position, sequence, finished, &frames)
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
