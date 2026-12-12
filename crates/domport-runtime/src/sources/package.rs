use super::*;
use crate::{navigation::Navigation, network::Client};
use percent_encoding::percent_decode_str;
use url::Url;

#[derive(Clone)]
pub(crate) struct Selection {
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
    pub(super) fn new(app: Rc<Application>, lease: Lease) -> PortResult<Self> {
        let cfg = app.store.registration();
        if !lease.belongs(&app.store) {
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
            app,
            lease,
            policy: Rc::new(policy),
        })
    }
    pub fn entry(&self) -> PortResult<Navigation> {
        Navigation::get(asset_url(&self.lease, &self.lease.manifest().entry)?.as_str())
    }
    fn path<'a>(&'a self, url: &Url) -> PortResult<Option<&'a versions::Asset>> {
        let m = self.lease.manifest();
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
        if asset_url(&self.lease, &asset.path)?.path() != url.path() {
            return Err(PortError::Denied);
        }
        let query = url.query().map(|s| format!("?{s}")).unwrap_or_default();
        if !asset.queries.contains(&query) {
            return Err(PortError::Denied);
        }
        Ok(Some(asset))
    }
    pub fn internal(&self, navigation: &Navigation) -> PortResult<bool> {
        if navigation.method != "GET" || navigation.form {
            return Ok(false);
        }
        Ok(self
            .path(&navigation.url)?
            .is_some_and(|asset| asset.mime.starts_with("text/html;")))
    }
    pub fn bind(&self, document: DocumentId, initial: bool) -> Rc<Bound> {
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
    presented: Cell<bool>,
}
impl Bound {
    pub fn is_initial(&self) -> bool {
        self.initial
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
            let session = ExtensionSession::load(vm, "", host, requirements)?;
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
        if request.request.method != "GET"
            || matches!(
                request.destination.as_str(),
                "fetch" | "xhr" | "beacon" | "serviceworker" | "form"
            )
        {
            return Ok(None);
        }
        let manifest = p.lease.manifest();
        if url.origin().ascii_serialization() != manifest.origin
            || !url.path().starts_with(&manifest.mount)
        {
            return Ok(None);
        }
        // A local static miss is terminal. Do not run a newer CDN asset
        // just because an entry was omitted from the pinned index.
        let asset = p.path(url)?.ok_or(PortError::NotFound)?;
        Ok(Some((p.lease.clone(), asset.clone())))
    }
    pub fn signal(&self, signal: LaunchSignal, body: bool) -> PortResult<()> {
        if !self.initial {
            return Ok(());
        }
        match &signal {
            LaunchSignal::Mounted(revision) => {
                if *revision <= self.acknowledged.get() {
                    return Err(PortError::Stale);
                }
                self.acknowledged.set(*revision);
            }
            LaunchSignal::Initialized if self.initialized.replace(true) => return Ok(()),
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
        let presentation = matches!(signal, LaunchSignal::Presented { .. });
        self.package
            .app
            .gate
            .signal(self.document, &self.package.lease, signal, body)?;
        if presentation {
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
