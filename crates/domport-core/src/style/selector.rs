//! Selector matches run on the live tree. A failed match also records the
//! attributes and tree edges it read, so a later edit can turn it into a hit.
use crate::{contract::*, dom::Document};
use cssparser::{ParseError, Parser, ToCss};
use precomputed_hash::PrecomputedHash;
use selectors::{
    Element, OpaqueElement, SelectorImpl, SelectorList,
    attr::{AttrSelectorOperation, CaseSensitivity, NamespaceConstraint},
    bloom::BloomFilter,
    context::{
        MatchingContext, MatchingForInvalidation, MatchingMode, NeedsSelectorFlags, QuirksMode,
        SelectorCaches,
    },
    matching::{ElementSelectorFlags, matches_selector},
    parser::{NonTSPseudoClass, ParseRelative, PseudoElement, SelectorParseErrorKind},
};
use std::{
    borrow::Borrow,
    cell::RefCell,
    collections::{HashMap, HashSet},
    fmt,
    rc::Rc,
};

const HTML: &str = "http://www.w3.org/1999/xhtml";

#[derive(Clone, Debug, Eq, PartialEq)]
struct Atom(Rc<str>, u32);
impl From<&str> for Atom {
    fn from(s: &str) -> Self {
        let hash = s.bytes().fold(2166136261_u32, |n, b| {
            (n ^ u32::from(b)).wrapping_mul(16777619)
        });
        Self(s.into(), hash)
    }
}
impl Default for Atom {
    fn default() -> Self {
        Self::from("")
    }
}
impl Borrow<str> for Atom {
    fn borrow(&self) -> &str {
        &self.0
    }
}
impl AsRef<str> for Atom {
    fn as_ref(&self) -> &str {
        &self.0
    }
}
impl PrecomputedHash for Atom {
    fn precomputed_hash(&self) -> u32 {
        self.1
    }
}
impl ToCss for Atom {
    fn to_css<W: fmt::Write>(&self, out: &mut W) -> fmt::Result {
        cssparser::serialize_identifier(&self.0, out)
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct Pseudo(String, Vec<String>);
impl ToCss for Pseudo {
    fn to_css<W: fmt::Write>(&self, out: &mut W) -> fmt::Result {
        write!(out, ":{}", self.0)?;
        if !self.1.is_empty() {
            write!(out, "({})", self.1.join(", "))?
        }
        Ok(())
    }
}
impl NonTSPseudoClass for Pseudo {
    fn is_active_or_hover(&self) -> bool {
        matches!(self.0.as_str(), "active" | "hover")
    }
    fn is_user_action_state(&self) -> bool {
        self.is_active_or_hover()
            || matches!(self.0.as_str(), "focus" | "focus-within" | "focus-visible")
    }
}
#[derive(Clone, Debug, Eq, PartialEq)]
struct Generated(String);
impl ToCss for Generated {
    fn to_css<W: fmt::Write>(&self, out: &mut W) -> fmt::Result {
        write!(out, "::{}", self.0)
    }
}
impl PseudoElement for Generated {
    fn is_before_or_after(&self) -> bool {
        matches!(self.0.as_str(), "before" | "after")
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct Html;
impl SelectorImpl for Html {
    type ExtraMatchingData<'a> = ();
    type AttrValue = Atom;
    type Identifier = Atom;
    type LocalName = Atom;
    type NamespaceUrl = Atom;
    type NamespacePrefix = Atom;
    type BorrowedLocalName = str;
    type BorrowedNamespaceUrl = str;
    type NonTSPseudoClass = Pseudo;
    type PseudoElement = Generated;
}
type Error = ParseError<SelectorParseErrorKind>;
fn unsupported() -> Error {
    ParseError::custom(SelectorParseErrorKind::UnsupportedPseudoClassOrElement)
}
impl<'i> selectors::Parser<'i> for Html {
    type Impl = Html;
    type Error = SelectorParseErrorKind;
    fn parse_nth_child_of(&self) -> bool {
        true
    }
    fn parse_is_and_where(&self) -> bool {
        true
    }
    fn parse_has(&self) -> bool {
        true
    }
    fn is_is_alias(&self, name: &str) -> bool {
        name.eq_ignore_ascii_case("-webkit-any")
    }
    fn parse_non_ts_pseudo_class(&self, name: &str) -> Result<Pseudo, Error> {
        let name = name.to_ascii_lowercase();
        match name.as_str() {
            "any-link" | "link" | "visited" | "enabled" | "disabled" | "checked" | "required"
            | "optional" | "indeterminate" | "read-only" | "read-write" | "placeholder-shown"
            | "default" | "focus" | "focus-within" | "focus-visible" | "active" | "hover"
            | "target" | "target-within" | "valid" | "invalid" | "user-valid" | "user-invalid"
            | "open" | "fullscreen" | "defined" | "in-range" | "out-of-range" | "autofill" => {
                Ok(Pseudo(name, vec![]))
            }
            _ => Err(unsupported()),
        }
    }
    fn parse_non_ts_functional_pseudo_class(
        &self,
        name: &str,
        p: &mut Parser<'i>,
        _: bool,
    ) -> Result<Pseudo, Error> {
        let name = name.to_ascii_lowercase();
        let arguments = match name.as_str() {
            "lang" => p.parse_comma_separated(|arg| {
                Ok(arg.expect_ident_or_string()?.to_ascii_lowercase())
            })?,
            "dir" => {
                let dir = p.expect_ident()?.to_ascii_lowercase();
                if !matches!(dir.as_str(), "ltr" | "rtl") {
                    return Err(unsupported());
                }
                vec![dir]
            }
            _ => return Err(unsupported()),
        };
        Ok(Pseudo(name, arguments))
    }
    fn parse_pseudo_element(&self, name: &str) -> Result<Generated, Error> {
        let name = name.to_ascii_lowercase();
        match name.as_str() {
            "before"
            | "after"
            | "marker"
            | "placeholder"
            | "first-line"
            | "first-letter"
            | "selection"
            | "file-selector-button"
            | "backdrop" => Ok(Generated(name)),
            _ => Err(unsupported()),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Selector {
    text: String,
    parsed: SelectorList<Html>,
}
impl Selector {
    pub fn parse(text: &str) -> PortResult<Self> {
        let text = text.trim();
        if text.len() > 65536 || !super::bounded_tokens(text) {
            return Err(PortError::Syntax);
        }
        let mut parser = Parser::new(text);
        let parsed = SelectorList::parse(&Html, &mut parser, ParseRelative::No)
            .map_err(|_| PortError::Syntax)?;
        parser.expect_exhausted().map_err(|_| PortError::Syntax)?;
        Ok(Self {
            text: text.into(),
            parsed,
        })
    }
    pub fn text(&self) -> &str {
        &self.text
    }
    pub(super) fn specificity(
        &self,
        trace: &Trace<'_>,
        id: NodeId,
        scope: Option<NodeId>,
        pseudo: Option<&str>,
    ) -> Option<u32> {
        let element = trace.element(id)?;
        // Sharing selector caches across subjects would lose dependency reads.
        let mut caches = SelectorCaches::default();
        let mode = if pseudo.is_some() {
            MatchingMode::ForStatelessPseudoElement
        } else {
            MatchingMode::Normal
        };
        let mut ctx = MatchingContext::new(
            mode,
            None,
            &mut caches,
            trace.options.quirks,
            NeedsSelectorFlags::No,
            MatchingForInvalidation::No,
        );
        ctx.scope_element = scope
            .and_then(|scope| trace.element(scope))
            .map(|elem| elem.opaque());
        self.parsed
            .slice()
            .iter()
            .filter(|s| {
                s.pseudo_element().map(|pe| pe.0.as_str()) == pseudo
                    && matches_selector(s, 0, None, element, &mut ctx)
            })
            .map(|s| s.specificity())
            .max()
    }
}
#[derive(Clone, Debug, Eq, PartialEq, Hash)]
pub(super) enum Read {
    Attribute(NodeId, String),
    Parent(NodeId),
    Children(NodeId),
    Text(NodeId),
    State(NodeId),
}
#[derive(Clone, Debug)]
pub(super) struct Options {
    pub quirks: QuirksMode,
    pub namespaces: HashMap<NodeId, String>,
    pub states: HashMap<NodeId, HashMap<String, bool>>,
}
impl Default for Options {
    fn default() -> Self {
        Self {
            quirks: QuirksMode::NoQuirks,
            namespaces: HashMap::new(),
            states: HashMap::new(),
        }
    }
}

pub(super) struct Trace<'a> {
    doc: &'a Document,
    options: &'a Options,
    reads: Option<RefCell<HashSet<Read>>>,
}
impl<'a> Trace<'a> {
    pub fn new(doc: &'a Document, options: &'a Options, track: bool) -> Self {
        Self {
            doc,
            options,
            reads: track.then(RefCell::default),
        }
    }
    pub fn finish(self) -> HashSet<Read> {
        self.reads.map(RefCell::into_inner).unwrap_or_default()
    }
    fn record(&self, r: Read) {
        if let Some(reads) = &self.reads {
            reads.borrow_mut().insert(r);
        }
    }
    fn element(&self, id: NodeId) -> Option<DomElement<'_>> {
        let node = self.doc.node_ref(id).ok()?;
        let NodeKind::Element(tag) = &node.kind else {
            return None;
        };
        Some(DomElement {
            trace: self,
            node,
            tag,
        })
    }
}

#[derive(Clone, Copy)]
struct DomElement<'a> {
    trace: &'a Trace<'a>,
    node: &'a NodeSnapshot,
    tag: &'a str,
}
impl fmt::Debug for DomElement<'_> {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "{}[{}]", self.tag, self.node.id)
    }
}
impl<'a> DomElement<'a> {
    fn attr(&self, name: &str) -> Option<&'a str> {
        if self.trace.reads.is_some() {
            self.trace
                .record(Read::Attribute(self.node.id, name.into()));
        }
        self.node.attributes.get(name).map(String::as_str)
    }
    fn parent(&self) -> Option<NodeId> {
        self.trace.record(Read::Parent(self.node.id));
        self.node.parent
    }
    fn children(&self) -> &[NodeId] {
        self.trace.record(Read::Children(self.node.id));
        &self.node.children
    }
    fn adjacent(&self, previous: bool) -> Option<Self> {
        let parent = self.parent()?;
        self.trace.record(Read::Children(parent));
        let siblings = self.trace.doc.children(parent).ok()?;
        let at = siblings.iter().position(|id| *id == self.node.id)?;
        if previous {
            siblings[..at]
                .iter()
                .rev()
                .find_map(|id| self.trace.element(*id))
        } else {
            siblings[at + 1..]
                .iter()
                .find_map(|id| self.trace.element(*id))
        }
    }
    fn namespace(&self) -> &str {
        self.trace
            .options
            .namespaces
            .get(&self.node.id)
            .map_or(HTML, String::as_str)
    }
    fn inherited(&self, attr: &str) -> Option<&'a str> {
        std::iter::successors(Some(*self), |elem| elem.parent_element())
            .find_map(|elem| elem.attr(attr))
    }
    fn state(&self, name: &str) -> Option<bool> {
        self.trace.record(Read::State(self.node.id));
        self.trace
            .options
            .states
            .get(&self.node.id)?
            .get(name)
            .copied()
    }
    fn disabled(&self) -> bool {
        if self.attr("disabled").is_some() {
            return true;
        }
        if self.tag == "option"
            && self
                .parent_element()
                .is_some_and(|p| p.tag == "optgroup" && p.attr("disabled").is_some())
        {
            return true;
        }
        let mut child = *self;
        while let Some(p) = child.parent_element() {
            if p.tag == "fieldset"
                && p.attr("disabled").is_some()
                && (child.tag != "legend"
                    || p.children()
                        .iter()
                        .filter_map(|id| self.trace.element(*id))
                        .find(|e| e.tag == "legend")
                        .is_none_or(|e| e.node.id != child.node.id))
            {
                return true;
            }
            child = p;
        }
        false
    }
}
impl Element for DomElement<'_> {
    type Impl = Html;
    fn opaque(&self) -> OpaqueElement {
        OpaqueElement::new(self.node)
    }
    fn parent_element(&self) -> Option<Self> {
        self.trace.element(self.parent()?)
    }
    fn parent_node_is_shadow_root(&self) -> bool {
        false
    }
    fn containing_shadow_host(&self) -> Option<Self> {
        None
    }
    fn is_pseudo_element(&self) -> bool {
        false
    }
    fn prev_sibling_element(&self) -> Option<Self> {
        self.adjacent(true)
    }
    fn next_sibling_element(&self) -> Option<Self> {
        self.adjacent(false)
    }
    fn first_element_child(&self) -> Option<Self> {
        self.children()
            .iter()
            .find_map(|id| self.trace.element(*id))
    }
    fn is_html_element_in_html_document(&self) -> bool {
        self.namespace() == HTML
    }
    fn has_local_name(&self, name: &str) -> bool {
        self.tag == name
    }
    fn has_namespace(&self, ns: &str) -> bool {
        self.namespace() == ns
    }
    fn is_same_type(&self, other: &Self) -> bool {
        self.tag == other.tag && self.namespace() == other.namespace()
    }
    fn attr_matches(
        &self,
        ns: &NamespaceConstraint<&Atom>,
        name: &Atom,
        operation: &AttrSelectorOperation<&Atom>,
    ) -> bool {
        let uri = match ns {
            NamespaceConstraint::Any => None,
            NamespaceConstraint::Specific(ns) => Some(ns.0.as_ref()),
        };
        let plain = self.attr(name.as_ref());
        (uri.is_none_or(str::is_empty) && plain.is_some_and(|v| operation.eval_str(v)))
            || (uri != Some("")
                && self
                    .trace
                    .doc
                    .namespaced_match(self.node.id, uri, name.as_ref(), |v| operation.eval_str(v)))
    }
    fn match_non_ts_pseudo_class(&self, p: &Pseudo, _: &mut MatchingContext<Html>) -> bool {
        let name = p.0.as_str();
        match name {
            "link" | "any-link" => self.is_link(),
            "visited" => false,
            "lang" => {
                let lang = self.inherited("lang").unwrap_or("").to_ascii_lowercase();
                p.1.iter().any(|s| {
                    lang == *s
                        || s == "*" && !lang.is_empty()
                        || lang
                            .strip_prefix(s)
                            .is_some_and(|tail| tail.starts_with('-'))
                })
            }
            "dir" => self
                .inherited("dir")
                .unwrap_or("ltr")
                .eq_ignore_ascii_case(&p.1[0]),
            "enabled" | "disabled" => {
                matches!(
                    self.tag,
                    "input" | "button" | "textarea" | "select" | "fieldset" | "option" | "optgroup"
                ) && self.disabled() == (name == "disabled")
            }
            "required" | "optional" => {
                matches!(self.tag, "input" | "select" | "textarea")
                    && self.attr("required").is_some() == (name == "required")
            }
            "checked" | "default" => {
                let attr = match self.tag {
                    "input"
                        if self.attr("type").is_some_and(|t| {
                            t.eq_ignore_ascii_case("checkbox") || t.eq_ignore_ascii_case("radio")
                        }) =>
                    {
                        "checked"
                    }
                    "option" => "selected",
                    _ => return false,
                };
                if name == "checked"
                    && let Some(value) = self.state(name)
                {
                    return value;
                }
                self.attr(attr).is_some()
            }
            "indeterminate" if self.tag == "input" => {
                self.attr("type")
                    .is_some_and(|kind| kind.eq_ignore_ascii_case("checkbox"))
                    && self.state("indeterminate") == Some(true)
            }
            "indeterminate" if self.tag == "progress" => self.attr("value").is_none(),
            "read-only" | "read-write" => {
                let editable = if matches!(self.tag, "input" | "textarea") {
                    self.attr("readonly").is_none() && !self.disabled()
                } else {
                    self.inherited("contenteditable")
                        .is_some_and(|v| !v.eq_ignore_ascii_case("false"))
                };
                editable == (name == "read-write")
            }
            "placeholder-shown" => self.state(name).unwrap_or_else(|| {
                matches!(self.tag, "input" | "textarea")
                    && self.attr("placeholder").is_some()
                    && self.attr("value").is_none_or(str::is_empty)
            }),
            "open" => self.attr("open").is_some(),
            "defined" => !self.tag.contains('-') || self.state(name) == Some(true),
            _ => self.state(name) == Some(true),
        }
    }
    fn match_pseudo_element(&self, _: &Generated, _: &mut MatchingContext<Html>) -> bool {
        false
    }
    fn apply_selector_flags(&self, _: ElementSelectorFlags) {}
    fn is_link(&self) -> bool {
        matches!(self.tag, "a" | "area" | "link") && self.attr("href").is_some()
    }
    fn is_html_slot_element(&self) -> bool {
        self.tag == "slot"
    }
    fn has_id(&self, id: &Atom, case: CaseSensitivity) -> bool {
        self.attr("id")
            .is_some_and(|val| case.eq(val.as_bytes(), id.0.as_bytes()))
    }
    fn has_class(&self, name: &Atom, case: CaseSensitivity) -> bool {
        self.attr("class").is_some_and(|s| {
            s.split_ascii_whitespace()
                .any(|v| case.eq(v.as_bytes(), name.0.as_bytes()))
        })
    }
    fn has_custom_state(&self, _: &Atom) -> bool {
        false
    }
    fn imported_part(&self, _: &Atom) -> Option<Atom> {
        None
    }
    fn is_part(&self, _: &Atom) -> bool {
        false
    }
    fn is_empty(&self) -> bool {
        self.children()
            .iter()
            .all(|id| match self.trace.doc.node_ref(*id).map(|n| &n.kind) {
                Ok(NodeKind::Element(_)) => false,
                Ok(NodeKind::Text(value)) => {
                    self.trace.record(Read::Text(*id));
                    value.is_empty()
                }
                _ => true,
            })
    }
    fn is_root(&self) -> bool {
        self.parent() == Some(self.trace.doc.document_node())
    }
    fn add_element_unique_hashes(&self, _: &mut BloomFilter) -> bool {
        false
    }
}
