//! HTTP cache partitioned by document origin, account, app, channel and
//! release. CacheStorage is separate. Partition by the effective request
//! headers (including cookies) before adding conditional validators. A
//! same-origin Referer path is a variant only if named by Vary.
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
fn prefix(url: &url::Url) -> String {
    let mut target = url.clone();
    target.set_fragment(None);
    format!("{}:", digest(target.as_str()))
}
pub(super) fn invalidate(
    db: &Bucket,
    url: &url::Url,
    headers: &Headers,
) -> crate::contract::PortResult<()> {
    let mut prefixes = vec![prefix(url)];
    for name in ["location", "content-location"] {
        if let Some(value) = one(headers, name)
            && let Ok(related) = url.join(value)
            && related.origin() == url.origin()
        {
            prefixes.push(prefix(&related));
        }
    }
    db.invalidate_http(&prefixes)
}
#[derive(Clone)]
pub(super) struct Key {
    base: String,
    variant: Option<String>,
}

pub(super) fn key(r: &Resource, url: &url::Url, headers: &Headers) -> Key {
    let mut effective = headers.clone();
    let mut normalized = false;
    for (name, value) in &mut effective {
        if name.eq_ignore_ascii_case("referer")
            && let Ok(source) = url::Url::parse(value)
            && source.origin() == url.origin()
        {
            *value = source.origin().ascii_serialization();
            normalized = true;
        }
    }
    let base = prefix(url)
        + &digest(
            serde_json::to_vec(&(
                &r.mode,
                &r.credentials,
                &r.destination,
                &r.integrity,
                effective,
            ))
            .expect("serializable key"),
        );
    let variant = normalized.then(|| {
        format!(
            "{}:{}",
            base,
            digest(serde_json::to_vec(headers).expect("headers"))
        )
    });
    Key { base, variant }
}

impl Key {
    // An empty base record selects the exact referring-URL variants. A
    // response body is always prefixed by a non-empty metadata block.
    fn read(&self, db: &Bucket) -> Option<Vec<u8>> {
        let bytes = db.get(&self.base).ok()??;
        if bytes.is_empty() {
            db.get(self.variant.as_ref()?).ok()?
        } else {
            Some(bytes)
        }
    }

    pub fn remove(&self, db: &Bucket) {
        let active = self
            .variant
            .as_ref()
            .filter(|_| matches!(db.get(&self.base), Ok(Some(bytes)) if bytes.is_empty()));
        let _ = db.put(active.unwrap_or(&self.base), None);
    }

    fn store(&self, db: &Bucket, vary: bool, bytes: Vec<u8>, epoch: u64) {
        let mut changes = Vec::new();
        if vary && let Some(variant) = &self.variant {
            // A transition back to Vary (or eviction of the marker) must
            // never resurrect a variant from an older cache policy.
            if !matches!(db.get(&self.base), Ok(Some(old)) if old.is_empty()) {
                let Ok(keys) = db.keys() else { return };
                let prefix = format!("{}:", self.base);
                changes.extend(
                    keys.into_iter()
                        .filter(|k| k.starts_with(&prefix))
                        .map(|k| (k, None)),
                );
            }
            changes.push((self.base.clone(), Some(vec![])));
            changes.push((variant.clone(), Some(bytes)));
        } else {
            changes.push((self.base.clone(), Some(bytes)));
        }
        // Both the marker and body share the invalidation epoch and one
        // transaction. Eviction cannot create a half-written response.
        if db.apply_http(epoch, &changes) == Err(crate::contract::PortError::Quota)
            && let Ok(keys) = db.keys()
        {
            let mut retry: Vec<_> = keys.into_iter().take(16).map(|k| (k, None)).collect();
            retry.extend(changes);
            let _ = db.apply_http(epoch, &retry);
        }
    }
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
pub(super) fn can_lookup(headers: &Headers) -> bool {
    !has(headers, "no-store")
        && !headers.iter().any(|(name, _)| {
            [
                "range",
                "if-none-match",
                "if-modified-since",
                "if-unmodified-since",
                "if-match",
                "if-range",
            ]
            .iter()
            .any(|field| name.eq_ignore_ascii_case(field))
        })
}

/// A validation request may use HTTP validators, but it cannot consume
/// already completed bytes from the document's preload table.
pub(crate) fn can_share_request(headers: &Headers) -> bool {
    can_lookup(headers) && !has(headers, "no-cache")
}

/// Shared by the HTTP cache and completed, unconsumed preloads. A later
/// header line has the same effect as another value in the first line.
pub(crate) fn allows_reuse(headers: &Headers) -> bool {
    !has(headers, "no-store")
        && !values(headers, "vary").any(|line| line.split(',').any(|v| v.trim() == "*"))
        && values(headers, "content-range").next().is_none()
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
        self.status == 200 && allows_reuse(&self.headers)
    }
    pub fn load(db: &Bucket, key: &Key) -> Option<Self> {
        let bytes = key.read(db)?;
        let len = u32::from_le_bytes(bytes.get(..4)?.try_into().ok()?) as usize;
        let mut response: Self = serde_json::from_slice(bytes.get(4..4 + len)?).ok()?;
        let body = bytes.get(4 + len..)?;
        if body.len() > MAX_ENTRY || !response.allowed() {
            return None;
        }
        response.body = body.into();
        Some(response)
    }
    pub fn save(&self, db: &Bucket, key: &Key, epoch: u64) {
        if self.body.len() > MAX_ENTRY || !self.allowed() {
            let _ = db.apply_http(epoch, &[(key.base.clone(), None)]);
            return;
        }
        let Ok(metadata) = serde_json::to_vec(self) else {
            return;
        };
        let mut bytes = (metadata.len() as u32).to_le_bytes().to_vec();
        bytes.extend(metadata);
        bytes.extend_from_slice(&self.body);
        let vary = values(&self.headers, "vary").any(|line| {
            line.split(',')
                .any(|v| v.trim().eq_ignore_ascii_case("referer"))
        });
        key.store(db, vary, bytes, epoch);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{contract::PortError, storage::Database};

    #[test]
    fn varying_referrers_do_not_resurrect_after_policy_changes() {
        let db = Database::memory().unwrap().bucket("cache".into(), 4096);
        let first = Key {
            base: "target".into(),
            variant: Some("target:first".into()),
        };
        let next = Key {
            base: "target".into(),
            variant: Some("target:next".into()),
        };
        let epoch = db.http_epoch().unwrap();
        first.store(&db, true, vec![1], epoch);
        assert!(next.read(&db).is_none());
        next.store(&db, true, vec![2], epoch);
        assert_eq!(first.read(&db), Some(vec![1]));
        first.store(&db, false, vec![3], epoch);
        assert_eq!(next.read(&db), Some(vec![3]));
        first.store(&db, true, vec![4], epoch);
        assert!(next.read(&db).is_none());
        assert_eq!(first.read(&db), Some(vec![4]));
        first.remove(&db);
        assert!(first.read(&db).is_none());
    }

    #[test]
    fn late_get_cannot_resurrect_invalidated_variants() {
        let db = Database::memory().unwrap().bucket("http".into(), 4096);
        let url = url::Url::parse("https://store.test/items").unwrap();
        let first = format!("{}en", prefix(&url));
        let second = format!("{}ko", prefix(&url));
        let other = "another unrelated resource".to_owned();
        let stale = db.http_epoch().unwrap();
        db.apply_http(
            stale,
            &[
                (first.clone(), Some(vec![1])),
                (other.clone(), Some(vec![9])),
            ],
        )
        .unwrap();
        db.apply_http(stale, &[(second.clone(), Some(vec![2]))])
            .unwrap();
        invalidate(&db, &url, &vec![]).unwrap();
        assert_eq!(db.get(&other).unwrap(), Some(vec![9]));
        assert_eq!(db.get(&first).unwrap(), None);
        assert_eq!(db.get(&second).unwrap(), None);
        let fresh = db.http_epoch().unwrap();
        db.apply_http(fresh, &[(first.clone(), Some(vec![3]))])
            .unwrap();
        assert_eq!(
            db.apply_http(stale, &[(first.clone(), Some(vec![1]))]),
            Err(PortError::Stale)
        );
        assert_eq!(db.get(&first).unwrap(), Some(vec![3]));
    }
}
