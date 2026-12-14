//! Script-specific checks after the transport has applied the document's
//! redirect, origin, CORS, integrity and content security policies.
use super::*;
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use encoding_rs::{Encoding, UTF_8};
use sha2::{Digest, Sha256, Sha384, Sha512};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Classic,
    Module,
    ImportMap,
}
pub struct InlineScript<'a> {
    pub document: DocumentId,
    pub node: NodeId,
    pub kind: Kind,
    pub source: &'a str,
    pub nonce: Option<&'a str>,
    pub duplicate_attributes: bool,
    pub parser_inserted: bool,
}

/// The embedding W11 policy decides whether inline source is authorized.
/// Dynamic scripts and document.write use this exact same decision point.
pub trait ScriptPolicy {
    fn scripting(&self) -> bool {
        true
    }
    fn check_inline(&self, script: InlineScript<'_>) -> PortResult<()>;
    /// An installed entry can designate its own signed synchronous and
    /// deferred parser scripts as required for native initialization.
    fn startup_script(&self, _source: Option<&Url>) -> bool {
        false
    }
    fn allow_replacement(&self) -> bool {
        false
    }
    fn replace(&self, _old: DocumentId, _url: &str) -> PortResult<NewRealm> {
        Err(PortError::Denied)
    }
}

pub(super) fn attr<'a>(attrs: &'a Attributes, key: &str) -> &'a str {
    attrs.get(key).map_or("", String::as_str)
}
fn javascript(mime: &str) -> bool {
    matches!(
        mime.trim_ascii().to_ascii_lowercase().as_str(),
        "application/ecmascript"
            | "application/javascript"
            | "application/x-ecmascript"
            | "application/x-javascript"
            | "text/ecmascript"
            | "text/javascript"
            | "text/javascript1.0"
            | "text/javascript1.1"
            | "text/javascript1.2"
            | "text/javascript1.3"
            | "text/javascript1.4"
            | "text/javascript1.5"
            | "text/jscript"
            | "text/livescript"
            | "text/x-ecmascript"
            | "text/x-javascript"
    )
}
pub(super) fn classify(attrs: &Attributes) -> Option<Kind> {
    let typed = attrs
        .get("type")
        .map(|value| value.trim_ascii().to_ascii_lowercase());
    let language = attr(attrs, "language");
    let kind = match typed.as_deref() {
        Some("module") => Kind::Module,
        Some("importmap") => Kind::ImportMap,
        Some("") => Kind::Classic,
        Some(value) if javascript(value) => Kind::Classic,
        None if language.is_empty() || javascript(&format!("text/{language}")) => Kind::Classic,
        _ => return None,
    };
    (!(kind == Kind::Classic && attrs.contains_key("nomodule"))).then_some(kind)
}

pub(super) fn queue(attrs: &Attributes, kind: Kind, forced: Option<bool>) -> Queue {
    let external = attrs.contains_key("src");
    let asynchronous = (external || kind == Kind::Module) && attrs.contains_key("async");
    if let Some(force) = forced {
        if kind == Kind::Classic && !external {
            Queue::Blocking
        } else if force || asynchronous {
            Queue::DynamicAsync
        } else {
            Queue::DynamicOrdered
        }
    } else if asynchronous {
        Queue::Async
    } else if kind == Kind::Module || external && attrs.contains_key("defer") {
        Queue::Deferred
    } else {
        Queue::Blocking
    }
}

fn integrity(metadata: &str, bytes: &[u8]) -> bool {
    let mut strongest = 0;
    let mut matched = false;
    for token in metadata.split_ascii_whitespace() {
        let Some((algorithm, value)) = token.split_once('-') else {
            continue;
        };
        let strength = match algorithm {
            "sha256" => 1,
            "sha384" => 2,
            "sha512" => 3,
            _ => continue,
        };
        if strength < strongest {
            continue;
        }
        if strength > strongest {
            matched = false;
            strongest = strength
        }
        let encoded = value
            .split('?')
            .next()
            .unwrap_or_default()
            .replace('-', "+")
            .replace('_', "/");
        let Ok(digest) = STANDARD
            .decode(&encoded)
            .or_else(|_| STANDARD_NO_PAD.decode(&encoded))
        else {
            continue;
        };
        matched |= match strength {
            1 => Sha256::digest(bytes).as_slice() == digest,
            2 => Sha384::digest(bytes).as_slice() == digest,
            _ => Sha512::digest(bytes).as_slice() == digest,
        };
    }
    strongest == 0 || matched
}

pub(super) fn source(
    policy: &DocumentPolicy,
    response: &Response,
    attrs: &Attributes,
    module: bool,
) -> Result<String, Failure> {
    let mime = response.mime().to_ascii_lowercase();
    let nosniff = response.header("x-content-type-options").is_some_and(|v| {
        v.split(',')
            .next()
            .unwrap_or("")
            .trim()
            .eq_ignore_ascii_case("nosniff")
    });
    if !javascript(&mime)
        && (module
            || nosniff
            || mime.starts_with("image/")
            || mime.starts_with("audio/")
            || mime.starts_with("video/")
            || mime == "text/csv")
    {
        return Err(Failure::Mime);
    }
    policy.check_script(&response.url, response.bytes())?;
    let metadata = attr(attrs, "integrity").trim();
    if !metadata.is_empty() {
        if !module
            && !attrs.contains_key("crossorigin")
            && network_url(&response.url)?.origin().ascii_serialization()
                != policy.principal().origin
        {
            return Err(PortError::Denied.into());
        }
        if !integrity(metadata, response.bytes()) {
            return Err(PortError::Denied.into());
        }
    }
    let encoding = if module {
        UTF_8
    } else {
        response
            .header("content-type")
            .into_iter()
            .flat_map(|s| s.split(';').skip(1))
            .filter_map(|s| s.split_once('='))
            .find(|(key, _)| key.trim().eq_ignore_ascii_case("charset"))
            .and_then(|(_, label)| {
                Encoding::for_label(label.trim().trim_matches(['"', '\'']).as_bytes())
            })
            .or_else(|| Encoding::for_label(attr(attrs, "charset").as_bytes()))
            .unwrap_or(UTF_8)
    };
    let text = if module {
        encoding.decode_with_bom_removal(response.bytes()).0
    } else {
        encoding.decode(response.bytes()).0
    };
    Ok(text.into_owned())
}
