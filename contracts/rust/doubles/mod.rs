//! Deterministic contract doubles. These are excluded from production builds.
use super::*;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
mod document;
mod mount;
mod pipeline;
pub use document::*;
pub use mount::*;
pub use pipeline::*;

#[derive(Default)]
pub struct HostDouble {
    pub inputs: Vec<(DocumentId, Input)>,
    pub tree: Vec<Accessible>,
    pub measurements: VecDeque<Vec<LineFragment>>,
    pub storage: HashMap<(Principal, String), Vec<u8>>,
    pub closed: HashSet<DocumentId>,
    pub calls: HashMap<(DocumentId, RequestId), Call>,
    pub replies: Vec<(DocumentId, RequestId, NativeResult<Vec<u8>>)>,
    pub subscriptions: HashSet<(DocumentId, u64)>,
    pub grants: Vec<(DocumentId, Principal, Method)>,
}
impl TextPort for HostDouble {
    fn measure(&mut self, _: &Paragraph) -> PortResult<Vec<LineFragment>> {
        self.measurements.pop_front().ok_or(PortError::Unsupported)
    }
}
impl InputPort for HostDouble {
    fn send(&mut self, doc: DocumentId, input: Input) -> PortResult<()> {
        self.inputs.push((doc, input));
        Ok(())
    }
}
impl AccessibilityPort for HostDouble {
    fn update(&mut self, _: DocumentId, tree: &[Accessible]) -> PortResult<()> {
        self.tree = tree.to_vec();
        Ok(())
    }
}
impl StoragePort for HostDouble {
    fn get(&self, p: &Principal, k: &str) -> PortResult<Option<Vec<u8>>> {
        Ok(self.storage.get(&(p.clone(), k.into())).cloned())
    }
    fn put(&mut self, p: &Principal, k: &str, v: Option<&[u8]>) -> PortResult<()> {
        let key = (p.clone(), k.into());
        if let Some(bytes) = v {
            self.storage.insert(key, bytes.to_vec());
        } else {
            self.storage.remove(&key);
        }
        Ok(())
    }
}
impl PolicyPort for HostDouble {
    fn allows(&self, d: DocumentId, p: &Principal, m: &Method) -> bool {
        !self.closed.contains(&d) && self.grants.contains(&(d, p.clone(), m.clone()))
    }
    fn revoke(&mut self, d: DocumentId) {
        self.grants.retain(|(doc, _, _)| *doc != d);
    }
}
impl ExtensionPort for HostDouble {
    fn submit(&mut self, c: Call) -> PortResult<()> {
        if self.closed.contains(&c.document) {
            return Err(PortError::Stale);
        }
        let key = (c.document, c.request);
        if self.calls.contains_key(&key) || self.replies.iter().any(|(d, i, _)| (*d, *i) == key) {
            return Err(PortError::Invalid);
        }
        self.calls.insert(key, c);
        Ok(())
    }
    fn resolve(
        &mut self,
        d: DocumentId,
        id: RequestId,
        result: NativeResult<Vec<u8>>,
    ) -> PortResult<()> {
        self.calls.remove(&(d, id)).ok_or(PortError::Stale)?;
        self.replies.push((d, id, result));
        Ok(())
    }
    fn cancel(&mut self, d: DocumentId, id: RequestId) -> PortResult<()> {
        self.resolve(d, id, NativeResult::Cancelled)
    }
    fn unsubscribe(&mut self, d: DocumentId, id: u64) -> PortResult<()> {
        self.subscriptions
            .remove(&(d, id))
            .then_some(())
            .ok_or(PortError::Stale)
    }
    fn close(&mut self, d: DocumentId) {
        self.closed.insert(d);
        self.revoke(d);
        self.calls.retain(|(doc, _), _| *doc != d);
        self.subscriptions.retain(|(doc, _)| *doc != d);
    }
}
