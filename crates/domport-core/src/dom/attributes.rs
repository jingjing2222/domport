//! DOM attributes are an ordered list. A qualified name need not be unique.
//! Ordinary attributes use the existing NodeSnapshot map for style and layout.
//! Qualified values are stored separately by (namespace URI, local name).
use super::*;

pub(super) enum Entry {
    Plain(String),
    Qualified {
        namespace: String,
        local: String,
        qualified: String,
        value: String,
    },
}
impl Entry {
    fn qualified(&self) -> &str {
        match self {
            Self::Plain(name) => name,
            Self::Qualified { qualified, .. } => qualified,
        }
    }
    fn key(&self) -> (&str, &str) {
        match self {
            Self::Plain(name) => ("", name),
            Self::Qualified {
                namespace, local, ..
            } => (namespace, local),
        }
    }
    fn value<'a>(&'a self, node: &'a NodeSnapshot) -> &'a str {
        match self {
            Self::Plain(name) => &node.attributes[name],
            Self::Qualified { value, .. } => value,
        }
    }
}

impl Document {
    fn entries(&self, id: NodeId) -> &[Entry] {
        self.tree
            .attribute_order
            .get(&id)
            .map_or(&[], Vec::as_slice)
    }
    pub(super) fn plain_order(&mut self, id: NodeId, name: &str, insert: bool) {
        let list = self.tree.attribute_order.entry(id).or_default();
        if insert {
            list.push(Entry::Plain(name.into()));
        } else {
            list.retain(|entry| entry.key() != ("", name));
        }
    }
    pub fn attribute_names(&self, id: NodeId) -> PortResult<Vec<String>> {
        self.require_element(id)?;
        Ok(self
            .entries(id)
            .iter()
            .map(|a| a.qualified().to_owned())
            .collect())
    }
    /// Native snapshot used for cloning and serialization. Each entry records
    /// the URI (empty for null), local name, qualified name and value.
    pub fn attribute_list(&self, id: NodeId) -> PortResult<Vec<[String; 4]>> {
        self.require_element(id)?;
        let node = &self.tree.nodes[&id];
        Ok(self
            .entries(id)
            .iter()
            .map(|a| {
                let (ns, local) = a.key();
                [
                    ns.into(),
                    local.into(),
                    a.qualified().into(),
                    a.value(node).into(),
                ]
            })
            .collect())
    }

    fn canonical_attribute_name(&self, id: NodeId, name: &str) -> String {
        if self.tree.computed.is_html_element(id) {
            name.to_ascii_lowercase()
        } else {
            name.into()
        }
    }
    pub fn attribute(&self, id: NodeId, name: &str) -> PortResult<Option<&str>> {
        self.require_element(id)?;
        let name = self.canonical_attribute_name(id, name);
        Ok(self
            .entries(id)
            .iter()
            .find(|entry| entry.qualified() == name)
            .map(|entry| entry.value(&self.tree.nodes[&id])))
    }
    pub fn attribute_ns(&self, id: NodeId, ns: &str, local: &str) -> PortResult<Option<&str>> {
        self.require_element(id)?;
        if ns.is_empty() {
            return Ok(self.tree.nodes[&id]
                .attributes
                .get(local)
                .map(String::as_str));
        }
        Ok(self
            .entries(id)
            .iter()
            .find(|entry| entry.key() == (ns, local))
            .map(|entry| entry.value(&self.tree.nodes[&id])))
    }
    pub(crate) fn namespaced_match(
        &self,
        id: NodeId,
        ns: Option<&str>,
        name: &str,
        matches: impl Fn(&str) -> bool,
    ) -> bool {
        self.entries(id).iter().any(|entry| {
            matches!(entry, Entry::Qualified {namespace,local,value,..}
                if ns.is_none_or(|uri| uri==namespace) && local==name && matches(value))
        })
    }

    pub(super) fn write_attribute(
        &mut self,
        id: NodeId,
        name: &str,
        value: Option<&str>,
    ) -> PortResult<()> {
        self.require_element(id)?;
        if name.is_empty()
            || name
                .chars()
                .any(|c| c.is_ascii_whitespace() || matches!(c, '\0' | '/' | '>' | '='))
        {
            return Err(PortError::Syntax);
        }
        let name = self.canonical_attribute_name(id, name);
        // A plain-name operation selects the first existing qualified name,
        // whereas setAttributeNS always addresses a namespace and local name.
        if let Some(entry) = self.entries(id).iter().find(|a| a.qualified() == name)
            && let Entry::Qualified {
                namespace, local, ..
            } = entry
        {
            let (ns, local) = (namespace.clone(), local.clone());
            return self.write_qualified(id, &ns, &local, &name, value);
        }
        self.plain_attribute(id, name, value)
    }

    pub fn set_attribute_ns(
        &mut self,
        id: NodeId,
        ns: &str,
        qualified: &str,
        value: Option<&str>,
    ) -> PortResult<()> {
        self.require_element(id)?;
        if ns.is_empty() {
            return self.plain_attribute(id, qualified.into(), value);
        }
        let local = if value.is_none() {
            qualified
        } else {
            qualified.rsplit(':').next().unwrap_or(qualified)
        };
        self.write_qualified(id, ns, local, qualified, value)
    }

    fn plain_attribute(&mut self, id: NodeId, name: String, value: Option<&str>) -> PortResult<()> {
        self.attribute_room(id, &name, value)?;
        if name.starts_with("on") {
            self.mark_handler_origin(id, &name);
        }
        if name == "style" {
            if let Some(css) = value {
                // Preserve both the text visible through getAttribute and
                // the last allowed declaration when CSP rejects a write.
                if self.allow_style(id, super::InlineKind::Attribute, css) {
                    self.tree.styles.insert(id, Declarations::parse(css));
                }
            } else {
                self.tree.styles.remove(&id);
            }
        }
        self.store_attribute(id, name, value.map(str::to_owned));
        Ok(())
    }

    fn write_qualified(
        &mut self,
        id: NodeId,
        ns: &str,
        local: &str,
        qualified: &str,
        value: Option<&str>,
    ) -> PortResult<()> {
        let entries = self.entries(id);
        let index = entries.iter().position(|entry| entry.key() == (ns, local));
        let old = index.map(|i| entries[i].value(&self.tree.nodes[&id]).len());
        let key = ns.len() + local.len();
        let name = index.map_or(qualified, |i| entries[i].qualified());
        self.account_attribute(old, value, key + name.len(), key)?;
        let entries = self.tree.attribute_order.entry(id).or_default();
        let old_value = match (index, value) {
            (Some(i), Some(value)) => {
                let Entry::Qualified { value: slot, .. } = &mut entries[i] else {
                    unreachable!()
                };
                Some(std::mem::replace(slot, value.into()))
            }
            (Some(i), None) => {
                let Entry::Qualified { value, .. } = entries.remove(i) else {
                    unreachable!()
                };
                Some(value)
            }
            (None, Some(value)) => {
                entries.push(Entry::Qualified {
                    namespace: ns.into(),
                    local: local.into(),
                    qualified: qualified.into(),
                    value: value.into(),
                });
                None
            }
            (None, None) => return Ok(()),
        };
        self.record(
            id,
            MutationKind::Attributes {
                namespace: Some(ns.into()),
                name: local.into(),
                old_value,
                value: value.map(str::to_owned),
            },
        );
        Ok(())
    }
}
