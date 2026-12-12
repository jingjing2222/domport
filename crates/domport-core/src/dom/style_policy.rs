//! Decide before an inline owner reaches the cascade, including synchronous
//! computed-style and geometry reads from parser-blocking scripts. The policy
//! may queue reports but must never reenter the document.
use super::*;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum InlineKind {
    Attribute,
    Element,
}
pub struct InlineStyle<'a> {
    pub document: DocumentId,
    pub node: NodeId,
    pub kind: InlineKind,
    pub source: &'a str,
    pub nonce: &'a str,
    pub duplicate_attributes: bool,
    pub parser_inserted: bool,
}
type Check = dyn Fn(InlineStyle<'_>) -> bool;
type ReferenceCheck = dyn Fn(&str, &str) -> bool;
#[derive(Default)]
pub(super) struct StylePolicy {
    check: Option<Rc<Check>>,
    reference: Option<Rc<ReferenceCheck>>,
    parsed_owners: HashMap<NodeId, bool>,
    parser_attribute: Option<(NodeId, bool, bool)>,
    authored_handlers: HashMap<NodeId, std::collections::HashSet<String>>,
}
impl Document {
    /// Synchronous CSP check shared by the parser, stylesheet owners and
    /// resource discovery. The callback must never reenter the document.
    pub fn set_reference_policy(
        &mut self,
        check: impl Fn(&str, &str) -> bool + 'static,
    ) -> PortResult<()> {
        self.check()?;
        if self.tree.style_policy.reference.is_some() || self.tree.nodes.len() != 1 {
            return Err(PortError::Busy);
        }
        self.tree.style_policy.reference = Some(Rc::new(check));
        Ok(())
    }
    pub fn allow_reference(&self, destination: &str, url: &str) -> bool {
        self.tree
            .style_policy
            .reference
            .as_ref()
            .is_none_or(|check| check(destination, url))
    }
    pub fn duplicate_sheet_attributes(&self, node: NodeId) -> bool {
        self.tree
            .style_policy
            .parsed_owners
            .get(&node)
            .copied()
            .unwrap_or(false)
    }
    /// Set once, before the parser or a script creates the first node.
    pub fn set_style_policy(
        &mut self,
        check: impl Fn(InlineStyle<'_>) -> bool + 'static,
    ) -> PortResult<()> {
        self.check()?;
        if self.tree.style_policy.check.is_some() || self.tree.nodes.len() != 1 {
            return Err(PortError::Busy);
        }
        self.tree.style_policy.check = Some(Rc::new(check));
        Ok(())
    }
    pub(crate) fn parser_attributes(
        &mut self,
        id: NodeId,
        duplicate: bool,
        sheet: bool,
        authored: bool,
    ) {
        let policy = &mut self.tree.style_policy;
        if policy.check.is_some() {
            policy.parser_attribute = Some((id, duplicate, authored));
            if sheet {
                policy.parsed_owners.insert(id, duplicate);
            }
        }
    }
    pub(crate) fn end_parser_attributes(&mut self) {
        self.tree.style_policy.parser_attribute = None;
    }
    pub(super) fn mark_handler_origin(&mut self, id: NodeId, name: &str) {
        let policy = &mut self.tree.style_policy;
        if policy
            .parser_attribute
            .is_some_and(|(node, _, authored)| node == id && authored)
        {
            policy
                .authored_handlers
                .entry(id)
                .or_default()
                .insert(name.to_owned());
        } else if let Some(names) = policy.authored_handlers.get_mut(&id) {
            names.remove(name);
        }
    }
    /// Installed applications may only compile handler attributes proven to
    /// originate in the original response. A DOM write revokes provenance.
    pub fn response_handler(&self, id: NodeId, name: &str, source: &str) -> bool {
        self.tree
            .style_policy
            .authored_handlers
            .get(&id)
            .is_some_and(|names| names.contains(name))
            && self.attribute(id, name).ok().flatten() == Some(source)
    }
    pub(crate) fn allow_style(&self, node: NodeId, kind: InlineKind, source: &str) -> bool {
        let policy = &self.tree.style_policy;
        let Some(check) = policy.check.as_ref() else {
            return true;
        };
        let (nonce, duplicate) = match kind {
            InlineKind::Attribute => (
                "",
                policy.parser_attribute.filter(|v| v.0 == node).map(|v| v.1),
            ),
            InlineKind::Element => (
                self.tree.nodes[&node]
                    .attributes
                    .get("nonce")
                    .map_or("", String::as_str),
                policy.parsed_owners.get(&node).copied(),
            ),
        };
        check(InlineStyle {
            document: self.id,
            node,
            kind,
            source,
            nonce,
            duplicate_attributes: duplicate.unwrap_or(false),
            parser_inserted: duplicate.is_some(),
        })
    }
    /// CSSOM mutation, like setProperty, never reparses the authored style
    /// attribute. A rejected attribute must not leak into this declaration.
    pub fn set_css_text(&mut self, node: NodeId, value: &str) -> PortResult<()> {
        self.require_element(node)?;
        let declarations = Declarations::parse(value);
        let serialized = declarations.serialize();
        self.attribute_room(node, "style", Some(&serialized))?;
        self.tree.styles.insert(node, declarations);
        self.store_attribute(node, "style".into(), Some(serialized));
        Ok(())
    }
}
