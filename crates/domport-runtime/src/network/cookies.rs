//! One cookie bucket per registrable target domain and native identity.
//! Cookies use the actual response URL, never the initiating document path.
use super::Profile;
use crate::{
    contract::{PortError, PortResult},
    storage::{Bucket, scope},
};
use cookie::{Cookie, SameSite};
use serde::{Deserialize, Serialize};
use std::{
    net::IpAddr,
    sync::OnceLock,
    time::{SystemTime, UNIX_EPOCH},
};
use url::Url;
pub(super) fn seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}
fn session() -> u128 {
    static GENERATION: OnceLock<u128> = OnceLock::new();
    *GENERATION.get_or_init(|| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    })
}
fn site(url: &Url) -> &str {
    let host = url.host_str().unwrap_or("");
    if url.domain().is_none() {
        return host;
    }
    psl::domain_str(host).unwrap_or(host)
}
pub(super) fn same_site(a: &Url, b: &Url) -> bool {
    !site(a).is_empty() && a.scheme() == b.scheme() && site(a) == site(b)
}
fn matches_domain(host: &str, domain: &str) -> bool {
    host == domain
        || (host.parse::<IpAddr>().is_err()
            && host.strip_suffix(domain).is_some_and(|v| v.ends_with('.')))
}
fn matches_path(path: &str, prefix: &str) -> bool {
    path == prefix
        || path
            .strip_prefix(prefix)
            .is_some_and(|tail| prefix.ends_with('/') || tail.starts_with('/'))
}

#[derive(Serialize, Deserialize)]
struct Entry {
    name: String,
    value: String,
    domain: String,
    path: String,
    host_only: bool,
    secure: bool,
    http_only: bool,
    same_site: String,
    expires: Option<i64>,
    session: Option<u128>,
}
pub(super) struct Jar {
    bucket: Bucket,
}
impl Jar {
    pub fn for_url(profile: &Profile, namespace: &str, target: &Url) -> Self {
        Self {
            bucket: profile
                .db
                .bucket(scope(&["cookies", namespace, site(target)]), 1 << 20),
        }
    }
    fn entries(&self) -> PortResult<Vec<(String, Entry)>> {
        let mut list = vec![];
        let mut expired = vec![];
        for k in self.bucket.keys()? {
            let Some(raw) = self.bucket.get(&k)? else {
                continue;
            };
            let entry: Entry = serde_json::from_slice(&raw).map_err(|_| PortError::Io)?;
            if entry.expires.is_some_and(|v| v <= seconds())
                || entry.session.is_some_and(|id| id != session())
            {
                expired.push((k, None))
            } else {
                list.push((k, entry))
            }
        }
        if !expired.is_empty() {
            self.bucket.apply(None, &expired, false)?;
        }
        Ok(list)
    }
    pub fn header(
        &self,
        target: &Url,
        script: bool,
        same: bool,
        safe_navigation: bool,
    ) -> PortResult<String> {
        let host = target.host_str().ok_or(PortError::Invalid)?;
        let mut list = self.entries()?;
        list.retain(|(_, e)| {
            (!e.http_only || !script)
                && (!e.secure || target.scheme() == "https")
                && (e.domain == host || (!e.host_only && matches_domain(host, &e.domain)))
                && matches_path(target.path(), &e.path)
                && (same || e.same_site == "none" || (e.same_site == "lax" && safe_navigation))
        });
        list.sort_by_key(|(_, e)| std::cmp::Reverse(e.path.len()));
        Ok(list
            .into_iter()
            .map(|(_, e)| format!("{}={}", e.name, e.value))
            .collect::<Vec<_>>()
            .join("; "))
    }
    pub fn set(&self, target: &Url, text: &str, script: bool, same_or_top: bool) -> PortResult<()> {
        if text.len() > 4096 || text.chars().any(char::is_control) {
            return Ok(());
        }
        let Ok(value) = Cookie::parse(text) else {
            return Ok(());
        };
        let host = target.host_str().ok_or(PortError::Invalid)?;
        let name = value.name();
        let secure = value.secure().unwrap_or(false);
        let http_only = value.http_only().unwrap_or(false);
        let same_site = match value.same_site() {
            Some(SameSite::Strict) => "strict",
            Some(SameSite::None) => "none",
            _ => "lax",
        };
        if name.is_empty()
            || name
                .bytes()
                .any(|b| b <= 32 || b >= 127 || b"()<>@,;:\\\"/[]?={}".contains(&b))
            || (secure && target.scheme() != "https")
            || (script && http_only)
            || (same_site == "none" && !secure)
            || (!same_or_top && same_site != "none")
        {
            return Ok(());
        }
        let lower = name.to_ascii_lowercase();
        if (lower.starts_with("__secure-") && !secure)
            || (lower.starts_with("__host-")
                && (!secure || value.domain().is_some() || value.path() != Some("/")))
            || ((lower.starts_with("__http-") || lower.starts_with("__host-http-"))
                && (!secure || !http_only))
        {
            return Ok(());
        }
        // Unsupported partitioned attributes must never degrade to globally
        // available third-party cookies.
        if text.split(';').skip(1).any(|a| {
            a.trim()
                .split('=')
                .next()
                .is_some_and(|s| s.eq_ignore_ascii_case("partitioned"))
        }) {
            return Ok(());
        }
        let mut host_only = true;
        let mut domain = host.to_owned();
        if let Some(raw) = value.domain().filter(|v| !v.is_empty()) {
            let Ok(parsed) = url::Host::parse(raw) else {
                return Ok(());
            };
            let candidate = parsed.to_string();
            if !matches_domain(host, &candidate) || candidate.ends_with('.') {
                return Ok(());
            }
            if psl::suffix_str(&candidate) == Some(candidate.as_str()) {
                if host != candidate {
                    return Ok(());
                }
            } else {
                domain = candidate;
                host_only = false
            }
        }
        let path = value
            .path()
            .filter(|p| p.starts_with('/'))
            .unwrap_or_else(|| {
                target
                    .path()
                    .rsplit_once('/')
                    .map(|v| v.0)
                    .filter(|v| !v.is_empty())
                    .unwrap_or("/")
            });
        let key = scope(&[name, &domain, path]);
        let existing = self.entries()?;
        for (k, item) in &existing {
            if (script && k == &key && item.http_only)
                || (!secure
                    && target.scheme() != "https"
                    && item.secure
                    && name == item.name
                    && (matches_domain(&domain, &item.domain)
                        || matches_domain(&item.domain, &domain))
                    && matches_path(path, &item.path))
            {
                return Ok(());
            }
        }
        let now = seconds();
        let expires = value
            .max_age()
            .map(|d| now.saturating_add(d.whole_seconds()))
            .or_else(|| value.expires_datetime().map(|t| t.unix_timestamp()))
            .map(|t| t.min(now + 400 * 86400));
        if expires.is_some_and(|t| t <= now) {
            return self.bucket.put(&key, None);
        }
        let entry = Entry {
            name: name.into(),
            value: value.value().into(),
            domain,
            path: path.into(),
            host_only,
            secure,
            http_only,
            same_site: same_site.into(),
            expires,
            session: expires.is_none().then(session),
        };
        let mut batch = vec![];
        if existing.len() >= 180 && !existing.iter().any(|(k, _)| k == &key) {
            batch.push((existing[0].0.clone(), None))
        }
        batch.push((
            key,
            Some(serde_json::to_vec(&entry).map_err(|_| PortError::Io)?),
        ));
        self.bucket.apply(None, &batch, false).map(drop)
    }
}
