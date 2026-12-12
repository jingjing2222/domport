//! A provisional navigation owns its request, never the currently active
//! entry. The host commits only on an accepted terminal response head.
use crate::{
    contract::{
        Blockers, DocumentId, Headers, PortError, PortResult, Request, RequestId, Resource,
    },
    policy::network_url,
};
use std::collections::VecDeque;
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
        matches!(self.action, Action::Push | Action::Replace)
            && self.method == "GET"
            && self.url.fragment().is_some()
            && self.url[..url::Position::AfterQuery] == current[..url::Position::AfterQuery]
    }
}
#[derive(Clone, Debug)]
struct Entry {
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
