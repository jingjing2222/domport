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
                    Phase::Failed(_) => "Failed",
                    Phase::Cancelled => "Cancelled",
                };
                item["event"] = json!(event);
                resources.push(item);
            }
            let mut scripts = Vec::new();
            for row in self.scripts.remote_events() {
                let event = match row.stage {
                    Stage::Exception(_) => "Exception".into(),
                    Stage::Failed(_) => "Failed".into(),
                    _ => format!("{:?}", row.stage),
                };
                scripts.push(json!({"sequence":row.sequence, "element":row.node, "request":self.request(),
                    "generation":row.document.generation, "monotonicNs":row.monotonic_ns.to_string(),
                    "queue":format!("{:?}",row.queue), "event":event}));
            }
            data["traces"] = json!({"lifecycle":activity,"resources":resources,"scripts":scripts});
        }
        serde_json::to_vec(&data).map_err(|_| PortError::Invalid)
    }
}
