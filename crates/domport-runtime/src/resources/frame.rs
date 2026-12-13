//! srcdoc and HTML data URLs are local response bodies, never requests sent
//! to the network client. Only the lifecycle owner may admit a child realm.
use super::*;
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};

const MAX_INLINE: usize = 8 << 20;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum FrameOrigin {
    /// Opaque origin for data URLs and sandboxed documents without the
    /// allow-same-origin flag. No storage key or inherited capabilities.
    Opaque,
    Inherited,
    Response,
}
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct FrameInfo {
    pub origin: FrameOrigin,
    pub scripts: bool,
    pub base: Url,
}
impl FrameInfo {
    pub(super) fn new(attrs: &Attributes, base: &Url, response: &Response) -> PortResult<Self> {
        let url = Url::parse(&response.url).map_err(|_| PortError::Invalid)?;
        let restrict = |permission: &str| {
            attrs.get("sandbox").is_some_and(|value| {
                !value
                    .split_ascii_whitespace()
                    .any(|s| s.eq_ignore_ascii_case(permission))
            })
        };
        let srcdoc = url.as_str() == "about:srcdoc";
        let origin = if url.scheme() == "data" || restrict("allow-same-origin") {
            FrameOrigin::Opaque
        } else if srcdoc {
            FrameOrigin::Inherited
        } else {
            FrameOrigin::Response
        };
        Ok(Self {
            origin,
            scripts: !restrict("allow-scripts"),
            base: if srcdoc { base.clone() } else { url },
        })
    }
}

pub(super) fn inline(source: &str, srcdoc: bool) -> PortResult<(String, String, Vec<u8>)> {
    if srcdoc {
        if source.len() > MAX_INLINE {
            return Err(PortError::Quota);
        }
        return Ok((
            "about:srcdoc".into(),
            "text/html; charset=utf-8".into(),
            source.as_bytes().to_vec(),
        ));
    }
    if source.len() > MAX_INLINE * 4 {
        return Err(PortError::Quota);
    }
    let mut url = Url::parse(source).map_err(|_| PortError::Invalid)?;
    if url.scheme() != "data" {
        return Err(PortError::Invalid);
    }
    url.set_fragment(None);
    let (head, payload) = url.as_str()[5..]
        .split_once(',')
        .ok_or(PortError::Invalid)?;
    if !head
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .eq_ignore_ascii_case("text/html")
        || head.len() > 1024
        || !head.is_ascii()
        || head.chars().any(char::is_control)
    {
        return Err(PortError::Denied);
    }
    let encoded = head
        .rsplit_once(';')
        .is_some_and(|(_, suffix)| suffix.trim().eq_ignore_ascii_case("base64"));
    let mime = if encoded {
        head.rsplit_once(';').unwrap().0
    } else {
        head
    }
    .to_owned();
    let mut raw = payload.as_bytes();
    let mut result = Vec::new();
    while let Some((&byte, rest)) = raw.split_first() {
        let value =
            if byte == b'%' && rest.len() >= 2 && rest[..2].iter().all(u8::is_ascii_hexdigit) {
                let digit = |ch: u8| (ch as char).to_digit(16).unwrap() as u8;
                raw = &rest[2..];
                (digit(rest[0]) << 4) | digit(rest[1])
            } else {
                raw = rest;
                byte
            };
        if !encoded || !value.is_ascii_whitespace() {
            result.push(value)
        }
        if result.len() > MAX_INLINE.div_ceil(3) * 4 {
            return Err(PortError::Quota);
        }
    }
    if encoded {
        result = STANDARD
            .decode(&result)
            .or_else(|_| STANDARD_NO_PAD.decode(&result))
            .map_err(|_| PortError::Invalid)?;
    }
    if result.len() > MAX_INLINE {
        return Err(PortError::Quota);
    }
    Ok((url.into(), mime, result))
}
