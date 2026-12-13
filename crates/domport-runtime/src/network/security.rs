//! Policy for a single response or redirect. Only native code chooses the
//! destination, initiator and credential mode of a document subresource.
use crate::contract::{Headers, PortError, PortResult, Resource};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use sha2::{Digest, Sha256, Sha384, Sha512};
use url::Url;

pub(super) fn values<'a>(h: &'a Headers, name: &'a str) -> impl Iterator<Item = &'a str> {
    h.iter()
        .filter(move |(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.trim())
}
pub(super) fn one<'a>(h: &'a Headers, name: &str) -> Option<&'a str> {
    let mut found = h.iter().filter(|(k, _)| k.eq_ignore_ascii_case(name));
    let first = found.next()?;
    found.next().is_none().then_some(first.1.trim())
}
fn tokens<'a>(h: &'a Headers, name: &'a str) -> impl Iterator<Item = &'a str> {
    values(h, name).flat_map(|line| line.split(',').map(str::trim))
}
pub(super) fn forbidden(name: &str, value: &str) -> bool {
    name.starts_with("sec-")
        || name.starts_with("proxy-")
        || matches!(
            name,
            "accept-charset"
                | "accept-encoding"
                | "access-control-request-headers"
                | "access-control-request-method"
                | "connection"
                | "content-length"
                | "cookie"
                | "cookie2"
                | "date"
                | "dnt"
                | "expect"
                | "host"
                | "keep-alive"
                | "origin"
                | "permissions-policy"
                | "referer"
                | "set-cookie"
                | "te"
                | "trailer"
                | "transfer-encoding"
                | "upgrade"
                | "via"
        )
        || (matches!(
            name,
            "x-http-method" | "x-http-method-override" | "x-method-override"
        ) && value.split(',').any(|v| {
            matches!(
                &*v.trim().to_ascii_uppercase(),
                "CONNECT" | "TRACE" | "TRACK"
            )
        }))
}
pub(super) fn simple_method(method: &str) -> bool {
    matches!(method, "GET" | "HEAD" | "POST")
}
fn simple_header(name: &str, value: &str) -> bool {
    if value.len() > 128 {
        return false;
    }
    let unsafe_byte = || {
        value.bytes().any(|b|matches!(b,0..=8|10..=31|127|b'"'|b'('|b')'|b':'|b'<'|b'>'|b'?'|b'@'|b'['|b'\\'|b']'|b'{'|b'}'|b'\x60'))
    };
    match name {
        "accept" => !unsafe_byte(),
        "accept-language" | "content-language" => value
            .bytes()
            .all(|v| v.is_ascii_alphanumeric() || b" *,-.;=".contains(&v)),
        "content-type" => {
            !unsafe_byte()
                && matches!(
                    &*mime(value),
                    "application/x-www-form-urlencoded" | "multipart/form-data" | "text/plain"
                )
        }
        "range" => value
            .strip_prefix("bytes=")
            .and_then(|v| v.split_once('-'))
            .is_some_and(|(a, b)| {
                !a.is_empty()
                    && a.bytes().chain(b.bytes()).all(|c| c.is_ascii_digit())
                    && a.parse::<u64>().is_ok_and(|start| {
                        b.is_empty() || b.parse::<u64>().is_ok_and(|end| start <= end)
                    })
            }),
        _ => false,
    }
}
pub(super) fn unsafe_names(headers: &Headers) -> Vec<String> {
    let mut names = vec![];
    let mut safe = vec![];
    let mut length = 0;
    for (name, value) in headers {
        if simple_header(name, value) {
            length += value.len();
            safe.push(name.clone())
        } else {
            names.push(name.clone())
        }
    }
    if length > 1024 {
        names.extend(safe)
    }
    names.sort();
    names.dedup();
    names
}
pub(super) fn cors(headers: &Headers, origin: &str, credentials: bool) -> bool {
    match one(headers, "access-control-allow-origin") {
        Some("*") => !credentials,
        Some(v) if v == origin => {
            !credentials || one(headers, "access-control-allow-credentials") == Some("true")
        }
        _ => false,
    }
}
pub(super) fn preflight(r: &Resource, origin: &str, names: &[String], h: &Headers) -> bool {
    let cred = r.credentials == "include";
    let method = &r.request.method;
    cors(h, origin, cred)
        && (simple_method(method)
            || tokens(h, "access-control-allow-methods")
                .any(|m| m == method || (!cred && m == "*")))
        && names.iter().all(|name| {
            tokens(h, "access-control-allow-headers").any(|v| {
                v.eq_ignore_ascii_case(name) || (!cred && v == "*" && name != "authorization")
            })
        })
}
pub(super) fn exposed(headers: &Headers, remote: bool, credentials: bool) -> Headers {
    headers
        .iter()
        .filter(|(name, _)| {
            if matches!(name.as_str(), "set-cookie" | "set-cookie2") {
                return false;
            }
            !remote
                || matches!(
                    name.as_str(),
                    "cache-control"
                        | "content-language"
                        | "content-length"
                        | "content-type"
                        | "expires"
                        | "last-modified"
                        | "pragma"
                )
                || tokens(headers, "access-control-expose-headers")
                    .any(|v| v.eq_ignore_ascii_case(name) || (!credentials && v == "*"))
        })
        .cloned()
        .collect()
}
pub(super) fn referrer_policy(headers: &Headers) -> Option<&str> {
    tokens(headers, "referrer-policy")
        .filter(|v| {
            matches!(
                *v,
                "no-referrer"
                    | "no-referrer-when-downgrade"
                    | "same-origin"
                    | "origin"
                    | "strict-origin"
                    | "origin-when-cross-origin"
                    | "strict-origin-when-cross-origin"
                    | "unsafe-url"
            )
        })
        .last()
}
pub(super) fn referrer(source: &Url, to: &Url, policy: &str) -> Option<String> {
    if !matches!(source.scheme(), "https" | "http") {
        return None;
    }
    let same = source.origin() == to.origin();
    let downgrade = source.scheme() == "https" && to.scheme() != "https";
    let mut url = source.clone();
    url.set_fragment(None);
    let origin = format!("{}/", url.origin().ascii_serialization());
    let full = if url.as_str().len() > 4096 {
        origin.clone()
    } else {
        url.to_string()
    };
    match policy {
        "no-referrer" => None,
        "unsafe-url" => Some(full),
        "same-origin" => same.then_some(full),
        "no-referrer-when-downgrade" => (!downgrade).then_some(full),
        "origin" => Some(origin),
        "strict-origin" => (!downgrade).then_some(origin),
        "origin-when-cross-origin" => Some(if same { full } else { origin }),
        _ => (!downgrade).then_some(if same { full } else { origin }),
    }
}
pub(super) fn mime(value: &str) -> String {
    value
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}
pub(super) fn mime_allowed(dest: &str, h: &Headers) -> bool {
    let m = mime(one(h, "content-type").unwrap_or(""));
    let strict = values(h, "x-content-type-options").any(|v| {
        v.split(',')
            .next()
            .unwrap_or("")
            .trim()
            .eq_ignore_ascii_case("nosniff")
    });
    let js = matches!(
        m.as_str(),
        "text/javascript"
            | "application/javascript"
            | "text/ecmascript"
            | "application/ecmascript"
            | "application/x-javascript"
            | "application/x-ecmascript"
            | "text/jscript"
            | "text/livescript"
            | "text/x-ecmascript"
            | "text/x-javascript"
            | "text/javascript1.0"
            | "text/javascript1.1"
            | "text/javascript1.2"
            | "text/javascript1.3"
            | "text/javascript1.4"
            | "text/javascript1.5"
    );
    match dest {
        "style" => m == "text/css" || (!strict && m.is_empty()),
        "module" | "worker" | "serviceworker" => js,
        "script" => {
            js || (!strict
                && !m.starts_with("audio/")
                && !m.starts_with("image/")
                && !m.starts_with("video/")
                && m != "text/csv")
        }
        _ => true,
    }
}
fn decode(v: &str) -> Option<Vec<u8>> {
    let v = v.replace('-', "+").replace('_', "/");
    STANDARD
        .decode(&v)
        .or_else(|_| STANDARD_NO_PAD.decode(v))
        .ok()
}
fn hash(v: &str) -> Option<(u16, Vec<u8>)> {
    let (algorithm, value) = v.split_once('-')?;
    let strength = match algorithm {
        "sha256" => 256,
        "sha384" => 384,
        "sha512" => 512,
        _ => return None,
    };
    let value = value.split('?').next()?;
    if value.is_empty()
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"+/_-=".contains(&b))
    {
        return None;
    }
    Some((strength, decode(value).unwrap_or_default()))
}
fn digest(strength: u16, bytes: &[u8]) -> Vec<u8> {
    match strength {
        512 => Sha512::digest(bytes).to_vec(),
        384 => Sha384::digest(bytes).to_vec(),
        _ => Sha256::digest(bytes).to_vec(),
    }
}
pub(super) fn integrity(value: &str, bytes: &[u8]) -> bool {
    let hashes: Vec<_> = value.split_ascii_whitespace().filter_map(hash).collect();
    let Some(s) = hashes.iter().map(|(s, _)| *s).max() else {
        return true;
    };
    let wanted = digest(s, bytes);
    hashes
        .iter()
        .any(|(strength, h)| *strength == s && *h == wanted)
}

fn directive(dest: &str) -> &'static [&'static str] {
    match dest {
        "script" | "module" => &["script-src-elem", "script-src", "default-src"],
        "script-attr" => &["script-src-attr", "script-src", "default-src"],
        "style" => &["style-src-elem", "style-src", "default-src"],
        "style-attr" => &["style-src-attr", "style-src", "default-src"],
        "image" => &["img-src", "default-src"],
        "font" => &["font-src", "default-src"],
        "iframe" => &["frame-src", "child-src", "default-src"],
        "worker" | "serviceworker" => &["worker-src", "child-src", "script-src", "default-src"],
        "document" => &[],
        "form" => &["form-action"],
        "base" => &["base-uri"],
        "manifest" => &["manifest-src", "default-src"],
        _ => &["connect-src", "default-src"],
    }
}
fn directives(
    h: &Headers,
    dest: &str,
    mut allowed: impl FnMut(&[&str]) -> bool,
) -> Result<(), String> {
    for list in values(h, "content-security-policy").flat_map(|v| v.split(',')) {
        for name in directive(dest) {
            if let Some(raw) = list.split(';').find(|item| {
                item.split_ascii_whitespace()
                    .next()
                    .is_some_and(|k| k.eq_ignore_ascii_case(name))
            }) {
                let tokens: Vec<_> = raw.split_ascii_whitespace().skip(1).collect();
                if !allowed(&tokens) {
                    return Err(format!("CSP:{name}"));
                }
                break;
            }
        }
    }
    Ok(())
}
// A parser-created modulepreload and an import may share a request only
// when every effective script policy makes the same decision for both.
pub(super) fn module_preload_matches_import(headers: &Headers) -> bool {
    directives(headers, "module", |tokens| {
        !tokens
            .iter()
            .any(|token| token.eq_ignore_ascii_case("'strict-dynamic'"))
    })
    .is_ok()
}
fn token_hash(v: &str) -> Option<(u16, Vec<u8>)> {
    hash(v.strip_prefix('\'')?.strip_suffix('\'')?)
}
fn nonce_matches(token: &str, nonce: &str) -> bool {
    !nonce.is_empty()
        && token
            .strip_prefix("'nonce-")
            .and_then(|v| v.strip_suffix('\''))
            .is_some_and(|n| n == nonce)
}
pub(super) fn inline(
    h: &Headers,
    dest: &str,
    nonce: &str,
    source: &str,
    duplicate: bool,
    _parser_inserted: bool,
) -> PortResult<()> {
    let attr = dest.ends_with("-attr");
    directives(h, dest, |tokens| {
        let contains = |key: &str| tokens.iter().any(|v| v.eq_ignore_ascii_case(key));
        let strict = dest == "script" && contains("'strict-dynamic'");
        // Trust propagation for a dynamically fetched script does not
        // authorize an inline body. Always require its own nonce or hash.
        let constrained = strict
            || tokens
                .iter()
                .any(|v| v.starts_with("'nonce-") || token_hash(v).is_some());
        if !constrained && contains("'unsafe-inline'") {
            return true;
        }
        tokens.iter().any(|v| {
            (!attr && !duplicate && nonce_matches(v, nonce))
                || ((!attr || contains("'unsafe-hashes'"))
                    && token_hash(v).is_some_and(|(s, h)| digest(s, source.as_bytes()) == h))
        })
    })
    .map_err(|_| PortError::Denied)
}
fn scheme_matches(source: &str, target: &str) -> bool {
    source.eq_ignore_ascii_case(target)
        || (source.eq_ignore_ascii_case("http") && target == "https")
}
fn source_matches(
    origin: &str,
    scheme: &str,
    target: &Url,
    source: &str,
    redirected: bool,
) -> bool {
    if source.eq_ignore_ascii_case("'self'") {
        return origin == target.origin().ascii_serialization();
    }
    if source == "*" {
        return matches!(target.scheme(), "https" | "http");
    }
    if let Some(value) = source.strip_suffix(':') {
        return scheme_matches(value, target.scheme());
    }
    if source.starts_with('\'')
        || source.contains('@')
        || source.contains('#')
        || source.contains('?')
    {
        return false;
    }
    let (protocol, rest) = source.split_once("://").unwrap_or((scheme, source));
    if !scheme_matches(protocol, target.scheme()) {
        return false;
    }
    let (authority, path) = rest
        .split_once('/')
        .map(|(a, p)| (a, format!("/{p}")))
        .unwrap_or((rest, String::new()));
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) if !p.contains(']') => (h, Some(p)),
        _ => (authority, None),
    };
    let ok = match port {
        Some("*") => true,
        Some(p) => p
            .parse::<u16>()
            .is_ok_and(|n| Some(n) == target.port_or_known_default()),
        None => target.port().is_none(),
    };
    if !ok {
        return false;
    }
    let hostname = target.host_str().unwrap_or("");
    let host = host.to_ascii_lowercase();
    if host != "*"
        && !host.strip_prefix("*.").map_or_else(
            || host == hostname,
            |suffix| {
                hostname
                    .strip_suffix(suffix)
                    .is_some_and(|prefix| prefix.ends_with('.'))
            },
        )
    {
        return false;
    }
    if redirected || path.is_empty() {
        return true;
    }
    let segment = |s: &str| percent_encoding::percent_decode_str(s).collect::<Vec<_>>();
    let expected: Vec<_> = path.split('/').map(segment).collect();
    let actual: Vec<_> = target.path().split('/').map(segment).collect();
    if path.ends_with('/') {
        actual.len() >= expected.len() && actual.starts_with(&expected[..expected.len() - 1])
    } else {
        actual == expected
    }
}
pub(super) fn external(
    h: &Headers,
    origin: &str,
    target: &Url,
    r: &Resource,
    opts: &super::Options,
    redirected: bool,
) -> Result<(), String> {
    let scheme = origin.split(':').next().unwrap_or("");
    let dest = r.destination.as_str();
    directives(h, dest, |tokens| {
        if matches!(dest, "script" | "module" | "style")
            && !opts.duplicate_attributes
            && tokens.iter().any(|v| nonce_matches(v, &opts.nonce))
        {
            return true;
        }
        if matches!(dest, "script" | "module") {
            let mut hashes = r
                .integrity
                .split_ascii_whitespace()
                .filter_map(hash)
                .peekable();
            if hashes.peek().is_some()
                && hashes.all(|hash| {
                    tokens
                        .iter()
                        .filter_map(|t| token_hash(t))
                        .any(|t| t == hash)
                })
            {
                return true;
            }
            if tokens
                .iter()
                .any(|t| t.eq_ignore_ascii_case("'strict-dynamic'"))
            {
                return !opts.parser_inserted;
            }
        }
        tokens
            .iter()
            .any(|source| source_matches(origin, scheme, target, source, redirected))
    })
}
pub(super) fn frame_allowed(h: &Headers, target: &Url, parent: &Url, ancestors: &[Url]) -> bool {
    let mut explicit = false;
    let all = || ancestors.iter().chain(std::iter::once(parent));
    for list in values(h, "content-security-policy").flat_map(|v| v.split(',')) {
        if let Some(raw) = list.split(';').find(|v| {
            v.split_ascii_whitespace()
                .next()
                .is_some_and(|k| k.eq_ignore_ascii_case("frame-ancestors"))
        }) {
            explicit = true;
            if !all().all(|a| {
                raw.split_ascii_whitespace().skip(1).any(|s| {
                    source_matches(
                        &target.origin().ascii_serialization(),
                        target.scheme(),
                        a,
                        s,
                        false,
                    )
                })
            }) {
                return false;
            }
        }
    }
    explicit
        || tokens(h, "x-frame-options").all(|rule| {
            !rule.eq_ignore_ascii_case("deny")
                && (!rule.eq_ignore_ascii_case("sameorigin")
                    || all().all(|a| target.origin() == a.origin()))
        })
}
impl super::Client {
    pub fn check_reference(&self, destination: &str, url: &str) -> PortResult<()> {
        self.policy.require_live()?;
        let target = Url::parse(url).map_err(|_| PortError::Invalid)?;
        let origin = &self.policy.principal().origin;
        if !matches!(target.scheme(), "http" | "https" | "data")
            || destination == "base" && target.scheme() == "data"
        {
            return Err(PortError::Denied);
        }
        directives(&self.headers, destination, |tokens| {
            tokens
                .iter()
                .any(|source| source_matches(origin, self.source.scheme(), &target, source, false))
        })
        .map_err(|_| PortError::Denied)
    }
}
