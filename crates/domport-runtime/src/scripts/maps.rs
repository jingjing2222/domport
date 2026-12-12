//! Import maps are normalized when the script is prepared. Source names
//! are resolved against the importing module's final URL, not the page's.
use crate::{contract::*, policy::network_url};
use serde_json::Value;
use std::collections::BTreeMap;
use url::Url;

type Entries = BTreeMap<String, Option<String>>;

#[derive(Clone, Default)]
pub(crate) struct ImportMap {
    entries: Entries,
    scopes: BTreeMap<String, Entries>,
    integrity: BTreeMap<String, String>,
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
    pub fn merge(&mut self, next: Self) {
        for (k, v) in next.entries {
            self.entries.entry(k).or_insert(v);
        }
        for (scope, entries) in next.scopes {
            let table = self.scopes.entry(scope).or_default();
            for (k, v) in entries {
                table.entry(k).or_insert(v);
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
            if (base.as_str() == scope
                || (scope.ends_with('/') && base.as_str().starts_with(scope)))
                && let Some(target) = lookup(entries, &key)?
            {
                return Ok(Some(target));
            }
        }
        lookup(&self.entries, &key)
    }
}
