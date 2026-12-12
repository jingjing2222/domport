use super::*;
use crate::scripts::{InlineScript, NewRealm, ScriptPolicy};
use domport_core::dom::{DocumentBackends, InlineKind};
use domport_core::style::{Origin, StyleSheet};
use messages::Endpoint;

pub(super) fn platform_defaults(doc: &mut Document, os: &str) -> PortResult<()> {
    // Keep platform defaults in the UA cascade so author rules, including
    // zero-specificity selectors and explicit inheritance, take precedence.
    let css = match os {
        "android" => {
            "html { font-family: sans-serif }
             button, input, select, textarea { font: 13.3333px Arial; }
             input { padding: 1px 2px; border: 2px inset }
             button, input[type=button i], input[type=reset i], input[type=submit i] {
                box-sizing: border-box; padding: 1px 6px; border: 2px outset
             }
             textarea { font-family: monospace; padding: 2px; border: 1px solid }
             select { border: 1px solid }
             select, input[type=search i] { box-sizing: border-box }"
        }
        "ios" => {
            "button, input, select, textarea { font: 11px system-ui }
             textarea, input:where(:not([type=button i],[type=reset i],[type=submit i],[type=radio i],[type=checkbox i])) {
                padding: 2px 5px; border: 1px solid rgba(60,60,67,.6); background-color: white
             }
             textarea { white-space: pre-wrap }
             input[type=search i] { box-sizing: border-box; background-color: #eeeeef; border-color: white }
             input[type=checkbox i], input[type=radio i] {
                box-sizing: border-box; min-width:16px; min-height:16px; margin:3px 2px
             }
             button, input[type=button i], input[type=reset i], input[type=submit i], select {
                appearance: auto; color: #000; background-color: #e9e9ea;
                box-sizing: border-box; border: 1px solid white
             }
             input[type=button i], input[type=reset i], input[type=submit i], select { white-space: pre }
             select { padding: 0 5px; min-height: 1.8181818em }
             input[type=submit i] { color: #fff; background-color:#0088ff }
             input:disabled, textarea:disabled { color: #575757 }
             button:disabled, select:disabled, input[type=button i]:disabled,
             input[type=reset i]:disabled, input[type=submit i]:disabled {
                color: rgba(60, 60, 67, 0.298); background-color: #eeeeef
             }"
        }
        _ => return Ok(()),
    };
    let mut sheet = StyleSheet::parse(css);
    sheet.origin = Origin::UserAgent;
    doc.styles_mut()?.add_sheet(sheet);
    Ok(())
}

pub type AssetHandler = dyn Fn(DocumentId, u32, &Asset, &[u8]) -> PortResult<()>;
#[derive(Clone)]
pub struct AssetHandlers {
    pub install: Rc<AssetHandler>,
    pub release: Rc<dyn Fn(u32)>,
}
pub(super) struct HostState {
    pub backends: DocumentBackends,
    pub generations: Rc<Cell<Generation>>,
    pub native_scroll: bool,
    pub assets: RefCell<Option<AssetHandlers>>,
}
impl HostState {
    pub fn allocate(&self, parent: DocumentId) -> PortResult<DocumentId> {
        let generation = self
            .generations
            .get()
            .checked_add(1)
            .ok_or(PortError::Quota)?;
        self.generations.set(generation);
        Ok(DocumentId {
            generation,
            ..parent
        })
    }
}
pub(super) struct Realm {
    pub time_origin: Rc<web::Timeline>,
    pub fonts: fonts::Fonts,
    pub retired: Cell<bool>,
    pub policy: DocumentPolicy,
    pub client: Rc<Client>,
    pub request: RequestId,
    pub endpoint: Rc<Endpoint>,
    pub url: String,
    pub headers: Headers,
    pub host: Rc<HostState>,
    pub viewport: Cell<Viewport>,
    pub scripting: bool,
    pub replacement: RefCell<Option<Rc<Self>>>,
    pub blocked_styles: RefCell<VecDeque<(NodeId, bool)>>,
}
impl Realm {
    pub fn prepare(self: &Rc<Self>) -> PortResult<NewRealm> {
        self.client.check_policy(&self.policy)?;
        let mut doc = self
            .host
            .backends
            .empty(self.policy.id(), self.viewport.get())?;
        doc.set_native_scroll(self.host.native_scroll)?;
        doc.set_web_font_scope(self.fonts.scope)?;
        // Both network and signed pages share the browser's default stylesheet.
        // Author styles always win, even at zero specificity. The local render
        // API lets apps manage their own edge-to-edge viewport.
        let mut defaults = StyleSheet::parse(
            "body { margin: 8px }
             p { margin: 1em 0 }
             ol, ul { margin: 1em 0; padding-inline-start: 40px }
             li ol, li ul { margin-block: 0 }
             h1 { font-size: 2em; margin: .67em 0 }
             h2 { font-size: 1.5em; margin: .83em 0 }
             h3 { font-size: 1.17em; margin: 1em 0 }
             h4 { font-size: 1em; margin: 1.33em 0 }
             h5 { font-size: .83em; margin: 1.67em 0 }
             h6 { font-size: .67em; margin: 2.33em 0 }
             a[href] { color: #0000ee; text-decoration: underline }
             button, input, textarea, select { color: #000 }
             textarea:disabled, input:disabled { color: #545454 }
             select:disabled { color: #808080 }
             button:disabled, input[type=button i]:disabled,
             input[type=reset i]:disabled, input[type=submit i]:disabled {
                color: rgba(16, 16, 16, 0.3)
             }",
        );
        defaults.origin = Origin::UserAgent;
        doc.styles_mut()?.add_sheet(defaults);
        platform_defaults(&mut doc, std::env::consts::OS)?;
        let owner = Rc::downgrade(self);
        doc.set_reference_policy(move |destination, url| {
            owner
                .upgrade()
                .is_some_and(|r| r.client.check_reference(destination, url).is_ok())
        })?;
        let owner = Rc::downgrade(self);
        doc.set_style_policy(move |s| {
            let Some(owner) = owner.upgrade() else {
                return false;
            };
            let attribute = s.kind == InlineKind::Attribute;
            let destination = if attribute { "style-attr" } else { "style" };
            let ok = owner
                .client
                .check_inline(
                    destination,
                    s.nonce,
                    s.source,
                    s.duplicate_attributes,
                    s.parser_inserted,
                )
                .is_ok();
            if !ok {
                let mut reports = owner.blocked_styles.borrow_mut();
                let key = (s.node, attribute);
                if reports.len() < 256 && !reports.contains(&key) {
                    reports.push_back(key)
                }
            }
            ok
        })?;
        let vm = Rc::new(Vm::with_budget(
            doc,
            Default::default(),
            self.policy.budget().clone(),
        )?);
        self.policy.attach(&vm)?;
        self.client.install(&vm)?;
        // Navigation creates a fresh high-resolution time origin. Resource
        // receipts and JS share that origin even within a long host turn.
        vm.web
            .timeline
            .set(self.time_origin.clone())
            .map_err(|_| PortError::Invalid)?;
        let born = self.time_origin.clone();
        vm.turn(|ctx| {
            let clock = rquickjs::Function::new(ctx.clone(), move || born.now_ms())?;
            web::call::<()>(ctx, "resourceClock", (clock,))
        })?;
        self.endpoint.install(&vm, self)?;

        let resources = Rc::new(RefCell::new(Resources::for_client(
            self.policy.clone(),
            &self.url,
            &self.client,
        )?));
        resources.borrow_mut().set_font_scope(self.fonts.scope)?;
        Ok(NewRealm {
            vm,
            resources,
            request: self.request,
            policy: self.clone(),
        })
    }
    pub fn retire(&self) {
        if self.retired.replace(true) {
            return;
        }
        if let Some(handlers) = self.host.assets.borrow().as_ref() {
            (handlers.release)(self.fonts.scope)
        }
        self.fonts.release();
        self.client.cancel_all();
        self.policy.close();
    }
}
impl ScriptPolicy for Realm {
    fn scripting(&self) -> bool {
        self.scripting
    }
    fn startup_script(&self, source: Option<&url::Url>) -> bool {
        self.client
            .installed
            .as_ref()
            .is_some_and(|binding| binding.startup_script(self.policy.id(), source))
    }
    fn check_inline(&self, script: InlineScript<'_>) -> PortResult<()> {
        if script.document != self.policy.id() || !self.scripting {
            return Err(PortError::Denied);
        }
        self.client.check_inline(
            "script",
            script.nonce.unwrap_or_default(),
            script.source,
            script.duplicate_attributes,
            script.parser_inserted,
        )
    }
    fn allow_replacement(&self) -> bool {
        self.scripting && self.policy.realm() == crate::policy::Realm::Web
    }
    fn replace(&self, old: DocumentId, url: &str) -> PortResult<NewRealm> {
        self.policy.require_live()?;
        if !self.allow_replacement()
            || self.policy.id() != old
            || self.replacement.borrow().is_some()
        {
            return Err(PortError::Stale);
        }
        let id = self.host.allocate(old)?;
        let policy = DocumentPolicy::web(id, url, &self.policy.principal().account)?;
        let client = self
            .client
            .fork(policy.clone(), url, self.headers.clone())?;
        let mut history = self.client.history()?;
        history.replace_document(old, id)?;
        client.restore_history(history)?;
        let realm = Rc::new(Realm {
            time_origin: Default::default(),
            fonts: fonts::Fonts::new()?,
            retired: Default::default(),
            endpoint: Endpoint::new(policy.clone(), None),
            policy,
            client: Rc::new(client),
            request: self.request.checked_add(1).ok_or(PortError::Quota)?,
            url: url.to_string(),
            headers: self.headers.clone(),
            host: self.host.clone(),
            viewport: self.viewport.clone(),
            scripting: self.scripting,
            replacement: Default::default(),
            blocked_styles: Default::default(),
        });
        let next = realm.prepare()?;
        self.replacement.replace(Some(realm));
        Ok(next)
    }
}
