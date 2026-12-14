//! Bind one incremental parser to one QuickJS realm. Network input only
//! discovers scripts. The scheduler decides when and whether to execute them.
use crate::{contract::*, vm::Vm};
use domport_core::{
    dom::Document,
    html::{DomAccess, HtmlFragment, HtmlMetadata, HtmlParser, ParserScript},
};
use rquickjs::{CatchResultExt, Ctx, Exception, Function};
use std::{
    cell::{Cell, RefCell},
    collections::HashSet,
    rc::Rc,
};
use url::Url;

#[cfg(test)]
#[path = "../../../../tests/html/loader.rs"]
mod tests;

#[cfg(test)]
#[path = "../../../../tests/css/runtime.rs"]
mod style_tests;

#[cfg(test)]
#[path = "../../../../tests/layout/runtime.rs"]
mod layout_tests;

impl DomAccess for Vm<Document> {
    fn with_dom<T>(&self, f: impl FnOnce(&mut Document) -> PortResult<T>) -> PortResult<T> {
        self.with_document(f)
    }
}

type Parser = HtmlParser<Rc<Vm<Document>>>;
type WrittenResult = (InsertionPoint, Result<(), String>);
type WrittenPolicy = Rc<dyn Fn(&ParserScript) -> PortResult<bool>>;

struct Stream {
    parser: RefCell<Parser>,
    active: Cell<Option<InsertionPoint>>,
    trusted_local: Cell<bool>,
    replacing: RefCell<Option<Box<dyn Fn() -> bool>>>,
    written_policy: RefCell<Option<WrittenPolicy>>,
    written_results: RefCell<Vec<WrittenResult>>,
    evaluated: RefCell<HashSet<u64>>,
}

pub struct HtmlLoader {
    vm: Rc<Vm<Document>>,
    stream: Rc<Stream>,
    base: Url,
}

impl HtmlLoader {
    pub fn new(vm: Rc<Vm<Document>>, base_url: &str, charset: Option<&str>) -> PortResult<Self> {
        Self::with_scripting(vm, base_url, charset, true)
    }

    pub fn with_scripting(
        vm: Rc<Vm<Document>>,
        base_url: &str,
        charset: Option<&str>,
        scripting: bool,
    ) -> PortResult<Self> {
        let base = Url::parse(if base_url.is_empty() {
            "about:blank"
        } else {
            base_url
        })
        .map_err(|_| PortError::Invalid)?;
        if matches!(base.scheme(), "http" | "https") {
            vm.set_script_base(base.as_str())?;
        }
        let parser = HtmlParser::with_scripting(vm.clone(), charset, scripting)?;
        vm.with_document(|doc| doc.set_style_base_url(base.as_str()))?;
        let stream = Rc::new(Stream {
            parser: RefCell::new(parser),
            active: Cell::new(None),
            trusted_local: Cell::new(false),
            replacing: RefCell::default(),
            written_policy: RefCell::default(),
            written_results: RefCell::default(),
            evaluated: RefCell::default(),
        });
        let doctype = Rc::downgrade(&stream);
        vm.web.metadata.doctype.replace(Some(Box::new(move || {
            let stream = doctype.upgrade()?;
            let parser = stream.parser.try_borrow().ok()?;
            let info = parser.metadata();
            let name = info.doctype.as_ref()?;
            Some([
                name.name.clone(),
                name.public_id.clone(),
                name.system_id.clone(),
            ])
        })));
        let metadata = Rc::downgrade(&stream);
        vm.web.metadata.parser.replace(Some(Box::new(move |node| {
            let Some(stream) = metadata.upgrade() else {
                return (None, None);
            };
            let Ok(parser) = stream.parser.try_borrow() else {
                return (None, None);
            };
            let info = parser.metadata();
            (
                info.namespaces.get(&node).cloned(),
                info.templates.get(&node).copied(),
            )
        })));
        let writer = Rc::downgrade(&stream);
        let decoder = writer.clone();
        let url = base.as_str().to_owned();
        vm.turn(|ctx| {
            let write = Function::new(ctx.clone(), move |cx: Ctx<'_>, markup: String| {
                let Some(stream) = writer.upgrade() else {
                    return Err(Exception::throw_message(&cx, "Document no longer active"));
                };
                stream.write_from_js(&cx, &markup)
            })?;
            let charset = Function::new(ctx.clone(), move || {
                decoder
                    .upgrade()
                    .and_then(|s| s.parser.try_borrow().ok()?.encoding())
                    .unwrap_or("UTF-8")
            })?;
            let install: Function = ctx.eval(include_str!("install.js"))?;
            install.call::<_, ()>((write, charset, url))
        })?;
        Ok(Self { vm, stream, base })
    }

    pub fn identity(&self) -> DocumentId {
        self.vm.identity()
    }

    /// The remote scheduler must explicitly authorize each written inline
    /// classic. Other scripts stay paused for normal document-thread routing.
    pub(crate) fn written_policy(&self, policy: WrittenPolicy) {
        self.stream.written_policy.replace(Some(policy));
    }

    pub(crate) fn replacement_pending(&self, check: impl Fn() -> bool + 'static) {
        self.stream.replacing.replace(Some(Box::new(check)));
    }

    pub(crate) fn active_point(&self) -> impl Fn() -> bool + 'static {
        let owner = Rc::downgrade(&self.stream);
        move || owner.upgrade().is_some_and(|s| s.active.get().is_some())
    }
    pub fn url(&self) -> &Url {
        &self.base
    }
    pub fn state(&self) -> PortResult<ParserState> {
        self.stream.parser.borrow().state()
    }
    pub(crate) fn plaintext(&self) -> PortResult<()> {
        self.stream.parser.borrow_mut().plaintext()
    }
    pub(crate) fn was_evaluated(&self, point: InsertionPoint) -> bool {
        point.document == self.identity()
            && self.stream.evaluated.borrow().contains(&point.sequence)
    }
    /// Drain exceptions from scripts inserted by document.write. The
    /// exceptions belong to those scripts and do not abort the writer.
    pub fn take_written_errors(&self) -> Vec<(InsertionPoint, String)> {
        self.take_written_results()
            .into_iter()
            .filter_map(|(point, result)| result.err().map(|message| (point, message)))
            .collect()
    }
    pub(crate) fn take_written_results(&self) -> Vec<WrittenResult> {
        self.stream.written_results.take()
    }
    /// Deliver the parser-inserted script's completion event at its current
    /// insertion point. A load listener can synchronously write more tokens.
    pub(crate) fn script_event<T>(
        &self,
        point: InsertionPoint,
        fire: impl FnOnce() -> PortResult<T>,
    ) -> PortResult<T> {
        let previous = self.stream.active.replace(Some(point));
        let result = fire();
        self.stream.active.set(previous);
        result
    }
    pub fn script(&self, point: InsertionPoint) -> PortResult<ParserScript> {
        self.stream.parser.borrow().script(point)
    }

    pub fn fragment(&self, context: NodeId, markup: &str) -> PortResult<HtmlFragment> {
        self.stream
            .parser
            .try_borrow()
            .map_err(|_| PortError::Busy)?
            .fragment(context, markup)
    }

    pub fn set_token_port(&mut self, tokens: Box<dyn TokenPort>) -> PortResult<()> {
        self.stream
            .parser
            .try_borrow_mut()
            .map_err(|_| PortError::Busy)?
            .set_token_port(tokens);
        Ok(())
    }

    pub fn encoding(&self) -> Option<&'static str> {
        self.stream.parser.borrow().encoding()
    }

    pub fn had_decoding_errors(&self) -> bool {
        self.stream.parser.borrow().had_decoding_errors()
    }

    pub fn metadata<T>(&self, read: impl FnOnce(&HtmlMetadata) -> T) -> T {
        read(&self.stream.parser.borrow().metadata())
    }

    /// Run a classic script explicitly approved and supplied by the caller.
    /// This does not advance parsing. The scheduler resumes the point after
    /// handling errors, writes and any outstanding script dependencies.
    pub fn evaluate_classic(
        &self,
        point: InsertionPoint,
        source: &str,
        filename: &str,
    ) -> PortResult<()> {
        #[cfg(feature = "startup-probe")]
        crate::startup_probe::record("evaluate", 0, source.len() as u64, None);
        self.stream.begin(point)?;
        let result = self
            .vm
            .turn(|ctx| crate::web::classic(ctx, point.script, source, filename));
        self.stream.active.set(None);
        result
    }

    /// Synchronous entry for trusted, self-contained local documents. External
    /// scripts and modules require resource loading/scheduling, never a silent
    /// fallback to a different rendering path.
    pub fn load_local(&mut self, bytes: &[u8]) -> PortResult<()> {
        let mut state = self.feed(self.identity(), bytes, true)?;
        while let ParserState::Suspended(point) = state {
            let script = self.script(point)?;
            if inline_classic(&script)? {
                self.stream.trusted_local.set(true);
                let result = self.evaluate_classic(point, &script.source, self.base.as_str());
                self.stream.trusted_local.set(false);
                result?;
            }
            state = self.resume(point)?;
        }
        if state != ParserState::Complete {
            return Err(PortError::Invalid);
        }
        Ok(())
    }

    /// Prepare the new loader first. A failed navigation must leave the old
    /// parser, VM and DOM usable. No parser task can borrow the next realm.
    pub fn replace(
        &mut self,
        next: Rc<Vm<Document>>,
        base_url: &str,
        charset: Option<&str>,
    ) -> PortResult<()> {
        let old = self.identity();
        if next.identity().surface != old.surface || next.identity().generation <= old.generation {
            return Err(PortError::Stale);
        }
        let replacement = Self::new(next, base_url, charset)?;
        self.cancel(old);
        self.vm.revoke();
        *self = replacement;
        Ok(())
    }
}

impl Drop for HtmlLoader {
    fn drop(&mut self) {
        // A VM may retain a parsed document after its parser was released.
        // Preserve namespace and template ownership for wrappers first used later.
        if let Ok(parser) = self.stream.parser.try_borrow() {
            self.vm.web.metadata.preserve(&parser.metadata());
        }
    }
}

impl ParserPort for HtmlLoader {
    fn feed(&mut self, doc: DocumentId, bytes: &[u8], eof: bool) -> PortResult<ParserState> {
        let state = self
            .stream
            .parser
            .try_borrow_mut()
            .map_err(|_| PortError::Busy)?
            .feed(doc, bytes, eof)?;
        self.vm.microtask_checkpoint()?;
        Ok(state)
    }
    fn write(&mut self, point: InsertionPoint, markup: &str) -> PortResult<()> {
        self.stream
            .parser
            .try_borrow_mut()
            .map_err(|_| PortError::Busy)?
            .write(point, markup)?;
        self.vm.microtask_checkpoint()?;
        Ok(())
    }
    fn resume(&mut self, point: InsertionPoint) -> PortResult<ParserState> {
        let state = self
            .stream
            .parser
            .try_borrow_mut()
            .map_err(|_| PortError::Busy)?
            .resume(point)?;
        self.vm.microtask_checkpoint()?;
        Ok(state)
    }
    fn cancel(&mut self, doc: DocumentId) {
        if self.identity() == doc {
            self.stream.active.set(None);
            self.stream.parser.borrow_mut().cancel(doc);
        }
    }
}

impl Stream {
    fn begin(&self, point: InsertionPoint) -> PortResult<()> {
        if self.parser.borrow().state()? != ParserState::Suspended(point)
            || !self.evaluated.borrow_mut().insert(point.sequence)
        {
            return Err(PortError::Stale);
        }
        self.active.set(Some(point));
        Ok(())
    }

    fn write_from_js(&self, ctx: &Ctx<'_>, markup: &str) -> rquickjs::Result<()> {
        let failure = |e: PortError| Exception::throw_message(ctx, &e.to_string());
        let outer = self.active.get().ok_or_else(|| failure(PortError::Stale))?;
        {
            let mut parser = self
                .parser
                .try_borrow_mut()
                .map_err(|_| failure(PortError::Busy))?;
            if parser.state().map_err(failure)? != ParserState::Suspended(outer) {
                return parser.queue_outer_write(outer, markup).map_err(failure);
            }
            parser.write(outer, markup).map_err(failure)?;
        }
        crate::web::collect(ctx)?;
        let policy = self.written_policy.borrow().clone();
        if self.trusted_local.get() || policy.is_some() {
            loop {
                let state = self.parser.borrow().state().map_err(failure)?;
                let ParserState::Suspended(point) = state else {
                    return Err(failure(PortError::Stale));
                };
                if point == outer {
                    break;
                }
                let script = self.parser.borrow().script(point).map_err(failure)?;
                if let Some(allow) = &policy
                    && (inline_classic(&script) != Ok(true) || !allow(&script).map_err(failure)?)
                {
                    break;
                }
                if inline_classic(&script).map_err(failure)? {
                    self.begin(point).map_err(failure)?;
                    // Evaluate in the active context. Re-entering Vm::turn
                    // here would lock the same QuickJS runtime recursively.
                    let result =
                        crate::web::classic(ctx, point.script, &script.source, "document.write");
                    self.active.set(Some(outer));
                    // Local and network scripts share the same parser stack.
                    // Consume a JS exception before resuming the script that
                    // wrote this element, or its insertion point stays buried.
                    let outcome = result.catch(ctx).map_err(|error| error.to_string());
                    if policy.is_some() || outcome.is_err() {
                        self.written_results.borrow_mut().push((point, outcome));
                    }
                    if policy.is_some() {
                        // document.open defers the realm swap until this stack
                        // unwinds. Never resume any of the abandoned parser's
                        // insertion points, even when the old point is still live.
                        if self
                            .replacing
                            .borrow()
                            .as_ref()
                            .is_some_and(|check| check())
                        {
                            break;
                        }
                        // A deeper external script can be waiting for bytes. Leave
                        // both insertion points intact until the scheduler resumes.
                        if self.parser.borrow().state().map_err(failure)?
                            != ParserState::Suspended(point)
                        {
                            break;
                        }
                    }
                }
                self.parser.borrow_mut().resume(point).map_err(failure)?;
                crate::web::collect(ctx)?;
            }
        }
        Ok(())
    }
}

fn inline_classic(script: &ParserScript) -> PortResult<bool> {
    let kind = script
        .attributes
        .get("type")
        .map_or("", String::as_str)
        .trim()
        .to_ascii_lowercase();
    match kind.as_str() {
        "module" | "importmap" => return Err(PortError::Unsupported),
        ""
        | "text/javascript"
        | "application/javascript"
        | "application/ecmascript"
        | "text/ecmascript" => {}
        _ => return Ok(false),
    }
    if script.attributes.contains_key("src") {
        return Err(PortError::Unsupported);
    }
    Ok(true)
}
