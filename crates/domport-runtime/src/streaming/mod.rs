//! Document-thread streaming for network responses and local packages.
//! Transport callbacks offer bytes only. The document runner pumps the W01
//! parser, and a separate script policy decides how each pause is handled.
mod body;
mod markup;

use crate::{contract::*, loader::HtmlLoader, vm::Vm};
use body::Body;
use domport_core::{dom::Document, html::ParserScript};
use markup::Markup;
use std::rc::Rc;

#[cfg(test)]
#[path = "../../../../tests/streaming/response.rs"]
mod tests;

const READ_SIZE: usize = 16 << 10;

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// High water mark for transport bytes awaiting decompression.
    pub buffered: usize,
    pub wire: usize,
    pub decoded: usize,
    pub bytes_per_turn: usize,
    pub scripts_per_turn: usize,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            buffered: 256 << 10,
            wire: 32 << 20,
            decoded: 64 << 20,
            bytes_per_turn: 64 << 10,
            scripts_per_turn: 32,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Statistics {
    pub wire_bytes: usize,
    pub decoded_bytes: usize,
    pub high_water: usize,
    pub parser_feeds: u64,
    pub script_points: u64,
    pub exceptions: u64,
    pub backpressure: u64,
    pub source_ended: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Progress {
    /// No further output is possible before more bytes arrive.
    NeedInput,
    /// Continue on the next document turn. Leave presentation a chance to run.
    Yield,
    /// The scheduler owns this point until it supplies a decision.
    Suspended(InsertionPoint),
    Replaced {
        document: DocumentId,
        request: RequestId,
    },
    Complete,
}

#[derive(Debug, Clone, Eq, PartialEq)]
pub enum Action {
    /// Keep the insertion point while a fetch or stylesheet remains pending.
    Wait,
    /// S04 queued, denied or otherwise handled the tag without blocking.
    Handled,
    /// An authorized parser-blocking classic, with the scheduler's final URL.
    Classic { source: String, url: String },
}

pub struct Replacement {
    pub vm: Rc<Vm<Document>>,
    pub request: RequestId,
}

/// S04 policy and execution decisions remain separate from transport. The
/// default is manual scheduling with no script execution or realm creation.
pub trait ScriptPort {
    /// Set at parser construction so noscript text and its descendants
    /// have the correct tokenization even when the host disables scripting.
    fn scripting(&self) -> bool {
        true
    }
    fn prepare(&self, _script: &ParserScript, _document_url: &str) -> PortResult<Action> {
        Ok(Action::Wait)
    }
    /// Synchronous nested execution is allowed only for inline classics.
    /// Returning false sends the script through prepare() after the outer call.
    fn written_inline(&self, _script: &ParserScript) -> PortResult<bool> {
        Ok(false)
    }
    /// A nested classic returned in the writer's VM turn. No parser resume
    /// or independent event dispatch is needed at this insertion point.
    fn written_finished(&self, _point: InsertionPoint) {}
    fn exception(&self, _point: InsertionPoint, _message: &str) {}
    /// The classic has returned through its microtask checkpoint. Deliver
    /// its DOM events before resuming parsing at this insertion point.
    fn completed(&self, _point: InsertionPoint, _successful: bool) -> PortResult<()> {
        Ok(())
    }
    fn cancel(&self, _document: DocumentId, _request: RequestId) {}
    fn supports_open(&self) -> bool {
        false
    }
    /// Allocate a fresh unprivileged realm under the original URL policy.
    /// Called after the old author stack returns, never from a JS callback.
    fn open(&self, _old: DocumentId, _url: &str) -> PortResult<Replacement> {
        Err(PortError::Unsupported)
    }
}

struct Manual;
impl ScriptPort for Manual {}

pub struct DocumentStream {
    vm: Rc<Vm<Document>>,
    request: RequestId,
    loader: HtmlLoader,
    body: Option<Body>,
    scripts: Rc<dyn ScriptPort>,
    markup: Markup,
    limits: Limits,
    stats: Statistics,
    stopped: bool,
    waiting: Option<InsertionPoint>,
    resolution: Option<Action>,
    // Outer scripts remain suspended until nested parser-inserted scripts
    // finish. This stack records completed evaluations awaiting a resume.
    completed: Vec<InsertionPoint>,
    scratch: Vec<u8>,
}

impl DocumentStream {
    pub fn new(
        vm: Rc<Vm<Document>>,
        request: RequestId,
        final_url: &str,
        headers: &Headers,
        limits: Limits,
    ) -> PortResult<Self> {
        Self::with_scripts(vm, request, final_url, headers, limits, Rc::new(Manual))
    }

    pub fn with_scripts(
        vm: Rc<Vm<Document>>,
        request: RequestId,
        final_url: &str,
        headers: &Headers,
        limits: Limits,
        scripts: Rc<dyn ScriptPort>,
    ) -> PortResult<Self> {
        if request == 0
            || [
                limits.buffered,
                limits.wire,
                limits.decoded,
                limits.bytes_per_turn,
                limits.scripts_per_turn,
            ]
            .contains(&0)
        {
            return Err(PortError::Invalid);
        }
        let body = Body::new(headers, limits.buffered, limits.decoded)?;
        let loader = HtmlLoader::with_scripting(
            vm.clone(),
            final_url,
            body::charset(headers),
            scripts.scripting(),
        )?;
        if headers.iter().any(|(key, value)| {
            key.eq_ignore_ascii_case("content-type")
                && value
                    .split(';')
                    .next()
                    .is_some_and(|v| v.trim().eq_ignore_ascii_case("text/plain"))
        }) {
            loader.plaintext()?;
        }
        let weak = Rc::downgrade(&scripts);
        loader.written_policy(Rc::new(move |script| {
            weak.upgrade()
                .ok_or(PortError::Closed)?
                .written_inline(script)
        }));
        let markup = Markup::default();
        if scripts.supports_open() {
            markup.install(&vm, &loader, limits.decoded)?;
        }
        Ok(Self {
            vm,
            request,
            loader,
            body: Some(body),
            scripts,
            markup,
            limits,
            stats: Statistics::default(),
            stopped: false,
            waiting: None,
            resolution: None,
            completed: Vec::new(),
            scratch: vec![0; READ_SIZE.min(limits.bytes_per_turn)],
        })
    }

    pub fn document(&self) -> DocumentId {
        self.vm.identity()
    }
    pub fn replacement_pending(&self) -> bool {
        self.markup.replacing()
    }
    pub fn request(&self) -> RequestId {
        self.request
    }
    pub fn vm(&self) -> &Rc<Vm<Document>> {
        &self.vm
    }
    pub fn stats(&self) -> Statistics {
        self.stats
    }
    pub fn encoding(&self) -> Option<&'static str> {
        self.loader.encoding()
    }
    pub fn had_decoding_errors(&self) -> bool {
        self.loader.had_decoding_errors()
    }
    pub fn queued(&self) -> usize {
        self.body.as_ref().map_or(0, Body::queued) + self.markup.queued()
    }
    pub fn capacity(&self) -> usize {
        match &self.body {
            Some(body) if !body.ended() && !self.markup.replacing() => self
                .limits
                .buffered
                .saturating_sub(body.queued())
                .min(self.limits.wire.saturating_sub(self.stats.wire_bytes)),
            _ => 0,
        }
    }
    pub fn set_token_port(&mut self, tokens: Box<dyn TokenPort>) -> PortResult<()> {
        self.loader.set_token_port(tokens)
    }
    pub fn script(&self, point: InsertionPoint) -> PortResult<ParserScript> {
        self.loader.script(point)
    }

    fn check(&self, document: DocumentId, request: RequestId) -> PortResult<()> {
        if document != self.document()
            || request != self.request
            || self.stopped
            || self.markup.replacing()
        {
            return Err(PortError::Stale);
        }
        self.vm.with_document(|_| Ok(()))
    }

    /// Return the accepted prefix length. Retain the suffix upstream and
    /// retry it after pumping. A zero-length acceptance means pause reading.
    pub fn offer(
        &mut self,
        document: DocumentId,
        request: RequestId,
        bytes: &[u8],
    ) -> PortResult<usize> {
        self.check(document, request)?;
        let body = self.body.as_ref().ok_or(PortError::Closed)?;
        if body.ended() {
            return Err(PortError::Closed);
        }
        if bytes.len() > self.limits.wire - self.stats.wire_bytes {
            self.stop();
            return Err(PortError::Quota);
        }
        let count = body.offer(bytes)?;
        self.stats.wire_bytes += count;
        self.stats.high_water = self.stats.high_water.max(body.queued());
        self.stats.backpressure += u64::from(count < bytes.len());
        Ok(count)
    }
    pub fn finish(&mut self, document: DocumentId, request: RequestId) -> PortResult<()> {
        self.check(document, request)?;
        self.body.as_ref().ok_or(PortError::Closed)?.finish()?;
        self.stats.source_ended = true;
        Ok(())
    }

    /// Handle subsequent response parts after the final response head. The
    /// caller keeps ownership until the returned prefix covers all its bytes.
    pub fn receive(
        &mut self,
        document: DocumentId,
        request: RequestId,
        part: &ResponsePart,
    ) -> PortResult<usize> {
        self.check(document, request)?;
        match part {
            ResponsePart::Head { .. } => Err(PortError::Invalid),
            ResponsePart::Bytes(bytes) => self.offer(document, request, bytes),
            ResponsePart::End => {
                self.finish(document, request)?;
                Ok(0)
            }
            ResponsePart::Cancelled => {
                self.stop();
                Ok(0)
            }
            ResponsePart::Failed(_) => {
                self.stop();
                Err(PortError::Io)
            }
        }
    }
    pub fn cancel(&mut self, document: DocumentId, request: RequestId) -> PortResult<()> {
        self.check(document, request)?;
        self.stop();
        Ok(())
    }
    fn stop(&mut self) {
        if self.stopped {
            return;
        }
        self.stopped = true;
        self.abort_input();
        self.markup.clear();
        self.scripts.cancel(self.document(), self.request);
    }
    /// A committed navigation can stop parsing without revoking the page.
    /// The scheduler must drop its blocked scripts in the same owner turn.
    pub(crate) fn abort_input(&mut self) {
        self.body = None;
        self.markup.discard_input();
        self.loader.cancel(self.document());
        self.waiting = None;
        self.resolution = None;
        self.completed.clear();
    }
    /// Stage the scheduler's result. It cannot run JS from a network callback.
    pub fn resolve(&mut self, point: InsertionPoint, action: Action) -> PortResult<()> {
        if self.waiting != Some(point) || self.resolution.is_some() || self.markup.replacing() {
            return Err(PortError::Stale);
        }
        if action == Action::Wait {
            return Err(PortError::Invalid);
        }
        self.resolution = Some(action);
        Ok(())
    }
}

impl DocumentStream {
    /// Process one bounded document turn. All author script evaluation,
    /// insertion-point mutation and microtask checkpoints happen here.
    pub fn pump(&mut self) -> PortResult<Progress> {
        if self.stopped {
            return Err(PortError::Stale);
        }
        let result = self.turn();
        if result.is_err() {
            self.stop();
        }
        result
    }
    fn turn(&mut self) -> PortResult<Progress> {
        let mut budget = self.limits.bytes_per_turn;
        let mut scripts = self.limits.scripts_per_turn;
        self.vm.with_document(|_| Ok(()))?;
        loop {
            if self.markup.replacing() {
                return self.replace();
            }
            match self.loader.state()? {
                ParserState::Complete => return Ok(Progress::Complete),
                ParserState::Suspended(point) => {
                    if self.completed.last() == Some(&point) {
                        self.completed.pop();
                        self.loader.resume(point)?;
                        continue;
                    }
                    if self.loader.was_evaluated(point) {
                        self.loader.resume(point)?;
                        continue;
                    }
                    if scripts == 0 {
                        return Ok(Progress::Yield);
                    }
                    scripts -= 1;
                    let action = if self.waiting == Some(point) {
                        let Some(action) = self.resolution.take() else {
                            return Ok(Progress::Suspended(point));
                        };
                        self.waiting = None;
                        action
                    } else {
                        self.stats.script_points += 1;
                        self.scripts
                            .prepare(&self.loader.script(point)?, self.loader.url().as_str())?
                    };
                    match action {
                        Action::Wait => {
                            self.waiting = Some(point);
                            return Ok(Progress::Suspended(point));
                        }
                        Action::Handled => {}
                        Action::Classic { source, url } => {
                            let result = self.loader.evaluate_classic(point, &source, &url);
                            let successful = result.is_ok();
                            for (written, outcome) in self.loader.take_written_results() {
                                if written.document != point.document {
                                    return Err(PortError::Stale);
                                }
                                match outcome {
                                    Ok(()) => self.scripts.written_finished(written),
                                    Err(message) => {
                                        self.stats.exceptions += 1;
                                        self.scripts.exception(written, &message);
                                    }
                                }
                            }
                            match result {
                                Ok(()) => {}
                                Err(PortError::Exception(message)) => {
                                    // Script errors are reportable and do not consume the
                                    // still-unparsed response tail.
                                    self.stats.exceptions += 1;
                                    self.scripts.exception(point, &message);
                                }
                                Err(error) => return Err(error),
                            }
                            self.loader.script_event(point, || {
                                self.scripts.completed(point, successful)
                            })?;
                        }
                    }
                    self.completed.push(point);
                }
                ParserState::NeedBytes => {
                    if budget == 0 {
                        return Ok(Progress::Yield);
                    }
                    let remaining = self.limits.decoded - self.stats.decoded_bytes;
                    let length = budget
                        .min(self.scratch.len())
                        .min(remaining.saturating_add(1));
                    let dest = &mut self.scratch[..length];
                    let n = if let Some(body) = self.body.as_mut() {
                        body.drain(dest)?
                    } else {
                        self.markup.drain(dest)?
                    };
                    let Some(count) = n else {
                        return Ok(Progress::NeedInput);
                    };
                    if count > remaining {
                        return Err(PortError::Quota);
                    }
                    budget -= count;
                    self.stats.decoded_bytes += count;
                    self.stats.parser_feeds += 1;
                    if count == 0 {
                        self.stats.source_ended = true;
                    }
                    self.loader
                        .feed(self.vm.identity(), &dest[..count], count == 0)?;
                }
            }
        }
    }

    fn replace(&mut self) -> PortResult<Progress> {
        let prior = self.document();
        let url = self.loader.url().as_str();
        let Replacement { vm, request } = self.scripts.open(prior, url)?;
        let document = vm.identity();
        if document.surface != prior.surface
            || document.generation <= prior.generation
            || request == self.request
        {
            return Err(PortError::Stale);
        }
        let headers = vec![("Content-Type".into(), "text/html; charset=UTF-8".into())];
        let mut replacement = Self::with_scripts(
            vm,
            request,
            url,
            &headers,
            self.limits,
            self.scripts.clone(),
        )?;
        replacement.body = None;
        replacement.markup.adopt(&self.markup);
        self.stop();
        self.vm.revoke();
        *self = replacement;
        Ok(Progress::Replaced { document, request })
    }
}
