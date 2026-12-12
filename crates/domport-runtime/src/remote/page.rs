//! The URL controller delegates all document behavior to a single page.
//! S05 supplies the full resource and lifecycle scheduler on this boundary.
use super::*;
use crate::{
    loader::HtmlLoader,
    web::{ReadyState, WebTarget},
};
use domport_core::dom::Document;

pub struct Page {
    policy: DocumentPolicy,
    vm: Rc<Vm<Document>>,
    client: Rc<Client>,
    parser: HtmlLoader,
    complete: bool,
}
impl Page {
    pub fn new(
        policy: DocumentPolicy,
        client: Rc<Client>,
        url: &str,
        headers: Headers,
        _request: RequestId,
        host: Host<'_>,
    ) -> PortResult<Self> {
        client.check_policy(&policy)?;
        let mut doc = Document::empty(policy.id(), host.viewport)?;
        doc.set_text_backend(host.text)?;
        doc.set_image_backend(host.images)?;
        let vm = Rc::new(Vm::with_budget(
            doc,
            Default::default(),
            policy.budget().clone(),
        )?);
        policy.attach(&vm)?;
        client.install(&vm)?;
        let encoding = header(&headers, "content-type").and_then(|v| {
            v.split(';').skip(1).find_map(|v| {
                let (k, raw) = v.split_once('=')?;
                k.trim()
                    .eq_ignore_ascii_case("charset")
                    .then(|| raw.trim().trim_matches(['"', '\'']))
            })
        });
        let parser = HtmlLoader::with_scripting(vm.clone(), url, encoding, host.scripting)?;
        Ok(Self {
            policy,
            vm,
            client,
            parser,
            complete: false,
        })
    }
    pub fn identity(&self) -> DocumentId {
        self.policy.id()
    }
    pub fn policy(&self) -> &DocumentPolicy {
        &self.policy
    }
    pub fn vm(&self) -> PortResult<Rc<Vm<Document>>> {
        self.policy.require_live()?;
        Ok(self.vm.clone())
    }
    pub fn receive(&mut self, part: &ResponsePart) -> PortResult<usize> {
        let (bytes, eof) = match part {
            ResponsePart::Bytes(b) => (b.as_slice(), false),
            ResponsePart::End => (&[][..], true),
            _ => return Err(PortError::Invalid),
        };
        let mut state = self.parser.feed(self.identity(), bytes, eof)?;
        while let ParserState::Suspended(point) = state {
            let script = self.parser.script(point)?;
            let nonce = script.attributes.get("nonce").map_or("", String::as_str);
            let kind = script
                .attributes
                .get("type")
                .map_or("", String::as_str)
                .trim()
                .to_ascii_lowercase();
            if !script.attributes.contains_key("src")
                && matches!(
                    kind.as_str(),
                    "" | "application/javascript"
                        | "text/javascript"
                        | "application/ecmascript"
                        | "text/ecmascript"
                )
                && self
                    .client
                    .check_inline(
                        "script",
                        nonce,
                        &script.source,
                        script.had_duplicate_attributes,
                        true,
                    )
                    .is_ok()
            {
                let filename = self.parser.url().to_string();
                let _ = self
                    .parser
                    .evaluate_classic(point, &script.source, &filename);
            }
            state = self.parser.resume(point)?;
        }
        if state == ParserState::Complete {
            self.vm.set_ready_state(ReadyState::Interactive)?;
            self.vm
                .dispatch_web_event(WebTarget::Document, "DOMContentLoaded")?;
            self.vm.set_ready_state(ReadyState::Complete)?;
            self.vm.dispatch_web_event(WebTarget::Window, "load")?;
            self.complete = true
        }
        Ok(bytes.len())
    }
    pub fn complete(&self) -> bool {
        self.complete
    }
    pub fn pump(&mut self, now: u64) -> PortResult<bool> {
        let network = self.client.pump_web(&self.vm)?;
        let tasks = self.vm.run_tasks(now)?;
        Ok(network || tasks != 0)
    }
    pub fn hide(&mut self, _now: u64) {
        let _ = self.vm.dispatch_web_event(WebTarget::Window, "pagehide");
    }
    pub fn resize(&mut self, viewport: Viewport) -> PortResult<()> {
        self.vm.with_document(|d| d.resize(viewport))
    }
    pub fn click(&mut self, event: Tap) -> PortResult<bool> {
        self.vm.click(event)
    }
    pub fn render(&mut self, now: u64) -> PortResult<Option<MountBatch>> {
        self.vm.animation_frame(now)?;
        self.vm.with_document(DocumentPort::flush)
    }
    pub fn ack(&mut self, generation: u64, rev: u64, applied: bool) -> PortResult<()> {
        self.vm.with_document(|d| d.ack(generation, rev, applied))
    }
}
impl Drop for Page {
    fn drop(&mut self) {
        self.client.cancel_all();
        self.parser.cancel(self.identity());
        self.policy.retire_with_owner();
        self.vm.revoke();
    }
}
