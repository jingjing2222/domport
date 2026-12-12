use super::*;

/// Script the next parser suspension, module result, or style value in a test.
/// URL entry does not replace the active document until commit().
#[derive(Default)]
pub struct PipelineDouble {
    pub current: Option<DocumentId>,
    pub candidate: Option<RequestId>,
    pub entries: HashMap<RequestId, Entry>,
    pub issued: HashSet<RequestId>,
    pub previous: Option<DocumentId>,
    pub leases: HashMap<RequestId, ReleaseLease>,
    pub signals: Vec<LaunchSignal>,
    pub active: HashSet<RequestId>,
    pub responses: Vec<(RequestId, ResponsePart)>,
    pub resources: Vec<Resource>,
    pub bytes: Vec<u8>,
    pub pause: Option<InsertionPoint>,
    pub next_pause: Option<InsertionPoint>,
    pub writes: Vec<String>,
    pub tokens: Vec<HtmlToken>,
    pub scripts: Vec<Script>,
    pub modules: HashMap<(String, String), String>,
    pub results: VecDeque<Evaluation>,
    pub styles: HashMap<(NodeId, String), String>,
    pub invalidated: Vec<NodeId>,
    pub work: Vec<&'static str>,
}
impl PipelineDouble {
    fn check(&self, doc: DocumentId) -> PortResult<()> {
        if self.current == Some(doc) {
            Ok(())
        } else {
            Err(PortError::Stale)
        }
    }
    pub fn commit(&mut self, id: RequestId, doc: DocumentId) -> PortResult<()> {
        if self.candidate != Some(id)
            || doc.surface == 0
            || doc.generation == 0
            || self
                .current
                .or(self.previous)
                .is_some_and(|old| old.generation >= doc.generation || old.surface != doc.surface)
        {
            return Err(PortError::Stale);
        }
        self.previous = Some(doc);
        self.current = Some(doc);
        self.candidate = None;
        self.active.clear();
        self.pause = None;
        self.next_pause = None;
        self.bytes.clear();
        self.tokens.clear();
        self.modules.clear();
        self.styles.clear();
        self.results.clear();
        Ok(())
    }
}
impl LaunchPort for PipelineDouble {
    fn begin(&mut self, e: Entry) -> PortResult<RequestId> {
        let mut id = self.entries.len() as u64 + 1;
        while !self.issued.insert(id) {
            id = id.checked_add(1).ok_or(PortError::Quota)?;
        }
        self.entries.insert(id, e);
        self.candidate = Some(id);
        Ok(id)
    }
    fn pin(&mut self, id: RequestId) -> PortResult<Option<ReleaseLease>> {
        if self.candidate != Some(id) {
            return Err(PortError::Stale);
        }
        if matches!(self.entries[&id], Entry::App { .. }) {
            return self
                .leases
                .get(&id)
                .cloned()
                .map(Some)
                .ok_or(PortError::NotFound);
        }
        Ok(None)
    }
    fn signal(&mut self, doc: DocumentId, s: LaunchSignal) -> PortResult<()> {
        self.check(doc)?;
        self.signals.push(s);
        Ok(())
    }
    fn release(&mut self, l: ReleaseLease) {
        self.leases.retain(|_, v| v.token != l.token);
    }
}
impl ResponsePort for PipelineDouble {
    fn request(&mut self, r: Request) -> PortResult<()> {
        self.check(r.document)?;
        if r.id == 0 || !self.issued.insert(r.id) {
            return Err(PortError::Stale);
        }
        self.active.insert(r.id);
        Ok(())
    }
    fn receive(&mut self, id: RequestId, p: ResponsePart) -> PortResult<()> {
        if !self.active.contains(&id) {
            return Err(PortError::Stale);
        }
        if matches!(
            p,
            ResponsePart::End | ResponsePart::Cancelled | ResponsePart::Failed(_)
        ) {
            self.active.remove(&id);
        }
        self.responses.push((id, p));
        Ok(())
    }
    fn cancel(&mut self, id: RequestId) {
        if self.candidate == Some(id) {
            self.candidate = None;
            return;
        }
        let _ = self.receive(id, ResponsePart::Cancelled);
    }
}
impl ResourcePort for PipelineDouble {
    fn discover(&mut self, r: Resource) -> PortResult<RequestId> {
        let id = r.request.id;
        self.request(r.request.clone())?;
        self.resources.push(r);
        Ok(id)
    }
}
impl ParserPort for PipelineDouble {
    fn feed(&mut self, d: DocumentId, b: &[u8], eof: bool) -> PortResult<ParserState> {
        self.check(d)?;
        if self.pause.is_some() {
            return Err(PortError::Busy);
        }
        self.bytes.extend_from_slice(b);
        if let Some(p) = self.next_pause.take() {
            self.check(p.document)?;
            self.pause = Some(p);
            return Ok(ParserState::Suspended(p));
        }
        Ok(if eof {
            ParserState::Complete
        } else {
            ParserState::NeedBytes
        })
    }
    fn write(&mut self, p: InsertionPoint, s: &str) -> PortResult<()> {
        if self.pause != Some(p) {
            return Err(PortError::Stale);
        }
        self.writes.push(s.into());
        Ok(())
    }
    fn resume(&mut self, p: InsertionPoint) -> PortResult<ParserState> {
        if self.pause != Some(p) {
            return Err(PortError::Stale);
        }
        self.pause = None;
        Ok(ParserState::NeedBytes)
    }
    fn cancel(&mut self, d: DocumentId) {
        if self.current == Some(d) {
            self.previous = self.current.take();
            self.pause = None;
            self.active.clear();
        }
    }
}
impl TokenPort for PipelineDouble {
    fn emit(&mut self, d: DocumentId, t: HtmlToken) -> PortResult<()> {
        self.check(d)?;
        self.tokens.push(t);
        Ok(())
    }
}
impl StylePort for PipelineDouble {
    fn invalidate(&mut self, n: NodeId, _: Option<&str>) {
        self.invalidated.push(n);
    }
    fn computed(&mut self, n: NodeId, p: &str, _: Viewport) -> PortResult<String> {
        self.styles
            .get(&(n, p.into()))
            .cloned()
            .ok_or(PortError::Unsupported)
    }
}
impl ExecutionPort for PipelineDouble {
    fn execute(&mut self, s: Script) -> PortResult<Evaluation> {
        self.check(s.document)?;
        self.scripts.push(s);
        self.results.pop_front().ok_or(PortError::Unsupported)
    }
    fn resolve_module(&self, base: &str, s: &str) -> PortResult<String> {
        self.modules
            .get(&(base.into(), s.into()))
            .cloned()
            .ok_or(PortError::NotFound)
    }
    fn microtasks(&mut self, d: DocumentId) -> PortResult<usize> {
        self.check(d)?;
        self.work.push("microtasks");
        Ok(0)
    }
    fn frame(&mut self, d: DocumentId, _: u64) -> PortResult<()> {
        self.check(d)?;
        self.work.push("frame");
        Ok(())
    }
    fn close(&mut self, d: DocumentId) {
        ParserPort::cancel(self, d);
    }
}
