//! Document-thread URL loading. A pending request and its client have a
//! distinct lifetime from both the visible page and the next admitted realm.
//! The UI never drives parsing and a failed candidate never revokes a page.
mod page;
mod restoration;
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
pub use restoration::CachedViews;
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
    Downloading,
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
    pub views: CachedViews,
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
    pub scripting: bool,
    pub images: Option<&'a domport_core::layout::ImageBackend>,
    pub assets: Option<crate::lifecycle::AssetHandlers>,
    pub native_scroll: bool,
}
// A partial response can replace the initiating document before its
// body fails. Keep the original network policy, never the old VM or grants.
struct PageSource {
    url: String,
    headers: Headers,
}
enum PackageEntry {
    Open,
    Navigate {
        headers: Headers,
        target: Option<EntryKey>,
    },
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
    eligible: bool,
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
    pub(crate) apps: crate::sources::Registry,
    opening: Option<crate::sources::Opening>,
    retry_app: Option<String>,
    pub(crate) images: Option<domport_core::layout::ImageBackend>,
    pub(crate) assets: Option<crate::lifecycle::AssetHandlers>,
    parked: Option<Committed>,
    restoring: Option<restoration::Resume>,
    pub(crate) cache_enabled: bool,
    surface: SurfaceId,
    next_request: RequestId,
    generations: Rc<Cell<Generation>>,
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
pub(crate) fn attachment(headers: &Headers) -> bool {
    header(headers, "content-disposition").is_some_and(|v| {
        v.split(';')
            .next()
            .unwrap_or("")
            .trim()
            .eq_ignore_ascii_case("attachment")
    })
}
fn displayable(headers: &Headers) -> bool {
    if attachment(headers) {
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
            images: None,
            assets: None,
            parked: None,
            restoring: None,
            cache_enabled: false,
            surface,
            apps: Default::default(),
            opening: None,
            retry_app: None,
            next_request: 1,
            generations: Rc::new(Cell::new(0)),
            pending: None,
            current: None,
            settings: None,
            retry: None,
            events: VecDeque::new(),
            now: 0,
        }
    }
    pub fn configure(&mut self, settings: Settings) -> PortResult<()> {
        // The first explicit URL can interrupt an installed document while
        // it is opening. Its signed transfer owns a separate pinned profile.
        // Never swap an in-use Web profile, including on a cached restore.
        if self.restoring.is_some()
            || self.pending.as_ref().is_some_and(|pending| {
                pending.client.installed.is_none() || self.settings.is_some()
            })
        {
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
        // Profiles may have different trust anchors or storage even when
        // their account labels match. Never move cached pages across them.
        self.parked = None;
        if let Some(current) = &mut self.current {
            current.eligible = false;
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
        self.page().map_or(0, Page::presentation)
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
        self.opening = None;
        self.retry_app = None;
        self.restoring = None;
        self.parked = None;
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
            views: Default::default(),
        });
    }
    fn history(&self) -> PortResult<History> {
        self.current
            .as_ref()
            .map(|doc| doc.client.history())
            .unwrap_or_else(|| Ok(History::default()))
    }
    pub fn cancel(&mut self, id: RequestId) -> PortResult<()> {
        if self
            .opening
            .as_ref()
            .is_some_and(|r| id == 0 || r.request == id)
        {
            let old = self.opening.take().ok_or(PortError::Stale)?;
            self.notify(old.request, Kind::Cancelled, old.app.root(), 0);
            return Ok(());
        }
        if self
            .restoring
            .as_ref()
            .is_some_and(|r| id == 0 || r.request == id)
        {
            let discarded = self.restoring.take().unwrap();
            self.notify(discarded.request, Kind::Cancelled, discarded.url, 0);
            return Ok(());
        }
        // EOF retires the document transfer, but an async script, child,
        // stylesheet or image can still own a pending load event.
        if self.pending.is_none()
            && let Some(current) = self.current.as_mut()
            && (id == 0 || current.request == id)
            && !current.complete
            && !current.page.complete()
        {
            current.complete = true;
            current.eligible = false;
            current.page.abort_loading()?;
            let (request, url) = (current.request, current.url.clone());
            self.notify(request, Kind::Cancelled, url, 0);
            return Ok(());
        }
        if id != 0 && self.pending.as_ref().is_none_or(|r| r.id != id) {
            return Err(PortError::Stale);
        }
        if let Some(old) = self.pending.take() {
            if old.committed
                && let Some(current) = &mut self.current
            {
                current.complete = true;
                current.eligible = false;
                current.page.abort_loading()?;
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
        if let Some(id) = self.retry_app.clone() {
            return self.open_app(&id);
        }
        let Some(failure) = &self.retry else {
            return self.start(self.history()?.traversal(0)?, true);
        };
        let mut input = failure.input.clone();
        if let Some(key) = &failure.target {
            input.action = self.history()?.resolve(key)?;
        }
        self.admit(input, Initiator::Retry(failure.source.clone()))
    }
    pub(crate) fn installed(&self) -> Option<&Rc<crate::sources::Bound>> {
        self.current.as_ref()?.client.installed.as_ref()
    }
    pub fn open_app(&mut self, app_id: &str) -> PortResult<RequestId> {
        // Drain a synchronous location change before admitting this request.
        // Otherwise the older fragment could retire the new opening.
        self.observe_local_navigation()?;
        if self.events.len() > 256 {
            return Err(PortError::Quota);
        }
        let app = self.apps.get(app_id)?;
        let id = self.request_id()?;
        let owner = DocumentId {
            surface: self.surface,
            generation: self.generation_id()?,
        };
        let opening = crate::sources::Opening::new(id, owner, app)?;
        self.cancel(0)?;
        if let Some(current) = &self.current {
            current.client.supersede_queued_navigations();
        }
        self.retry = None;
        self.retry_app = None;
        if opening.downloading() {
            self.notify(id, Kind::Downloading, opening.app.root(), 0)
        }
        self.opening = Some(opening);
        Ok(id)
    }
    fn start_installed(
        &mut self,
        id: RequestId,
        owner: DocumentId,
        selection: crate::sources::Selection,
        input: Navigation,
        entry: PackageEntry,
    ) -> PortResult<RequestId> {
        let (initial, headers, target) = match entry {
            PackageEntry::Open => (true, vec![], None),
            PackageEntry::Navigate { headers, target } => (false, headers, target),
        };
        let binding = selection.bind(owner, initial);
        let (policy, client) = binding.connect(input.url.as_str(), headers)?;
        let mut resource = input.resource(owner, id);
        resource.request.lease = Some(selection.lease.identity());
        client.start(resource)?;
        self.cancel(0)?;
        self.notify(id, Kind::Start, input.url.to_string(), 0);
        self.pending = Some(Pending {
            source: None,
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
    /// A fragment supersedes a queued traversal or a provisional response.
    /// It must not stop the visible document's committed HTML stream.
    fn cancel_provisional(&mut self) -> PortResult<()> {
        if self.opening.is_some()
            || self.restoring.is_some()
            || self.pending.as_ref().is_some_and(|p| !p.committed)
        {
            self.cancel(0)?;
        }
        Ok(())
    }
    fn observe_local_navigation(&mut self) -> PortResult<bool> {
        if !self
            .current
            .as_ref()
            .is_some_and(|doc| doc.client.take_local_navigation())
        {
            return Ok(false);
        }
        self.cancel_provisional()?;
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
        self.retry_app = None;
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
        // Only fresh actions from the installed document can inherit its
        // pinned package. A retry represents an ordinary network request.
        let from_page = queued || matches!(initiator, Initiator::History);
        self.observe_local_navigation()?;
        self.retry_app = None;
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
            if input.same_document(current) && (from_page || c.client.installed.is_none()) {
                let replace = input.action == Action::Replace || input.url == *current;
                history.state_change(owner, input.url.clone(), None, replace)?;
                local = true
            } else if let Action::Traverse(delta) = input.action {
                local = history.traverse_local(owner, delta)?;
            }
        }
        if local {
            self.cancel_provisional()?;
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
        if self.restoring.is_some() {
            self.cancel(0)?
        }
        if let Action::Traverse(delta) = input.action
            && self.queue_restore(id, delta, &mut history, &input)?
        {
            // A cached traversal is an admitted navigation too. Do not let
            // older page actions win the race against restore_previous.
            if !queued && let Some(current) = &self.current {
                current.client.supersede_queued_navigations();
            }
            return Ok(id);
        }
        let generation = self.generation_id()?;
        let owner = DocumentId {
            surface: self.surface,
            generation,
        };
        // Resolve the history slot once for both source types. In particular
        // a script may have moved the cursor since it queued a reload.
        let target = match &initiator {
            Initiator::PageQueue(key) => key.clone(),
            _ => history.pin(&input.action)?,
        };
        if from_page
            && let Some(binding) = self.installed()
            && binding.package.internal(&input)?
        {
            let headers = self
                .current
                .as_ref()
                .map_or_else(Vec::new, |c| c.headers.clone());
            let request = self.start_installed(
                id,
                owner,
                binding.package.clone(),
                input,
                PackageEntry::Navigate { headers, target },
            )?;
            if !queued && let Some(current) = &self.current {
                current.client.supersede_queued_navigations();
            }
            self.retry = None;
            return Ok(request);
        }
        let settings = self.settings.as_ref().ok_or(PortError::Closed)?;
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
        let installed = pending.client.installed.as_ref();
        let (policy, client, scripting) = if let Some(binding) = installed {
            let (policy, client) = binding.connect(&url, headers.clone())?;
            (policy, Rc::new(client), true)
        } else {
            let settings = self.settings.as_ref().ok_or(PortError::Closed)?;
            let policy = DocumentPolicy::web(id, &url, &settings.account)?;
            let client = settings
                .profile
                .connect(policy.clone(), &url, headers.clone())?;
            (policy, Rc::new(client), settings.scripting)
        };
        let first = installed.is_some_and(|b| b.is_initial());
        let mut history = if first {
            History::default()
        } else {
            self.history()?
        };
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
            images: self.images.as_ref(),
            assets: self.assets.clone(),
            native_scroll: false,
            generations: self.generations.clone(),
            scripting,
        };
        let page = Page::new(
            policy,
            client.clone(),
            &url,
            headers.clone(),
            pending.id,
            host,
        )?;
        if first {
            self.parked = None
        }
        let park = self.leave_current(
            !first && matches!(effective.action, Action::Push | Action::Traverse(_)),
        );
        let eligible = installed.is_none() && restoration::eligible(&headers, status, &effective);
        self.current = Some(Committed {
            page,
            headers,
            client,
            request: pending.id,
            status,
            url: url.clone(),
            complete: false,
            eligible,
            dispose: vec![],
        });
        pending.input = effective;
        pending.target = committed_target;
        pending.committed = true;
        self.notify(pending.id, Kind::Commit, url, status);
        self.events.back_mut().unwrap().views.park = park;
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
    fn reject_startup(&mut self) -> PortResult<()> {
        let current = self.current.as_mut().ok_or(PortError::Closed)?;
        let binding = current.client.installed.clone().ok_or(PortError::Invalid)?;
        binding.fail_startup()?;
        current.complete = true;
        current.client.cancel_all();
        let request = current.request;
        let url = current.url.clone();
        self.notify(request, Kind::Failed, url, 0);
        if self.pending.as_ref().is_some_and(|p| p.id == request) {
            self.pending = None;
        }
        // An intervening host request always has priority.
        if self.pending.is_some() || self.opening.is_some() || self.restoring.is_some() {
            return Ok(());
        }
        self.retry_app = Some(binding.package.lease.manifest().app.clone());
        if binding.package.lease.role() != crate::versions::Role::Staged {
            return Ok(());
        }
        let owner = DocumentId {
            surface: self.surface,
            generation: self.generation_id()?,
        };
        let selection = match binding.fallback(owner) {
            Err(PortError::NotFound) => return Ok(()),
            other => other?,
        };
        let input = selection.entry()?;
        let next = self.request_id()?;
        self.start_installed(next, owner, selection, input, PackageEntry::Open)?;
        self.retry_app = None;
        Ok(())
    }
    fn observe_state_change(&mut self) -> PortResult<bool> {
        let Some(doc) = &mut self.current else {
            return Ok(false);
        };
        let href = doc
            .client
            .history()?
            .current()
            .map(|u| u.to_string())
            .ok_or(PortError::Closed)?;
        if href == doc.url {
            return Ok(false);
        }
        doc.url = href.clone();
        let request = doc.request;
        self.notify(request, Kind::Fragment, href, 0);
        Ok(true)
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
        // A script can push an entry while the host is handling Start.
        // Report that same-document change before resolving any traversal.
        if self.observe_state_change()? {
            return Ok(true);
        }
        let mut work = false;
        if let Some(opening) = self.opening.take() {
            let request = opening.request;
            let attempt = opening.poll().and_then(|selected| {
                let Some(selected) = selected else {
                    return Ok(false);
                };
                let input = selected.entry()?;
                self.start_installed(
                    request,
                    opening.document,
                    selected,
                    input,
                    PackageEntry::Open,
                )?;
                Ok(true)
            });
            match attempt {
                Ok(false) => self.opening = Some(opening),
                Ok(true) => return Ok(true),
                Err(_) => {
                    self.retry_app = Some(opening.app.app_id().to_owned());
                    self.notify(request, Kind::Failed, opening.app.root(), 0);
                    return Ok(true);
                }
            }
        }
        if let Some(resume) = self.restoring.take() {
            self.restore_previous(resume, viewport)?;
            return Ok(true);
        }
        if let Some(mut pending) = self.pending.take() {
            match self.receive(&mut pending, viewport, text) {
                Ok((keep, progress)) => {
                    work = progress;
                    if keep {
                        self.pending = Some(pending)
                    }
                }
                Err(_) => {
                    if let Some(binding) = &pending.client.installed {
                        self.retry_app = Some(binding.package.lease.manifest().app.clone());
                    } else {
                        self.retry = Some(FailedNavigation {
                            input: pending.input.clone(),
                            target: pending.target.clone(),
                            source: pending.source.clone(),
                        });
                    }
                    self.notify(pending.id, Kind::Failed, pending.input.url.to_string(), 0);
                    if pending.committed
                        && let Some(c) = &mut self.current
                    {
                        c.complete = true;
                        c.eligible = false;
                        c.page.abort_loading()?;
                    }
                }
            }
        }
        if !self.events.is_empty() {
            return Ok(true);
        }
        if let Some(doc) = &mut self.current {
            if doc.client.installed.as_ref().is_some_and(|b| b.failed()) {
                return Ok(work);
            }
            let before = doc.page.identity();
            work |= doc.page.pump(self.now)?;
            if doc.page.identity() != before {
                // document.open retired the old client and parser. Old
                // navigation bytes can no longer be offered to this owner.
                self.pending = None;
                doc.client = doc.page.active_client();
                doc.complete = false;
                doc.eligible = false;
                let request = doc.request;
                let url = doc.url.clone();
                let status = doc.status;
                for dispose in doc.dispose.drain(..).rev() {
                    let _ = catch_unwind(AssertUnwindSafe(dispose));
                }
                self.parked = None;
                self.notify(request, Kind::Commit, url, status);
                return Ok(true);
            }
            if let Some(binding) = &doc.client.installed
                && binding.is_initial()
            {
                match doc.page.startup_result() {
                    Some(false) => {
                        self.reject_startup()?;
                        return Ok(true);
                    }
                    Some(true) if doc.page.complete() => {
                        binding.signal(LaunchSignal::Initialized, false)?
                    }
                    _ => (),
                }
            }
        }
        if self.dispatch_page_navigation()? || self.observe_state_change()? {
            return Ok(true);
        }
        if let Some(doc) = &mut self.current
            && doc.page.complete()
            && !doc.complete
        {
            doc.complete = true;
            let (request, url, status) = (doc.request, doc.url.clone(), doc.status);
            self.notify(request, Kind::Complete, url, status);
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
            views: Default::default(),
        });
        event.active = self.opening.is_some()
            || self.pending.is_some()
            || self.current.is_some()
            || !self.events.is_empty()
            || self.restoring.is_some();
        event.work = progress || !self.events.is_empty() || self.restoring.is_some();
        Ok(event)
    }
}
