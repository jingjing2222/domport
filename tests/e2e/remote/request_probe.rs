//! Included only by the disposable test application, inside network::bindings.
//! The document thread owns these records. Keep the last JS request and a bounded set of send errors,
//! with no URLs, credentials, payloads, exception strings or timing callbacks.
use super::*;
use crate::network::transport::send_probe::SendDetail;

#[derive(Default)]
pub(super) struct RequestProbe {
    sequence: u64,
    ticket: RequestId,
    kind: &'static str,
    phase: &'static str,
    status: u16,
    bytes: usize,
    local: bool,
    send: Option<SendDetail>,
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
        self.reset(kind);
    }

    fn reset(&mut self, kind: &'static str) {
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
        if id == 0 || self.ticket != id {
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
    fn record_send(&mut self, ticket: RequestId, detail: SendDetail) {
        if ticket != 0 && self.ticket == ticket && self.phase == "pending" {
            self.send = Some(detail);
        }
    }

    fn snapshot(&self) -> Value {
        let state = self;
        let mut observation = json!({
            "sequence": state.sequence, "ticket": state.ticket, "kind": state.kind,
            "phase": state.phase, "status": state.status, "bytes": state.bytes, "local": state.local,
        });
        if matches!(state.phase, "network-or-tls" | "timeout")
            && let Some(detail) = state.send
        {
            observation["send"] = json!(detail);
        }
        observation
    }
}

// Kept on the owning client only. A parser ticket is not a network
// RequestId, and one failed exchange may have several resource notices.
#[derive(Default)]
pub(super) struct ResourceSends(VecDeque<(RequestId, SendDetail)>);

impl ResourceSends {
    fn record(&mut self, request: RequestId, detail: SendDetail) {
        if request == 0 || self.0.iter().any(|(id, _)| *id == request) {
            return;
        }
        if self.0.len() == 32 {
            self.0.pop_front();
        }
        self.0.push_back((request, detail));
    }

    fn lookup(
        &self,
        owner: DocumentId,
        document: DocumentId,
        request: Option<RequestId>,
    ) -> Option<Value> {
        if owner != document {
            return None;
        }
        let key = request?;
        self.0
            .iter()
            .find(|(id, _)| *id == key)
            .map(|(_, detail)| json!(detail))
    }
}

impl Client {
    pub(in crate::network) fn observe_send_failure(&self, ticket: RequestId, detail: SendDetail) {
        self.web.probe.borrow_mut().record_send(ticket, detail);
        self.web.resource_sends.borrow_mut().record(ticket, detail);
    }

    pub(crate) fn observed_resource_send(
        &self,
        document: DocumentId,
        request: Option<RequestId>,
    ) -> Option<Value> {
        self.web
            .resource_sends
            .borrow()
            .lookup(self.policy.id(), document, request)
    }

    pub(crate) fn observed_web_request(&self) -> Value {
        self.web.probe.borrow().snapshot()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn detail() -> SendDetail {
        let err = reqwest::Client::new()
            .get("private fixture text")
            .build()
            .unwrap_err();
        SendDetail::capture(&err)
    }

    #[test]
    fn remote_failure_uses_network_identity_within_one_client() {
        let mut records = ResourceSends::default();
        let doc = DocumentId {
            surface: 71,
            generation: 9,
        };
        let error = detail();
        records.record(0, error);
        records.record(17, error);
        assert_eq!(records.lookup(doc, doc, None), None);
        assert_eq!(records.lookup(doc, doc, Some(0)), None);
        assert_eq!(records.lookup(doc, doc, Some(6)), None);
        for other in [
            DocumentId { surface: 70, ..doc },
            DocumentId {
                generation: 8,
                ..doc
            },
        ] {
            assert_eq!(records.lookup(doc, other, Some(17)), None);
        }
        let next = ResourceSends::default();
        assert_eq!(next.lookup(doc, doc, Some(17)), None);
        for _ in 0..2 {
            assert_eq!(records.lookup(doc, doc, Some(17)), Some(json!(error)));
        }
        for id in 18..=48 {
            records.record(id, error);
        }
        records.record(17, error);
        assert_eq!(records.0.len(), 32);
        assert_eq!(records.lookup(doc, doc, Some(17)), Some(json!(error)));
        records.record(49, error);
        assert_eq!(records.0.len(), 32);
        assert_eq!(records.lookup(doc, doc, Some(17)), None);
        assert_eq!(records.lookup(doc, doc, Some(18)), Some(json!(error)));
        assert_eq!(records.lookup(doc, doc, Some(49)), Some(json!(error)));
    }

    #[test]
    fn remote_failure_is_scoped_to_one_pending_ticket() {
        let mut probe = RequestProbe::default();
        let failure = ResponsePart::Failed("network or TLS failure".into());
        probe.reset("fetch-get");
        probe.admitted(Some(19));
        probe.record_send(0, detail());
        probe.record_send(20, detail());
        assert_eq!(probe.send, None, "mismatched send ticket");
        probe.record_send(19, detail());
        assert_eq!(probe.send, Some(detail()), "lost the current send");
        assert_eq!(
            probe.snapshot().get("send"),
            None,
            "pending send was published"
        );
        probe.received(20, &failure, false);
        assert_eq!(probe.phase, "pending", "foreign completion");
        probe.received(19, &failure, false);
        let failed = probe.snapshot();
        assert_eq!(failed["send"]["builder"], true);
        assert_eq!(failed["ticket"], 19);
        assert_eq!(failed["phase"], "network-or-tls");
        probe.reset("xhr-post");
        assert_eq!(probe.send, None, "previous detail survived begin");
        probe.admitted(Some(21));
        probe.delivered(19);
        probe.record_send(19, detail());
        assert_eq!(
            probe.send, None,
            "previous send was attributed to a new ticket"
        );
        probe.received(21, &ResponsePart::End, false);
        probe.record_send(21, detail());
        assert_eq!(probe.send, None, "terminal send");
        probe.delivered(21);
        assert_eq!(
            probe.snapshot(),
            json!({"sequence":2,"ticket":21,"kind":"xhr-post",
            "phase":"delivered","status":0,"bytes":0,"local":false})
        );
        probe.reset("fetch-get");
        probe.admitted(Some(22));
        probe.record_send(22, detail());
        probe.received(22, &ResponsePart::Failed("offline".into()), false);
        assert_eq!(probe.snapshot().get("send"), None, "unrelated failure");
        probe.reset("fetch-get");
        probe.admitted(None);
        probe.record_send(0, detail());
        probe.received(0, &failure, false);
        assert_eq!(probe.phase, "rejected");
        assert!(probe.send.is_none());
    }
}
