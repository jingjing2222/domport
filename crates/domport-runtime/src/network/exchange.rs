use super::{
    Client, Options, cache,
    security::*,
    transport::{self, Connection, Event},
};
use crate::{
    contract::{Headers, PortError, PortResult, RequestId, Resource, ResponsePart},
    policy::{Realm, Reservation, Resource as Metric, network_url},
    storage::{Bucket, digest},
};
use std::{cell::RefCell, collections::VecDeque, rc::Rc, time::Instant};
use url::Url;

fn name_valid(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"!#$%&'*+-.^_\x60|~".contains(&c))
}
fn normalize(r: &mut Resource, options: &Options) -> PortResult<Url> {
    let req = &mut r.request;
    if !matches!(
        r.mode.as_str(),
        "same-origin" | "cors" | "no-cors" | "navigate"
    ) || !matches!(r.credentials.as_str(), "include" | "same-origin" | "omit")
        || !matches!(
            options.cache.as_str(),
            "" | "default" | "no-cache" | "no-store" | "only-if-cached" | "reload" | "force-cache"
        )
        || !matches!(
            options.redirect.as_str(),
            "" | "follow" | "error" | "manual"
        )
        || (options.cache == "only-if-cached" && r.mode != "same-origin")
        || (r.mode == "navigate" && !matches!(r.destination.as_str(), "document" | "iframe"))
        || (matches!(r.destination.as_str(), "module" | "font") && r.mode == "no-cors")
        || !name_valid(&req.method)
        || req.headers.len() > 256
        || req.body.len() > 16 << 20
    {
        return Err(PortError::Invalid);
    }
    match req.method.to_ascii_uppercase().as_str() {
        "CONNECT" | "TRACE" | "TRACK" => return Err(PortError::Denied),
        m @ ("GET" | "HEAD" | "POST" | "DELETE" | "OPTIONS" | "PUT") => req.method = m.into(),
        _ => {}
    }
    if (matches!(req.method.as_str(), "GET" | "HEAD") && !req.body.is_empty())
        || (r.mode == "no-cors" && !simple_method(&req.method))
    {
        return Err(PortError::Invalid);
    }
    let mut headers: Headers = vec![];
    let mut bytes = 0;
    for (mut key, value) in req.headers.drain(..) {
        key.make_ascii_lowercase();
        bytes += key.len() + value.len();
        if bytes > 65536
            || !name_valid(&key)
            || value.bytes().any(|b| matches!(b,0..=8|10..=31|127))
        {
            return Err(PortError::Invalid);
        }
        let value = value.trim_matches([' ', '\t']);
        if forbidden(&key, value) {
            return Err(PortError::Denied);
        }
        if let Some((_, last)) = headers.iter_mut().find(|(k, _)| *k == key) {
            last.push_str(", ");
            last.push_str(value)
        } else {
            headers.push((key, value.into()))
        }
    }
    if r.mode == "no-cors" && !unsafe_names(&headers).is_empty() {
        return Err(PortError::Denied);
    }
    req.headers = headers;
    let url = network_url(&req.url).or_else(|_| {
        let base = network_url(&r.base)?;
        let url = base.join(&req.url).map_err(|_| PortError::Invalid)?;
        network_url(url.as_str())
    })?;
    req.url = url.to_string();
    Ok(url)
}

/// The resource graph matches author request fields. Keep the dynamic
/// network fields here, including HttpOnly cookies scoped to the target,
/// and expose only a decision to the graph. No cookie bytes enter traces.
pub(crate) struct Variant {
    owner: super::Queue,
    source: Url,
    hops: RefCell<Vec<Hop>>,
}
struct Hop {
    cache: Option<(Bucket, u64)>,
    cookies: Option<CookieVariant>,
}
struct CookieVariant {
    jar: super::cookies::Jar,
    url: Url,
    same_site: bool,
    safe_navigation: bool,
    hash: String,
}

impl Variant {
    pub(crate) fn current(&self) -> bool {
        let hops = self.hops.borrow();
        self.owner.at(&self.source) && !hops.is_empty() && hops.iter().all(Hop::current)
    }
}
impl Hop {
    fn current(&self) -> bool {
        self.cache
            .as_ref()
            .is_none_or(|(bucket, epoch)| bucket.http_epoch() == Ok(*epoch))
            && self.cookies.as_ref().is_none_or(|cookies| {
                cookies
                    .jar
                    .header(
                        &cookies.url,
                        false,
                        cookies.same_site,
                        cookies.safe_navigation,
                    )
                    .is_ok_and(|value| digest(value) == cookies.hash)
            })
    }
}

pub(super) struct Exchange {
    pub(super) frame: Option<Box<super::FrameSource>>,
    variant: Option<Rc<Variant>>,
    r: Resource,
    opts: Options,
    url: Url,
    referrer_source: Url,
    initiator: Option<Box<super::FrameInitiator>>,
    cache_epoch: Option<u64>,
    redirects: u8,
    tainted: bool,
    cors: bool,
    opaque: bool,
    cookies: bool,
    cross_site: bool,
    preflight: Option<Vec<String>>,
    effective: Headers,
    connection: Option<Connection>,
    observed: Option<Instant>,
    headers_at: Option<Instant>,
    replay: VecDeque<Event>,
    ready: VecDeque<ResponsePart>,
    cache_key: Option<cache::Key>,
    previous: Option<cache::Entry>,
    storing: Option<cache::Entry>,
    from_cache: bool,
    worker: Option<super::service::Job>,
    guard: Option<(ResponsePart, Vec<u8>)>,
    bytes: u64,
    charges: Vec<Reservation>,
    _slot: Reservation,
    _body: Reservation,
}
impl Exchange {
    #[cfg(test)]
    pub(super) fn transport_finished(&self) -> bool {
        self.connection.as_ref().is_some_and(Connection::finished)
    }
    pub(super) fn variant(&mut self, client: &Client) -> Rc<Variant> {
        let variant = Rc::new(Variant {
            owner: client.queue(),
            source: self.referrer_source.clone(),
            hops: RefCell::new(vec![self.hop(client)]),
        });
        self.variant = Some(variant.clone());
        variant
    }
    fn hop(&self, client: &Client) -> Hop {
        let cache = client
            .areas
            .as_ref()
            .zip(self.cache_epoch)
            .map(|(areas, epoch)| (areas.http.clone(), epoch));
        let cookies = self.cookies.then(|| CookieVariant {
            jar: super::cookies::Jar::for_url(&client.profile, &client.namespace, &self.url),
            url: self.url.clone(),
            same_site: !self.cross_site,
            safe_navigation: self.top()
                && matches!(self.r.request.method.as_str(), "GET" | "HEAD" | "OPTIONS"),
            hash: digest(one(&self.effective, "cookie").unwrap_or_default()),
        });
        Hop { cache, cookies }
    }
    pub fn beacon(mut self) -> bool {
        if self.preflight.is_some() {
            return false;
        }
        if let Some(connection) = self.connection.take() {
            connection.detach();
            true
        } else {
            false
        }
    }
    pub(super) fn navigation(
        &self,
        action: crate::navigation::Action,
    ) -> PortResult<crate::navigation::Navigation> {
        if !self.top() {
            return Err(PortError::Invalid);
        }
        let q = &self.r.request;
        Ok(crate::navigation::Navigation {
            url: self.url.clone(),
            action,
            method: q.method.clone(),
            headers: q.headers.clone(),
            body: q.body.clone(),
            form: self.opts.form,
        })
    }
    pub(super) fn locally_served(&self) -> bool {
        self.from_cache
    }
    pub fn id(&self) -> RequestId {
        self.r.request.id
    }
    pub fn new(
        c: &Client,
        mut r: Resource,
        mut opts: Options,
        initiator: Option<Box<super::FrameInitiator>>,
    ) -> PortResult<Self> {
        let url = normalize(&mut r, &opts)?;
        let slot = c.policy.budget().reserve(Metric::PendingRequests, 1)?;
        let body = c
            .policy
            .budget()
            .reserve(Metric::ResponseBytes, r.request.body.len() as u64)?;
        let referrer_source = if let Some(child) = &initiator {
            if r.mode != "navigate" || r.destination != "iframe" || opts.cache != "no-store" {
                return Err(PortError::Invalid);
            }
            // The element's referrerpolicy applied to the initial load.
            // Subsequent child navigations use the active document's policy.
            opts.referrer_policy = referrer_policy(&child.headers).unwrap_or_default().into();
            opts.form = child.form;
            child.source.clone()
        } else {
            if opts.referrer_policy.is_empty() {
                opts.referrer_policy = referrer_policy(&c.headers).unwrap_or_default().into()
            }
            c.document_url()?
        };
        let mut item = Self {
            frame: None,
            variant: None,
            r,
            opts,
            url,
            referrer_source,
            initiator,
            cache_epoch: None,
            redirects: 0,
            tainted: false,
            cors: false,
            opaque: false,
            cookies: false,
            cross_site: false,
            preflight: None,
            effective: vec![],
            connection: None,
            observed: None,
            headers_at: None,
            replay: VecDeque::new(),
            ready: VecDeque::new(),
            cache_key: None,
            previous: None,
            storing: None,
            from_cache: false,
            worker: None,
            guard: None,
            bytes: 0,
            charges: vec![],
            _slot: slot,
            _body: body,
        };
        if let Err(reason) = item.begin(c) {
            item.fail(reason)
        }
        Ok(item)
    }
    fn origin<'a>(&'a self, c: &'a Client) -> &'a str {
        if self.tainted {
            "null"
        } else {
            self.initiator
                .as_ref()
                .map_or(&c.policy.principal().origin, |child| &child.origin)
        }
    }
    fn exposes_web(&self) -> bool {
        matches!(self.r.destination.as_str(), "fetch" | "xhr")
    }
    fn top(&self) -> bool {
        self.r.destination == "document" && self.r.mode == "navigate"
    }
    fn fail(&mut self, reason: String) {
        self.connection = None;
        self.replay.clear();
        self.ready.clear();
        self.ready.push_back(ResponsePart::Failed(reason))
    }
    fn begin(&mut self, c: &Client) -> Result<(), String> {
        let (principal, policies) = self
            .initiator
            .as_ref()
            .map_or((&c.policy.principal().origin, &c.headers), |child| {
                (&child.origin, &child.headers)
            });
        let remote = *principal != self.url.origin().ascii_serialization();
        if (self.referrer_source.scheme() == "https"
            || c.source.scheme() == "https"
            || c.ancestors.iter().any(|a| a.scheme() == "https"))
            && self.url.scheme() != "https"
            && !self.top()
        {
            return Err("mixed content".into());
        }
        if remote
            && (self.r.mode == "same-origin"
                || matches!(self.r.destination.as_str(), "worker" | "serviceworker"))
        {
            return Err("same origin required".into());
        }
        if self.opts.form {
            let mut form = self.r.clone();
            form.destination = "form".into();
            external(
                policies,
                principal,
                &self.url,
                &form,
                &self.opts,
                self.redirects != 0,
            )?;
        }
        // The owner still decides which frames it can embed, including
        // redirect targets. Response frame-ancestors also uses this owner.
        external(
            &c.headers,
            &c.policy.principal().origin,
            &self.url,
            &self.r,
            &self.opts,
            self.redirects != 0,
        )?;
        self.cors |= remote && self.r.mode == "cors";
        self.opaque |= remote && self.r.mode == "no-cors";
        if self.opaque && !self.r.integrity.is_empty() {
            return Err("integrity requires a readable response".into());
        }
        // The owner and its ancestors are the entire chain above the
        // initiating child. Include the child on every hop.
        let identified = c.areas.is_some() && principal != "null";
        self.cross_site |= !c.same_site(&self.url)
            || self.initiator.as_ref().is_some_and(|child| {
                child.origin == "null" || !super::cookies::same_site(&child.source, &self.url)
            });
        self.cookies = identified
            && (self.r.credentials == "include"
                || (self.r.credentials == "same-origin" && !remote && !self.cors && !self.opaque));
        let req = &self.r.request;
        let mut h = req.headers.clone();
        let names = unsafe_names(&h);
        if self.cookies {
            let safe = self.top() && matches!(req.method.as_str(), "GET" | "HEAD" | "OPTIONS");
            let value = c
                .jar(&self.url)
                .and_then(|jar| jar.header(&self.url, false, !self.cross_site, safe))
                .map_err(|_| "cookie store")?;
            if !value.is_empty() {
                h.push(("cookie".into(), value))
            }
        }
        if self.cors || !matches!(req.method.as_str(), "GET" | "HEAD") {
            let redact = self.initiator.is_some()
                && match self.opts.referrer_policy.as_str() {
                    "no-referrer" => true,
                    "same-origin" => remote,
                    _ => false,
                };
            let origin = if redact { "null" } else { self.origin(c) };
            h.push(("origin".into(), origin.into()));
        }
        if identified
            && let Some(v) = referrer(&self.referrer_source, &self.url, &self.opts.referrer_policy)
        {
            h.push(("referer".into(), v))
        }
        self.effective = h;
        self.previous = None;
        self.storing = None;
        self.cache_key = None;
        self.from_cache = false;
        if self.cors && (!simple_method(&req.method) || !names.is_empty()) {
            if c.profile.offline.get() {
                return Err("offline".into());
            }
            let mut options = vec![
                ("origin".into(), self.origin(c).into()),
                ("access-control-request-method".into(), req.method.clone()),
            ];
            if !names.is_empty() {
                options.push(("access-control-request-headers".into(), names.join(",")))
            }
            self.preflight = Some(names);
            self.connection = Some(
                transport::start(&c.profile.http, "OPTIONS", &self.url, &options, &[])
                    .map_err(|_| "request")?,
            );
            Ok(())
        } else {
            self.send(c)
        }
    }
    fn send(&mut self, c: &Client) -> Result<(), String> {
        // The selected origin, redirect policy and CSP have already been
        // checked by begin. A redirect is a network decision, never a new
        // way to borrow the entry's package authority. A child form still
        // targets an iframe, even for GET to the exact URL of a signed page.
        if self.redirects == 0
            && !self.opts.form
            && let Some((lease, file)) = c
                .static_asset(&self.url, &self.r)
                .map_err(|_| "unsigned or missing asset")?
        {
            let connection =
                transport::local(lease.clone(), file, c.policy.budget()).map_err(|error| {
                    match error {
                        PortError::Quota => "response quota",
                        _ => "local read",
                    }
                })?;
            if self.r.destination == "iframe" {
                self.frame = Some(Box::new(super::FrameSource {
                    parent: c.policy.id(),
                    url: self.url.clone(),
                    lease,
                }));
            }
            self.from_cache = true;
            self.connection = Some(connection);
            return Ok(());
        }
        self.worker = c
            .intercept(&self.url, &self.r)
            .map_err(|_| "service worker")?;
        if self.worker.is_some() {
            return Ok(());
        }
        self.direct_send(c)
    }
    fn direct_send(&mut self, c: &Client) -> Result<(), String> {
        let req = &self.r.request;
        let mode = self.opts.cache.as_str();
        if req.method == "GET"
            && mode != "no-store"
            && cache::can_lookup(&req.headers)
            && let Some(areas) = &c.areas
        {
            let key = cache::key(&self.r, &self.url, &self.effective);
            self.cache_epoch = areas.http.http_epoch().ok();
            self.cache_key = Some(key.clone());
            if mode != "reload"
                && let Some(mut cached) = cache::Entry::load(&areas.http, &key)
            {
                if cached.reusable(mode) && !cache::has(&req.headers, "no-cache") {
                    self.from_cache = true;
                    self.replay
                        .push_back(Event::Head(cached.status, cached.headers));
                    if !cached.body.is_empty() {
                        self.replay
                            .push_back(Event::Bytes(std::mem::take(&mut cached.body)))
                    }
                    self.replay.push_back(Event::End);
                    return Ok(());
                }
                if cached.validators(&mut self.effective) {
                    self.previous = Some(cached)
                }
            }
        }
        if mode == "only-if-cached" {
            return Err("cache miss".into());
        }
        if c.profile.offline.get() {
            return Err("offline".into());
        }
        self.connection = Some(
            transport::start(
                &c.profile.http,
                &req.method,
                &self.url,
                &self.effective,
                &req.body,
            )
            .map_err(|_| "request")?,
        );
        Ok(())
    }
    fn redirect(
        &mut self,
        c: &Client,
        status: u16,
        h: &Headers,
        location: &str,
    ) -> Result<(), String> {
        if self.opts.redirect == "error"
            || self.redirects >= 20
            || self.r.destination == "serviceworker"
        {
            return Err("redirect".into());
        }
        self.connection = None;
        if self.opts.redirect == "manual" {
            self.ready.push_back(ResponsePart::Head {
                status: 0,
                final_url: String::new(),
                headers: vec![],
            });
            self.ready.push_back(ResponsePart::End);
            return Ok(());
        }
        let next = self.url.join(location).map_err(|_| "invalid location")?;
        let mut next = network_url(next.as_str()).map_err(|_| "unsupported redirect")?;
        if !location.contains('#') {
            next.set_fragment(self.url.fragment())
        }
        let req = &mut self.r.request;
        if (matches!(status, 301 | 302) && req.method == "POST")
            || (status == 303 && !matches!(req.method.as_str(), "GET" | "HEAD"))
        {
            req.method = "GET".into();
            req.body.clear();
            req.headers.retain(|(k, _)| {
                !matches!(
                    k.as_str(),
                    "content-encoding" | "content-language" | "content-location" | "content-type"
                )
            });
        }
        if self.url.origin() != next.origin() {
            req.headers.retain(|(k, _)| k != "authorization");
            self.tainted |= self.url.origin().ascii_serialization() != self.origin(c);
        }
        if let Some(value) = referrer_policy(h) {
            self.opts.referrer_policy = value.into()
        }
        self.replay.clear();
        self.redirects += 1;
        self.url = next;
        self.begin(c)?;
        if let Some(variant) = &self.variant {
            let mut hops = variant.hops.borrow_mut();
            if !hops.is_empty() {
                hops.push(self.hop(c));
            }
        }
        Ok(())
    }

    fn head(&mut self, c: &Client, mut status: u16, mut h: Headers) -> Result<(), String> {
        if let Some(names) = self.preflight.take() {
            self.connection = None;
            if !(200..300).contains(&status) || !preflight(&self.r, self.origin(c), &names, &h) {
                return Err("CORS preflight".into());
            }
            return self.send(c);
        }
        // Process unsafe methods before redirect rewriting, even when the
        // original request was no-store or its response is opaque to JS.
        if (200..400).contains(&status)
            && !self.from_cache
            && !matches!(
                self.r.request.method.as_str(),
                "GET" | "HEAD" | "OPTIONS" | "TRACE"
            )
            && let Some(areas) = &c.areas
        {
            cache::invalidate(&areas.http, &self.url, &h).map_err(|_| "cache invalidation")?;
        }
        if self.cookies && !self.from_cache {
            let jar = c.jar(&self.url).map_err(|_| "cookie store")?;
            for raw in values(&h, "set-cookie") {
                jar.set(&self.url, raw, false, !self.cross_site || self.top())
                    .map_err(|_| "cookie store")?;
            }
        }
        if status == 304
            && let Some(mut previous) = self.previous.take()
        {
            previous.update(&h);
            status = previous.status;
            h = previous.headers;
            self.connection = None;
            if !previous.body.is_empty() {
                self.replay.push_back(Event::Bytes(previous.body))
            }
            self.replay.push_back(Event::End)
        }
        // Check before redirect and CORS filtering. No later hop can
        // reinstate reuse forbidden by an earlier response.
        if let Some(variant) = &self.variant
            && !cache::allows_reuse(&h)
        {
            variant.hops.borrow_mut().clear();
        }
        if self.cors && !cors(&h, self.origin(c), self.r.credentials == "include") {
            return Err("CORS".into());
        }
        if matches!(status, 301 | 302 | 303 | 307 | 308) && values(&h, "location").next().is_some()
        {
            let location = one(&h, "location").ok_or("ambiguous redirect")?;
            return self.redirect(c, status, &h, location);
        }
        let dest = self.r.destination.as_str();
        if dest == "iframe" && !frame_allowed(&h, &self.url, &c.source, &c.ancestors) {
            return Err("frame ancestor".into());
        }
        if self.opaque
            && let Some(rule) = one(&h, "cross-origin-resource-policy")
            && (rule == "same-origin" || rule == "same-site" && self.cross_site)
        {
            return Err("cross-origin resource policy".into());
        }
        if !mime_allowed(dest, &h) {
            return Err("MIME".into());
        }
        if !self.from_cache
            && let Some(key) = &self.cache_key
            && let Some(areas) = &c.areas
        {
            let entry = cache::Entry::new(status, &h);
            if entry.allowed() {
                self.storing = Some(entry)
            } else if (200..300).contains(&status) {
                key.remove(&areas.http);
            }
        }
        let hidden = self.opaque && self.exposes_web();
        let headers = if hidden {
            vec![]
        } else {
            exposed(
                &h,
                self.cors && self.exposes_web(),
                self.r.credentials == "include",
            )
        };
        let part = ResponsePart::Head {
            status: if hidden { 0 } else { status },
            final_url: if hidden {
                String::new()
            } else {
                self.url.to_string()
            },
            headers,
        };
        let code = matches!(dest, "script" | "module" | "worker" | "serviceworker");
        if !self.r.integrity.is_empty() || (code && c.policy.realm() == Realm::Installed) {
            self.guard = Some((part, Vec::new()))
        } else {
            self.ready.push_back(part)
        }
        Ok(())
    }
    fn bytes(&mut self, c: &Client, bytes: Vec<u8>) -> Result<(), String> {
        self.bytes = self.bytes.checked_add(bytes.len() as u64).ok_or("quota")?;
        if self.bytes > c.policy.budget().limits().bytes {
            return Err("response quota".into());
        }
        if let Some(entry) = self.storing.as_mut() {
            if entry.body.len() + bytes.len() > cache::MAX_ENTRY {
                self.storing = None;
                if let Some(key) = &self.cache_key
                    && let Some(areas) = &c.areas
                {
                    key.remove(&areas.http);
                }
            } else {
                entry.body.extend_from_slice(&bytes)
            }
        }
        let copies = (self.storing.is_some() as u64) + (self.guard.is_some() as u64);
        if copies != 0 {
            self.charges.push(
                c.policy
                    .budget()
                    .reserve(Metric::ResponseBytes, bytes.len() as u64 * copies)
                    .map_err(|_| "response quota")?,
            );
        }
        if let Some((_, pending)) = &mut self.guard {
            pending.extend_from_slice(&bytes)
        } else if !self.opaque || !self.exposes_web() {
            self.ready.push_back(ResponsePart::Bytes(bytes))
        }
        Ok(())
    }
    fn end(&mut self, c: &Client) -> Result<(), String> {
        self.connection = None;
        if let Some((head, bytes)) = self.guard.take() {
            if !integrity(&self.r.integrity, &bytes) {
                return Err("integrity".into());
            }
            if matches!(
                self.r.destination.as_str(),
                "script" | "module" | "worker" | "serviceworker"
            ) {
                c.policy
                    .check_script(self.url.as_str(), &bytes)
                    .map_err(|_| "script policy")?;
            }
            self.ready.push_back(head);
            if !bytes.is_empty() {
                self.ready.push_back(ResponsePart::Bytes(bytes))
            }
        }
        if let (Some(entry), Some(key), Some(areas)) =
            (self.storing.take(), &self.cache_key, &c.areas)
            && let Some(epoch) = self.cache_epoch
        {
            entry.save(&areas.http, key, epoch)
        }
        self.ready.push_back(ResponsePart::End);
        Ok(())
    }
    pub(super) fn received(&self, part: &ResponsePart) -> Instant {
        // Integrity-gated responses may release the original headers and
        // the end marker together. Retain the final hop's header time.
        match part {
            ResponsePart::Head { .. } => self.headers_at,
            _ => self.observed,
        }
        .unwrap_or_else(Instant::now)
    }
    pub fn next(&mut self, c: &Client) -> Option<ResponsePart> {
        if let Some(part) = self.ready.pop_front() {
            return Some(part);
        }
        if let Some(worker) = &mut self.worker {
            use super::service::Outcome;
            let result = worker.poll();
            if matches!(result, Ok(None)) {
                return None;
            }
            if let Some(worker) = self.worker.take() {
                c.service.retain(worker)
            }
            match result {
                Ok(Some(Outcome::Fallback)) => {
                    if let Err(reason) = self.direct_send(c) {
                        self.fail(reason);
                        return self.ready.pop_front();
                    }
                }
                Ok(Some(Outcome::Respond(status, h, bytes))) => {
                    self.from_cache = true;
                    self.replay.push_back(Event::Head(status, h));
                    if !bytes.is_empty() {
                        self.replay.push_back(Event::Bytes(bytes))
                    }
                    self.replay.push_back(Event::End)
                }
                _ => return Some(ResponsePart::Failed("service worker".into())),
            }
        }
        let (received, event) = self
            .replay
            .pop_front()
            .map(|event| (Instant::now(), event))
            .or_else(|| self.connection.as_mut()?.take())?;
        self.observed = Some(received);
        if matches!(event, Event::Head(..)) {
            self.headers_at = Some(received);
        }
        let result = match event {
            Event::Head(status, h) => self.head(c, status, h),
            Event::Bytes(bytes) => self.bytes(c, bytes),
            Event::End => self.end(c),
            Event::Failure(reason) => Err(reason.into()),
        };
        if let Err(message) = result {
            self.fail(message)
        }
        self.ready.pop_front()
    }
}
