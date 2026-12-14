//! Included only by the disposable test application, inside network::bindings.
//! The document thread owns this snapshot. Keep one web request per realm,
//! with no URLs, credentials, payloads, exception strings or timing callbacks.
use super::*;

#[derive(Default)]
pub(super) struct RequestProbe {
    sequence: u64,
    ticket: RequestId,
    kind: &'static str,
    phase: &'static str,
    status: u16,
    bytes: usize,
    local: bool,
}

impl RequestProbe {
    pub(super) fn begin(&mut self, resource: &Resource) {
        let kind = match (
            resource.destination.as_str(),
            resource.request.method.as_str(),
        ) {
            ("fetch", "GET") => "fetch-get",
            ("xhr", "POST") => "xhr-post",
            _ => "other",
        };
        *self = Self {
            sequence: self.sequence.saturating_add(1),
            kind,
            phase: "starting",
            ..Self::default()
        };
    }

    pub(super) fn admitted(&mut self, id: Option<RequestId>) {
        self.ticket = id.unwrap_or(0);
        self.phase = if id.is_some() { "pending" } else { "rejected" };
    }

    pub(super) fn received(&mut self, id: RequestId, part: &ResponsePart, local: bool) {
        if self.ticket != id {
            return;
        }
        self.phase = match part {
            ResponsePart::Head { status, .. } => {
                self.status = *status;
                self.local = local;
                "head"
            }
            ResponsePart::Bytes(bytes) => {
                self.bytes = self.bytes.saturating_add(bytes.len());
                "body"
            }
            ResponsePart::End => "end",
            ResponsePart::Cancelled => "cancelled",
            ResponsePart::Failed(why) => match why.as_str() {
                "network or TLS failure" => "network-or-tls",
                "connection lost" => "connection-lost",
                "timeout" => "timeout",
                "truncated or undecodable body" => "response-body",
                "CORS" | "CORS preflight" => "cors",
                "offline" => "offline",
                _ => "failed",
            },
        };
    }

    pub(super) fn delivered(&mut self, id: RequestId) {
        if self.ticket == id && self.phase == "end" {
            self.phase = "delivered";
        }
    }
}

impl Client {
    pub(crate) fn observed_web_request(&self) -> Value {
        let state = self.web.probe.borrow();
        json!({
            "sequence": state.sequence, "ticket": state.ticket, "kind": state.kind,
            "phase": state.phase, "status": state.status, "bytes": state.bytes, "local": state.local,
        })
    }
}
