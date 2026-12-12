//! Native document allocations are outside the JavaScript heap. Account the
//! resident UTF-8 payload and the journal independently. Detached nodes remain
//! addressable until the document closes, and still count against the limit.
use super::*;

#[derive(Clone, Copy, Debug)]
pub struct DomLimits {
    pub nodes: usize,
    pub attributes: usize,
    pub strings: usize,
    pub records: usize,
    pub journal: usize,
}
impl Default for DomLimits {
    fn default() -> Self {
        Self {
            nodes: 262_144,
            attributes: 524_288,
            strings: 64 << 20,
            records: 262_144,
            journal: 32 << 20,
        }
    }
}
#[derive(Default)]
pub(super) struct Usage {
    pub attributes: usize,
    pub strings: usize,
    pub journal: usize,
}

impl Document {
    /// Hosts may tighten a document's limits. No accepted operation can reduce
    /// them below current usage or increase them again within this generation.
    pub fn restrict(&mut self, next: DomLimits) -> PortResult<()> {
        self.check()?;
        for (used, requested, current) in [
            (self.tree.nodes.len(), next.nodes, self.limits.nodes),
            (
                self.usage.attributes,
                next.attributes,
                self.limits.attributes,
            ),
            (self.usage.strings, next.strings, self.limits.strings),
            (self.mutations.len(), next.records, self.limits.records),
            (self.usage.journal, next.journal, self.limits.journal),
        ] {
            if !(used..=current).contains(&requested) {
                return Err(PortError::Invalid);
            }
        }
        self.limits = next;
        Ok(())
    }

    /// Called once native mutations have been copied into JS observer queues.
    /// Styles use a versioned journal and invalidate if an interval was drained.
    pub fn retire_observations(&mut self) {
        if self.mutations.len() >= (self.limits.records / 2).clamp(1, 4096)
            || self.usage.journal >= (self.limits.journal / 2).clamp(1, 1 << 20)
        {
            self.mutations.clear();
            self.usage.journal = 0;
        }
    }

    pub(super) fn check_journal(&self, records: usize, bytes: usize) -> PortResult<()> {
        if self.limits.records - self.mutations.len() < records
            || self.limits.journal - self.usage.journal < bytes
        {
            return Err(PortError::Quota);
        }
        Ok(())
    }
    pub(super) fn resize_strings(&mut self, old: usize, new: usize) -> PortResult<()> {
        let size = self.usage.strings - old;
        if self.limits.strings - size < new {
            return Err(PortError::Quota);
        }
        self.usage.strings = size + new;
        Ok(())
    }
    pub(super) fn attribute_room(
        &mut self,
        id: NodeId,
        name: &str,
        value: Option<&str>,
    ) -> PortResult<()> {
        let old = self.tree.nodes[&id].attributes.get(name).map(String::len);
        self.account_attribute(old, value, name.len() * 2, name.len())
    }
    pub(super) fn account_attribute(
        &mut self,
        old: Option<usize>,
        value: Option<&str>,
        resident_key: usize,
        journal_key: usize,
    ) -> PortResult<()> {
        if old.is_none() && value.is_none() {
            return Ok(());
        }
        if old.is_none() && self.usage.attributes == self.limits.attributes {
            return Err(PortError::Quota);
        }
        let old_bytes = old.unwrap_or(0);
        let new_bytes = value.map_or(0, str::len);
        self.check_journal(1, journal_key + old_bytes + new_bytes)?;
        self.resize_strings(
            old.map_or(0, |_| resident_key + old_bytes),
            value.map_or(0, |_| resident_key + new_bytes),
        )?;
        self.usage.attributes =
            self.usage.attributes - usize::from(old.is_some()) + usize::from(value.is_some());
        Ok(())
    }
    pub(super) fn change_size(&self, target: NodeId, kind: &MutationKind) -> usize {
        match kind {
            MutationKind::Attributes {
                namespace,
                name,
                old_value,
                value,
            } => {
                name.len()
                    + namespace.as_ref().map_or(0, String::len)
                    + old_value.as_ref().map_or(0, String::len)
                    + value.as_ref().map_or(0, String::len)
            }
            MutationKind::CharacterData { old_value, value } => old_value.len() + value.len(),
            MutationKind::CharacterDataAppend(append) => {
                append.retained_bytes(self.continued_text(target))
            }
            MutationKind::ChildList { added, removed, .. } => {
                (added.len() + removed.len()) * size_of::<NodeId>()
            }
        }
    }
    pub(super) fn continued_text(&self, id: NodeId) -> bool {
        matches!(self.mutations.last(), Some(Mutation {target, kind:MutationKind::CharacterDataAppend(_),..}) if *target==id)
    }
}
