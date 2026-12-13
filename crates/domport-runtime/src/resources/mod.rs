//! The document thread owns the resource graph. Discovery creates tickets,
//! the transport consumes commands, and update() applies completed bodies.
//! Network callbacks do not borrow a VM or call author event handlers.
pub(crate) mod bindings;
mod elements;
mod fetch;
mod frame;
mod images;
mod network;
mod style;

#[cfg(test)]
#[path = "../../../../tests/resources/graph.rs"]
pub(crate) mod tests;

use crate::{
    contract::*,
    policy::{DocumentPolicy, Reservation, Resource as Charge, network_url},
};
use domport_core::{
    dom::Document,
    style::{MediaOptions, StyleStats},
};
use elements::Element;
use fetch::Fetches;
pub use fetch::{Command, Failure, Options, Outcome, Phase, Response, Ticket, Trace};
pub use frame::{FrameInfo, FrameOrigin};
pub use network::Dispatch;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use style::Dependency;
pub use style::{Asset, FontFace};
use url::Url;

pub type Attributes = BTreeMap<String, String>;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Discovery {
    Parser,
    Dynamic,
}

#[derive(Clone, Copy, PartialEq, Debug)]
struct Environment {
    viewport: Viewport,
    media: MediaOptions,
}
impl Environment {
    fn matches(&self, attrs: &Attributes) -> bool {
        self.media.matches(attr(attrs, "media"), self.viewport)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Notice {
    /// Queue a DOM load or error task after the document borrow has ended.
    Element {
        node: NodeId,
        result: Result<(), Failure>,
    },
    /// Read outcome(ticket), register on the native side, then finish_asset.
    Asset {
        ticket: Ticket,
        asset: Asset,
    },
    /// Admit a separate W10 child realm and hold load through its completion.
    Frame {
        ticket: Ticket,
        node: NodeId,
    },
    FrameDetached {
        node: NodeId,
        document: DocumentId,
    },
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Pending {
    pub parser: usize,
    pub script: usize,
    pub render: usize,
    pub load: usize,
    pub lazy: usize,
}
impl Pending {
    fn add(&mut self, flags: Blockers) {
        self.parser += usize::from(flags.parser);
        self.script += usize::from(flags.script);
        self.render += usize::from(flags.render);
        self.load += usize::from(flags.load);
    }
}

fn attr<'a>(attrs: &'a Attributes, name: &str) -> &'a str {
    attrs.get(name).map_or("", String::as_str)
}
fn options(attrs: &Attributes) -> Options {
    Options {
        nonce: attr(attrs, "nonce").to_owned(),
        parser_inserted: true,
        duplicate_attributes: false,
        referrer_policy: attr(attrs, "referrerpolicy").trim().to_ascii_lowercase(),
        cache: String::new(),
    }
}
fn request(
    doc: DocumentId,
    base: &Url,
    href: &str,
    destination: &str,
    attrs: &Attributes,
    blockers: Blockers,
    speculative: bool,
) -> PortResult<Resource> {
    if href.trim().is_empty() {
        return Err(PortError::Invalid);
    }
    let url = base.join(href.trim()).map_err(|_| PortError::Invalid)?;
    network_url(url.as_str())?;
    let cors = attrs.contains_key("crossorigin") || matches!(destination, "font" | "module");
    let credentials = if cors && !attr(attrs, "crossorigin").eq_ignore_ascii_case("use-credentials")
    {
        "same-origin"
    } else {
        "include"
    };
    let mode = if matches!(destination, "iframe" | "document") {
        "navigate"
    } else if cors {
        "cors"
    } else {
        "no-cors"
    };
    Ok(Resource {
        request: Request {
            id: 0,
            document: doc,
            url: url.to_string(),
            method: "GET".into(),
            headers: vec![],
            body: vec![],
            lease: None,
        },
        base: base.to_string(),
        destination: destination.into(),
        mode: mode.into(),
        credentials: credentials.into(),
        integrity: attr(attrs, "integrity").trim().to_owned(),
        speculative,
        blockers,
    })
}

enum AssetState {
    Loading {
        ticket: Ticket,
        index: usize,
        delivered: bool,
    },
    Complete,
}

pub struct Resources {
    connection: Option<crate::network::Queue>,
    signals: bindings::Signals,
    url: Url,
    inherited_base: Option<Url>,
    base: Url,
    fetches: Fetches,
    closed: bool,
    elements: BTreeMap<NodeId, Element>,
    children: BTreeMap<NodeId, DocumentPolicy>,
    activated: HashSet<NodeId>,
    version: Option<u64>,
    env: Option<Environment>,
    style_stats: Option<StyleStats>,
    assets: HashMap<Dependency, AssetState>,
    font_revision: u64,
    notices: VecDeque<Notice>,
}

impl Resources {
    pub fn new(policy: DocumentPolicy, final_url: &str) -> PortResult<Self> {
        policy.require_live()?;
        let opaque =
            policy.realm() == crate::policy::Realm::Child && policy.principal().origin == "null";
        let url = if opaque && final_url.starts_with("data:") {
            let (validated, _, _) = frame::inline(final_url, false)?;
            Url::parse(&validated).map_err(|_| PortError::Invalid)?
        } else {
            network_url(final_url)?
        };
        if !opaque && policy.principal().origin != url.origin().ascii_serialization() {
            return Err(PortError::Denied);
        }
        Ok(Self {
            connection: None,
            signals: bindings::Signals::default(),
            url: url.clone(),
            inherited_base: None,
            base: url,
            fetches: Fetches::new(policy),
            closed: false,
            elements: BTreeMap::new(),
            children: BTreeMap::new(),
            activated: HashSet::new(),
            version: None,
            env: None,
            style_stats: None,
            assets: HashMap::new(),
            font_revision: 0,
            notices: VecDeque::new(),
        })
    }
    /// Use the same W11 client for every exchange. Only this client's
    /// response policy can authorize sharing parser and import requests.
    pub fn for_client(
        policy: DocumentPolicy,
        url: &str,
        client: &std::rc::Rc<crate::network::Client>,
    ) -> PortResult<Self> {
        let mut graph = Self::new(policy, url)?;
        graph.bind_client(client)?;
        if let Some(base) = &client.srcdoc_base {
            graph.inherited_base = Some(base.clone());
            graph.base.clone_from(base);
        }
        graph.fetches.reuse_module_preloads = client.module_preload_matches_import();
        Ok(graph)
    }
    pub fn document(&self) -> DocumentId {
        self.fetches.policy.id()
    }
    /// The high half selects a document-local native registry. The low half
    /// remains monotonic within this realm across successful font loads.
    pub(crate) fn set_font_scope(&mut self, scope: u32) -> PortResult<()> {
        if self.font_revision != 0 || scope == 0 {
            return Err(PortError::Invalid);
        }
        self.font_revision = u64::from(scope) << 32;
        Ok(())
    }
    /// Connect the existing realm's resource getters and detached Image()
    /// changes. Signals contain data only, never a VM or author callback.
    pub fn bind(&mut self, vm: &crate::vm::Vm<Document>) -> PortResult<()> {
        self.check()?;
        if vm.identity() != self.document() {
            return Err(PortError::Stale);
        }
        self.signals = vm.web.resource_signals.clone();
        self.signals.set_base(&self.base);
        self.version = None;
        Ok(())
    }
    pub fn policy(&self) -> &DocumentPolicy {
        &self.fetches.policy
    }
    pub fn document_url(&self) -> &Url {
        &self.url
    }
    pub fn base(&self) -> &Url {
        &self.base
    }
    fn check(&self) -> PortResult<()> {
        if self.closed {
            return Err(PortError::Closed);
        }
        self.fetches.policy.require_live()
    }
    fn check_doc(&self, doc: &Document) -> PortResult<()> {
        self.check()?;
        if doc.identity() != self.document() {
            return Err(PortError::Stale);
        }
        Ok(())
    }
    /// W11 calls this on a security context change (for example, a CSP meta
    /// tag). Active consumers keep their old requests, no new requests join.
    pub fn change_context(&mut self) -> PortResult<()> {
        self.check()?;
        self.fetches.change_context()
    }
    pub(crate) fn fonts_loading(&self) -> bool {
        self.assets.iter().any(|(dependency, state)| {
            matches!(dependency.asset, Asset::Font(_))
                && matches!(state, AssetState::Loading { .. })
        })
    }
    pub fn pending(&self) -> Pending {
        let mut counts = Pending::default();
        for flags in self.fetches.blockers() {
            counts.add(flags)
        }
        for element in self.elements.values() {
            counts.add(element.style_blockers());
            counts.lazy += usize::from(element.lazy());
        }
        counts
    }
    /// A parser script can only be delayed by the sheets present at its
    /// insertion point. Later dynamically inserted styles cannot join this set.
    pub fn script_barrier(&self) -> Vec<NodeId> {
        self.elements
            .iter()
            .filter_map(|(&n, e)| e.style_blockers().script.then_some(n))
            .collect()
    }
    pub fn blocked(&self, barrier: &[NodeId]) -> bool {
        barrier.iter().any(|id| {
            self.elements
                .get(id)
                .is_some_and(|e| e.style_blockers().script)
        })
    }
    pub fn trace(&self) -> impl Iterator<Item = &Trace> {
        self.fetches.trace()
    }
    pub fn associate(&mut self, ticket: Ticket, node: NodeId) {
        self.fetches.associate(ticket, node)
    }
    pub fn drain_trace(&mut self) -> impl Iterator<Item = Trace> + '_ {
        self.fetches.drain_trace()
    }
    pub fn next_notice(&mut self) -> Option<Notice> {
        if self.check().is_err() {
            return None;
        }
        self.notices.pop_front()
    }
    pub fn next_command(&mut self) -> Option<Command> {
        if self.check().is_err() {
            self.close()
        }
        self.fetches.next_command()
    }
    pub fn started(&mut self, job: Ticket, id: PortResult<RequestId>) -> PortResult<()> {
        self.fetches.started(job, id)
    }
    pub fn receive(
        &mut self,
        document: DocumentId,
        id: RequestId,
        part: ResponsePart,
    ) -> PortResult<()> {
        self.check()?;
        self.fetches.receive(document, id, part)
    }
    pub fn outcome(&self, ticket: Ticket) -> Option<Outcome> {
        self.fetches.outcome(ticket)
    }
    pub fn complete(&mut self, ticket: Ticket, result: Result<(), Failure>) {
        self.fetches.release(
            ticket,
            Some(match result {
                Ok(()) => Phase::Applied,
                Err(error) => Phase::Failed(error),
            }),
        )
    }
    pub fn cancel(&mut self, ticket: Ticket) {
        self.fetches.release(ticket, Some(Phase::Cancelled))
    }
    /// Cancel pending resource consumers in place. Completed sheets and
    /// image reservations still belong to the displayed document. Keep
    /// the element plans so a later unrelated mutation cannot restart them.
    pub(crate) fn abort_loading(&mut self, doc: &mut Document) -> PortResult<()> {
        self.check_doc(doc)?;
        self.fetches.close();
        self.notices.clear();
        // No completion events will run for the discarded or still
        // undiscovered requests. Retire their JS image roots at VM entry.
        for node in self.signals.changed() {
            self.signals.retire(node);
        }
        for (&node, element) in &mut self.elements {
            self.signals.retire(node);
            element.abort_loading(doc)?;
            element.publish(node, &self.signals);
        }
        for state in self.assets.values_mut() {
            *state = AssetState::Complete;
        }
        Ok(())
    }
    pub fn close(&mut self) {
        if self.closed {
            return;
        }
        self.closed = true;
        self.fetches.close();
        for (_, child) in std::mem::take(&mut self.children) {
            child.close()
        }
        self.elements.clear();
        self.assets.clear();
        self.notices.clear();
        self.activated.clear();
        self.signals.clear();
    }
    pub fn discover_with(&mut self, resource: Resource, options: Options) -> PortResult<Ticket> {
        self.check()?;
        self.fetches.discover(resource, options)
    }
    /// S04 supplies the importing module's own URL for dependencies, or the
    /// effective document base at preparation time for root scripts.
    pub fn script(
        &mut self,
        base: &Url,
        href: &str,
        attrs: &Attributes,
        module: bool,
        queue: Queue,
    ) -> PortResult<Ticket> {
        let blockers = Blockers {
            parser: queue == Queue::Blocking,
            render: attr(attrs, "blocking")
                .split_ascii_whitespace()
                .any(|s| s == "render"),
            load: true,
            script: false,
        };
        let resource = request(
            self.document(),
            base,
            href,
            if module { "module" } else { "script" },
            attrs,
            blockers,
            false,
        )?;
        let mut security = options(attrs);
        security.parser_inserted = !matches!(queue, Queue::DynamicOrdered | Queue::DynamicAsync);
        self.discover_with(resource, security)
    }
    /// A preloader may submit speculative discoveries. It cannot advance the
    /// parser, mount content, or run a script by claiming a response.
    pub fn preload(
        &mut self,
        base: &Url,
        href: &str,
        attrs: &Attributes,
        destination: &str,
    ) -> PortResult<Ticket> {
        let resource = request(
            self.document(),
            base,
            href,
            destination,
            attrs,
            Blockers::default(),
            true,
        )?;
        self.discover_with(resource, options(attrs))
    }
    /// Script-triggered import() can outlive window.load. Static dependencies
    /// of a script element inherit that element's load-delay obligation.
    pub(crate) fn module_dependency(
        &mut self,
        base: &Url,
        href: &str,
        attrs: &Attributes,
        delay_load: bool,
        parser_inserted: bool,
    ) -> PortResult<Ticket> {
        let flags = Blockers {
            load: delay_load,
            ..Default::default()
        };
        let resource = request(self.document(), base, href, "module", attrs, flags, false)?;
        let mut security = options(attrs);
        security.parser_inserted = parser_inserted;
        self.discover_with(resource, security)
    }
    pub fn activate_lazy(&mut self, node: NodeId) -> PortResult<()> {
        self.check()?;
        if !self.elements.get(&node).is_some_and(Element::lazy) {
            return Err(PortError::NotFound);
        }
        self.activated.insert(node);
        self.version = None;
        Ok(())
    }
    pub(crate) fn lazy_nodes(&self) -> Vec<NodeId> {
        self.elements
            .iter()
            .filter_map(|(&id, e)| e.lazy().then_some(id))
            .collect()
    }
    pub fn update(&mut self, doc: &mut Document, source: Discovery) -> PortResult<()> {
        self.check_doc(doc)?;
        let env = Environment {
            viewport: doc.viewport(),
            media: doc.styles()?.media(),
        };
        let changed = self.version != Some(doc.mutation_version()) || self.env != Some(env);
        if changed {
            self.reconcile(doc, source, env)?;
            self.version = Some(doc.mutation_version());
            self.env = Some(env);
        }
        for (&id, element) in &mut self.elements {
            element.advance(doc, id, &mut self.fetches, env, &mut self.notices)?;
            element.publish(id, &self.signals);
        }
        let stats = doc.styles()?.stats();
        if changed || self.style_stats != Some(stats) {
            self.update_dependencies(doc, env)?;
            self.style_stats = Some(stats);
        }
        self.advance_assets()?;
        Ok(())
    }
    pub fn finish_frame(
        &mut self,
        node: NodeId,
        ticket: Ticket,
        result: Result<(), Failure>,
    ) -> PortResult<()> {
        self.check()?;
        self.elements
            .get_mut(&node)
            .ok_or(PortError::Stale)?
            .finish_frame(ticket)?;
        self.complete(ticket, result.clone());
        if result.is_err() {
            self.retire_child(node);
        }
        self.notices.push_back(Notice::Element { node, result });
        Ok(())
    }
    pub(crate) fn frame_progress(&self, ticket: Ticket) -> PortResult<(&Response, bool)> {
        self.fetches.frame_progress(ticket)
    }
    pub(crate) fn stop_frame(&mut self, node: NodeId, ticket: Ticket) -> PortResult<()> {
        self.check()?;
        self.elements
            .get_mut(&node)
            .ok_or(PortError::Stale)?
            .finish_frame(ticket)?;
        self.cancel(ticket);
        Ok(())
    }
    pub fn frame_info(&self, node: NodeId, ticket: Ticket) -> PortResult<FrameInfo> {
        self.check()?;
        let (response, _) = self.frame_progress(ticket)?;
        self.elements
            .get(&node)
            .ok_or(PortError::Stale)?
            .frame_info(ticket, response)
    }
    /// The lifecycle owner allocates a fresh identity. The URL and sandbox
    /// determine child authority, never a package or the parent's grants.
    pub fn admit_child(
        &mut self,
        node: NodeId,
        ticket: Ticket,
        id: DocumentId,
    ) -> PortResult<DocumentPolicy> {
        let child = self.prepare_child(node, ticket, id, None)?;
        self.commit_child(node, child.clone());
        Ok(child)
    }
    pub(crate) fn prepare_child(
        &self,
        node: NodeId,
        ticket: Ticket,
        id: DocumentId,
        previous: Option<DocumentId>,
    ) -> PortResult<DocumentPolicy> {
        let info = self.frame_info(node, ticket)?;
        if self.children.get(&node).map(|p| p.id()) != previous
            || self.children.values().any(|p| p.id() == id)
        {
            return Err(PortError::Busy);
        }
        let policy = self.policy();
        let child = match info.origin {
            FrameOrigin::Opaque => policy.opaque_child(id)?,
            FrameOrigin::Inherited if policy.principal().origin == "null" => {
                policy.opaque_child(id)?
            }
            FrameOrigin::Inherited => policy.child(id, &policy.principal().origin)?,
            FrameOrigin::Response => policy.child(id, info.base.as_str())?,
        };
        Ok(child)
    }
    pub(crate) fn commit_child(&mut self, node: NodeId, child: DocumentPolicy) {
        if let Some(old) = self.children.insert(node, child) {
            old.close();
        }
    }
    fn retire_child(&mut self, node: NodeId) {
        if let Some(child) = self.children.remove(&node) {
            child.close();
            self.notices.push_back(Notice::FrameDetached {
                node,
                document: child.id(),
            })
        }
    }
    fn update_dependencies(&mut self, doc: &mut Document, env: Environment) -> PortResult<()> {
        let needed = style::used(doc, &self.base, env)?;
        let mut prior = std::mem::take(&mut self.assets);
        for dep in needed {
            if self.assets.contains_key(&dep) {
                continue;
            }
            let state = if let Some(state) = prior.remove(&dep) {
                state
            } else {
                self.load_asset(&dep, 0)?
            };
            self.assets.insert(dep, state);
        }
        for state in prior.into_values() {
            if let AssetState::Loading { ticket, .. } = state {
                self.cancel(ticket);
                self.notices
                    .retain(|n| !matches!(n,Notice::Asset{ticket:id,..}if *id==ticket));
            }
        }
        Ok(())
    }
    fn load_asset(&mut self, dep: &Dependency, index: usize) -> PortResult<AssetState> {
        let Some(url) = dep.urls.get(index) else {
            return Ok(AssetState::Complete);
        };
        let font = matches!(dep.asset, Asset::Font(_));
        let resource = request(
            self.document(),
            &self.base,
            url.as_str(),
            if font { "font" } else { "image" },
            &Attributes::new(),
            Blockers {
                // A referenced face delays window.load until metrics are
                // available (or all sources failed), never initial layout.
                load: true,
                ..Default::default()
            },
            false,
        )?;
        let ticket = self.discover(resource)?;
        Ok(AssetState::Loading {
            ticket,
            index,
            delivered: false,
        })
    }
    fn advance_assets(&mut self) -> PortResult<()> {
        let mut ready = vec![];
        for (dep, state) in &self.assets {
            if let AssetState::Loading {
                ticket,
                index,
                delivered: false,
            } = state
                && let Some(outcome) = self.outcome(*ticket)
            {
                ready.push((*ticket, dep.clone(), *index, outcome));
            }
        }
        ready.sort_by_key(|item| item.0);
        for (ticket, dep, index, outcome) in ready {
            match outcome {
                Ok(_) => {
                    self.notices.push_back(Notice::Asset {
                        ticket,
                        asset: dep.asset.clone(),
                    });
                    self.assets.insert(
                        dep,
                        AssetState::Loading {
                            ticket,
                            index,
                            delivered: true,
                        },
                    );
                }
                Err(error) => {
                    self.complete(ticket, Err(error));
                    let state = self.load_asset(&dep, index + 1)?;
                    self.assets.insert(dep, state);
                }
            }
        }
        Ok(())
    }
    /// Publish a new text revision only after the platform font registrar
    /// accepted the bytes. A missing or corrupt source advances to the next URL.
    pub fn finish_asset(
        &mut self,
        doc: &mut Document,
        ticket: Ticket,
        result: Result<(), Failure>,
    ) -> PortResult<()> {
        self.check_doc(doc)?;
        let (dep, index) = self
            .assets
            .iter()
            .find_map(|(dep, s)| match s {
                AssetState::Loading {
                    ticket: id,
                    index,
                    delivered: true,
                } if *id == ticket => Some((dep.clone(), *index)),
                _ => None,
            })
            .ok_or(PortError::Stale)?;
        let state = if result.is_ok() {
            if let Asset::Font(face) = &dep.asset {
                if self.font_revision as u32 == u32::MAX {
                    return Err(PortError::Quota);
                }
                let next = self.font_revision.checked_add(1).ok_or(PortError::Quota)?;
                if next >> 32 == 0 {
                    doc.set_font_revision(next)?;
                } else {
                    doc.publish_web_font(&face.family, next)?;
                }
                self.font_revision = next;
            }
            AssetState::Complete
        } else {
            self.load_asset(&dep, index + 1)?
        };
        self.complete(ticket, result);
        self.assets.insert(dep, state);
        Ok(())
    }
}
impl ResourcePort for Resources {
    fn discover(&mut self, resource: Resource) -> PortResult<RequestId> {
        self.discover_with(resource, Options::default())
    }
}
