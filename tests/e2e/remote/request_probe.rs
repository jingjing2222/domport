//! Included only by the disposable test application, inside network::bindings.
//! The document thread owns this snapshot. Keep one web request per realm,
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

impl Client {
    pub(in crate::network) fn observe_send_failure(&self, ticket: RequestId, detail: SendDetail) {
        self.web.probe.borrow_mut().record_send(ticket, detail);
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
