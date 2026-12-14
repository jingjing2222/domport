//! Compiled only in the disposable mobile test application. Inspection stays on
//! the page's owner thread, reads the real tree and never evaluates web code.
use super::*;
use crate::{resources::Phase, scripts::Stage};
use serde::Deserialize;
use serde_json::{Value, json};
use url::Url;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Inspection {
    #[serde(default)]
    selectors: Vec<String>,
    #[serde(default)]
    traces: bool,
    #[serde(default)]
    class: bool,
    #[serde(default)]
    exchange: bool,
}

// Failure messages may include arbitrary exception text, private request
// data or server-supplied content. Keep only these closed categories.
fn failure_class(error: &Failure) -> &'static str {
    match error {
        Failure::Network(reason) => match reason.as_str() {
            "timeout" => "network-timeout",
            "MIME" => "network-mime",
            "cookie store" => "cookie-store",
            "mixed content" => "mixed-content",
            "request" => "request",
            "integrity" | "integrity requires a readable response" => "integrity",
            "CORS" | "CORS preflight" => "cors",
            "quota" | "response quota" => "response-quota",
            "cache miss" | "cache invalidation" => "cache",
            "offline" => "offline",
            "same origin required" | "cross-origin resource policy" => "origin-policy",
            "script policy" => "script-policy",
            "service worker" | "service worker installation" => "service-worker",
            other if other.starts_with("CSP:") => "csp",
            "connection lost" => "connection-lost",
            "network or TLS failure" => "network-or-tls",
            "truncated or undecodable body" => "response-body",
            _ => "network",
        },
        Failure::Policy(PortError::Exception(_)) => "script-exception",
        Failure::Policy(PortError::Quota) => "quota",
        Failure::Policy(PortError::Stale) => "stale",
        Failure::Policy(PortError::Denied) => "denied",
        Failure::Policy(PortError::Syntax) => "syntax",
        Failure::Policy(_) => "policy",
        Failure::Cancelled => "cancelled",
        Failure::Status(_) => "http-status",
        Failure::Mime => "mime",
        Failure::Decode => "decode",
        Failure::Cycle => "cycle",
    }
}

fn address(url: &Url) -> Value {
    // Never return credentials, query values, header values or raw HTML. The
    // fixture verifies the actual body and form data at the receiving server.
    let mut keys = url
        .query_pairs()
        .map(|(name, _)| name.into_owned())
        .collect::<Vec<_>>();
    keys.sort();
    json!({"origin":url.origin().ascii_serialization(),"path":url.path(),"query":keys,
        "fragment":url.fragment().unwrap_or_default()})
}

fn label(doc: &Document, start: NodeId) -> PortResult<String> {
    let mut stack = vec![start];
    let mut text = String::new();
    while let Some(node) = stack.pop() {
        let item = doc.node_ref(node)?;
        match &item.kind {
            NodeKind::Text(data) => {
                text.extend(data.chars().take(4096 - text.len().min(4096)));
                if text.len() >= 4096 {
                    break;
                }
            }
            NodeKind::Comment(_) => {}
            NodeKind::Element(name)
                if matches!(
                    name.as_str(),
                    "script" | "style" | "noscript" | "input" | "textarea" | "template"
                ) => {}
            _ => stack.extend(item.children.iter().rev().copied()),
        }
    }
    Ok(text.split_whitespace().collect::<Vec<_>>().join(" "))
}

impl Page {
    pub fn observe_remote(&self, url: &str, input: &[u8], dispatched: u64) -> PortResult<Vec<u8>> {
        if input.len() > 8192 {
            return Err(PortError::Invalid);
        }
        let read: Inspection = serde_json::from_slice(input).map_err(|_| PortError::Invalid)?;
        if read.selectors.len() > 48 || read.selectors.iter().any(|s| s.len() > 256) {
            return Err(PortError::Quota);
        }
        let base = Url::parse(url).map_err(|_| PortError::Invalid)?;
        let mut data = self.vm()?.with_document(|doc| {
            let mut matches = serde_json::Map::new();
            for selector in &read.selectors {
                let Some(id) = doc.query_selector(doc.document_node(), selector)? else {
                    matches.insert(selector.clone(), Value::Null);
                    continue;
                };
                let node = doc.node_ref(id)?;
                let NodeKind::Element(tag) = &node.kind else {
                    return Err(PortError::Invalid);
                };
                let mut item = json!({"id":id, "tag":tag, "text":label(doc,id)?,
                    "disabled":doc.attribute(id,"disabled")?.is_some()});
                if let Some(value) = doc.attribute(id, "href")?
                    && let Ok(link) = base.join(value)
                {
                    item["link"] = address(&link);
                }
                if let Some(size) = doc.loaded_image_size(id)? {
                    item["image"] = json!([size.width, size.height]);
                }
                if let Some(child) = self.children.get(&id)
                    && child.page.policy().principal().origin == self.policy().principal().origin
                {
                    item["frame"] = child.page.vm()?.with_document(|doc| {
                        let content = label(doc, doc.body()?)?;
                        Ok(json!({"text":content, "complete":child.page.complete(),
                            "generation":child.page.identity().generation}))
                    })?;
                }
                if read.class {
                    item["class"] = json!(doc.attribute(id, "class")?);
                }
                matches.insert(selector.clone(), item);
            }
            Ok(json!({
                "generation":doc.presentation_id().generation, "realmGeneration":self.identity().generation,
                "surface":self.identity().surface,
                "request":self.request(), "revision":doc.applied_revision(),
                "address":address(&base), "viewport":doc.viewport(), "nodes":matches,
                "ready":format!("{:?}",self.ready_state()), "complete":self.complete(),
                "policy":{"realm":format!("{:?}",self.policy().realm()),
                    "installed":self.policy().principal().app.is_some(),
                    "grants":self.policy().remote_grants(), "dispatched":dispatched}
            }))
        })?;
        let hits = self.requests.local.iter().map(|(id, url)| {
            json!({"request":id, "origin":url.origin().ascii_serialization(), "path":url.path()})
        });
        data["localResponses"] = Value::Array(hits.collect());
        if read.exchange {
            data["exchange"] = self.active_client().observed_web_request();
        }
        if read.traces {
            let mut activity = Vec::new();
            for row in &self.trace {
                activity.push(json!({"sequence":row.sequence, "generation":row.document.generation,
                    "request":row.request, "element":null, "monotonicNs":row.monotonic_ns.to_string(),
                    "event":format!("{:?}",row.event)}));
            }
            let mut resources = Vec::new();
            for row in self.graph.borrow().trace() {
                let mut item = json!({"sequence":row.sequence, "request":row.request, "element":row.element,
                    "generation":row.document.generation, "monotonicNs":row.monotonic_ns.to_string(),
                    "ticket":row.ticket, "destination":row.destination});
                if let Ok(url) = base.join(&row.url)
                    && matches!(url.scheme(), "https" | "http")
                {
                    item["address"] = address(&url);
                }
                let event = match row.phase {
                    Phase::Discovered { .. } => "Discovered",
                    Phase::Requested(_) => "Requested",
                    Phase::Reused { .. } => "Reused",
                    Phase::Received { status, .. } => {
                        item["status"] = json!(status);
                        "Received"
                    }
                    Phase::Applied => "Applied",
                    Phase::Failed(ref error) => {
                        let cause = failure_class(error);
                        item["failure"] = json!(cause);
                        if matches!(cause, "network-or-tls" | "network-timeout")
                            && item.get("address").is_some()
                            && let Some(detail) = self
                                .active_client()
                                .observed_resource_send(row.document, row.request)
                        {
                            item["send"] = detail;
                        }
                        "Failed"
                    }
                    Phase::Cancelled => "Cancelled",
                };
                item["event"] = json!(event);
                resources.push(item);
            }
            let mut scripts = Vec::new();
            for row in self.scripts.remote_events() {
                let (event, failure) = match &row.stage {
                    Stage::Exception(_) => ("Exception".into(), Some("execution")),
                    Stage::Failed(error) => ("Failed".into(), Some(failure_class(error))),
                    stage => (format!("{stage:?}"), None),
                };
                let mut item = json!({"sequence":row.sequence, "element":row.node, "request":self.request(),
                    "generation":row.document.generation, "monotonicNs":row.monotonic_ns.to_string(),
                    "queue":format!("{:?}",row.queue), "event":event});
                if let Some(reason) = failure {
                    item["failure"] = json!(reason);
                }
                scripts.push(item);
            }
            data["traces"] = json!({"lifecycle":activity,"resources":resources,"scripts":scripts});
        }
        serde_json::to_vec(&data).map_err(|_| PortError::Invalid)
    }
}

#[test]
fn remote_failure_labels_never_include_untrusted_text() {
    let private = "https://private.invalid/?nonce=opaque";
    assert_eq!(failure_class(&Failure::Network(private.into())), "network");
    assert_eq!(
        failure_class(&Failure::Policy(PortError::Exception(private.into()))),
        "script-exception"
    );
    assert_eq!(
        failure_class(&Failure::Network("timeout".into())),
        "network-timeout"
    );
    assert_eq!(
        failure_class(&Failure::Network("MIME".into())),
        "network-mime"
    );
    assert_eq!(
        failure_class(&Failure::Network(format!("CSP:{private}"))),
        "csp"
    );
    assert_eq!(failure_class(&Failure::Policy(PortError::Quota)), "quota");
}
