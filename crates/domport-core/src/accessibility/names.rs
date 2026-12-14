use super::*;
use std::collections::HashSet;

pub(super) fn attr<'a>(node: &'a NodeSnapshot, name: &str) -> &'a str {
    node.attributes.get(name).map_or("", String::as_str)
}

pub(super) fn tag(node: &NodeSnapshot) -> &str {
    match &node.kind {
        NodeKind::Element(name) => name.as_str(),
        _ => "",
    }
}

/// Bound a single announcement without slicing a UTF-8 code point.
pub(super) fn normalize(value: &str) -> String {
    let mut text = String::new();
    for word in value.split_whitespace() {
        if !text.is_empty() {
            text.push(' ');
        }
        let remaining = 4096usize.saturating_sub(text.len());
        if word.len() >= remaining {
            text.push_str(&word[..word.floor_char_boundary(remaining)]);
            break;
        }
        text.push_str(word);
    }
    text
}

#[derive(Default)]
pub(super) struct Names {
    pub hidden: HashSet<NodeId>,
    pub invisible: HashSet<NodeId>,
    pub boundaries: HashSet<NodeId>,
    by_id: HashMap<String, NodeId>,
    labels: HashMap<NodeId, Vec<NodeId>>,
}

impl Names {
    pub fn index(doc: &Document, ids: &[NodeId]) -> PortResult<Self> {
        let mut result = Self::default();
        for &id in ids {
            let element = doc.node_ref(id)?;
            let key = attr(element, "id");
            if !key.is_empty() {
                result.by_id.entry(key.into()).or_insert(id);
            }
        }
        for &id in ids {
            let node = doc.node_ref(id)?;
            if tag(node) != "label" {
                continue;
            }
            let target = if let Some(key) = node.attributes.get("for") {
                result.by_id.get(key).copied()
            } else {
                doc.subtree(id)?
                    .find(|child| matches!(tag(child), "input" | "textarea" | "button" | "select"))
                    .map(|child| child.id)
            };
            if let Some(target) = target {
                result.labels.entry(target).or_default().push(id);
            }
        }
        Ok(result)
    }

    pub fn content(&self, doc: &Document, root: NodeId, referenced: bool) -> PortResult<String> {
        // Only a hidden IDREF root brings its hidden descendants into the
        // alternative. Referencing a visible root preserves its exclusions.
        let include_hidden =
            referenced && (self.hidden.contains(&root) || self.invisible.contains(&root));
        let mut result = String::new();
        let mut space = false;
        // A closing marker contributes a gap after the entire box. Plain
        // inline descendants concatenate even when they split a single word.
        let mut stack = vec![(root, false)];
        'walk: while let Some((id, closing)) = stack.pop() {
            if closing {
                space = true;
                continue;
            }
            if !include_hidden && self.hidden.contains(&id) {
                continue;
            }
            let node = doc.node_ref(id)?;
            if matches!(
                tag(node),
                "script" | "style" | "template" | "input" | "textarea"
            ) {
                continue;
            }
            let boundary = id != root
                && (self.boundaries.contains(&id)
                    || self.hidden.contains(&id)
                    || tag(node) == "br");
            if boundary {
                space = true;
                stack.push((id, true));
            }
            // Visibility can be reset by descendants. Ignore the hidden
            // node's own label and text while continuing into its children.
            if !include_hidden && self.invisible.contains(&id) {
                stack.extend(node.children.iter().rev().map(|&child| (child, false)));
                continue;
            }
            let text = match &node.kind {
                NodeKind::Text(text) => text.as_str(),
                _ if id != root && !attr(node, "aria-label").is_empty() => attr(node, "aria-label"),
                _ if tag(node) == "img" => attr(node, "alt"),
                _ => {
                    stack.extend(node.children.iter().rev().map(|&child| (child, false)));
                    continue;
                }
            };
            // Replacements such as image alternatives form their own text
            // alternative. Collapse literal whitespace across text nodes.
            let replacement = !matches!(node.kind, NodeKind::Text(_)) && !text.is_empty();
            space |= replacement;
            for ch in text.chars() {
                if ch.is_whitespace() {
                    space = true;
                    continue;
                }
                let gap = space && !result.is_empty();
                if result.len() + usize::from(gap) + ch.len_utf8() > 4096 {
                    break 'walk;
                }
                if gap {
                    result.push(' ');
                }
                space = false;
                result.push(ch);
            }
            space |= replacement;
        }
        Ok(result)
    }

    fn references(&self, doc: &Document, node: &NodeSnapshot, key: &str) -> PortResult<String> {
        // Resolve IDREFs once. This also stops self-reference and cycles.
        let mut seen = HashSet::new();
        let mut parts = Vec::new();
        for id in attr(node, key).split_ascii_whitespace().take(128) {
            let Some(&target) = self.by_id.get(id) else {
                continue;
            };
            if !seen.insert(target) {
                continue;
            }
            let label = normalize(attr(doc.node_ref(target)?, "aria-label"));
            parts.push(if label.is_empty() {
                self.content(doc, target, true)?
            } else {
                label
            });
        }
        Ok(normalize(&parts.join(" ")))
    }

    pub fn name(&self, doc: &Document, node: &NodeSnapshot, role: Role) -> PortResult<String> {
        if let NodeKind::Text(value) = &node.kind {
            return Ok(normalize(value));
        }
        let labelled = self.references(doc, node, "aria-labelledby")?;
        if !labelled.is_empty() {
            return Ok(labelled);
        }
        let explicit = normalize(attr(node, "aria-label"));
        if !explicit.is_empty() {
            return Ok(explicit);
        }
        if let Some(labels) = self.labels.get(&node.id) {
            let text = labels
                .iter()
                .map(|&id| self.content(doc, id, false))
                .collect::<PortResult<Vec<_>>>()?;
            let label = normalize(&text.join(" "));
            if !label.is_empty() {
                return Ok(label);
            }
        }
        if tag(node) == "img" && node.attributes.contains_key("alt") {
            return Ok(normalize(attr(node, "alt")));
        }
        if tag(node) == "input" && role == Role::Button {
            let text = normalize(attr(node, "value"));
            if !text.is_empty() {
                return Ok(text);
            }
            match attr(node, "type") {
                "submit" => return Ok("Submit".to_owned()),
                "reset" => return Ok("Reset".to_owned()),
                _ => {}
            }
        }
        if !matches!(
            role,
            Role::Editor
                | Role::Group
                | Role::List
                | Role::Scroll
                | Role::Combobox
                | Role::Slider
                | Role::Progress
        ) {
            let content = self.content(doc, node.id, false)?;
            if !content.is_empty() {
                return Ok(content);
            }
        }
        for key in ["title", "placeholder"] {
            let value = normalize(attr(node, key));
            if !value.is_empty() {
                return Ok(value);
            }
        }
        Ok(String::new())
    }

    pub fn hint(&self, doc: &Document, node: &NodeSnapshot, name: &str) -> PortResult<String> {
        let description = self.references(doc, node, "aria-describedby")?;
        if !description.is_empty() {
            return Ok(description);
        }
        for key in ["aria-description", "title"] {
            let hint = normalize(attr(node, key));
            if !hint.is_empty() && hint != name {
                return Ok(hint);
            }
        }
        Ok(String::new())
    }
}
