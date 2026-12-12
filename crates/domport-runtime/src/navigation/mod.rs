//! A provisional navigation owns its request, never the currently active
//! entry. The host commits only on an accepted terminal response head.
use crate::{
    contract::{
        Blockers, DocumentId, Headers, PortError, PortResult, Request, RequestId, Resource,
    },
    policy::network_url,
};
use std::{collections::VecDeque, sync::Arc};
use url::Url;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    Push,
    Replace,
    Reload,
    Traverse(i32),
}
#[derive(Clone, Debug)]
pub struct Navigation {
    pub url: Url,
    pub action: Action,
    pub method: String,
    pub headers: Headers,
    pub body: Vec<u8>,
    pub form: bool,
}
impl Navigation {
    pub fn get(url: &str) -> PortResult<Self> {
        Ok(Self {
            url: network_url(url)?,
            action: Action::Push,
            method: "GET".into(),
            headers: vec![],
            body: vec![],
            form: false,
        })
    }
    pub fn resource(&self, initiator: DocumentId, id: RequestId) -> Resource {
        Resource {
            request: Request {
                id,
                document: initiator,
                url: self.url.to_string(),
                method: self.method.clone(),
                headers: self.headers.clone(),
                body: self.body.clone(),
                lease: None,
            },
            base: self.url.to_string(),
            destination: "document".into(),
            mode: "navigate".into(),
            credentials: "include".into(),
            integrity: String::new(),
            speculative: false,
            blockers: Blockers::default(),
        }
    }
    pub fn same_document(&self, current: &Url) -> bool {
        // Submitting a form fetches a new document even when an empty
        // query leaves only the fragment different from the current URL.
        !self.form
            && matches!(self.action, Action::Push | Action::Replace)
            && self.method == "GET"
            && self.url.fragment().is_some()
            && self.url[..url::Position::AfterQuery] == current[..url::Position::AfterQuery]
    }
}
// Session history is cloned between the visible realm and a committing
// navigation. A shared key identifies the selected entry even after the
// cursor moves or the bounded deque evicts entries from either end.
#[derive(Clone, Debug, Default)]
pub(crate) struct EntryKey(Arc<()>);
#[derive(Clone, Debug)]
struct Entry {
    key: EntryKey,
    owner: DocumentId,
    request: Navigation,
    state: Option<String>,
}
#[derive(Clone, Debug, Default)]
pub struct History {
    entries: VecDeque<Entry>,
    cursor: usize,
}
impl History {
    pub(crate) fn replace_document(&mut self, old: DocumentId, next: DocumentId) -> PortResult<()> {
        if self
            .entries
            .get(self.cursor)
            .is_none_or(|entry| entry.owner != old)
            || old.surface != next.surface
            || next.generation <= old.generation
        {
            return Err(PortError::Stale);
        }
        for entry in &mut self.entries {
            if entry.owner == old {
                entry.owner = next;
            }
        }
        Ok(())
    }
    pub fn new(owner: DocumentId, url: Url) -> Self {
        let request = Navigation {
            url,
            method: "GET".into(),
            body: vec![],
            headers: vec![],
            action: Action::Push,
            form: false,
        };
        Self {
            entries: VecDeque::from([Entry {
                key: EntryKey::default(),
                owner,
                request,
                state: None,
            }]),
            cursor: 0,
        }
    }
    pub fn current(&self) -> Option<&Url> {
        self.entries.get(self.cursor).map(|e| &e.request.url)
    }
    pub fn state(&self) -> Option<&str> {
        self.entries.get(self.cursor)?.state.as_deref()
    }
    pub fn len(&self) -> usize {
        self.entries.len()
    }
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
    fn target(&self, delta: i32) -> PortResult<usize> {
        self.cursor
            .checked_add_signed(delta as isize)
            .filter(|n| *n < self.entries.len())
            .ok_or(PortError::NotFound)
    }
    pub(crate) fn pin(&self, action: &Action) -> PortResult<Option<EntryKey>> {
        let delta = match action {
            Action::Traverse(delta) => *delta,
            Action::Reload => 0,
            _ => return Ok(None),
        };
        Ok(Some(self.entries[self.target(delta)?].key.clone()))
    }

    pub(crate) fn resolve(&self, key: &EntryKey) -> PortResult<Action> {
        let at = self
            .entries
            .iter()
            .position(|e| Arc::ptr_eq(&key.0, &e.key.0))
            .ok_or(PortError::Stale)?;
        // History is capped at 100 entries.
        let delta = at as i32 - self.cursor as i32;
        Ok(if delta == 0 {
            Action::Reload
        } else {
            Action::Traverse(delta)
        })
    }

    pub fn traversal(&self, delta: i32) -> PortResult<Navigation> {
        let mut request = self.entries[self.target(delta)?].request.clone();
        request.action = if delta == 0 {
            Action::Reload
        } else {
            Action::Traverse(delta)
        };
        Ok(request)
    }
    pub fn traverse_local(&mut self, doc: DocumentId, delta: i32) -> PortResult<bool> {
        if delta == 0 {
            return Ok(false);
        }
        let at = self.target(delta)?;
        if self.entries[at].owner != doc {
            return Ok(false);
        }
        self.cursor = at;
        Ok(true)
    }
    fn push(&mut self, entry: Entry) {
        self.entries.truncate(self.cursor + 1);
        self.entries.push_back(entry);
        if self.entries.len() > 100 {
            self.entries.pop_front();
        }
        self.cursor = self.entries.len() - 1;
    }
    pub fn commit(
        &mut self,
        doc: DocumentId,
        mut request: Navigation,
        final_url: &str,
    ) -> PortResult<()> {
        request.url = network_url(final_url)?;
        let action = std::mem::replace(&mut request.action, Action::Push);
        let mut entry = Entry {
            key: EntryKey::default(),
            owner: doc,
            request,
            state: None,
        };
        if self.entries.is_empty() {
            self.push(entry);
            return Ok(());
        }
        match action {
            Action::Push => self.push(entry),
            Action::Replace => self.entries[self.cursor] = entry,
            Action::Reload | Action::Traverse(_) => {
                let dest = if let Action::Traverse(d) = action {
                    self.target(d)?
                } else {
                    self.cursor
                };
                entry.key = self.entries[dest].key.clone();
                let old = self.entries[dest].owner;
                let origin = self.entries[dest].request.url.origin();
                // Never restore state into a different origin on a new redirect.
                if origin == entry.request.url.origin() {
                    entry.state = self.entries[dest].state.clone();
                    for related in self.entries.iter_mut().filter(|v| v.owner == old) {
                        related.owner = doc
                    }
                }
                self.cursor = dest;
                self.entries[dest] = entry;
            }
        }
        Ok(())
    }
    pub fn state_change(
        &mut self,
        doc: DocumentId,
        url: Url,
        state: Option<String>,
        replace: bool,
    ) -> PortResult<()> {
        let old = self.entries.get(self.cursor).ok_or(PortError::NotFound)?;
        if old.owner != doc {
            return Err(PortError::Stale);
        }
        if network_url(url.as_str())?.origin() != old.request.url.origin() {
            return Err(PortError::Denied);
        }
        if state.as_ref().is_some_and(|v| v.len() > 512 * 1024) {
            return Err(PortError::Quota);
        }
        let mut request = Navigation::get(url.as_str())?;
        request.action = Action::Push;
        let entry = Entry {
            key: if replace {
                old.key.clone()
            } else {
                EntryKey::default()
            },
            owner: doc,
            request,
            state,
        };
        if replace {
            self.entries[self.cursor] = entry
        } else {
            self.push(entry)
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pinned_entries_follow_eviction_even_with_duplicate_urls() -> PortResult<()> {
        let owner = DocumentId {
            surface: 1,
            generation: 1,
        };
        let url = network_url("https://history.test/same")?;
        let mut history = History::new(owner, url.clone());
        let first = history.pin(&Action::Reload)?.unwrap();
        history.state_change(owner, url.clone(), Some("1".into()), false)?;
        let second = history.pin(&Action::Reload)?.unwrap();
        for i in 2..=100 {
            history.state_change(owner, url.clone(), Some(i.to_string()), false)?;
        }
        assert_eq!(history.len(), 100);
        assert_eq!(history.resolve(&first), Err(PortError::Stale));
        assert_eq!(history.resolve(&second)?, Action::Traverse(-99));
        let mut restored = history.clone();
        let mut back = restored.traversal(-99)?;
        back.action = restored.resolve(&second)?;
        restored.commit(
            DocumentId {
                surface: 1,
                generation: 2,
            },
            back,
            url.as_str(),
        )?;
        assert_eq!(restored.state(), Some("1"));
        assert_eq!(restored.resolve(&second)?, Action::Reload);
        Ok(())
    }
}
