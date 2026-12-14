//! Form properties and :checked read the same state. Setting a property never
//! writes the corresponding content attribute or emits an attribute mutation.
use super::*;

impl Document {
    fn tag_is(&self, id: NodeId, tag: &str) -> bool {
        matches!(&self.tree.nodes[&id].kind, NodeKind::Element(name) if name == tag)
            && self.tree.computed.is_html_element(id)
    }
    fn owner_select(&self, id: NodeId) -> Option<NodeId> {
        let parent = self.tree.nodes[&id].parent?;
        if self.tag_is(parent, "select") {
            Some(parent)
        } else if self.tag_is(parent, "optgroup") {
            self.tree.nodes[&parent]
                .parent
                .filter(|&p| self.tag_is(p, "select"))
        } else {
            None
        }
    }
    fn options(&self, id: NodeId) -> Vec<NodeId> {
        let mut options = Vec::new();
        for &child in &self.tree.nodes[&id].children {
            if self.tag_is(child, "option") {
                options.push(child);
            } else if self.tag_is(child, "optgroup") {
                options.extend(
                    self.tree.nodes[&child]
                        .children
                        .iter()
                        .copied()
                        .filter(|&entry| self.tag_is(entry, "option")),
                );
            }
        }
        options
    }
    fn checked(&self, id: NodeId) -> bool {
        self.tree.computed.control_state(id).unwrap_or_else(|| {
            let attr = if self.tag_is(id, "option") {
                "selected"
            } else {
                "checked"
            };
            self.tree.nodes[&id].attributes.contains_key(attr)
        })
    }
    pub fn control_checked(&self, id: NodeId) -> PortResult<bool> {
        self.require_element(id)?;
        Ok(self.checked(id))
    }
    pub fn control_indeterminate(&self, id: NodeId) -> PortResult<bool> {
        self.require_element(id)?;
        Ok(self.tree.computed.indeterminate(id))
    }

    // This IDL state is independent of checkedness and has no reflected
    // attribute. Invalidate both selector reads and native action leases.
    pub fn set_control_indeterminate(&mut self, id: NodeId, value: bool) -> PortResult<()> {
        if self.control_indeterminate(id)? != value {
            self.tree
                .computed
                .set_state(id, "indeterminate", Some(value));
            self.semantics_version = self.semantics_version.wrapping_add(1);
            self.render_dirty = true;
        }
        Ok(())
    }

    fn assign_checked(&mut self, id: NodeId, value: bool) {
        if self.checked(id) != value {
            self.semantics_version = self.semantics_version.wrapping_add(1);
        }
        if !value {
            self.tree.explicit_radios.remove(&id);
        }
        self.tree.computed.set_state(id, "checked", Some(value));
        self.render_dirty = true;
    }
    fn single_selection(&mut self, select: NodeId, prefer: Option<NodeId>) {
        let attrs = &self.tree.nodes[&select].attributes;
        if attrs.contains_key("multiple") {
            return;
        }
        let options = self.options(select);
        let winner = prefer
            .filter(|p| options.contains(p) && self.checked(*p))
            .or_else(|| options.iter().rev().copied().find(|&id| self.checked(id)))
            .or_else(|| {
                if attrs
                    .get("size")
                    .and_then(|v| v.trim().parse::<u32>().ok())
                    .unwrap_or(0)
                    > 1
                {
                    return None;
                }
                options.iter().copied().find(|&id| {
                    let node = &self.tree.nodes[&id];
                    !node.attributes.contains_key("disabled")
                        && !node.parent.is_some_and(|p| {
                            self.tag_is(p, "optgroup")
                                && self.tree.nodes[&p].attributes.contains_key("disabled")
                        })
                })
            });
        for option in options {
            let chosen = Some(option) == winner;
            if self.checked(option) != chosen {
                self.assign_checked(option, chosen);
            }
        }
    }
    /// In a connected tree the first element with the requested ID wins,
    /// including when a non-form shadows a later form. Detached controls
    /// fall back to their nearest ancestor form during subtree construction.
    pub fn form_owner(&self, id: NodeId) -> PortResult<Option<NodeId>> {
        self.require_element(id)?;
        if let Some(key) = self.tree.nodes[&id].attributes.get("form")
            && self.is_connected(id)?
        {
            return Ok(self
                .get_element_by_id(key)?
                .filter(|&p| self.tag_is(p, "form")));
        }
        Ok(self
            .tree
            .ancestors(id)
            .skip(1)
            .find(|&p| self.tag_is(p, "form")))
    }
    fn update_form_links(&mut self, removed: &[NodeId]) {
        // An ID change, insertion or removal can reset an external control's
        // owner without changing its attributes. Only re-group controls whose
        // owner actually changed. Most documents have no such radios.
        let mut changes = self
            .tree
            .explicit_radios
            .iter()
            .filter_map(|(&id, &prev)| {
                let owner = self.form_owner(id).ok()?;
                (owner != prev).then_some((id, prev))
            })
            .collect::<Vec<_>>();
        if changes.len() > 1 {
            // Several forms may leave the tree in one removal. A checked
            // control reset by the last removed owner wins the new group.
            // Never let the randomized hash iteration order choose the peer.
            let mut rank = HashMap::new();
            for &root in removed {
                if let Ok(nodes) = self.subtree(root) {
                    for node in nodes {
                        rank.insert(node.id, rank.len());
                    }
                }
            }
            changes.sort_unstable_by_key(|&(id, old)| {
                std::cmp::Reverse((old.and_then(|owner| rank.get(&owner).copied()), id))
            });
        }
        for (id, _) in changes {
            if self.checked(id) {
                self.clear_radios(id);
            } else {
                self.tree.explicit_radios.remove(&id);
            }
        }
    }
    fn clear_radios(&mut self, id: NodeId) {
        self.tree.explicit_radios.remove(&id);
        let attrs = &self.tree.nodes[&id].attributes;
        let Some(name) = attrs.get("name").filter(|n| !n.is_empty()) else {
            return;
        };
        if !attrs
            .get("type")
            .is_some_and(|t| t.eq_ignore_ascii_case("radio"))
        {
            return;
        }
        let owner = self.form_owner(id).ok().flatten();
        if attrs.contains_key("form") {
            self.tree.explicit_radios.insert(id, owner);
        }
        let root = self.tree.ancestors(id).last().unwrap_or(id);
        let peers = self
            .tree
            .nodes
            .iter()
            .filter_map(|(&other, node)| {
                let a = &node.attributes;
                (other != id
                    && self.tag_is(other, "input")
                    && a.get("name") == Some(name)
                    && a.get("type")
                        .is_some_and(|t| t.eq_ignore_ascii_case("radio"))
                    && self.checked(other)
                    && self.tree.ancestors(other).last() == Some(root)
                    && self.form_owner(other) == Ok(owner))
                .then_some(other)
            })
            .collect::<Vec<_>>();
        for other in peers {
            self.assign_checked(other, false);
        }
    }
    /// Clone the live checkedness and dirty flag without reflecting a property
    /// into the attribute list. Form ownership changes only on insertion.
    pub fn copy_control_state(&mut self, original: NodeId, clone: NodeId) -> PortResult<()> {
        self.require_element(original)?;
        self.require_element(clone)?;
        if self.tag_is(original, "input") && self.control_indeterminate(original)? {
            self.set_control_indeterminate(clone, true)?;
        }
        if self.tag_is(original, "input") || self.tag_is(original, "option") {
            if let Some(state) = self.tree.computed.control_state(original) {
                self.assign_checked(clone, state);
            }
            if self.tree.dirty_controls.contains(&original) {
                self.tree.dirty_controls.insert(clone);
            }
        }
        Ok(())
    }
    pub fn set_control_checked(&mut self, id: NodeId, value: bool) -> PortResult<()> {
        self.require_element(id)?;
        self.tree.dirty_controls.insert(id);
        self.assign_checked(id, value);
        if self.tag_is(id, "option") {
            if let Some(select) = self.owner_select(id) {
                self.single_selection(select, value.then_some(id));
            }
        } else if value && self.tag_is(id, "input") {
            self.clear_radios(id);
        }
        Ok(())
    }
    pub fn select_index(&mut self, select: NodeId, index: i32) -> PortResult<()> {
        self.require_element(select)?;
        if !self.tag_is(select, "select") {
            return Err(PortError::Invalid);
        }
        for (i, option) in self.options(select).into_iter().enumerate() {
            let selected = i32::try_from(i) == Ok(index);
            if selected {
                self.tree.dirty_controls.insert(option);
            }
            self.assign_checked(option, selected);
        }
        Ok(())
    }
    pub(super) fn update_controls(&mut self, target: NodeId, kind: &MutationKind) {
        match kind {
            MutationKind::Attributes {
                namespace: None,
                name,
                value,
                ..
            } if name == "selected"
                && self.tag_is(target, "option")
                && !self.tree.dirty_controls.contains(&target) =>
            {
                self.assign_checked(target, value.is_some());
                if let Some(select) = self.owner_select(target) {
                    self.single_selection(select, Some(target));
                }
            }
            MutationKind::Attributes {
                namespace: None,
                name,
                value,
                ..
            } if name == "checked"
                && self.tag_is(target, "input")
                && !self.tree.dirty_controls.contains(&target) =>
            {
                self.assign_checked(target, value.is_some());
                if value.is_some() {
                    self.clear_radios(target);
                }
            }
            MutationKind::Attributes {
                namespace: None,
                name,
                ..
            } if matches!(name.as_str(), "multiple" | "size") && self.tag_is(target, "select") => {
                // Changing a multiple listbox to a single select keeps its first
                // selected option, even when a later option was selected too.
                let keep = if name == "multiple" {
                    self.options(target)
                        .into_iter()
                        .find(|&id| self.checked(id))
                } else {
                    None
                };
                self.single_selection(target, keep);
            }
            MutationKind::Attributes {
                namespace: None,
                name,
                ..
            } if matches!(name.as_str(), "name" | "type" | "form")
                && self.tag_is(target, "input")
                && self.checked(target) =>
            {
                self.clear_radios(target);
            }
            MutationKind::Attributes {
                namespace: None,
                name,
                ..
            } if name == "id" => {
                self.update_form_links(&[]);
            }
            MutationKind::ChildList { added, removed, .. } => {
                self.update_form_links(removed);
                if added
                    .iter()
                    .chain(removed)
                    .any(|&id| self.tag_is(id, "option") || self.tag_is(id, "optgroup"))
                {
                    let select = if self.tag_is(target, "select") {
                        Some(target)
                    } else if self.tag_is(target, "optgroup") {
                        self.owner_select(target)
                    } else {
                        None
                    };
                    if let Some(select) = select {
                        let prefer = added
                            .iter()
                            .rev()
                            .copied()
                            .find(|&id| self.tag_is(id, "option") && self.checked(id));
                        self.single_selection(select, prefer);
                    }
                }
                // A single insert may connect a whole detached subtree. Collect
                // checked inputs in tree order before any peer is changed.
                let mut inputs = Vec::new();
                for &node in added {
                    let mut stack = vec![node];
                    while let Some(id) = stack.pop() {
                        if self.tag_is(id, "input") && self.checked(id) {
                            inputs.push(id);
                        }
                        stack.extend(self.tree.nodes[&id].children.iter().rev().copied());
                    }
                }
                for id in inputs {
                    self.assign_checked(id, true);
                    // Ownerless controls parsed into a detached fragment
                    // acquire their group on connection. Do not discard a
                    // checked attribute before explicit owners can resolve.
                    if self.is_connected(id) == Ok(true)
                        || self.form_owner(id).ok().flatten().is_some()
                    {
                        self.clear_radios(id);
                    }
                }
            }
            _ => {}
        }
    }
}
