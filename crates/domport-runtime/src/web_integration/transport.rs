//! This closed ResponsePort serves only supplied bytes. No sockets, files,
//! credentials, extension grants, redirects or fallback resource lookup.
use crate::contract::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, VecDeque},
    sync::atomic::{AtomicU64, Ordering},
};
use url::Url;

pub(super) fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(super) struct Transport {
    document: DocumentId,
    base: Url,
    files: BTreeMap<String, String>,
    pending: BTreeMap<RequestId, VecDeque<ResponsePart>>,
    pub trace: Vec<Value>,
}

impl Transport {
    pub fn new(document: DocumentId, base: Url, files: BTreeMap<String, String>) -> Self {
        Self {
            document,
            base,
            files,
            pending: Default::default(),
            trace: vec![],
        }
    }

    pub fn files_entry(&self) -> PortResult<&str> {
        self.files
            .get("entry.mjs")
            .map(String::as_str)
            .ok_or(PortError::NotFound)
    }

    pub fn read(&mut self, name: &str, method: &str, body: &[u8]) -> PortResult<String> {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let id = NEXT
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
            .map_err(|_| PortError::Quota)?;
        let request = Request {
            id,
            document: self.document,
            url: self.base.join(name).map_err(|_| PortError::Syntax)?.into(),
            method: method.into(),
            headers: vec![],
            body: body.to_vec(),
            lease: None,
        };
        self.request(request)?;
        let mut data = Vec::new();
        for part in self.pending.remove(&id).ok_or(PortError::Stale)? {
            match part {
                ResponsePart::Head { status: 200, .. } => {}
                ResponsePart::Bytes(bytes) => data.extend(bytes),
                ResponsePart::End => {
                    return String::from_utf8(data).map_err(|_| PortError::Invalid);
                }
                _ => return Err(PortError::Io),
            }
        }
        Err(PortError::Io)
    }
}

impl ResponsePort for Transport {
    fn request(&mut self, request: Request) -> PortResult<()> {
        if request.document != self.document {
            return Err(PortError::Stale);
        }
        if self.pending.contains_key(&request.id)
            || self.trace.len() >= 64
            || request.body.len() > 1024
        {
            return Err(PortError::Quota);
        }
        let path = request
            .url
            .strip_prefix(self.base.as_str())
            .ok_or(PortError::Denied)?;
        let (bytes, mime, observation) = match (request.method.as_str(), path) {
            ("GET", "entry.mjs" | "app.mjs" | "action.mjs" | "index.html") => {
                let body = self.files.get(path).ok_or(PortError::NotFound)?;
                let mime = if path.ends_with(".html") {
                    "text/html"
                } else {
                    "text/javascript"
                };
                (
                    body.as_bytes().to_vec(),
                    mime,
                    json!({"method":"GET","path":path,"sha256":digest(body.as_bytes())}),
                )
            }
            ("POST", "action") => {
                let body = std::str::from_utf8(&request.body).map_err(|_| PortError::Invalid)?;
                (
                    request.body.clone(),
                    "text/plain",
                    json!({"method":"POST","path":path,"body":body}),
                )
            }
            _ => return Err(PortError::Denied),
        };
        self.trace.push(observation);
        self.pending.insert(request.id, VecDeque::new());
        self.receive(
            request.id,
            ResponsePart::Head {
                status: 200,
                final_url: request.url,
                headers: vec![("content-type".into(), mime.into())],
            },
        )?;
        self.receive(request.id, ResponsePart::Bytes(bytes))?;
        self.receive(request.id, ResponsePart::End)
    }
    fn receive(&mut self, id: RequestId, part: ResponsePart) -> PortResult<()> {
        let queue = self.pending.get_mut(&id).ok_or(PortError::Stale)?;
        match (queue.back(), &part) {
            (None, ResponsePart::Head { .. })
            | (
                Some(ResponsePart::Head { .. } | ResponsePart::Bytes(_)),
                ResponsePart::Bytes(_) | ResponsePart::End,
            ) => {
                queue.push_back(part);
                Ok(())
            }
            _ => Err(PortError::Invalid),
        }
    }
    fn cancel(&mut self, id: RequestId) {
        self.pending.remove(&id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn origin_method_path_and_request_lifetime() {
        let doc = DocumentId {
            surface: 1,
            generation: 2,
        };
        let base = Url::parse("https://frameworks.invalid/vue-client/").unwrap();
        let mut port = Transport::new(doc, base.clone(), BTreeMap::new());
        assert_eq!(
            port.read("//untrusted.invalid/action", "POST", b"1"),
            Err(PortError::Denied)
        );
        assert_eq!(
            port.read("../react-client/action", "POST", b"1"),
            Err(PortError::Denied)
        );
        assert_eq!(
            port.read("./action", "DELETE", b"1"),
            Err(PortError::Denied)
        );
        assert_eq!(
            port.read("./entry.mjs", "GET", b""),
            Err(PortError::NotFound)
        );
        assert_eq!(port.read("./action", "POST", b"1").unwrap(), "1");
        assert_eq!(port.trace.len(), 1);
        let mut request = Request {
            id: 93,
            document: doc,
            url: base.join("action").unwrap().into(),
            method: "POST".into(),
            headers: vec![],
            body: vec![],
            lease: None,
        };
        port.request(request.clone()).unwrap();
        port.cancel(93);
        assert_eq!(port.receive(93, ResponsePart::End), Err(PortError::Stale));
        request.document.generation += 1;
        assert_eq!(port.request(request), Err(PortError::Stale));
    }
}
