//! The signed index uses exactly the wire representation in @domport/ota.
//! No payload names are ever converted to paths on the device filesystem.
use super::{Config, Error, Result};
use crate::contract::Principal;
use crate::extensions::{Host, Requirements};
use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, io::Read};
use unicode_normalization::UnicodeNormalization;
use url::Url;

pub(crate) const INDEX_LIMIT: usize = 4 << 20;
pub(crate) const PAYLOAD_LIMIT: u64 = 256 << 20;
pub const PACKAGE_LIMIT: u64 = PAYLOAD_LIMIT + INDEX_LIMIT as u64 + 72;
pub(crate) fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
pub(crate) fn valid_digest(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
fn id(s: &str) -> bool {
    s.len() <= 128
        && s.starts_with(|c: char| c.is_ascii_alphanumeric())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
}
fn path(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 1024
        && s.nfc().eq(s.chars())
        && !s
            .bytes()
            .any(|b| b.is_ascii_control() || b"\\%:?#".contains(&b))
        && s.split('/').all(|p| {
            !p.is_empty() && p.len() <= 240 && !p.starts_with('.') && !p.ends_with(['.', ' '])
        })
}
fn valid_mount(s: &str) -> bool {
    s == "/"
        || (s.len() > 2
            && s.starts_with('/')
            && s.ends_with('/')
            && path(&s[1..s.len() - 1])
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_./-".contains(&b)))
}
fn mime(name: &str) -> Option<&'static str> {
    let (_, suffix) = name.rsplit_once('.')?;
    Some(match suffix.to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "webmanifest" => "application/manifest+json; charset=utf-8",
        "xml" => "application/xml; charset=utf-8",
        "svg" => "image/svg+xml; charset=utf-8",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "apng" => "image/apng",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        "mp4" => "video/mp4",
        "mp3" => "audio/mpeg",
        "webm" => "video/webm",
        "ogg" => "audio/ogg",
        "vtt" => "text/vtt; charset=utf-8",
        "bin" => "application/octet-stream",
        _ => return None,
    })
}
fn allowed_header((name, value): &(String, String)) -> bool {
    matches!(
        name.as_str(),
        "cache-control"
            | "content-language"
            | "content-security-policy"
            | "content-security-policy-report-only"
            | "cross-origin-embedder-policy"
            | "cross-origin-opener-policy"
            | "cross-origin-resource-policy"
            | "permissions-policy"
            | "referrer-policy"
            | "x-content-type-options"
            | "access-control-allow-origin"
            | "timing-allow-origin"
            | "x-frame-options"
            | "link"
            | "vary"
    ) && value.len() <= 8192
        && value.bytes().all(|b| b == b'\t' || (32..127).contains(&b))
}
fn valid_query(q: &str) -> bool {
    q.len() <= 2048
        && q.starts_with('?')
        && q.len() > 1
        && Url::parse(&format!("https://unit.invalid/{q}"))
            .is_ok_and(|u| u.fragment().is_none() && u.query() == Some(&q[1..]))
}

pub(crate) fn validate_config(c: &Config) -> Result<()> {
    if !id(&c.app)
        || !id(&c.channel)
        || !valid_mount(&c.mount)
        || !id(&c.engine)
        || c.abi == 0
        || !Url::parse(&c.origin)
            .is_ok_and(|u| u.scheme() == "https" && u.origin().ascii_serialization() == c.origin)
        || c.approval_key == Some(c.signing_key)
        || c.local_key == [0; 32]
        || c.local_key == c.signing_key
        || c.approval_key == Some(c.local_key)
        || c.bundle
            .as_ref()
            .is_some_and(|digest| !valid_digest(digest))
    {
        return Err(Error::Policy);
    }
    for bytes in std::iter::once(c.signing_key).chain(c.approval_key) {
        if !VerifyingKey::from_bytes(&bytes).is_ok_and(|k| !k.is_weak()) {
            return Err(Error::Signature);
        }
    }
    Ok(())
}

pub(crate) fn decode<T: DeserializeOwned>(
    bytes: &[u8],
    tag: &[u8; 4],
    key: &[u8; 32],
) -> Result<T> {
    if !(72..=INDEX_LIMIT + 72).contains(&bytes.len())
        || &bytes[..4] != tag
        || u32::from_le_bytes(bytes[4..8].try_into().map_err(|_| Error::Invalid)?) as usize
            != bytes.len() - 72
    {
        return Err(Error::Invalid);
    }
    let (message, sig) = bytes.split_at(bytes.len() - 64);
    let signature = Signature::from_slice(sig).map_err(|_| Error::Signature)?;
    let key = VerifyingKey::from_bytes(key).map_err(|_| Error::Signature)?;
    key.verify_strict(message, &signature)
        .map_err(|_| Error::Signature)?;
    let json = &message[8..];
    let mut value: serde_json::Value = serde_json::from_slice(json).map_err(|_| Error::Invalid)?;
    value.sort_all_objects();
    if serde_json::to_vec(&value).map_err(|_| Error::Invalid)? != json {
        return Err(Error::Invalid);
    }
    serde_json::from_value(value).map_err(|_| Error::Invalid)
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Schema {
    pub read_min: u32,
    pub read_max: u32,
    pub write: u32,
}
impl Schema {
    pub fn can_share(self, other: Self) -> bool {
        let readable = |a: Self, b: Self| (a.read_min..=a.read_max).contains(&b.write);
        readable(self, other) && readable(other, self)
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Asset {
    pub path: String,
    pub queries: Vec<String>,
    pub mime: String,
    pub headers: Vec<(String, String)>,
    pub size: u64,
    pub sha256: String,
    #[serde(skip)]
    pub(super) offset: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Manifest {
    pub format: u32,
    pub app: String,
    pub channel: String,
    pub version: u32,
    pub origin: String,
    pub mount: String,
    pub entry: String,
    pub engine: String,
    pub abi: u32,
    pub targets: Vec<String>,
    pub requires: Requirements,
    pub schema: Schema,
    pub first_screen: Vec<String>,
    pub files: Vec<Asset>,
}
impl Manifest {
    pub fn asset(&self, name: &str) -> Option<&Asset> {
        self.files
            .binary_search_by(|record| record.path.as_str().cmp(name))
            .ok()
            .map(|i| &self.files[i])
    }
    fn validate(&mut self, c: &Config, prefix: u64) -> Result<u64> {
        if self.format != 1
            || self.app != c.app
            || self.channel != c.channel
            || self.mount != c.mount
            || self.origin != c.origin
        {
            return Err(Error::Policy);
        }
        if self.engine != c.engine || self.abi != c.abi || self.targets != ["android", "ios"] {
            return Err(Error::Incompatible);
        }
        if self.schema.read_min == 0
            || !self.schema.can_share(self.schema)
            || self.version == 0
            || self.requires.features.len() > 256
            || self
                .requires
                .features
                .iter()
                .any(|f| f.id.len() > 128 || f.methods.len() > 256)
            || self.files.is_empty()
            || self.files.len() > 4096
            || !path(&self.entry)
            || mime(&self.entry) != Some("text/html; charset=utf-8")
        {
            return Err(Error::Invalid);
        }
        // This is the same registration check as VM admission. It performs
        // no permission prompts and cannot authorize a test-only native call.
        Host {
            principal: Principal {
                origin: c.origin.clone(),
                app: Some(c.app.clone()),
                account: String::new(),
                top_level: true,
            },
            target: c.target,
            allow_test_probes: false,
            registrations: c.registrations.clone(),
            policy: None,
        }
        .check(&self.requires)
        .map_err(|_| Error::Incompatible)?;
        let mut at = prefix;
        let mut paths = HashSet::new();
        if !self
            .files
            .windows(2)
            .all(|pair| pair[0].path < pair[1].path)
        {
            return Err(Error::Invalid);
        }
        for file in &mut self.files {
            if !path(&file.path)
                || !paths.insert(file.path.to_lowercase().nfc().collect::<String>())
                || mime(&file.path) != Some(file.mime.as_str())
                || !valid_digest(&file.sha256)
                || file.size > 64 << 20
                || file.headers.len() > 64
                || !file.headers.iter().all(allowed_header)
                || !file.queries.first().is_some_and(String::is_empty)
                || file.queries.len() > 256
                || !file
                    .queries
                    .windows(2)
                    .all(|p| p[0] < p[1] && valid_query(&p[1]))
            {
                return Err(Error::Invalid);
            }
            file.offset = at;
            at = at.checked_add(file.size).ok_or(Error::Invalid)?;
        }
        if at - prefix > PAYLOAD_LIMIT
            || !self.first_screen.contains(&self.entry)
            || !self.first_screen.windows(2).all(|p| p[0] < p[1])
            || self
                .first_screen
                .iter()
                .any(|name| self.asset(name).is_none())
        {
            return Err(Error::Invalid);
        }
        Ok(at)
    }
}

pub(super) struct Index {
    pub manifest: Manifest,
    pub bytes: Vec<u8>,
    pub total: u64,
}
impl Index {
    pub fn read(r: &mut impl Read, c: &Config) -> Result<Self> {
        let mut header = [0u8; 8];
        r.read_exact(&mut header)?;
        let n = u32::from_le_bytes(header[4..].try_into().map_err(|_| Error::Invalid)?) as usize;
        if &header[..4] != b"DPK1" || n > INDEX_LIMIT {
            return Err(Error::Invalid);
        }
        let mut bytes = vec![0u8; n + 72];
        bytes[..8].copy_from_slice(&header);
        r.read_exact(&mut bytes[8..])?;
        let mut manifest: Manifest = decode(&bytes, b"DPK1", &c.signing_key)?;
        let total = manifest.validate(c, bytes.len() as u64)?;
        Ok(Self {
            manifest,
            bytes,
            total,
        })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Approval {
    format: u32,
    app: String,
    channel: String,
    origin: String,
    mount: String,
    from_version: u32,
    from_digest: String,
    to_version: u32,
    to_digest: String,
    not_before: u64,
    expires: u64,
}
impl Approval {
    pub fn verify(
        envelope: &[u8],
        c: &Config,
        from: &super::Release,
        to: &super::Release,
        now: u64,
    ) -> Result<u64> {
        let key = c.approval_key.as_ref().ok_or(Error::Downgrade)?;
        let record: Self = decode(envelope, b"DPR1", key)?;
        if record.format != 1
            || record.app != c.app
            || record.channel != c.channel
            || record.origin != c.origin
            || record.mount != c.mount
            || record.from_version != from.version
            || record.from_digest != from.digest
            || record.to_version != to.version
            || record.to_digest != to.digest
            || record.not_before == 0
            || record.not_before > now
            || record.expires <= now
            || record.expires - record.not_before > 7 * 86400
            || u32::try_from(record.expires).is_err()
            || record.from_version <= record.to_version
        {
            return Err(Error::Downgrade);
        }
        Ok(record.expires)
    }
}
