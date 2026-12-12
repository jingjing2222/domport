//! Decode on the document thread. Give native code a validated, bounded
//! single-font SFNT in the same synchronous turn, never a URL or a file path.
use super::*;
use crate::policy::{Reservation, Resource};
use std::{
    borrow::Cow,
    error::Error,
    io::Read,
    sync::atomic::{AtomicU32, Ordering},
};

const LIMIT: usize = 8 << 20;
const MAX_FACES: usize = 128;
static NEXT_SCOPE: AtomicU32 = AtomicU32::new(1);

pub(super) struct Fonts {
    pub scope: u32,
    charges: RefCell<Vec<Reservation>>,
}

impl Fonts {
    pub fn new() -> PortResult<Self> {
        let scope = NEXT_SCOPE
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
            .map_err(|_| PortError::Quota)?;
        Ok(Self {
            scope,
            charges: Default::default(),
        })
    }
    pub fn release(&self) {
        self.charges.borrow_mut().clear();
    }
    pub fn install(
        &self,
        owner: &Realm,
        vm: &Vm<Document>,
        asset: &Asset,
        bytes: &[u8],
    ) -> PortResult<()> {
        owner.policy.require_live()?;
        let handlers = owner.host.assets.borrow().clone();
        let id = owner.policy.id();
        let Asset::Font(face) = asset else {
            let handlers = handlers.ok_or(PortError::Unsupported)?;
            return (handlers.install)(id, self.scope, asset, bytes);
        };
        if self.charges.borrow().len() >= MAX_FACES {
            return Err(PortError::Quota);
        }
        let data = decode(bytes)?;
        // Native registration and vector measurement retain independent
        // copies. Reject over-budget fonts before publishing either copy.
        let copies = 1 + u64::from(handlers.is_some());
        let reservation = owner
            .policy
            .budget()
            .reserve(Resource::ResponseBytes, copies * data.len() as u64)?;
        if let Some(handlers) = handlers {
            vm.with_document(|doc| doc.validate_font_metrics(self.scope, &face.family, &data))?;
            (handlers.install)(id, self.scope, asset, &data)?;
        }
        vm.with_document(|doc| doc.retain_font_metrics(self.scope, &face.family, &data))?;
        self.charges.borrow_mut().push(reservation);
        Ok(())
    }
}

fn size(bytes: &[u8], offset: usize) -> PortResult<usize> {
    Ok(u32::from_be_bytes(
        bytes
            .get(offset..offset + 4)
            .ok_or(PortError::Invalid)?
            .try_into()
            .unwrap(),
    ) as usize)
}
fn count(bytes: &[u8], offset: usize) -> PortResult<usize> {
    let tables = u16::from_be_bytes(
        bytes
            .get(offset..offset + 2)
            .ok_or(PortError::Invalid)?
            .try_into()
            .unwrap(),
    ) as usize;
    (1..=256)
        .contains(&tables)
        .then_some(tables)
        .ok_or(PortError::Invalid)
}
fn sfnt(bytes: &[u8]) -> PortResult<()> {
    if bytes.len() > LIMIT {
        return Err(PortError::Quota);
    }
    if !matches!(bytes.get(..4), Some(b"OTTO" | b"\0\x01\0\0")) {
        return Err(PortError::Invalid);
    }
    let n = count(bytes, 4)?;
    let start = 12 + n * 16;
    let mut tags = std::collections::HashSet::new();
    let mut regions = Vec::new();
    for entry in bytes
        .get(12..start)
        .ok_or(PortError::Invalid)?
        .chunks_exact(16)
    {
        let offset = size(entry, 8)?;
        let length = size(entry, 12)?;
        if !tags.insert(&entry[..4])
            || offset < start
            || offset % 4 != 0
            || offset > bytes.len()
            || length > bytes.len() - offset
        {
            return Err(PortError::Invalid);
        }
        if length > 0 {
            regions.push((offset, offset + length))
        }
    }
    regions.sort_unstable();
    if regions.windows(2).any(|p| p[0].1 > p[1].0)
        || !tags.contains(b"head".as_slice())
        || !tags.contains(b"cmap".as_slice())
    {
        return Err(PortError::Invalid);
    }
    Ok(())
}
fn read128(input: &mut &[u8]) -> PortResult<usize> {
    let mut value = 0usize;
    for _ in 0..5 {
        let (v, rest) = input.split_first().ok_or(PortError::Invalid)?;
        *input = rest;
        value = value
            .checked_mul(128)
            .and_then(|n| n.checked_add((v & 127) as usize))
            .ok_or(PortError::Quota)?;
        if v & 128 == 0 {
            return Ok(value);
        }
    }
    Err(PortError::Invalid)
}
/// WOFF's declared total is untrusted. Bound both transformed and reconstructed
/// sizes from the directory before any table decompression or vector allocation.
fn directory(bytes: &[u8], woff2: bool) -> PortResult<()> {
    if size(bytes, 8)? != bytes.len() || !matches!(bytes.get(4..8), Some(b"OTTO" | b"\0\x01\0\0")) {
        return Err(PortError::Invalid);
    }
    if size(bytes, 16)? > LIMIT {
        return Err(PortError::Quota);
    }
    let n = count(bytes, 12)?;
    let mut decoded = 12 + 16 * n;
    let mut raw = 0usize;
    let mut input = bytes
        .get(if woff2 { 48.. } else { 44.. })
        .ok_or(PortError::Invalid)?;
    for _ in 0..n {
        let (size, transformed) = if woff2 {
            let (&flags, rest) = input.split_first().ok_or(PortError::Invalid)?;
            input = rest;
            let glyf_or_loca = match flags & 63 {
                10 | 11 => true,
                63 => {
                    let tag = input.get(..4).ok_or(PortError::Invalid)?;
                    input = &input[4..];
                    matches!(tag, b"glyf" | b"loca")
                }
                _ => false,
            };
            let changed = (flags >> 6 != 0) != glyf_or_loca;
            let original = read128(&mut input)?;
            (
                original,
                if changed {
                    read128(&mut input)?
                } else {
                    original
                },
            )
        } else {
            let entry = input.get(..20).ok_or(PortError::Invalid)?;
            input = &input[20..];
            let original = size(entry, 12)?;
            if size(entry, 8)? > original {
                return Err(PortError::Invalid);
            }
            (original, original)
        };
        if size > LIMIT || transformed > LIMIT {
            return Err(PortError::Quota);
        }
        decoded += size.next_multiple_of(4);
        raw += transformed;
        if decoded > LIMIT || raw > LIMIT {
            return Err(PortError::Quota);
        }
    }
    if woff2 && size(bytes, 20)? > input.len() {
        return Err(PortError::Invalid);
    }
    Ok(())
}
fn bounded(reader: impl Read, expected: usize) -> Result<Vec<u8>, Box<dyn Error>> {
    if expected > LIMIT {
        return Err("font quota".into());
    }
    let mut out = Vec::new();
    reader.take(expected as u64 + 1).read_to_end(&mut out)?;
    if out.len() != expected {
        return Err("font length".into());
    }
    Ok(out)
}
pub(super) fn decode(bytes: &[u8]) -> PortResult<Cow<'_, [u8]>> {
    if bytes.len() > LIMIT {
        return Err(PortError::Quota);
    }
    let data = if matches!(bytes.get(..4), Some(b"wOFF" | b"wOF2")) {
        let woff2 = &bytes[..4] == b"wOF2";
        directory(bytes, woff2)?;
        let out = std::panic::catch_unwind(|| {
            if woff2 {
                wuff::decompress_woff2_with_custom_brotli(bytes, &mut |input, len| {
                    bounded(brotli::Decompressor::new(input, 4096), len)
                })
            } else {
                wuff::decompress_woff1_with_custom_z(bytes, &mut |input, len| {
                    bounded(flate2::read::ZlibDecoder::new(input), len)
                })
            }
        })
        .map_err(|_| PortError::Invalid)?
        .map_err(|_| PortError::Invalid)?;
        Cow::Owned(out)
    } else {
        Cow::Borrowed(bytes)
    };
    sfnt(&data)?;
    Ok(data)
}
