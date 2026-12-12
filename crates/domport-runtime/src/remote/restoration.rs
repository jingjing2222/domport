//! One previous eligible page per surface. The SDK parks exactly the same
//! hierarchy as the document thread. A restore reuses both the VM and the
//! acknowledged scene but never reuses a native presentation generation.
use super::*;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CachedViews {
    /// Previous presentation to retain. Zero retires the outgoing hierarchy.
    pub park: Generation,
    /// Parked presentation to reactivate. Zero commits a fresh hierarchy.
    pub restore: Generation,
}
pub(super) struct Resume {
    pub request: RequestId,
    pub url: String,
    target: EntryKey,
}
pub(super) fn eligible(headers: &Headers, status: u16, nav: &Navigation) -> bool {
    if status != 200 || nav.method != "GET" || nav.form || !nav.body.is_empty() {
        return false;
    }
    let mut explicit = false;
    for word in headers
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case("cache-control"))
        .flat_map(|(_, value)| value.split(','))
    {
        let directive = word
            .trim()
            .split('=')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        match directive.as_str() {
            "no-store" | "no-cache" | "must-revalidate" => return false,
            "public" | "private" | "max-age" => explicit = true,
            _ => {}
        }
    }
    explicit
}
impl Controller {
    pub(super) fn leave_current(&mut self, preserve: bool) -> Generation {
        self.parked = None;
        let Some(mut previous) = self.current.take() else {
            return 0;
        };
        if self.cache_enabled
            && preserve
            && previous.eligible
            && previous.complete
            && previous.page.policy().realm() == crate::policy::Realm::Web
            && previous.page.cacheable()
            && previous.page.freeze(self.now).is_ok()
        {
            let generation = previous.page.presentation();
            self.parked = Some(previous);
            return generation;
        }
        previous.page.hide(self.now);
        0
    }

    pub(super) fn queue_restore(
        &mut self,
        request: RequestId,
        delta: i32,
        history: &mut History,
        nav: &Navigation,
    ) -> PortResult<bool> {
        let Some(cached) = &self.parked else {
            return Ok(false);
        };
        let policy = cached.page.policy();
        let target = history.pin(&nav.action)?.ok_or(PortError::Invalid)?;
        if !self.cache_enabled
            || !cached.eligible
            || policy.require_live().is_err()
            || policy.realm() != crate::policy::Realm::Web
            || self
                .settings
                .as_ref()
                .is_none_or(|settings| settings.account != policy.principal().account)
            || policy.principal().origin != nav.url.origin().ascii_serialization()
            || !history.traverse_local(cached.page.identity(), delta)?
        {
            return Ok(false);
        }
        if self.pending.is_some() {
            self.cancel(0)?
        }
        self.retry = None;
        let url = nav.url.to_string();
        self.notify(request, Kind::Start, url.clone(), 0);
        self.restoring = Some(Resume {
            request,
            url,
            target,
        });
        Ok(true)
    }
    pub(super) fn restore_previous(
        &mut self,
        resume: Resume,
        viewport: Viewport,
    ) -> PortResult<()> {
        // Preserve pushState changes made by the active page after Start.
        // The selected entry can move or disappear before we resume it.
        let mut history = self.history()?;
        let mut previous = self.parked.take().ok_or(PortError::Stale)?;
        let identity = previous.page.identity();
        let selected = match history.resolve(&resume.target) {
            Ok(Action::Traverse(delta)) => history.traverse_local(identity, delta)?,
            Err(PortError::Stale) | Ok(_) => false,
            Err(error) => return Err(error),
        };
        if !selected || previous.page.policy().require_live().is_err() {
            self.notify(resume.request, Kind::Cancelled, resume.url, 0);
            return Ok(());
        }
        let generation = self.generation_id()?;
        let restore = previous.page.presentation();
        let old = previous.url.clone();
        let status = previous.status;
        let request = resume.request;
        previous.client.restore_history(history)?;
        let park = self.leave_current(true);
        previous.page.restore(self.now, generation, viewport)?;
        if previous.url != resume.url {
            previous
                .page
                .vm()?
                .dispatch_location_change(&old, &resume.url, true)?;
        }
        debug_assert_eq!(identity, previous.page.identity());
        previous.request = request;
        previous.url = resume.url.clone();
        self.current = Some(previous);
        self.notify(request, Kind::Commit, resume.url.clone(), status);
        self.events.back_mut().unwrap().views = CachedViews { park, restore };
        // Complete the new host navigation exactly once. The retained realm
        // stays complete: replaying DOMContentLoaded or load would run page
        // initialization again after its persisted pageshow.
        self.notify(request, Kind::Complete, resume.url, status);
        Ok(())
    }
}
