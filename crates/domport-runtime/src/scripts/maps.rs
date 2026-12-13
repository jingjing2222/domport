//! Import maps are normalized when the script is prepared. Source names
//! are resolved against the importing module's final URL, not the page's.
use crate::{contract::*, policy::network_url};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use url::Url;

type Entries = BTreeMap<String, Option<String>>;

#[derive(Clone, Default)]
pub(crate) struct ImportMap {
    entries: Entries,
    scopes: BTreeMap<String, Entries>,
    integrity: BTreeMap<String, String>,
    // Normalized specifier -> final referrer URLs that already resolved it.
    resolved: BTreeMap<String, BTreeSet<String>>,
}

fn url_name(base: &Url, specifier: &str) -> Option<Url> {
    if specifier.starts_with('/') || specifier.starts_with("./") || specifier.starts_with("../") {
        base.join(specifier).ok()
    } else {
        Url::parse(specifier).ok()
    }
}
fn normalized(base: &Url, specifier: &str) -> String {
    url_name(base, specifier).map_or_else(|| specifier.to_owned(), Into::into)
}
fn entries(base: &Url, value: &Value) -> PortResult<Entries> {
    let mut result = Entries::new();
    for (key, target) in value.as_object().ok_or(PortError::Syntax)? {
        if key.is_empty() {
            continue;
        }
        let key = normalized(base, key);
        let entry = target
            .as_str()
            .and_then(|s| url_name(base, s))
            .and_then(|url| network_url(url.as_str()).ok())
            .filter(|url| !key.ends_with('/') || url.as_str().ends_with('/'))
            .map(Into::into);
        result.entry(key).or_insert(entry);
    }
    Ok(result)
}
fn in_scope(scope: &str, referrer: &str) -> bool {
    referrer == scope || (scope.ends_with('/') && referrer.starts_with(scope))
}
fn lookup(entries: &Entries, key: &str) -> PortResult<Option<String>> {
    if let Some(target) = entries.get(key) {
        return target.clone().map(Some).ok_or(PortError::Denied);
    }
    if let Some((prefix, target)) = entries
        .iter()
        .rev()
        .find(|(k, _)| k.ends_with('/') && key.starts_with(*k))
    {
        let root = target.as_deref().ok_or(PortError::Denied)?;
        let mapped = network_url(root)?
            .join(&key[prefix.len()..])
            .map_err(|_| PortError::Syntax)?;
        if !mapped.as_str().starts_with(root) {
            return Err(PortError::Denied);
        }
        return Ok(Some(network_url(mapped.as_str())?.into()));
    }
    Ok(None)
}
impl ImportMap {
    pub fn parse(base: &Url, source: &str) -> PortResult<Self> {
        if source.len() > (4 << 20) {
            return Err(PortError::Quota);
        }
        let map: Value = serde_json::from_str(source).map_err(|_| PortError::Syntax)?;
        let map = map.as_object().ok_or(PortError::Syntax)?;
        let mut result = Self::default();
        if let Some(imports) = map.get("imports") {
            result.entries = entries(base, imports)?
        }
        if let Some(scopes) = map.get("scopes") {
            for (scope, value) in scopes.as_object().ok_or(PortError::Syntax)? {
                if let Ok(url) = base.join(scope) {
                    result.scopes.insert(url.into(), entries(base, value)?);
                }
            }
        }
        if let Some(integrity) = map.get("integrity") {
            for (name, value) in integrity.as_object().ok_or(PortError::Syntax)? {
                if let (Some(url), Some(hash)) = (url_name(base, name), value.as_str()) {
                    result.integrity.insert(url.into(), hash.into());
                }
            }
        }
        Ok(result)
    }
    pub fn record(&mut self, base: &Url, name: &str) {
        self.resolved
            .entry(normalized(base, name))
            .or_default()
            .insert(base.as_str().to_owned());
    }
    pub fn merge(&mut self, next: Self) {
        // The loader discovers dependencies before QuickJS links them. Later
        // maps cannot change those resolutions, even via a new prefix or scope.
        let conflicts = |key: &str, scope: Option<&str>| {
            self.resolved
                .range(key.to_owned()..)
                .take_while(|(name, _)| {
                    name.as_str() == key || (key.ends_with('/') && name.starts_with(key))
                })
                .any(|(_, referrers)| {
                    scope.is_none_or(|s| referrers.iter().any(|base| in_scope(s, base)))
                })
        };
        for (k, v) in next.entries {
            if !conflicts(&k, None) {
                self.entries.entry(k).or_insert(v);
            }
        }
        for (scope, entries) in next.scopes {
            for (k, v) in entries {
                if !conflicts(&k, Some(&scope)) {
                    self.scopes
                        .entry(scope.clone())
                        .or_default()
                        .entry(k)
                        .or_insert(v);
                }
            }
        }
        for (k, v) in next.integrity {
            self.integrity.entry(k).or_insert(v);
        }
    }
    pub fn integrity(&self, name: &str) -> Option<&str> {
        self.integrity.get(name).map(String::as_str)
    }
    pub fn resolve(&self, base: &Url, name: &str) -> PortResult<Option<String>> {
        let key = normalized(base, name);
        for (scope, entries) in self.scopes.iter().rev() {
            if in_scope(scope, base.as_str())
                && let Some(target) = lookup(entries, &key)?
            {
                return Ok(Some(target));
            }
        }
        lookup(&self.entries, &key)
    }
}
