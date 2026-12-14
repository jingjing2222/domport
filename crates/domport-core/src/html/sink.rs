use super::{DomAccess, HtmlDoctype, HtmlMetadata};
use crate::{contract::*, dom::Document};
use html5ever::{
    Attribute, ExpandedName, QualName, ns,
    tendril::StrTendril,
    tokenizer::{StartTag, Token, TokenSink, TokenSinkResult},
    tree_builder::{ElementFlags, NodeOrText, QuirksMode, TreeBuilder, TreeSink},
};
use std::{borrow::Cow, cell::RefCell};

/// Only the stable handle and the expanded element name are needed on the
/// parser's stack. All links, text, style and attributes live in the real DOM.
#[derive(Clone)]
pub(super) struct Handle {
    pub id: NodeId,
    pub name: QualName,
    mathml_integration_point: bool,
}

impl Handle {
    pub fn plain(id: NodeId) -> Self {
        Self {
            id,
            name: QualName::new(None, ns!(), "".into()),
            mathml_integration_point: false,
        }
    }

    pub fn context(
        doc: &Document,
        id: NodeId,
        namespace: Option<&str>,
        local_name: Option<&str>,
    ) -> PortResult<Self> {
        let NodeKind::Element(tag) = &doc.node_ref(id)?.kind else {
            return Err(PortError::Invalid);
        };
        let name = QualName::new(
            None,
            namespace.map_or_else(|| ns!(html), Into::into),
            local_name.unwrap_or(tag).into(),
        );
        // Fragment parsing uses the live context. The document may have
        // changed the encoding attribute since the original start tag.
        let mathml_integration_point = name.ns == ns!(mathml)
            && name.local == html5ever::local_name!("annotation-xml")
            && doc.attribute_ns(id, "", "encoding")?.is_some_and(|value| {
                value.eq_ignore_ascii_case("text/html")
                    || value.eq_ignore_ascii_case("application/xhtml+xml")
            });
        Ok(Self {
            id,
            name,
            mathml_integration_point,
        })
    }
}

pub(super) struct Sink<A> {
    pub access: A,
    pub document: DocumentId,
    pub root: NodeId,
    pub metadata: RefCell<HtmlMetadata>,
    error: RefCell<Option<PortError>>,
}

impl<A: DomAccess> Sink<A> {
    pub fn new(access: A, document: DocumentId, root: NodeId) -> Self {
        Self {
            access,
            document,
            root,
            metadata: RefCell::default(),
            error: RefCell::default(),
        }
    }

    pub fn check(&self) -> PortResult<()> {
        if let Some(error) = self.error.borrow().as_ref() {
            return Err(error.clone());
        }
        self.access.with_dom(|doc| {
            if doc.identity() != self.document {
                return Err(PortError::Stale);
            }
            doc.node_ref(self.root).map(|_| ())
        })
    }

    /// TreeSink is infallible at its API boundary. Latch the first failure
    /// and stop all further writes. The parser returns it before resuming JS.
    fn apply<T: Default>(&self, f: impl FnOnce(&mut Document) -> PortResult<T>) -> T {
        if self.error.borrow().is_some() {
            return T::default();
        }
        match self.access.with_dom(|doc| {
            if doc.identity() != self.document {
                return Err(PortError::Stale);
            }
            f(doc)
        }) {
            Ok(value) => value,
            Err(error) => {
                self.error.replace(Some(error));
                T::default()
            }
        }
    }
}

fn attribute_name(attr: &Attribute) -> String {
    match &attr.name.prefix {
        Some(prefix) => format!("{prefix}:{}", attr.name.local),
        None => attr.name.local.to_string(),
    }
}

fn add_attrs(doc: &mut Document, id: NodeId, attrs: Vec<Attribute>) -> PortResult<()> {
    for attr in attrs {
        let name = attribute_name(&attr);
        let ns = attr.name.ns.as_ref();
        if doc
            .attribute_ns(id, ns, attr.name.local.as_ref())?
            .is_none()
        {
            doc.set_attribute_ns(id, ns, &name, Some(&attr.value))?;
        }
    }
    Ok(())
}

fn insert(
    doc: &mut Document,
    parent: NodeId,
    before: Option<NodeId>,
    child: NodeOrText<Handle>,
) -> PortResult<()> {
    let id = match child {
        NodeOrText::AppendNode(handle) => handle.id,
        NodeOrText::AppendText(data) => {
            if data.is_empty() {
                return Ok(());
            }
            let previous = match before {
                Some(sibling) => doc.previous_sibling(sibling)?,
                None => doc.last_child(parent)?,
            };
            if let Some(text) = previous
                && matches!(doc.node_ref(text)?.kind, NodeKind::Text(_))
            {
                return doc.append_parser_text(text, &data);
            }
            doc.create_text(&data)?
        }
    };
    doc.insert_before(parent, id, before)
}

impl<A: DomAccess> TreeSink for Sink<A> {
    type Handle = Handle;
    type Output = Self;
    type ElemName<'a>
        = ExpandedName<'a>
    where
        Self: 'a;

    fn finish(self) -> Self {
        self
    }
    fn get_document(&self) -> Handle {
        Handle::plain(self.root)
    }
    fn same_node(&self, a: &Handle, b: &Handle) -> bool {
        a.id == b.id
    }
    fn elem_name<'a>(&'a self, handle: &'a Handle) -> ExpandedName<'a> {
        handle.name.expanded()
    }

    fn create_element(&self, name: QualName, attrs: Vec<Attribute>, flags: ElementFlags) -> Handle {
        let id = self.apply(|doc| {
            let id = doc.allocate_element(&name.local, &name.ns, true)?;
            doc.parser_attributes(
                id,
                flags.had_duplicate_attributes,
                matches!(&*name.local, "style" | "link"),
            );
            let added = add_attrs(doc, id, attrs);
            doc.end_parser_attributes();
            added?;
            let mut metadata = self.metadata.borrow_mut();
            if flags.template {
                metadata.templates.insert(id, doc.create_fragment()?);
            }
            if flags.had_duplicate_attributes {
                metadata.duplicates.insert(id);
            }
            if name.ns != ns!(html) {
                metadata.namespaces.insert(id, name.ns.to_string());
            }
            Ok(id)
        });
        Handle {
            id,
            name,
            mathml_integration_point: flags.mathml_annotation_xml_integration_point,
        }
    }

    fn create_comment(&self, text: StrTendril) -> Handle {
        Handle::plain(self.apply(|doc| doc.create_comment(&text)))
    }

    fn create_pi(&self, target: StrTendril, data: StrTendril) -> Handle {
        self.create_comment(format!("?{target} {data}?").into())
    }

    fn append(&self, parent: &Handle, child: NodeOrText<Handle>) {
        self.apply(|doc| insert(doc, parent.id, None, child));
    }

    fn append_based_on_parent_node(
        &self,
        element: &Handle,
        previous: &Handle,
        child: NodeOrText<Handle>,
    ) {
        self.apply(|doc| match doc.parent(element.id)? {
            Some(parent) => insert(doc, parent, Some(element.id), child),
            None => insert(doc, previous.id, None, child),
        });
    }

    fn append_before_sibling(&self, sibling: &Handle, child: NodeOrText<Handle>) {
        self.apply(|doc| {
            let parent = doc.parent(sibling.id)?.ok_or(PortError::NotFound)?;
            insert(doc, parent, Some(sibling.id), child)
        });
    }

    fn append_doctype_to_document(&self, name: StrTendril, public: StrTendril, system: StrTendril) {
        self.metadata.borrow_mut().doctype = Some(HtmlDoctype {
            name: name.to_string(),
            public_id: public.to_string(),
            system_id: system.to_string(),
        });
    }

    fn get_template_contents(&self, element: &Handle) -> Handle {
        let fragment = self.metadata.borrow().templates.get(&element.id).copied();
        Handle::plain(fragment.unwrap_or_else(|| self.apply(|_| Err(PortError::Hierarchy))))
    }

    fn parse_error(&self, _: Cow<'static, str>) {
        self.metadata.borrow_mut().parse_errors += 1;
    }

    fn set_quirks_mode(&self, mode: QuirksMode) {
        self.metadata.borrow_mut().quirks = Some(mode);
        self.apply(|doc| {
            if doc.document_node() == self.root {
                use selectors::context::QuirksMode as CssMode;
                doc.parser_quirks(match mode {
                    QuirksMode::Quirks => CssMode::Quirks,
                    QuirksMode::LimitedQuirks => CssMode::LimitedQuirks,
                    QuirksMode::NoQuirks => CssMode::NoQuirks,
                });
            }
            Ok(())
        });
    }
    fn add_attrs_if_missing(&self, target: &Handle, attrs: Vec<Attribute>) {
        self.apply(|doc| add_attrs(doc, target.id, attrs));
    }

    fn remove_from_parent(&self, target: &Handle) {
        self.apply(|doc| {
            if let Some(parent) = doc.parent(target.id)? {
                doc.remove_child(parent, target.id)?;
            }
            Ok(())
        });
    }

    fn reparent_children(&self, node: &Handle, new_parent: &Handle) {
        self.apply(|doc| {
            for child in doc.children(node.id)?.to_vec() {
                doc.append_child(new_parent.id, child)?;
            }
            Ok(())
        });
    }

    fn is_mathml_annotation_xml_integration_point(&self, node: &Handle) -> bool {
        node.mathml_integration_point
    }

    fn mark_script_already_started(&self, node: &Handle) {
        self.metadata.borrow_mut().inert_scripts.insert(node.id);
    }

    fn associate_with_form(&self, target: &Handle, form: &Handle, _: (&Handle, Option<&Handle>)) {
        self.metadata
            .borrow_mut()
            .form_owners
            .insert(target.id, form.id);
    }
}

/// Token observation is optional. No token copies are made on the normal path.
pub(super) struct Observed<A> {
    pub builder: TreeBuilder<Handle, Sink<A>>,
    pub tokens: Option<RefCell<Box<dyn TokenPort>>>,
}

impl<A: DomAccess> TokenSink for Observed<A> {
    type Handle = Handle;

    fn process_token(&self, token: Token, line: u64) -> TokenSinkResult<Handle> {
        let sink = &self.builder.sink;
        if sink.error.borrow().is_some() {
            return TokenSinkResult::Continue;
        }
        if let Some(receiver) = &self.tokens {
            let observable = match &token {
                Token::TagToken(tag) if tag.kind == StartTag => Some(HtmlToken::Start(
                    tag.name.to_string(),
                    tag.attrs
                        .iter()
                        .map(|a| (attribute_name(a), a.value.to_string()))
                        .collect(),
                )),
                Token::TagToken(tag) => Some(HtmlToken::End(tag.name.to_string())),
                Token::CharacterTokens(data) => Some(HtmlToken::Text(data.to_string())),
                Token::NullCharacterToken => Some(HtmlToken::Text("\0".into())),
                Token::CommentToken(text) => Some(HtmlToken::Comment(text.to_string())),
                Token::DoctypeToken(d) => {
                    Some(HtmlToken::Doctype(d.name.as_deref().unwrap_or("").into()))
                }
                Token::EOFToken => Some(HtmlToken::Eof),
                Token::ParseError(_) => None,
            };
            if let Some(t) = observable
                && let Err(e) = receiver.borrow_mut().emit(sink.document, t)
            {
                sink.error.replace(Some(e));
                return TokenSinkResult::Continue;
            }
        }
        self.builder.process_token(token, line)
    }

    fn end(&self) {
        self.builder.end()
    }
    fn adjusted_current_node_present_but_not_in_html_namespace(&self) -> bool {
        self.builder
            .adjusted_current_node_present_but_not_in_html_namespace()
    }
}
