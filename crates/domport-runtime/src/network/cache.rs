//! HTTP cache partitioned by document origin, account, app, channel and
//! release. CacheStorage is separate. Hash all effective request headers,
//! including the actual cookie value, before adding conditional validators.
use super::{
    cookies::seconds,
    security::{one, values},
};
use crate::{
    contract::{Headers, Resource},
    storage::{Bucket, digest},
};
use serde::{Deserialize, Serialize};
use std::time::UNIX_EPOCH;

pub(super) const MAX_ENTRY: usize = 4 * 1024 * 1024;
pub(super) fn key(r: &Resource, url: &str, headers: &Headers) -> String {
    digest(
        serde_json::to_vec(&(
            url,
            &r.mode,
            &r.credentials,
            &r.destination,
            &r.integrity,
            headers,
        ))
        .expect("serializable key"),
    )
}
fn directives(headers: &Headers) -> impl Iterator<Item = (&str, Option<&str>)> {
    values(headers, "cache-control")
        .flat_map(|s| s.split(','))
        .map(|v| {
            let (k, value) = v.trim().split_once('=').map_or((v.trim(), None), |(k, v)| {
                (k.trim(), Some(v.trim().trim_matches('"')))
            });
            (k, value)
        })
}
pub(super) fn has(headers: &Headers, name: &str) -> bool {
    directives(headers).any(|(k, _)| k.eq_ignore_ascii_case(name))
}
fn date(headers: &Headers, name: &str) -> Option<i64> {
    httpdate::parse_http_date(one(headers, name)?)
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|v| v.as_secs() as i64)
}
#[derive(Serialize, Deserialize)]
pub(super) struct Entry {
    pub headers: Headers,
    pub status: u16,
    stored: i64,
    #[serde(skip)]
    pub body: Vec<u8>,
}
impl Entry {
    pub fn new(status: u16, h: &Headers) -> Self {
        let headers = h
            .iter()
            .filter(|(name, _)| {
                !matches!(
                    name.as_str(),
                    "set-cookie"
                        | "set-cookie2"
                        | "connection"
                        | "keep-alive"
                        | "transfer-encoding"
                        | "trailer"
                )
            })
            .cloned()
            .collect();
        Self {
            headers,
            status,
            stored: seconds(),
            body: vec![],
        }
    }
    pub fn reusable(&self, mode: &str) -> bool {
        let h = &self.headers;
        if mode == "no-cache" || has(h, "no-cache") {
            return false;
        }
        let age = one(h, "age")
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(0)
            .max(0);
        let date_ = date(h, "date").unwrap_or(self.stored);
        let age = (self.stored - date_)
            .max(age)
            .saturating_add((seconds() - self.stored).max(0));
        let mut lifetimes = directives(h).filter(|(k, _)| k.eq_ignore_ascii_case("max-age"));
        let lifetime = match lifetimes.next() {
            Some((_, value)) if lifetimes.next().is_none() => {
                value.and_then(|v| v.parse::<i64>().ok()).unwrap_or(0)
            }
            Some(_) => 0,
            None => date(h, "expires").map_or(0, |t| t - date_),
        };
        age < lifetime
            || (matches!(mode, "force-cache" | "only-if-cached") && !has(h, "must-revalidate"))
    }
    pub fn validators(&self, h: &mut Headers) -> bool {
        let mut any = false;
        for (key, name) in [
            ("etag", "if-none-match"),
            ("last-modified", "if-modified-since"),
        ] {
            if let Some(value) = one(&self.headers, key) {
                h.push((name.into(), value.into()));
                any = true
            }
        }
        any
    }
    pub fn update(&mut self, h: &Headers) {
        let delta = Self::new(self.status, h);
        self.stored = delta.stored;
        self.headers
            .retain(|(k, _)| k != "age" && !delta.headers.iter().any(|(new, _)| k == new));
        self.headers.extend(
            delta
                .headers
                .into_iter()
                .filter(|(name, _)| name != "content-length"),
        );
    }
    pub fn allowed(&self) -> bool {
        self.status == 200
            && !has(&self.headers, "no-store")
            && !values(&self.headers, "vary").any(|line| line.split(',').any(|v| v.trim() == "*"))
            && !values(&self.headers, "content-range").any(|_| true)
    }
    pub fn load(db: &Bucket, key: &str) -> Option<Self> {
        let bytes = db.get(key).ok()??;
        let len = u32::from_le_bytes(bytes.get(..4)?.try_into().ok()?) as usize;
        let mut response: Self = serde_json::from_slice(bytes.get(4..4 + len)?).ok()?;
        let body = bytes.get(4 + len..)?;
        if body.len() > MAX_ENTRY || !response.allowed() {
            return None;
        }
        response.body = body.into();
        Some(response)
    }
    pub fn save(&self, db: &Bucket, key: &str) {
        if self.body.len() > MAX_ENTRY || !self.allowed() {
            let _ = db.put(key, None);
            return;
        }
        let Ok(metadata) = serde_json::to_vec(self) else {
            return;
        };
        let mut bytes = (metadata.len() as u32).to_le_bytes().to_vec();
        bytes.extend(metadata);
        bytes.extend_from_slice(&self.body);
        // Caching is optional. A full cache must never turn a valid fetch
        // into a document failure or disturb other origins' quotas.
        if db.put(key, Some(bytes.clone())) == Err(crate::contract::PortError::Quota)
            && let Ok(keys) = db.keys()
        {
            let mut changes: Vec<_> = keys.into_iter().take(16).map(|k| (k, None)).collect();
            changes.push((key.into(), Some(bytes)));
            let _ = db.apply(None, &changes, false);
        }
    }
}
