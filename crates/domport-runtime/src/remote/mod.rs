//! Document-thread URL loading. A pending request and its client have a
//! distinct lifetime from both the visible page and the next admitted realm.
//! The UI never drives parsing and a failed candidate never revokes a page.
mod page;
use crate::{
    contract::*,
    navigation::{Action, EntryKey, History, Navigation},
    network::{Client, Options, Profile},
    policy::DocumentPolicy,
    storage::Database,
    vm::Vm,
};
use domport_core::{dom::Document, text::NativeTextBackend};
pub use page::Page;
use std::{
    cell::Cell,
    collections::VecDeque,
    panic::{AssertUnwindSafe, catch_unwind},
    rc::Rc,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Kind {
    None,
    Start,
    Commit,
    Fragment,
    Complete,
    NoContent,
    Download,
    Failed,
    Cancelled,
}
#[derive(Clone, Debug)]
pub struct Observation {
    pub request: RequestId,
    pub generation: Generation,
    pub kind: Kind,
    pub http_status: u16,
    pub url: String,
    pub active: bool,
    pub work: bool,
}
pub struct Settings {
    pub profile: Profile,
    pub account: String,
    pub scripting: bool,
}
impl Settings {
    pub fn ephemeral() -> PortResult<Self> {
        Ok(Self {
            profile: Profile::new(Database::memory()?, "surface")?,
            account: String::new(),
            scripting: true,
        })
    }
}
pub struct Host<'a> {
    pub viewport: Viewport,
    pub text: Option<&'a NativeTextBackend>,
    pub generations: Rc<Cell<Generation>>,
    pub images: Option<&'a domport_core::layout::ImageBackend>,
    pub scripting: bool,
}
// A partial response can replace the initiating document before its
// body fails. Keep the original network policy, never the old VM or grants.
struct PageSource {
    url: String,
    headers: Headers,
}
enum Initiator {
    Host,
    History,
    PageQueue(Option<EntryKey>),
    Retry(Option<Rc<PageSource>>),
}
struct FailedNavigation {
    input: Navigation,
    target: Option<EntryKey>,
    source: Option<Rc<PageSource>>,
}
struct Pending {
    source: Option<Rc<PageSource>>,
    id: RequestId,
    owner: DocumentPolicy,
    client: Client,
    input: Navigation,
    target: Option<EntryKey>,
    committed: bool,
    waiting: Option<ResponsePart>,
}
impl Drop for Pending {
    fn drop(&mut self) {
        self.client.cancel_all();
        self.owner.close();
    }
}
struct Committed {
    page: Page,
    client: Rc<Client>,
    headers: Headers,
    request: RequestId,
    status: u16,
    url: String,
    complete: bool,
    dispose: Vec<Box<dyn FnOnce()>>,
}
impl Drop for Committed {
    fn drop(&mut self) {
        self.client.cancel_all();
        self.page.policy().retire_with_owner();
        for f in self.dispose.drain(..).rev() {
            let _ = catch_unwind(AssertUnwindSafe(f));
        }
    }
}
pub(crate) struct Controller {
    surface: SurfaceId,
    next_request: RequestId,
    generations: Rc<Cell<Generation>>,
    pub(crate) images: Option<domport_core::layout::ImageBackend>,
    pending: Option<Pending>,
    current: Option<Committed>,
    settings: Option<Settings>,
    retry: Option<FailedNavigation>,
    events: VecDeque<Observation>,
    pub(crate) now: u64,
}
fn header<'a>(h: &'a Headers, k: &str) -> Option<&'a str> {
    h.iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(k))
        .map(|(_, v)| v.as_str())
}
fn displayable(headers: &Headers) -> bool {
    if header(headers, "content-disposition").is_some_and(|v| {
        v.split(';')
            .next()
            .unwrap_or("")
            .trim()
            .eq_ignore_ascii_case("attachment")
    }) {
        return false;
    }
    let mime = header(headers, "content-type")
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    matches!(mime.as_str(), "" | "text/html" | "application/xhtml+xml")
}

impl Controller {
    pub fn new(surface: SurfaceId) -> Self {
        Self {
            surface,
            next_request: 1,
            generations: Rc::new(Cell::new(0)),
            images: None,
            pending: None,
            current: None,
            settings: None,
            retry: None,
            events: VecDeque::new(),
            now: 0,
        }
    }
    pub fn configure(&mut self, settings: Settings) -> PortResult<()> {
        if self.pending.is_some() {
            return Err(PortError::Busy);
        }
        if self.current.is_some()
            && self
                .settings
                .as_ref()
                .is_some_and(|old| old.account != settings.account)
        {
            return Err(PortError::Denied);
        }
        self.settings = Some(settings);
        Ok(())
    }
    pub fn request_id(&mut self) -> PortResult<RequestId> {
        let id = self.next_request;
        self.next_request = id.checked_add(1).ok_or(PortError::Quota)?;
        Ok(id)
    }
    pub(crate) fn has_allocated_generation(&self) -> bool {
        self.generations.get() != 0
    }
    pub fn generation_id(&self) -> PortResult<Generation> {
        let id = self
            .generations
            .get()
            .checked_add(1)
            .ok_or(PortError::Quota)?;
        self.generations.set(id);
        Ok(id)
    }
    pub fn page(&self) -> Option<&Page> {
        self.current.as_ref().map(|v| &v.page)
    }
    pub fn page_mut(&mut self) -> Option<&mut Page> {
        self.current.as_mut().map(|v| &mut v.page)
    }
    pub fn vm(&self) -> PortResult<Rc<Vm<Document>>> {
        self.page().ok_or(PortError::Closed)?.vm()
    }
    pub fn generation(&self) -> Generation {
        self.page().map_or(0, |v| v.identity().generation)
    }
    pub fn url(&self) -> Option<String> {
        let doc = self.current.as_ref()?;
        doc.client.history().ok()?.current().map(|v| v.to_string())
    }
    pub fn on_dispose(&mut self, callback: impl FnOnce() + 'static) -> PortResult<()> {
        self.current
            .as_mut()
            .ok_or(PortError::Closed)?
            .dispose
            .push(Box::new(callback));
        Ok(())
    }
    pub fn retire(&mut self) {
        self.pending = None;
        self.events.clear();
        self.retry = None;
        if let Some(mut prior) = self.current.take() {
            prior.page.hide(self.now)
        }
    }
    fn notify(&mut self, id: RequestId, kind: Kind, url: String, status: u16) {
        self.events.push_back(Observation {
            kind,
            request: id,
            generation: self.generation(),
            http_status: status,
            url,
            active: false,
            work: false,
        });
    }
    fn history(&self) -> PortResult<History> {
        self.current
            .as_ref()
            .map(|doc| doc.client.history())
            .unwrap_or_else(|| Ok(History::default()))
    }
    pub fn cancel(&mut self, id: RequestId) -> PortResult<()> {
        if id != 0 && self.pending.as_ref().is_none_or(|r| r.id != id) {
            return Err(PortError::Stale);
        }
        if let Some(old) = self.pending.take() {
            if old.committed
                && let Some(current) = &mut self.current
            {
                current.complete = true
            }
            self.notify(old.id, Kind::Cancelled, old.input.url.to_string(), 0);
        }
        Ok(())
    }
    pub fn traverse(&mut self, delta: i32) -> PortResult<RequestId> {
        let request = self.history()?.traversal(delta)?;
        self.start(request, true)
    }
    pub fn retry(&mut self) -> PortResult<RequestId> {
        let Some(failure) = &self.retry else {
            return self.start(self.history()?.traversal(0)?, true);
        };
        let mut input = failure.input.clone();
        if let Some(key) = &failure.target {
            input.action = self.history()?.resolve(key)?;
        }
        self.admit(input, Initiator::Retry(failure.source.clone()))
    }
    fn observe_local_navigation(&mut self) -> PortResult<bool> {
        if !self
            .current
            .as_ref()
            .is_some_and(|doc| doc.client.take_local_navigation())
        {
            return Ok(false);
        }
        if self
            .pending
            .as_ref()
            .is_some_and(|request| !request.committed)
        {
            self.cancel(0)?;
        }
        let request = self.request_id()?;
        let current = self.current.as_mut().ok_or(PortError::Closed)?;
        let href = current
            .client
            .history()?
            .current()
            .ok_or(PortError::Closed)?
            .to_string();
        current.url = href.clone();
        self.retry = None;
        self.notify(request, Kind::Fragment, href, 0);
        Ok(true)
    }
    pub fn start(&mut self, input: Navigation, from_page: bool) -> PortResult<RequestId> {
        self.admit(
            input,
            if from_page {
                Initiator::History
            } else {
                Initiator::Host
            },
        )
    }
    fn admit(&mut self, mut input: Navigation, initiator: Initiator) -> PortResult<RequestId> {
        let queued = matches!(initiator, Initiator::PageQueue(_));
        self.observe_local_navigation()?;
        if self.events.len() > 256 {
            return Err(PortError::Quota);
        }
        if self.settings.is_none() {
            self.settings = Some(Settings::ephemeral()?)
        }
        let id = self.request_id()?;
        let mut history = self.history()?;
        let mut local = false;
        // Retrying a failed body always needs a new response, even when
        // pushState has since moved the cursor within the partial document.
        if !matches!(initiator, Initiator::Retry(_))
            && let Some(c) = &self.current
        {
            let owner = c.page.identity();
            let current = history.current().ok_or(PortError::Closed)?;
            if input.same_document(current) {
                let replace = input.action == Action::Replace || input.url == *current;
                history.state_change(owner, input.url.clone(), None, replace)?;
                local = true
            } else if let Action::Traverse(delta) = input.action {
                local = history.traverse_local(owner, delta)?;
            }
        }
        if local {
            if self.pending.as_ref().is_some_and(|p| !p.committed) {
                self.cancel(0)?
            }
            let current = self.current.as_mut().ok_or(PortError::Closed)?;
            let old = current.url.clone();
            current.client.restore_history(history)?;
            // Discard only actions that predate admission. A hashchange
            // listener may enqueue another navigation during dispatch.
            if !queued {
                current.client.supersede_queued_navigations();
            }
            current.url = input.url.to_string();
            current.page.vm()?.dispatch_location_change(
                &old,
                &current.url,
                matches!(input.action, Action::Traverse(_)),
            )?;
            self.notify(id, Kind::Fragment, input.url.to_string(), 0);
            self.retry = None;
            return Ok(id);
        }
        let generation = self.generation_id()?;
        let owner = DocumentId {
            surface: self.surface,
            generation,
        };
        let settings = self.settings.as_ref().ok_or(PortError::Closed)?;
        let target = match &initiator {
            Initiator::PageQueue(key) => key.clone(),
            _ => history.pin(&input.action)?,
        };
        let source = match initiator {
            Initiator::Host => None,
            Initiator::Retry(source) => source,
            Initiator::History | Initiator::PageQueue(_) => Some(Rc::new(PageSource {
                url: history.current().ok_or(PortError::Closed)?.to_string(),
                headers: self
                    .current
                    .as_ref()
                    .ok_or(PortError::Closed)?
                    .headers
                    .clone(),
            })),
        };
        let url = source
            .as_ref()
            .map_or_else(|| input.url.as_str(), |s| s.url.as_str());
        let policy = DocumentPolicy::web(owner, url, &settings.account)?;
        let headers = source.as_ref().map_or_else(Vec::new, |s| s.headers.clone());
        let client = settings.profile.connect(policy.clone(), url, headers)?;
        let options = Options {
            form: input.form,
            referrer_policy: if source.is_some() {
                String::new()
            } else {
                "no-referrer".into()
            },
            cache: if input.action == Action::Reload {
                "no-cache".into()
            } else {
                "default".into()
            },
            ..Options::default()
        };
        if input.action == Action::Replace && self.current.is_none() {
            input.action = Action::Push
        }
        client.start_with(input.resource(owner, id), options)?;
        // Supersede queued input only once validation and admission have
        // succeeded. A rejected host call leaves the page queue intact.
        if !queued && let Some(current) = &self.current {
            current.client.supersede_queued_navigations();
        }
        self.cancel(0)?;
        self.retry = None;
        self.notify(id, Kind::Start, input.url.to_string(), 0);
        self.pending = Some(Pending {
            source,
            id,
            owner: policy,
            client,
            input,
            target,
            committed: false,
            waiting: None,
        });
        Ok(id)
    }
    fn commit(
        &mut self,
        pending: &mut Pending,
        status: u16,
        url: String,
        headers: Headers,
        viewport: Viewport,
        text: Option<&NativeTextBackend>,
    ) -> PortResult<bool> {
        if matches!(status, 204 | 205) {
            self.notify(pending.id, Kind::NoContent, url, status);
            return Ok(false);
        }
        if !displayable(&headers) {
            self.notify(pending.id, Kind::Download, url, status);
            return Ok(false);
        }
        let id = pending.owner.id();
        let settings = self.settings.as_ref().ok_or(PortError::Closed)?;
        let policy = DocumentPolicy::web(id, &url, &settings.account)?;
        let client = Rc::new(
            settings
                .profile
                .connect(policy.clone(), &url, headers.clone())?,
        );
        let mut history = self.history()?;
        let action = match &pending.target {
            Some(key) => match history.resolve(key) {
                Ok(action) => action,
                Err(PortError::Stale) => {
                    // A push truncated the forward list or evicted the
                    // oldest entry. Never commit over its replacement.
                    self.notify(
                        pending.id,
                        Kind::Cancelled,
                        pending.input.url.to_string(),
                        0,
                    );
                    return Ok(false);
                }
                Err(error) => return Err(error),
            },
            None => pending.input.action.clone(),
        };
        let effective = pending.client.effective_navigation(pending.id, action)?;
        history.commit(id, effective.clone(), &url)?;
        // A truncated body after this point must retry the committed
        // entry. Keep the original action on provisional failures.
        let committed_target = history.pin(&Action::Reload)?;
        client.restore_history(history)?;
        let host = Host {
            viewport,
            text,
            generations: self.generations.clone(),
            images: self.images.as_ref(),
            scripting: settings.scripting,
        };
        let page = Page::new(
            policy,
            client.clone(),
            &url,
            headers.clone(),
            pending.id,
            host,
        )?;
        if let Some(mut previous) = self.current.take() {
            previous.page.hide(self.now)
        }
        self.current = Some(Committed {
            page,
            headers,
            client,
            request: pending.id,
            status,
            url: url.clone(),
            complete: false,
            dispose: vec![],
        });
        pending.input = effective;
        pending.target = committed_target;
        pending.committed = true;
        self.notify(pending.id, Kind::Commit, url, status);
        Ok(true)
    }
    fn receive(
        &mut self,
        req: &mut Pending,
        viewport: Viewport,
        text: Option<&NativeTextBackend>,
    ) -> PortResult<(bool, bool)> {
        let part = if let Some(part) = req.waiting.take() {
            part
        } else if let Some((id, part)) = req.client.poll()? {
            if id != req.id {
                return Err(PortError::Stale);
            }
            part
        } else {
            return Ok((true, false));
        };
        match part {
            ResponsePart::Head {
                status,
                final_url,
                headers,
            } => {
                let keep = self.commit(req, status, final_url, headers, viewport, text)?;
                Ok((keep, true))
            }
            ResponsePart::Bytes(_) | ResponsePart::End => {
                let current = self.current.as_mut().ok_or(PortError::Closed)?;
                if !req.committed || current.request != req.id {
                    return Err(PortError::Stale);
                }
                current.page.vm()?.set_task_clock(self.now)?;
                let accepted = current.page.receive(&part)?;
                if let ResponsePart::Bytes(mut data) = part {
                    if accepted > data.len() {
                        return Err(PortError::Invalid);
                    }
                    if accepted < data.len() {
                        data.drain(..accepted);
                        req.waiting = Some(ResponsePart::Bytes(data))
                    }
                    Ok((true, accepted > 0))
                } else {
                    Ok((false, true))
                }
            }
            ResponsePart::Failed(_) | ResponsePart::Cancelled => Err(PortError::Io),
        }
    }
    fn dispatch_page_navigation(&mut self) -> PortResult<bool> {
        if self.observe_local_navigation()? {
            return Ok(true);
        }
        if let Some(doc) = &self.current
            && let Some((nav, target)) = doc.client.take_pinned_navigation()?
        {
            self.admit(nav, Initiator::PageQueue(target))?;
            return Ok(true);
        }
        Ok(false)
    }
    fn advance(
        &mut self,
        viewport: Viewport,
        text: Option<&NativeTextBackend>,
    ) -> PortResult<bool> {
        // Drain a native click before polling the former request, even if
        // its response head became available while the event was dispatched.
        if self.dispatch_page_navigation()? {
            return Ok(true);
        }
        let mut work = false;
        if let Some(mut pending) = self.pending.take() {
            match self.receive(&mut pending, viewport, text) {
                Ok((keep, progress)) => {
                    work = progress;
                    if keep {
                        self.pending = Some(pending)
                    }
                }
                Err(_) => {
                    self.retry = Some(FailedNavigation {
                        input: pending.input.clone(),
                        target: pending.target.clone(),
                        source: pending.source.clone(),
                    });
                    self.notify(pending.id, Kind::Failed, pending.input.url.to_string(), 0);
                    if pending.committed
                        && let Some(c) = &mut self.current
                    {
                        c.complete = true
                    }
                }
            }
        }
        if !self.events.is_empty() {
            return Ok(true);
        }
        if let Some(doc) = &mut self.current {
            doc.page.vm()?.set_task_clock(self.now)?;
            work |= doc.page.pump(self.now)?;
        }
        if self.dispatch_page_navigation()? {
            return Ok(true);
        }
        if let Some(doc) = &mut self.current {
            let href = doc
                .client
                .history()?
                .current()
                .map(|u| u.to_string())
                .ok_or(PortError::Closed)?;
            if href != doc.url {
                doc.url = href.clone();
                let request = doc.request;
                self.notify(request, Kind::Fragment, href, 0);
            } else if doc.page.complete() && !doc.complete {
                doc.complete = true;
                let (request, url, status) = (doc.request, doc.url.clone(), doc.status);
                self.notify(request, Kind::Complete, url, status);
            }
        }
        Ok(work)
    }
    pub fn step(
        &mut self,
        now: u64,
        viewport: Viewport,
        text: Option<&NativeTextBackend>,
    ) -> PortResult<Observation> {
        if now < self.now {
            return Err(PortError::Invalid);
        }
        self.now = now;
        let progress = if self.events.is_empty() {
            self.advance(viewport, text)?
        } else {
            false
        };
        let mut event = self.events.pop_front().unwrap_or(Observation {
            kind: Kind::None,
            request: 0,
            generation: self.generation(),
            http_status: 0,
            url: String::new(),
            active: false,
            work: false,
        });
        event.active = self.pending.is_some() || self.current.is_some() || !self.events.is_empty();
        event.work = progress || !self.events.is_empty();
        Ok(event)
    }
}
