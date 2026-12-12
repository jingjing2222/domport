//! HTML tokenization and tree construction against the live document. Each
//! script boundary is handed back to the scheduler before it can see later
//! tokens, including when the caller supplied the entire response at once.
mod decode;
mod sink;

use crate::{contract::*, dom::Document};
use decode::Decode;
use html5ever::{
    TokenizerResult,
    tokenizer::{BufferQueue, Tokenizer, TokenizerOpts},
    tree_builder::{QuirksMode, TreeBuilder, TreeBuilderOpts},
};
use sink::{Handle, Observed, Sink};
use std::{
    cell::{Ref, RefCell},
    collections::{BTreeMap, HashMap, HashSet},
    rc::Rc,
};

#[cfg(test)]
#[path = "../../../../tests/html/parser.rs"]
mod tests;

/// A parser operation borrows the same Document as the VM. Callers can never
/// retain a borrow while entering JS or waiting for a resource.
pub trait DomAccess {
    fn with_dom<T>(&self, f: impl FnOnce(&mut Document) -> PortResult<T>) -> PortResult<T>;
}

impl DomAccess for RefCell<Document> {
    fn with_dom<T>(&self, f: impl FnOnce(&mut Document) -> PortResult<T>) -> PortResult<T> {
        let mut doc = self.try_borrow_mut().map_err(|_| PortError::Busy)?;
        f(&mut doc)
    }
}

impl<A: DomAccess> DomAccess for Rc<A> {
    fn with_dom<T>(&self, f: impl FnOnce(&mut Document) -> PortResult<T>) -> PortResult<T> {
        self.as_ref().with_dom(f)
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HtmlDoctype {
    pub name: String,
    pub public_id: String,
    pub system_id: String,
}

#[derive(Default, Debug)]
pub struct HtmlMetadata {
    pub doctype: Option<HtmlDoctype>,
    pub quirks: Option<QuirksMode>,
    pub parse_errors: usize,
    /// Detached DocumentFragments owned by template elements.
    pub templates: HashMap<NodeId, NodeId>,
    /// Only foreign namespaces have entries. The HTML namespace is implicit.
    pub namespaces: HashMap<NodeId, String>,
    pub duplicates: HashSet<NodeId>,
    pub inert_scripts: HashSet<NodeId>,
    pub form_owners: HashMap<NodeId, NodeId>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ParserScript {
    pub point: InsertionPoint,
    pub attributes: BTreeMap<String, String>,
    pub source: String,
    pub had_duplicate_attributes: bool,
}

struct Pause {
    point: InsertionPoint,
    /// Never expose the unread network tail to a nested document.write.
    writes: BufferQueue,
}

pub struct HtmlParser<A: DomAccess> {
    tokenizer: Tokenizer<Observed<A>>,
    input: BufferQueue,
    decoder: Decode,
    pauses: Vec<Pause>,
    sequence: u64,
    scripting: bool,
    eof: bool,
    complete: bool,
    cancelled: bool,
}

impl<A: DomAccess> HtmlParser<A> {
    pub fn new(access: A, charset: Option<&str>) -> PortResult<Self> {
        Self::with_scripting(access, charset, true)
    }

    pub fn with_scripting(access: A, charset: Option<&str>, scripting: bool) -> PortResult<Self> {
        let root = access.with_dom(|doc| Ok(doc.document_node()))?;
        Self::with_root(access, root, charset, scripting)
    }
    /// Parse a document allocated in this arena, including a document created
    /// by DOMParser or an initially empty same-origin browsing context.
    pub fn with_root(
        access: A,
        root: NodeId,
        charset: Option<&str>,
        scripting: bool,
    ) -> PortResult<Self> {
        let document = access.with_dom(|doc| {
            if !matches!(doc.node_ref(root)?.kind, NodeKind::Document)
                || !doc.children(root)?.is_empty()
            {
                return Err(PortError::Hierarchy);
            }
            Ok(doc.identity())
        })?;
        let builder = TreeBuilder::new(
            Sink::new(access, document, root),
            TreeBuilderOpts {
                scripting_enabled: scripting,
                ..Default::default()
            },
        );
        let tokenizer = Tokenizer::new(
            Observed {
                builder,
                tokens: None,
            },
            TokenizerOpts {
                discard_bom: false,
                ..Default::default()
            },
        );
        Ok(Self {
            tokenizer,
            input: BufferQueue::default(),
            decoder: Decode::new(charset),
            pauses: vec![],
            sequence: 0,
            scripting,
            eof: false,
            complete: false,
            cancelled: false,
        })
    }

    pub fn observe_tokens(mut self, tokens: Box<dyn TokenPort>) -> Self {
        self.set_token_port(tokens);
        self
    }
    /// A plain-text navigation uses the same decoder and tree as HTML.
    /// Tokens following the initial preformatted element are never markup.
    pub fn plaintext(&mut self) -> PortResult<()> {
        if self.eof || self.sequence != 0 || self.encoding().is_some() {
            return Err(PortError::Busy);
        }
        self.input.push_back("<!doctype html><pre>\n".into());
        self.pump()?;
        self.tokenizer.set_plaintext_state();
        Ok(())
    }

    pub fn set_token_port(&mut self, tokens: Box<dyn TokenPort>) {
        self.tokenizer.sink.tokens = Some(RefCell::new(tokens));
    }

    fn sink(&self) -> &Sink<A> {
        &self.tokenizer.sink.builder.sink
    }
    pub fn identity(&self) -> DocumentId {
        self.sink().document
    }
    pub fn metadata(&self) -> Ref<'_, HtmlMetadata> {
        self.sink().metadata.borrow()
    }
    pub fn encoding(&self) -> Option<&'static str> {
        self.decoder.encoding()
    }
    pub fn had_decoding_errors(&self) -> bool {
        self.decoder.errors
    }

    fn check(&self, document: DocumentId) -> PortResult<()> {
        if self.cancelled || self.identity() != document {
            return Err(PortError::Stale);
        }
        self.sink().check()
    }

    fn check_point(&self, point: InsertionPoint) -> PortResult<()> {
        self.check(point.document)?;
        if self.pauses.last().is_none_or(|p| p.point != point) {
            return Err(PortError::Stale);
        }
        Ok(())
    }

    pub fn state(&self) -> PortResult<ParserState> {
        self.check(self.identity())?;
        Ok(if let Some(pause) = self.pauses.last() {
            ParserState::Suspended(pause.point)
        } else if self.complete {
            ParserState::Complete
        } else {
            ParserState::NeedBytes
        })
    }

    pub fn script(&self, point: InsertionPoint) -> PortResult<ParserScript> {
        self.check_point(point)?;
        self.sink().access.with_dom(|doc| {
            Ok(ParserScript {
                point,
                source: doc.text_content(point.script)?,
                attributes: doc.node_ref(point.script)?.attributes.clone(),
                had_duplicate_attributes: self.metadata().duplicates.contains(&point.script),
            })
        })
    }

    /// A later write from an outer script follows any pending nested script
    /// in its insertion queue. Only the active nested point may be resumed.
    pub fn queue_outer_write(&mut self, point: InsertionPoint, markup: &str) -> PortResult<()> {
        self.check(point.document)?;
        let Some(outer) = self.pauses.iter().rev().skip(1).find(|p| p.point == point) else {
            return Err(PortError::Stale);
        };
        outer.writes.push_back(markup.into());
        Ok(())
    }

    /// Parse into this document with the original context namespace, even
    /// when a foreign element's local name also exists in HTML.
    pub fn fragment(&self, context: NodeId, markup: &str) -> PortResult<HtmlFragment>
    where
        A: Clone,
    {
        self.check(self.identity())?;
        let namespace = self.metadata().namespaces.get(&context).cloned();
        fragment_in(
            self.sink().access.clone(),
            context,
            markup,
            namespace.as_deref(),
            None,
            self.scripting,
        )
    }

    fn pump(&mut self) -> PortResult<ParserState> {
        loop {
            let queue = self.pauses.last().map_or(&self.input, |p| &p.writes);
            let status = self.tokenizer.feed(queue);
            self.sink().flush_text();
            self.sink().check()?;
            match status {
                TokenizerResult::Done => {
                    if self.eof && self.pauses.is_empty() {
                        self.tokenizer.end();
                        self.complete = true;
                    }
                    return self.state();
                }
                // Charset commitment happened before the first DOM token.
                // A later declaration cannot restart an already exposed realm.
                TokenizerResult::EncodingIndicator(_) => continue,
                TokenizerResult::Script(handle) => {
                    let inert = !self.scripting
                        || self.metadata().inert_scripts.contains(&handle.id)
                        || !self
                            .sink()
                            .access
                            .with_dom(|doc| doc.contains(self.sink().root, handle.id))?;
                    if inert {
                        self.sink()
                            .metadata
                            .borrow_mut()
                            .inert_scripts
                            .insert(handle.id);
                        continue;
                    }
                    self.sequence = self.sequence.checked_add(1).ok_or(PortError::Quota)?;
                    let point = InsertionPoint {
                        document: self.identity(),
                        sequence: self.sequence,
                        script: handle.id,
                    };
                    self.pauses.push(Pause {
                        point,
                        writes: BufferQueue::default(),
                    });
                    return Ok(ParserState::Suspended(point));
                }
            }
        }
    }
}

impl<A: DomAccess> ParserPort for HtmlParser<A> {
    fn feed(&mut self, doc: DocumentId, bytes: &[u8], eof: bool) -> PortResult<ParserState> {
        self.check(doc)?;
        if !self.pauses.is_empty() {
            return Err(PortError::Busy);
        }
        if self.eof {
            return Err(PortError::Closed);
        }
        let decoded = self.decoder.feed(bytes, eof)?;
        self.eof = eof;
        self.input.push_back(decoded.into());
        self.pump()
    }

    fn write(&mut self, point: InsertionPoint, markup: &str) -> PortResult<()> {
        self.check_point(point)?;
        // Synchronous nested script writes cross both the VM and C stacks.
        if self.pauses.len() >= 32 {
            return Err(PortError::Quota);
        }
        // A write may end inside a token completed by later response bytes.
        // Never grant an installed app's response provenance to mixed input.
        if !markup.is_empty() {
            self.sink().scripted_input.set(true);
        }
        self.pauses.last().unwrap().writes.push_back(markup.into());
        self.pump()?;
        Ok(())
    }

    fn resume(&mut self, point: InsertionPoint) -> PortResult<ParserState> {
        self.check_point(point)?;
        self.pauses.pop();
        self.pump()
    }

    fn cancel(&mut self, doc: DocumentId) {
        if doc == self.identity() {
            self.cancelled = true;
            self.pauses.clear();
            self.input = BufferQueue::default();
            self.decoder = Decode::new(None);
        }
    }
}

pub struct HtmlFragment {
    pub root: NodeId,
    pub metadata: HtmlMetadata,
}

/// Parse with the actual insertion context (e.g. table, textarea, template).
/// The returned fragment is detached. Scripts created by innerHTML are inert.
pub fn parse_fragment<A: DomAccess>(
    access: A,
    context: NodeId,
    markup: &str,
) -> PortResult<HtmlFragment> {
    fragment_in(access, context, markup, None, None, true)
}

/// Parse DOM fragment APIs in the original element namespace. The local
/// name can have SVG casing that is not preserved by HTML element creation.
pub fn parse_fragment_qualified<A: DomAccess>(
    access: A,
    context: NodeId,
    markup: &str,
    namespace: &str,
    local_name: &str,
) -> PortResult<HtmlFragment> {
    fragment_in(
        access,
        context,
        markup,
        Some(namespace),
        Some(local_name),
        true,
    )
}

fn fragment_in<A: DomAccess>(
    access: A,
    context: NodeId,
    markup: &str,
    namespace: Option<&str>,
    local_name: Option<&str>,
    scripting: bool,
) -> PortResult<HtmlFragment> {
    let (id, root, context, form) = access.with_dom(|doc| {
        let mut ancestor = Some(context);
        let mut form = None;
        while let Some(node) = ancestor {
            if matches!(&doc.node_ref(node)?.kind,NodeKind::Element(name) if name=="form") {
                form = Some(Handle::context(doc, node)?);
                break;
            }
            ancestor = doc.parent(node)?;
        }
        let mut context = Handle::context(doc, context)?;
        if let Some(ns) = namespace {
            context.name.ns = ns.into();
        }
        if let Some(name) = local_name {
            context.name.local = name.into();
        }
        Ok((doc.identity(), doc.create_fragment()?, context, form))
    })?;
    let builder = TreeBuilder::new_for_fragment(
        Sink::new(access, id, root),
        context,
        form,
        TreeBuilderOpts {
            scripting_enabled: scripting,
            ..Default::default()
        },
    );
    let state = builder.tokenizer_state_for_context_elem(scripting);
    let tokenizer = Tokenizer::new(
        builder,
        TokenizerOpts {
            initial_state: Some(state),
            discard_bom: false,
            ..Default::default()
        },
    );
    let queue = BufferQueue::default();
    queue.push_back(markup.into());
    loop {
        let result = tokenizer.feed(&queue);
        tokenizer.sink.sink.check()?;
        match result {
            TokenizerResult::Done => break,
            TokenizerResult::Script(handle) => {
                tokenizer
                    .sink
                    .sink
                    .metadata
                    .borrow_mut()
                    .inert_scripts
                    .insert(handle.id);
            }
            TokenizerResult::EncodingIndicator(_) => {}
        }
    }
    tokenizer.end();
    let sink = tokenizer.sink.sink;
    sink.flush_text();
    sink.check()?;
    sink.access.with_dom(|doc| {
        let container = doc.first_child(root)?.ok_or(PortError::Hierarchy)?;
        let children = doc.children(container)?.to_vec();
        doc.remove_child(root, container)?;
        for child in children {
            doc.append_child(root, child)?;
        }
        Ok(())
    })?;
    Ok(HtmlFragment {
        root,
        metadata: sink.metadata.into_inner(),
    })
}
