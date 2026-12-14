use super::*;
use domport_core::{
    layout::ImageRequest,
    style::{SheetId, StyleSheet},
};

#[derive(Debug, Clone, PartialEq)]
enum Kind {
    Style,
    Inline,
    Preload(String),
    Image(f32),
    Frame,
}

#[derive(Debug, Clone, PartialEq)]
struct Plan {
    kind: Kind,
    href: String,
    attrs: Attributes,
    base: Url,
    in_head: bool,
    matching: bool,
    detached: bool,
}
impl Plan {
    fn same_request(&self, other: &Self) -> bool {
        self.kind == other.kind && self.href == other.href && self.attrs == other.attrs
    }
    fn lazy(&self) -> bool {
        matches!(self.kind, Kind::Frame | Kind::Image(_))
            && attr(&self.attrs, "loading").eq_ignore_ascii_case("lazy")
    }
    fn request(
        &self,
        fetches: &mut Fetches,
        node: NodeId,
        destination: &str,
        speculative: bool,
    ) -> PortResult<Ticket> {
        let blockers = Blockers {
            load: !speculative && !self.lazy() && destination != "style",
            ..Default::default()
        };
        let resource = request(
            fetches.policy.id(),
            &self.base,
            &self.href,
            destination,
            &self.attrs,
            blockers,
            speculative,
        )?;
        let ticket = fetches.discover(resource, options(&self.attrs))?;
        fetches.associate(ticket, node);
        Ok(ticket)
    }
}
enum State {
    Lazy,
    Preload(Ticket),
    Preloaded(Ticket),
    Sheet(style::Bundle),
    Image(Ticket, ImageRequest),
    Frame { ticket: Ticket, delivered: bool },
    Ready { _charges: Vec<Reservation> },
    Done,
}

pub(super) struct Element {
    plan: Plan,
    parser: bool,
    state: State,
}

impl Element {
    pub(super) fn publish(&self, node: NodeId, signals: &bindings::Signals) {
        if matches!(self.plan.kind, Kind::Image(_))
            && let Ok(url) = self.plan.base.join(&self.plan.href)
        {
            signals.publish(
                node,
                url.as_str(),
                matches!(self.state, State::Ready { .. } | State::Done),
            );
        }
    }
    fn start(
        &mut self,
        node: NodeId,
        doc: &mut Document,
        fetches: &mut Fetches,
        activate: bool,
    ) -> PortResult<()> {
        let p = &self.plan;
        self.state = if p.lazy() && !activate {
            State::Lazy
        } else {
            match &p.kind {
                Kind::Preload(dest) => State::Preload(p.request(fetches, node, dest, true)?),
                Kind::Style => State::Sheet(style::Bundle::external(
                    p.request(fetches, node, "style", false)?,
                )),
                Kind::Inline => {
                    let Some(sheet) = doc.styles()?.sheet(SheetId::Element(node)) else {
                        return Ok(());
                    };
                    State::Sheet(style::Bundle::inline(sheet.clone()))
                }
                Kind::Image(density) => {
                    let src = p.base.join(&p.href).map_err(|_| PortError::Invalid)?;
                    let ticket = p.request(fetches, node, "image", false)?;
                    match doc.begin_selected_image(node, src.as_str(), *density) {
                        Ok(image) => State::Image(ticket, image),
                        Err(error) => {
                            fetches.release(ticket, Some(Phase::Cancelled));
                            return Err(error);
                        }
                    }
                }
                Kind::Frame => {
                    let srcdoc = p.attrs.contains_key("srcdoc");
                    let ticket = if srcdoc
                        || p.href
                            .get(..5)
                            .is_some_and(|v| v.eq_ignore_ascii_case("data:"))
                    {
                        if !srcdoc && !doc.allow_reference("iframe", &p.href) {
                            return Err(PortError::Denied);
                        }
                        let (url, mime, bytes) = frame::inline(&p.href, srcdoc)?;
                        let ticket = fetches.local_frame(url, mime, bytes, !p.lazy())?;
                        fetches.associate(ticket, node);
                        ticket
                    } else {
                        p.request(fetches, node, "iframe", false)?
                    };
                    State::Frame {
                        ticket,
                        delivered: false,
                    }
                }
            }
        };
        Ok(())
    }
    fn remove(self, node: NodeId, doc: &mut Document, fetches: &mut Fetches) -> PortResult<()> {
        if matches!(self.plan.kind, Kind::Style) {
            // A previous href must not contribute rules while its replacement
            // is in progress, or after replacement fails.
            let identity = doc.identity();
            doc.styles_mut()?
                .attach_link(identity, node, StyleSheet::default())?;
        }
        if matches!(self.plan.kind, Kind::Image(_)) {
            doc.clear_image(node)?
        }
        match self.state {
            State::Preload(ticket)
            | State::Preloaded(ticket)
            | State::Frame { ticket, .. }
            | State::Image(ticket, _) => fetches.release(ticket, Some(Phase::Cancelled)),
            State::Sheet(sheet) => sheet.cancel(fetches),
            _ => {}
        }
        Ok(())
    }
    pub(super) fn abort_loading(&mut self, doc: &mut Document) -> PortResult<()> {
        match &self.state {
            State::Ready { .. } | State::Done => return Ok(()),
            State::Sheet(sheet) if !sheet.pending() => return Ok(()),
            State::Image(_, image) => {
                if let Err(error) = doc.cancel_image(image)
                    && !matches!(error, PortError::Stale | PortError::NotFound)
                {
                    return Err(error);
                }
            }
            _ => {}
        }
        self.state = State::Done;
        Ok(())
    }
    pub fn lazy(&self) -> bool {
        matches!(self.state, State::Lazy)
    }
    pub fn style_blockers(&self) -> Blockers {
        if matches!(&self.state,State::Sheet(sheet) if sheet.pending()) {
            let applies = self.plan.matching;
            let explicit = attr(&self.plan.attrs, "blocking")
                .split_ascii_whitespace()
                .any(|s| s == "render");
            Blockers {
                parser: false,
                script: applies && self.parser,
                render: applies && self.plan.in_head && (self.parser || explicit),
                load: true,
            }
        } else {
            Blockers::default()
        }
    }
    pub fn frame_info(&self, id: Ticket, response: &Response) -> PortResult<FrameInfo> {
        if !matches!(&self.state,State::Frame{ticket,delivered:true} if *ticket==id) {
            return Err(PortError::Stale);
        }
        FrameInfo::new(&self.plan.attrs, &self.plan.base, response)
    }
    pub fn finish_frame(&mut self, id: Ticket) -> PortResult<()> {
        if !matches!(&self.state,State::Frame{ticket,delivered:true} if *ticket==id) {
            return Err(PortError::Stale);
        }
        self.state = State::Done;
        Ok(())
    }
    pub fn advance(
        &mut self,
        doc: &mut Document,
        node: NodeId,
        fetches: &mut Fetches,
        env: Environment,
        notices: &mut VecDeque<Notice>,
    ) -> PortResult<()> {
        let settle = |fetches: &mut Fetches,
                      notices: &mut VecDeque<Notice>,
                      ticket: Ticket,
                      result: Result<(), Failure>| {
            fetches.release(
                ticket,
                Some(match &result {
                    Ok(()) => Phase::Applied,
                    Err(error) => Phase::Failed(error.clone()),
                }),
            );
            notices.push_back(Notice::Element { node, result });
        };
        match &mut self.state {
            State::Sheet(sheet) => match sheet.advance(doc, node, fetches, env, self.plan.matching)
            {
                Ok(true) => notices.push_back(Notice::Element {
                    node,
                    result: Ok(()),
                }),
                Ok(false) => {}
                Err(error) => {
                    if let State::Sheet(sheet) = std::mem::replace(&mut self.state, State::Done) {
                        sheet.cancel(fetches)
                    }
                    notices.push_back(Notice::Element {
                        node,
                        result: Err(error),
                    });
                }
            },
            State::Image(ticket, image) => {
                let Some(outcome) = fetches.outcome(*ticket) else {
                    return Ok(());
                };
                let result = outcome.and_then(|data| decode(doc, fetches, image, &data));
                let (state, result) = match result {
                    Ok(charges) => (State::Ready { _charges: charges }, Ok(())),
                    Err(error) => {
                        let _ = doc.cancel_image(image);
                        (State::Done, Err(error))
                    }
                };
                settle(fetches, notices, *ticket, result);
                self.state = state;
            }
            State::Preload(ticket) => {
                if let Some(result) = fetches.outcome(*ticket) {
                    notices.push_back(Notice::Element {
                        node,
                        result: result.map(|_| ()),
                    });
                    // Keep the preload as a possible single-use response. The
                    // absence of a fresh load event distinguishes later turns.
                    self.state = State::Preloaded(*ticket);
                }
            }
            State::Preloaded(ticket) if !fetches.reusable(*ticket) => {
                fetches.release(*ticket, None);
                self.state = State::Done;
            }
            State::Frame { ticket, delivered } if !*delivered => {
                if let Ok((head, false)) = fetches.frame_progress(*ticket)
                    && matches!(
                        head.mime().to_ascii_lowercase().as_str(),
                        "text/html" | "text/plain"
                    )
                {
                    *delivered = true;
                    notices.push_back(Notice::Frame {
                        node,
                        ticket: *ticket,
                    });
                    return Ok(());
                }
                if let Some(result) = fetches.outcome(*ticket) {
                    match result {
                        Ok(_) => {
                            *delivered = true;
                            notices.push_back(Notice::Frame {
                                node,
                                ticket: *ticket,
                            })
                        }
                        Err(error) => {
                            settle(fetches, notices, *ticket, Err(error));
                            self.state = State::Done
                        }
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }
}

fn decode(
    doc: &mut Document,
    fetches: &Fetches,
    image: &ImageRequest,
    response: &Response,
) -> Result<Vec<Reservation>, Failure> {
    let budget = fetches.policy.budget();
    let bytes = budget.reserve(Charge::ResponseBytes, response.bytes().len() as u64)?;
    let size = doc.finish_image(image, response.bytes())?;
    let pixels = match budget.reserve(
        Charge::DecodedPixels,
        u64::from(size.width) * u64::from(size.height),
    ) {
        Ok(reservation) => reservation,
        Err(error) => {
            doc.clear_image(image.node)?;
            return Err(error.into());
        }
    };
    Ok(vec![bytes, pixels])
}

fn relevant(attrs: &Attributes, kind: &Kind) -> Attributes {
    attrs
        .iter()
        .filter(|(name, _)| {
            matches!(
                name.as_str(),
                "crossorigin"
                    | "nonce"
                    | "referrerpolicy"
                    | "integrity"
                    | "blocking"
                    | "loading"
                    | "sandbox"
            ) || matches!(kind, Kind::Image(_))
                && matches!(name.as_str(), "src" | "srcset" | "sizes")
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

fn plan(
    doc: &Document,
    node: &NodeSnapshot,
    base: &Url,
    env: Environment,
    head: Option<NodeId>,
) -> PortResult<Option<Plan>> {
    let attrs = &node.attributes;
    let NodeKind::Element(tag) = &node.kind else {
        return Ok(None);
    };
    let rel = |name: &str| {
        attr(attrs, "rel")
            .split_ascii_whitespace()
            .any(|v| v.eq_ignore_ascii_case(name))
    };
    let css_type = attr(attrs, "type").trim().is_empty()
        || attr(attrs, "type").trim().eq_ignore_ascii_case("text/css");
    let matching = env.matches(attrs);
    let (kind, href) = match tag.as_str() {
        "link"
            if rel("stylesheet")
                && css_type
                && !attrs.contains_key("disabled")
                && !rel("alternate") =>
        {
            (Kind::Style, attr(attrs, "href").to_owned())
        }
        "link" if matching && (rel("preload") || rel("modulepreload")) => {
            let dest = if rel("modulepreload") {
                "module".to_string()
            } else {
                attr(attrs, "as").trim().to_ascii_lowercase()
            };
            if !matches!(
                dest.as_str(),
                "module"
                    | "script"
                    | "style"
                    | "image"
                    | "font"
                    | "fetch"
                    | "document"
                    | "worker"
                    | "manifest"
            ) {
                return Ok(None);
            }
            let href = if dest == "image" {
                images::preload(attrs, env).unwrap_or_default()
            } else {
                attr(attrs, "href").to_owned()
            };
            (Kind::Preload(dest), href)
        }
        "style" if css_type && !attrs.contains_key("disabled") => {
            (Kind::Inline, doc.text_content(node.id)?)
        }
        "img" => {
            let Some(selected) = images::select(doc, node, env)? else {
                return Ok(None);
            };
            if selected.url.starts_with("data:") && selected.url == attr(attrs, "src") {
                return Ok(None);
            }
            (Kind::Image(selected.density), selected.url)
        }
        "iframe" => (
            Kind::Frame,
            attrs
                .get("srcdoc")
                .cloned()
                .unwrap_or_else(|| attr(attrs, "src").trim().to_owned()),
        ),
        _ => return Ok(None),
    };
    if href.trim().is_empty() && !attrs.contains_key("srcdoc") {
        return Ok(None);
    }
    Ok(Some(Plan {
        attrs: {
            let mut relevant = relevant(attrs, &kind);
            if tag == "link" && doc.duplicate_sheet_attributes(node.id) {
                relevant.remove("nonce");
            }
            if tag == "iframe" && attrs.contains_key("srcdoc") {
                relevant.insert("srcdoc".into(), String::new());
            }
            relevant
        },
        kind,
        href,
        base: base.clone(),
        in_head: head.is_some_and(|id| doc.contains(id, node.id).unwrap_or(false)),
        matching,
        detached: false,
    }))
}

impl Resources {
    /// A navigation belongs to the child browsing context, not to the
    /// element's src or srcdoc attribute. Keep the discovery plan untouched
    /// so the next DOM reconciliation cannot navigate back to that attribute.
    pub(crate) fn navigate_frame(
        &mut self,
        node: NodeId,
        client: &crate::network::Client,
        nav: &crate::navigation::Navigation,
    ) -> PortResult<Ticket> {
        self.check()?;
        let policy = self.children.get(&node).ok_or(PortError::Stale)?;
        let initiator = client.frame_initiator(policy, nav.form)?;
        let element = self.elements.get_mut(&node).ok_or(PortError::Stale)?;
        if !matches!(element.plan.kind, Kind::Frame) {
            return Err(PortError::Stale);
        }
        let plan = &element.plan;
        if nav.form
            && plan.attrs.get("sandbox").is_some_and(|flags| {
                !flags
                    .split_ascii_whitespace()
                    .any(|v| v.eq_ignore_ascii_case("allow-forms"))
            })
        {
            return Err(PortError::Denied);
        }
        let mut res = request(
            self.fetches.policy.id(),
            &plan.base,
            nav.url.as_str(),
            "iframe",
            &plan.attrs,
            Blockers {
                load: !plan.lazy(),
                ..Default::default()
            },
            false,
        )?;
        res.request.method.clone_from(&nav.method);
        res.request.headers.clone_from(&nav.headers);
        res.request.body.clone_from(&nav.body);
        let mut opts = options(&plan.attrs);
        // A reload, a POST and two distinct browsing contexts must not
        // consume the same completed network job.
        opts.cache = "no-store".into();
        let ticket = self.fetches.navigate_frame(res, opts, initiator)?;
        self.fetches.associate(ticket, node);
        if let State::Frame { ticket: old, .. } = element.state {
            self.fetches.release(old, Some(Phase::Cancelled));
        }
        self.notices.retain(
            |n| !matches!(n, Notice::Element{node:id,..}|Notice::Frame{node:id,..} if *id==node),
        );
        element.state = State::Frame {
            ticket,
            delivered: false,
        };
        Ok(ticket)
    }

    pub(crate) fn cancel_frame_navigation(&mut self, node: NodeId, ticket: Ticket) {
        if let Some(element) = self.elements.get_mut(&node)
            && matches!(element.state,State::Frame{ticket:old,..} if old==ticket)
        {
            element.state = State::Done;
            self.notices
                .retain(|n| !matches!(n, Notice::Frame{ticket:old,..} if *old==ticket));
            self.fetches.release(ticket, Some(Phase::Cancelled));
        }
    }

    pub(super) fn reconcile(
        &mut self,
        doc: &mut Document,
        source: Discovery,
        env: Environment,
    ) -> PortResult<()> {
        let fallback = self.inherited_base.as_ref().unwrap_or(&self.url);
        let mut base = fallback.clone();
        let mut found_base = false;
        let mut head = None;
        let mut plans = Vec::new();
        for node in doc.subtree(doc.document_node())? {
            let NodeKind::Element(tag) = &node.kind else {
                continue;
            };
            if tag == "head" {
                head = Some(node.id)
            }
            if tag == "base"
                && !found_base
                && let Some(href) = node.attributes.get("href")
            {
                found_base = true;
                if let Ok(url) = fallback.join(href)
                    && network_url(url.as_str()).is_ok()
                    && doc.allow_reference("base", url.as_str())
                {
                    base = url
                }
            }
            if let Some(plan) = plan(doc, node, &base, env, head)? {
                plans.push((node.id, plan))
            }
        }
        self.base = base;
        self.signals.set_base(&self.base);
        let changed = self.signals.changed();
        let mut detached = changed.clone();
        detached.extend(
            self.elements
                .iter()
                .filter_map(|(&node, e)| e.plan.detached.then_some(node)),
        );
        for id in detached {
            if doc.is_connected(id)? {
                continue;
            }
            if let Some(mut candidate) = plan(doc, doc.node_ref(id)?, &self.base, env, None)? {
                candidate.detached = true;
                plans.push((id, candidate));
            }
        }
        let mut retained = HashSet::new();
        for (node, mut next) in plans {
            retained.insert(node);
            let mut parser = source == Discovery::Parser;
            if let Some(previous) = self.elements.get_mut(&node) {
                parser = previous.parser;
                if previous.plan.same_request(&next) && !changed.contains(&node) {
                    previous.plan.matching = next.matching;
                    previous.plan.in_head = next.in_head;
                    previous.plan.detached = next.detached;
                    if previous.lazy() && self.activated.contains(&node) {
                        previous.start(node, doc, &mut self.fetches, true)?;
                    }
                    continue;
                }
            }
            if self.elements.contains_key(&node) || source == Discovery::Dynamic {
                next.base = self.base.clone()
            }
            self.remove_element(doc, node)?;
            let mut element = Element {
                plan: next,
                parser,
                state: State::Done,
            };
            if let Err(error) =
                element.start(node, doc, &mut self.fetches, self.activated.contains(&node))
            {
                self.notices.push_back(Notice::Element {
                    node,
                    result: Err(error.into()),
                });
            }
            self.elements.insert(node, element);
        }
        let removed: Vec<_> = self
            .elements
            .keys()
            .filter(|id| !retained.contains(id))
            .copied()
            .collect();
        // A cancelled request and an empty/invalid selection have no
        // completion event. Do not retire a replacement on the same node.
        for node in changed {
            if !retained.contains(&node)
                || self
                    .elements
                    .get(&node)
                    .is_some_and(|e| e.lazy() && e.plan.detached)
            {
                self.signals.retire(node);
            }
        }
        for node in removed {
            if matches!(self.elements[&node].plan.kind, Kind::Image(_)) {
                self.signals.retire(node);
            }
            self.remove_element(doc, node)?;
            self.activated.remove(&node);
        }
        Ok(())
    }
    fn remove_element(&mut self, doc: &mut Document, node: NodeId) -> PortResult<()> {
        if let Some(element) = self.elements.remove(&node) {
            self.retire_child(node);
            self.signals.forget(node);
            element.remove(node, doc, &mut self.fetches)?;
            self.notices.retain(|event|!matches!(event,Notice::Element{node:id,..}|Notice::Frame{node:id,..} if *id==node));
        }
        Ok(())
    }
}
