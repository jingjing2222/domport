use super::*;
use crate::{navigation::Navigation, network::Client};
use percent_encoding::percent_decode_str;
use url::Url;

// A successful gate pin owns a launch even before the first loader step.
// The initial document closes it when disposed. The fallback drop covers
// validation errors, cancellation and replacement while still provisional.
struct Launch {
    gate: Rc<dyn StartupGate>,
    document: DocumentId,
    lease: Lease,
    closed: Cell<bool>,
}
impl Launch {
    fn close(&self) -> PortResult<()> {
        if !self.closed.get() {
            self.gate
                .signal(self.document, &self.lease, LaunchSignal::Closed, false)?;
            self.closed.set(true);
        }
        Ok(())
    }
}
impl Drop for Launch {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

#[derive(Clone)]
pub(crate) struct Selection {
    launch: Rc<Launch>,
    app: Rc<Application>,
    pub lease: Lease,
    policy: Rc<ApplicationPolicy>,
}
fn asset_url(lease: &Lease, name: &str) -> PortResult<Url> {
    let m = lease.manifest();
    let mut u = Url::parse(&m.origin).map_err(|_| PortError::Invalid)?;
    u.set_path(&format!("{}{}", m.mount, name));
    Ok(u)
}

impl Selection {
    pub(super) fn new(
        app: Rc<Application>,
        document: DocumentId,
        lease: Lease,
    ) -> PortResult<Self> {
        let launch = Rc::new(Launch {
            gate: app.gate.clone(),
            document,
            lease: lease.clone(),
            closed: Cell::new(false),
        });
        let cfg = app.store.registration();
        if !lease.pinned_by(&app.store) {
            return Err(PortError::Denied);
        }
        let mut policy = ApplicationPolicy::new(&cfg.app, &cfg.channel, &cfg.origin, &app.account)?;
        for method in &cfg.registrations {
            policy.permit(method.key)?
        }
        for file in &lease.manifest().files {
            if !file.mime.starts_with("text/javascript;") {
                continue;
            }
            let url = asset_url(&lease, &file.path)?;
            let digest = config::digest(&file.sha256)?;
            for query in &file.queries {
                policy.pin_script(&format!("{url}{query}"), digest)?;
            }
        }
        Ok(Self {
            launch,
            app,
            lease,
            policy: Rc::new(policy),
        })
    }
    pub fn entry(&self) -> PortResult<Navigation> {
        Navigation::get(asset_url(&self.lease, &self.lease.manifest().entry)?.as_str())
    }
    pub fn internal(&self, navigation: &Navigation) -> PortResult<bool> {
        if navigation.method != "GET" || navigation.form {
            return Ok(false);
        }
        Ok(path(&self.lease, &navigation.url)?
            .is_some_and(|asset| asset.mime.starts_with("text/html;")))
    }
    pub fn bind(&self, document: DocumentId, initial: bool) -> Rc<Bound> {
        #[cfg(feature = "startup-probe")]
        crate::startup_probe::record(
            "selection",
            document.generation,
            self.lease.release().version as u64,
            Some(&self.lease.release().digest),
        );
        Rc::new(Bound {
            package: self.clone(),
            document,
            initial,
            extensions: RefCell::new(None),
            update: RefCell::new(
                self.app
                    .updater
                    .as_ref()
                    .filter(|_| initial)
                    .map(|u| u.entry(document.generation)),
            ),
            acknowledged: Cell::new(0),
            presented: Cell::new(false),
            initialized: Cell::new(false),
            failed: Cell::new(false),
        })
    }
}

pub(crate) struct Bound {
    pub package: Selection,
    document: DocumentId,
    initial: bool,
    update: RefCell<Option<updater::Entry>>,
    extensions: RefCell<Option<Rc<ExtensionSession>>>,
    acknowledged: Cell<Revision>,
    initialized: Cell<bool>,
    failed: Cell<bool>,
    presented: Cell<bool>,
}
impl Bound {
    pub fn is_initial(&self) -> bool {
        self.initial
    }
    pub fn startup_script(&self, document: DocumentId, source: Option<&Url>) -> bool {
        self.initial
            && self.document == document
            && !self.initialized.get()
            && source.is_none_or(|url| {
                path(&self.package.lease, url)
                    .ok()
                    .flatten()
                    .is_some_and(|asset| asset.mime.starts_with("text/javascript;"))
            })
    }
    pub fn failed(&self) -> bool {
        self.failed.get()
    }
    pub fn fail_startup(&self) -> PortResult<()> {
        if !self.initial || self.initialized.get() || self.failed.get() {
            return Err(PortError::Stale);
        }
        self.signal(LaunchSignal::Failed("startup-script".into()), false)?;
        self.failed.set(true);
        self.package.launch.closed.set(true);
        if let Some(session) = self.extensions.borrow_mut().take() {
            session.close()
        }
        Ok(())
    }
    /// Recovery admits only a compatible installed predecessor, once. A
    /// newer queued candidate must wait for the next explicit app entry.
    pub fn fallback(&self, document: DocumentId) -> PortResult<Selection> {
        if !self.failed() || self.package.lease.role() != versions::Role::Staged {
            return Err(PortError::NotFound);
        }
        let app = self.package.app.clone();
        let lease = app.gate.pin_fallback(document)?;
        let selection = Selection::new(app, document, lease)?;
        if selection.lease.role() == versions::Role::Staged
            || selection.lease.release().digest == self.package.lease.release().digest
        {
            return Err(PortError::NotFound);
        }
        Ok(selection)
    }
    pub fn connect(
        self: &Rc<Self>,
        url: &str,
        headers: Headers,
    ) -> PortResult<(DocumentPolicy, Client)> {
        let p = &self.package;
        let policy = p
            .policy
            .admit(self.document, &p.lease.identity(), &p.app.account)?;
        let mut client = p.app.profile.connect(policy.clone(), url, headers)?;
        client.installed = Some(self.clone());
        Ok((policy, client))
    }
    pub fn install(&self, policy: &DocumentPolicy, vm: &Rc<Vm<Document>>) -> PortResult<()> {
        let p = &self.package;
        let config = p.app.store.registration();
        policy.check_lease(&p.lease.identity())?;
        if self.document != vm.identity() {
            return Err(PortError::Stale);
        }
        let mut host = Host {
            principal: policy.principal().clone(),
            target: config.target,
            allow_test_probes: false,
            registrations: config.registrations.clone(),
            policy: None,
        };
        policy.bind(&mut host)?;
        let requirements = &p.lease.manifest().requires;
        host.check(requirements)?;
        if !requirements.features.is_empty() {
            // Install only generated methods. Author code runs later through
            // normal HTML parsing, CSP and the shared script scheduler.
            let session = ExtensionSession::install(vm, host, requirements)?;
            *self.extensions.borrow_mut() = Some(Rc::new(session));
        }
        Ok(())
    }
    pub fn extensions(&self) -> Option<Rc<ExtensionSession>> {
        self.extensions.borrow().clone()
    }
    pub fn resolve(
        &self,
        url: &Url,
        request: &Resource,
    ) -> PortResult<Option<(Lease, versions::Asset)>> {
        let p = &self.package;
        if request.request.document != self.document {
            return Err(PortError::Stale);
        }
        Ok(super::static_asset(&p.lease, url, request)?.map(|asset| (p.lease.clone(), asset)))
    }
    pub fn signal(&self, signal: LaunchSignal, body: bool) -> PortResult<()> {
        if !self.initial {
            return Ok(());
        }
        let launch = &self.package.launch;
        if matches!(signal, LaunchSignal::Closed) {
            return launch.close();
        }
        if launch.closed.get() || self.document != launch.document {
            return Err(PortError::Stale);
        }
        match &signal {
            LaunchSignal::Mounted(revision) if *revision <= self.acknowledged.get() => {
                return Err(PortError::Stale);
            }
            LaunchSignal::Initialized if self.initialized.get() => return Ok(()),
            LaunchSignal::Presented {
                revision,
                monotonic_ns,
            } => {
                if *revision == 0 || *revision != self.acknowledged.get() || *monotonic_ns == 0 {
                    return Err(PortError::Stale);
                }
                if !body || self.presented.get() {
                    return Ok(());
                }
            }
            _ => (),
        }
        launch
            .gate
            .signal(self.document, &launch.lease, signal.clone(), body)?;
        if let LaunchSignal::Mounted(revision) = signal {
            self.acknowledged.set(revision);
        }
        if matches!(signal, LaunchSignal::Initialized) {
            self.initialized.set(true);
        }
        if matches!(signal, LaunchSignal::Presented { .. }) {
            #[cfg(feature = "startup-probe")]
            if let LaunchSignal::Presented { monotonic_ns, .. } = signal {
                crate::startup_probe::record("body", self.document.generation, monotonic_ns, None);
            }
            self.presented.set(true);
            if let Some(entry) = self.update.borrow_mut().as_mut() {
                // A transient update problem cannot fail a valid launch.
                let _ = entry.presented(self.document.generation, true);
            }
        }
        Ok(())
    }
}
impl Drop for Bound {
    fn drop(&mut self) {
        if let Some(session) = self.extensions.get_mut().take() {
            session.close()
        }
        let _ = self.signal(LaunchSignal::Closed, false);
    }
}

fn path<'a>(lease: &'a Lease, url: &Url) -> PortResult<Option<&'a versions::Asset>> {
    let m = lease.manifest();
    if url.origin().ascii_serialization() != m.origin {
        return Ok(None);
    }
    let Some(relative) = url.path().strip_prefix(&m.mount) else {
        return Ok(None);
    };
    let path = percent_decode_str(relative)
        .decode_utf8()
        .map_err(|_| PortError::Denied)?;
    let Some(asset) = m.asset(&path) else {
        return Ok(None);
    };
    if asset_url(lease, &asset.path)?.path() != url.path() {
        return Err(PortError::Denied);
    }
    let query = url.query().map(|s| format!("?{s}")).unwrap_or_default();
    if !asset.queries.contains(&query) {
        return Err(PortError::Denied);
    }
    Ok(Some(asset))
}

pub(crate) fn static_asset(
    lease: &Lease,
    url: &Url,
    request: &Resource,
) -> PortResult<Option<versions::Asset>> {
    if request.request.method != "GET"
        || matches!(
            request.destination.as_str(),
            "fetch" | "xhr" | "beacon" | "serviceworker" | "form"
        )
    {
        return Ok(None);
    }
    let manifest = lease.manifest();
    if url.origin().ascii_serialization() != manifest.origin
        || !url.path().starts_with(&manifest.mount)
    {
        return Ok(None);
    }
    // A local static miss is terminal. Do not run a newer CDN asset
    // just because an entry was omitted from the pinned index.
    let asset = path(lease, url)?.ok_or(PortError::NotFound)?;
    Ok(Some(asset.clone()))
}
