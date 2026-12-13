//! Source-set selection is independent of the fallback src and the decoder.
//! Candidate density also determines the intrinsic dimensions used by layout.
use super::{Attributes, Environment, attr};
use crate::contract::*;
use cssparser::{ParseError, Parser};
use domport_core::{dom::Document, style::media_length};

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Candidate {
    pub url: String,
    pub density: f32,
}

fn source_size(sizes: &str, env: Environment) -> f32 {
    let entries = Parser::new(sizes).parse_comma_separated(|item| {
        let start = item.position();
        let mut last = start;
        loop {
            let pos = item.position();
            if item.next().is_err() {
                break;
            }
            last = pos;
        }
        let media = item.slice(start..last).trim();
        let length = item.slice_from(last).trim();
        Ok::<_, ParseError<()>>(if env.media.matches(media, env.viewport) {
            media_length(length, env.viewport).filter(|size| *size >= 0.)
        } else {
            None
        })
    });
    entries
        .unwrap_or_default()
        .into_iter()
        .flatten()
        .next()
        .unwrap_or(env.viewport.width)
        .max(1.)
}

fn candidates(mut list: &str, slot: f32, fallback: &str, scale: f32) -> Option<Candidate> {
    let mut result = Vec::new();
    let mut width_set = false;
    while !list.is_empty() {
        list = list.trim_start_matches(|c: char| c == ',' || c.is_ascii_whitespace());
        let end = list
            .find(|c: char| c.is_ascii_whitespace())
            .unwrap_or(list.len());
        let (url, rest) = list.split_at(end);
        // Commas are legal in URLs (especially data:). Only a trailing
        // comma or a comma after a descriptor ends a candidate.
        let descriptor;
        if url.ends_with(',') {
            descriptor = "";
            list = rest;
        } else {
            (descriptor, list) = rest.split_once(',').unwrap_or((rest, ""));
        }
        let url = url.trim_end_matches(',');
        if url.is_empty() {
            continue;
        }
        let descriptor = descriptor.trim();
        let density = if descriptor.is_empty() {
            1.
        } else if let Some(width) = descriptor.strip_suffix('w') {
            let Ok(width) = width.parse::<u32>() else {
                continue;
            };
            if width == 0 {
                continue;
            }
            width_set = true;
            width as f32 / slot
        } else if let Some(density) = descriptor.strip_suffix('x') {
            let Ok(density) = density.parse::<f32>() else {
                continue;
            };
            if !density.is_finite() || density <= 0. {
                continue;
            }
            density
        } else {
            continue;
        };
        result.push(Candidate {
            url: url.to_owned(),
            density,
        });
    }
    if !fallback.trim().is_empty() && !width_set && !result.iter().any(|c| c.density == 1.) {
        result.push(Candidate {
            url: fallback.trim().to_owned(),
            density: 1.,
        });
    }
    result.sort_by(|a, b| a.density.total_cmp(&b.density));
    result.dedup_by(|a, b| a.density == b.density);
    let index = result.partition_point(|c| c.density < scale);
    result.get(index).or(result.last()).cloned()
}

fn image_type(mime: &str) -> bool {
    matches!(
        mime.trim().to_ascii_lowercase().as_str(),
        "" | "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/avif" | "image/bmp"
    )
}

pub(super) fn select(
    doc: &Document,
    node: &NodeSnapshot,
    env: Environment,
) -> PortResult<Option<Candidate>> {
    if let Some(parent) = node.parent
        && matches!(&doc.node_ref(parent)?.kind,NodeKind::Element(name) if name=="picture")
    {
        for &child in doc.children(parent)? {
            if child == node.id {
                break;
            }
            let child = doc.node_ref(child)?;
            let attrs = &child.attributes;
            if !matches!(&child.kind,NodeKind::Element(name) if name=="source")
                || !env.matches(attrs)
                || !image_type(attr(attrs, "type"))
            {
                continue;
            }
            if let Some(selected) = candidates(
                attr(attrs, "srcset"),
                source_size(attr(attrs, "sizes"), env),
                "",
                env.viewport.scale,
            ) {
                return Ok(Some(selected));
            }
        }
    }
    let attrs = &node.attributes;
    Ok(candidates(
        attr(attrs, "srcset"),
        source_size(attr(attrs, "sizes"), env),
        attr(attrs, "src"),
        env.viewport.scale,
    ))
}

pub(super) fn preload(attrs: &Attributes, env: Environment) -> Option<String> {
    if !image_type(attr(attrs, "type")) {
        return None;
    }
    candidates(
        attr(attrs, "imagesrcset"),
        source_size(attr(attrs, "imagesizes"), env),
        attr(attrs, "href"),
        env.viewport.scale,
    )
    .map(|c| c.url)
}
