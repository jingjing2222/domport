use super::{
    ComputedStyle, MediaOptions, Origin, Selector, StyleSheet,
    cascade::{self, Match},
    rules::{self, Rule},
    selector::{Options, Read, Trace},
};
use crate::{
    contract::*,
    dom::{Document, MutationKind},
};
use selectors::context::QuirksMode;
use std::collections::{BTreeMap, HashMap, HashSet};
use url::Url;

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq)]
pub struct StyleStats {
    pub passes: u64,
    pub full_passes: u64,
    pub elements_matched: u64,
    pub selector_lists_tested: u64,
    pub cascades: u64,
    pub changed: u64,
    pub stylesheet_parses: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SheetId {
    Element(NodeId),
    Constructed(u64),
}
struct Owner {
    sheet: StyleSheet,
    source: Option<String>,
    media: String,
    disabled: bool,
}

struct Entry {
    computed: ComputedStyle,
    matches: Vec<(usize, u32)>,
    reads: HashSet<Read>,
}

#[derive(Default)]
pub struct StyleEngine {
    identity: Option<DocumentId>,
    version: u64,
    viewport: Option<Viewport>,
    media: MediaOptions,
    options: Options,
    base: Option<Url>,
    effective_base: Option<Url>,
    next: u64,
    constructed: Vec<(SheetId, StyleSheet)>,
    owners: HashMap<NodeId, Owner>,
    order: Vec<NodeId>,
    rules: Vec<Rule>,
    entries: HashMap<NodeId, Entry>,
    observers: HashMap<Read, HashSet<NodeId>>,
    pending: HashMap<NodeId, bool>,
    rebuild: bool,
    stats: StyleStats,
}

fn owner_element(node: &NodeSnapshot) -> bool {
    matches!(&node.kind,NodeKind::Element(tag) if matches!(tag.as_str(),"style"|"link"|"base"))
}
fn element(node: &NodeSnapshot) -> bool {
    matches!(&node.kind, NodeKind::Element(_))
}

impl StyleEngine {
    pub(crate) fn is_current(&self, doc: &Document, viewport: Viewport) -> bool {
        self.identity == Some(doc.identity())
            && self.viewport == Some(viewport)
            && self.version == doc.mutation_version()
            && !self.rebuild
            && self.pending.is_empty()
    }
    pub fn stats(&self) -> StyleStats {
        self.stats
    }
    pub fn media(&self) -> MediaOptions {
        self.media
    }
    pub fn set_media(&mut self, media: MediaOptions) {
        if self.media != media {
            self.media = media;
            self.rebuild = true
        }
    }
    pub fn set_quirks_mode(&mut self, quirks: QuirksMode) {
        if self.options.quirks != quirks {
            self.options.quirks = quirks;
            self.rebuild = true
        }
    }
    pub(crate) fn is_html_element(&self, id: NodeId) -> bool {
        self.options
            .namespaces
            .get(&id)
            .is_none_or(|ns| ns == "http://www.w3.org/1999/xhtml")
    }

    pub(crate) fn is_svg_element(&self, id: NodeId) -> bool {
        self.options
            .namespaces
            .get(&id)
            .is_some_and(|ns| ns == "http://www.w3.org/2000/svg")
    }

    pub fn set_namespace(&mut self, id: NodeId, namespace: &str) {
        if self
            .options
            .namespaces
            .get(&id)
            .is_none_or(|n| n != namespace)
        {
            self.options.namespaces.insert(id, namespace.into());
            // A new, detached parser element is discovered through ChildList.
            if self.entries.contains_key(&id) {
                self.rebuild = true
            }
        }
    }
    pub(crate) fn control_state(&self, id: NodeId) -> Option<bool> {
        self.options.states.get(&id)?.get("checked").copied()
    }
    pub(crate) fn indeterminate(&self, id: NodeId) -> bool {
        self.options
            .states
            .get(&id)
            .and_then(|states| states.get("indeterminate"))
            == Some(&true)
    }
    pub fn set_state(&mut self, id: NodeId, state: &str, value: Option<bool>) {
        let states = self.options.states.entry(id).or_default();
        let old = match value {
            Some(v) => states.insert(state.into(), v),
            None => states.remove(state),
        };
        if old != value {
            self.notify(&Read::State(id))
        }
    }
    pub fn set_base_url(&mut self, url: &str) -> PortResult<()> {
        let next = Url::parse(url).map_err(|_| PortError::Invalid)?;
        if self.base.as_ref() != Some(&next) {
            self.base = Some(next);
            for owner in self.owners.values_mut().filter(|o| o.source.is_some()) {
                owner.sheet.base_url = self.base.clone()
            }
            self.rebuild = true;
        }
        Ok(())
    }
    pub fn add_sheet(&mut self, mut sheet: StyleSheet) -> SheetId {
        self.next += 1;
        let id = SheetId::Constructed(self.next);
        if sheet.base_url.is_none() {
            sheet.base_url = self.base.clone()
        }
        self.constructed.push((id, sheet));
        self.rebuild = true;
        id
    }
    pub fn remove_sheet(&mut self, id: SheetId) -> PortResult<StyleSheet> {
        let index = self
            .constructed
            .iter()
            .position(|(key, _)| *key == id)
            .ok_or(PortError::NotFound)?;
        self.rebuild = true;
        Ok(self.constructed.remove(index).1)
    }
    /// Attach a resource to its element, never to its completion position.
    pub fn attach_link(
        &mut self,
        document: DocumentId,
        owner: NodeId,
        sheet: StyleSheet,
    ) -> PortResult<()> {
        if self.identity != Some(document) {
            return Err(PortError::Stale);
        }
        self.owners.insert(
            owner,
            Owner {
                sheet,
                source: None,
                media: String::new(),
                disabled: false,
            },
        );
        self.rebuild = true;
        Ok(())
    }
    pub fn sheet_ids(&self) -> impl Iterator<Item = SheetId> + '_ {
        self.order
            .iter()
            .copied()
            .map(SheetId::Element)
            .chain(self.constructed.iter().map(|p| p.0))
    }
    pub fn sheet(&self, id: SheetId) -> Option<&StyleSheet> {
        match id {
            SheetId::Element(node) => self.owners.get(&node).map(|s| &s.sheet),
            SheetId::Constructed(_) => self.constructed.iter().find(|p| p.0 == id).map(|p| &p.1),
        }
    }
    pub fn edit_sheet<T>(
        &mut self,
        id: SheetId,
        edit: impl FnOnce(&mut StyleSheet) -> PortResult<T>,
    ) -> PortResult<T> {
        let sheet = match id {
            SheetId::Element(node) => self.owners.get_mut(&node).map(|s| &mut s.sheet),
            SheetId::Constructed(_) => self
                .constructed
                .iter_mut()
                .find(|p| p.0 == id)
                .map(|p| &mut p.1),
        }
        .ok_or(PortError::NotFound)?;
        let mut candidate = sheet.clone();
        let result = edit(&mut candidate)?;
        if candidate != *sheet {
            *sheet = candidate;
            self.rebuild = true
        }
        Ok(result)
    }
    pub fn cached(&self, id: NodeId) -> Option<&ComputedStyle> {
        self.entries.get(&id).map(|entry| &entry.computed)
    }
    pub fn force_recompute(&mut self) {
        self.rebuild = true
    }
    pub fn invalidate(&mut self, id: NodeId, attr: Option<&str>) {
        if let Some(attr) = attr {
            self.notify(&Read::Attribute(id, attr.into()));
        } else {
            self.notify(&Read::Children(id));
            self.notify(&Read::Parent(id));
            self.notify(&Read::State(id));
        }
        self.pending.insert(id, true);
    }
    pub(crate) fn query(
        &self,
        doc: &Document,
        root: NodeId,
        text: &str,
        first: bool,
    ) -> PortResult<Vec<NodeId>> {
        let selector = Selector::parse(text)?;
        let scope = if root == doc.document_node() {
            doc.document_element()?
        } else {
            Some(root)
        };
        let trace = Trace::new(doc, &self.options, false);
        let mut result = vec![];
        for node in doc.subtree(root)?.skip(1).filter(|node| element(node)) {
            if selector.specificity(&trace, node.id, scope, None).is_some() {
                result.push(node.id);
                if first {
                    break;
                }
            }
        }
        Ok(result)
    }
    pub(crate) fn matches(
        &self,
        doc: &Document,
        node: NodeId,
        text: &str,
        ancestors: bool,
    ) -> PortResult<Option<NodeId>> {
        if !element(doc.node_ref(node)?) {
            return Err(PortError::Invalid);
        }
        let selector = Selector::parse(text)?;
        let trace = Trace::new(doc, &self.options, false);
        let mut here = Some(node);
        while let Some(id) = here {
            if selector.specificity(&trace, id, Some(node), None).is_some() {
                return Ok(Some(id));
            }
            if !ancestors {
                break;
            }
            here = doc.parent(id)?;
        }
        Ok(None)
    }
    fn sync_sheets(&mut self, doc: &Document, document: NodeId) -> PortResult<()> {
        let mut order = vec![];
        let mut base = self.base.clone();
        let mut has_base = false;
        for node in doc.subtree(document)?.filter(|node| owner_element(node)) {
            let NodeKind::Element(tag) = &node.kind else {
                continue;
            };
            if tag == "base" {
                if !has_base && let Some(href) = node.attributes.get("href") {
                    has_base = true;
                    if let Ok(url) = Url::options().base_url(self.base.as_ref()).parse(href)
                        && doc.allow_reference("base", url.as_str())
                    {
                        base = Some(url)
                    }
                }
                continue;
            }
            if tag == "style" {
                if node.attributes.get("type").is_some_and(|v| {
                    !v.trim().is_empty() && !v.trim().eq_ignore_ascii_case("text/css")
                }) {
                    continue;
                }
                let text = doc.child_text(node.id)?;
                if !doc.allow_style(node.id, crate::dom::InlineKind::Element, &text) {
                    self.owners.remove(&node.id);
                    continue;
                }
                if self.owners.get(&node.id).and_then(|s| s.source.as_ref()) != Some(&text) {
                    let mut sheet = StyleSheet::parse(&text);
                    sheet.base_url = base.clone();
                    self.stats.stylesheet_parses += 1;
                    self.owners.insert(
                        node.id,
                        Owner {
                            sheet,
                            source: Some(text),
                            media: String::new(),
                            disabled: false,
                        },
                    );
                }
            } else if !node.attributes.get("rel").is_some_and(|s| {
                s.split_ascii_whitespace()
                    .any(|r| r.eq_ignore_ascii_case("stylesheet"))
            }) {
                continue;
            }
            if let Some(owner) = self.owners.get_mut(&node.id) {
                let media = node.attributes.get("media").cloned().unwrap_or_default();
                if owner.media != media {
                    owner.sheet.media = media.clone();
                    owner.media = media
                }
                owner.disabled = node.attributes.contains_key("disabled");
                order.push(node.id);
            }
        }
        self.order = order;
        self.effective_base = base;
        Ok(())
    }
    fn notify(&mut self, key: &Read) {
        if let Some(subjects) = self.observers.get(key) {
            for id in subjects {
                self.pending.insert(*id, true);
            }
        }
    }
    fn forget(&mut self, id: NodeId, reads: &HashSet<Read>) {
        for key in reads {
            if let Some(targets) = self.observers.get_mut(key) {
                targets.remove(&id);
                if targets.is_empty() {
                    self.observers.remove(key);
                }
            }
        }
    }
    fn journal(&mut self, doc: &Document) -> PortResult<()> {
        let changes = doc.mutations();
        let start = changes.partition_point(|m| m.sequence <= self.version);
        let changes = &changes[start..];
        if changes
            .first()
            .is_none_or(|m| m.sequence != self.version + 1)
        {
            // MutationObserver delivery may have drained an interval. Never
            // trust a cache for which the history is incomplete.
            self.rebuild = true;
            return Ok(());
        }
        let mut moved = vec![];
        for change in changes {
            let id = change.target;
            if owner_element(doc.node_ref(id)?) {
                self.rebuild = true;
                return Ok(());
            }
            match &change.kind {
                MutationKind::Attributes {
                    name,
                    old_value,
                    value,
                    ..
                } => {
                    if old_value == value && name != "style" {
                        continue;
                    }
                    self.notify(&Read::Attribute(id, name.clone()));
                    if matches!(name.as_str(), "style" | "dir" | "hidden") {
                        self.pending.entry(id).or_insert(false);
                    }
                }
                MutationKind::CharacterData { .. } | MutationKind::CharacterDataAppend(_) => {
                    if let Some(parent) = doc.parent(id)?
                        && owner_element(doc.node_ref(parent)?)
                    {
                        self.rebuild = true;
                        return Ok(());
                    }
                    self.notify(&Read::Text(id));
                }
                MutationKind::ChildList { added, removed, .. } => {
                    self.notify(&Read::Children(id));
                    for node in added.iter().chain(removed) {
                        self.notify(&Read::Parent(*node));
                        moved.push(*node);
                    }
                }
            }
        }
        // Multiple journal entries can refer to the same subtree in a chunk.
        // Visit the final placement only once, including a removed ancestor.
        let mut seen = HashSet::new();
        while let Some(id) = moved.pop() {
            if !seen.insert(id) {
                continue;
            }
            let node = doc.node_ref(id)?;
            if owner_element(node) {
                self.rebuild = true;
                return Ok(());
            }
            if element(node) {
                self.pending.insert(id, true);
            }
            moved.extend(node.children.iter().copied());
        }
        Ok(())
    }
    fn matched<'a>(
        &'a self,
        doc: &'a Document,
        id: NodeId,
        matches: &'a [(usize, u32)],
        pseudo: bool,
    ) -> impl Iterator<Item = Match<'a>> {
        let inline = (!pseudo)
            .then(|| doc.inline_style(id))
            .flatten()
            .map(|declarations| Match {
                declarations,
                inline: true,
                layer: None,
                origin: Origin::Author,
                base: self.effective_base.as_ref(),
                specificity: 0,
            });
        matches
            .iter()
            .map(|(index, specificity)| self.rules[*index].matched(*specificity))
            .chain(inline)
    }
    fn match_rules(
        &self,
        trace: &Trace<'_>,
        id: NodeId,
        pseudo: Option<&str>,
    ) -> Vec<(usize, u32)> {
        self.rules
            .iter()
            .enumerate()
            .filter_map(|(index, rule)| {
                rule.selector
                    .specificity(trace, id, None, pseudo)
                    .map(|spec| (index, spec))
            })
            .collect()
    }
    pub(crate) fn pseudo(
        &self,
        doc: &Document,
        id: NodeId,
        name: &str,
    ) -> PortResult<ComputedStyle> {
        let parent = self.cached(id).ok_or(PortError::NotFound)?;
        let trace = Trace::new(doc, &self.options, false);
        let matching = self.match_rules(&trace, id, Some(name.trim_start_matches(':')));
        let font = doc
            .document_element()?
            .and_then(|root| self.cached(root))
            .map_or(16., ComputedStyle::font_size);
        Ok(cascade::compute(
            doc.node_ref(id)?,
            Some(parent),
            font,
            doc.viewport(),
            self.matched(doc, id, &matching, true),
            true,
            false,
        ))
    }
    fn resolve(
        &mut self,
        doc: &Document,
        node: &NodeSnapshot,
        rematch: bool,
        root: NodeId,
        viewport: Viewport,
    ) -> Delta {
        let id = node.id;
        let mut old = self.entries.remove(&id);
        let (matches, reads) = if let Some(prev) = old.as_mut().filter(|_| !rematch) {
            (
                std::mem::take(&mut prev.matches),
                std::mem::take(&mut prev.reads),
            )
        } else {
            if let Some(prev) = &old {
                self.forget(id, &prev.reads)
            }
            let trace = Trace::new(doc, &self.options, true);
            let matches = self.match_rules(&trace, id, None);
            let reads = trace.finish();
            for r in &reads {
                self.observers.entry(r.clone()).or_default().insert(id);
            }
            self.stats.elements_matched += 1;
            self.stats.selector_lists_tested += self.rules.len() as u64;
            (matches, reads)
        };
        let parent = node.parent.and_then(|p| self.cached(p));
        let font = self.cached(root).map_or(16., ComputedStyle::font_size);
        let computed = cascade::compute(
            node,
            parent,
            font,
            viewport,
            self.matched(doc, id, &matches, false),
            false,
            self.is_svg_element(id),
        );
        let delta = Delta {
            changed: old.as_ref().is_none_or(|prev| prev.computed != computed),
            inherited: old
                .as_ref()
                .is_none_or(|prev| prev.computed.inheritance_changed(&computed)),
            rem: id == root
                && old
                    .as_ref()
                    .is_none_or(|prev| prev.computed.font_size() != computed.font_size()),
        };
        self.stats.cascades += 1;
        self.stats.changed += u64::from(delta.changed);
        self.entries.insert(
            id,
            Entry {
                computed,
                matches,
                reads,
            },
        );
        delta
    }

    /// Returns only elements whose computed values changed. Call on the
    /// document thread before consuming the mutation journal or reading boxes.
    pub fn update(&mut self, doc: &Document, viewport: Viewport) -> PortResult<Vec<NodeId>> {
        self.update_document(doc, viewport, doc.document_node())
    }
    /// Snapshot an additional document in the same node arena. Its styles
    /// must neither consume the main mutation cursor nor cascade into a peer.
    pub(crate) fn snapshot(doc: &Document, document: NodeId) -> PortResult<Self> {
        if !matches!(doc.node_ref(document)?.kind, NodeKind::Document) {
            return Err(PortError::Invalid);
        }
        let mut engine = Self::default();
        engine.update_document(doc, doc.viewport(), document)?;
        Ok(engine)
    }
    fn update_document(
        &mut self,
        doc: &Document,
        viewport: Viewport,
        document: NodeId,
    ) -> PortResult<Vec<NodeId>> {
        if !viewport.valid() {
            return Err(PortError::Invalid);
        }
        doc.node_ref(doc.document_node())?;
        if self.is_current(doc, viewport) {
            return Ok(vec![]);
        }
        let root = doc
            .node_ref(document)?
            .children
            .iter()
            .copied()
            .find(|&id| doc.node_ref(id).is_ok_and(element))
            .unwrap_or(document);
        if self.identity.is_some_and(|id| id != doc.identity()) {
            return Err(PortError::Stale);
        }
        self.identity = Some(doc.identity());
        self.rebuild |= self.viewport != Some(viewport);
        if !self.rebuild && doc.mutation_version() != self.version {
            self.journal(doc)?;
        }
        self.version = doc.mutation_version();
        self.viewport = Some(viewport);
        if self.rebuild {
            self.sync_sheets(doc, document)?;
            self.rules = rules::compile(
                self.order
                    .iter()
                    .filter_map(|id| {
                        let owner = &self.owners[id];
                        (!owner.disabled).then_some(&owner.sheet)
                    })
                    .chain(self.constructed.iter().map(|p| &p.1)),
                self.media,
                viewport,
            );
            self.pending.clear();
            self.rebuild = false;
            self.stats.passes += 1;
            self.stats.full_passes += 1;
            let mut old: HashSet<_> = self.entries.keys().copied().collect();
            let mut changed = vec![];
            for node in doc.subtree(root)?.filter(|node| element(node)) {
                old.remove(&node.id);
                if self.resolve(doc, node, true, root, viewport).changed {
                    changed.push(node.id)
                }
            }
            for id in old {
                if let Some(entry) = self.entries.remove(&id) {
                    self.forget(id, &entry.reads);
                }
            }
            return Ok(changed);
        }
        if self.pending.is_empty() {
            return Ok(vec![]);
        }
        self.stats.passes += 1;
        let mut work = BTreeMap::new();
        let mut depths = HashMap::from([(doc.document_node(), Some(0))]);
        for (id, rematch) in std::mem::take(&mut self.pending) {
            if !element(doc.node_ref(id)?) {
                continue;
            }
            if let Some(depth) = connected_depth(doc, id, &mut depths)? {
                work.insert((depth, id), rematch);
            } else if let Some(old) = self.entries.remove(&id) {
                self.forget(id, &old.reads)
            }
        }
        let mut changed = vec![];
        let mut root_font_changed = false;
        while let Some(((depth, id), rematch)) = work.pop_first() {
            let node = doc.node_ref(id)?;
            let delta = self.resolve(doc, node, rematch, root, viewport);
            if delta.changed {
                changed.push(id)
            }
            root_font_changed |= delta.rem;
            if delta.changed || root_font_changed {
                for &child in &node.children {
                    if element(doc.node_ref(child)?)
                        && (root_font_changed
                            || delta.inherited
                            || self.cached(child).is_none_or(|s| s.explicit_inherit))
                    {
                        work.entry((depth + 1, child)).or_insert(false);
                    }
                }
            }
        }
        Ok(changed)
    }
}
struct Delta {
    changed: bool,
    inherited: bool,
    rem: bool,
}

/// The depth cache is local to this update. Moving a subtree cannot leave
/// stale order information behind, and a deep insertion stays linear.
fn connected_depth(
    doc: &Document,
    id: NodeId,
    depths: &mut HashMap<NodeId, Option<usize>>,
) -> PortResult<Option<usize>> {
    let mut current = Some(id);
    let mut chain = vec![];
    let mut depth = None;
    while let Some(node) = current {
        if let Some(value) = depths.get(&node) {
            depth = *value;
            break;
        }
        chain.push(node);
        current = doc.parent(node)?;
    }
    for node in chain.into_iter().rev() {
        depth = depth.map(|n| n + 1);
        depths.insert(node, depth);
    }
    Ok(depth)
}
