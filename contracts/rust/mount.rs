use super::{FontStyle, Generation, NodeId, PortResult, Revision, SurfaceId};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct Frame {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Viewport {
    pub width: f32,
    pub height: f32,
    pub scale: f32,
}
impl Viewport {
    pub fn valid(self) -> bool {
        [self.width, self.height, self.scale]
            .iter()
            .all(|v| v.is_finite() && *v > 0.)
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tap {
    pub surface_id: SurfaceId,
    pub generation: Generation,
    pub revision: Revision,
    pub view_id: NodeId,
    pub x: f32,
    pub y: f32,
    pub monotonic_ns: u64,
}
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Props {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame: Option<Frame>,
    /// Packed 0xRRGGBBAA, unpremultiplied sRGB. Transparent is zero.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Negotiated DPM1 layout fields. Zero clears a previously installed image.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<u64>,
    /// CSS affine matrix [a,b,c,d,e,f] around the local top-left origin.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transform: Option<[f32; 6]>,
    /// Negotiated independent overflow axes. Bit 0 clips x, bit 1 clips y.
    /// Zero clears both, and an absent update preserves the existing mask.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clipping: Option<u8>,
    /// Only carried by explicitly font-aware consumers of DPM1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font: Option<TextFont>,
    /// Negotiated unpremultiplied 0xRRGGBBAA foreground for text-bearing views.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreground: Option<u32>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TextFont {
    pub revision: u64,
    pub size: f32,
    pub family: String,
    /// Effective HTML language. Only negotiated DPM3 transports this field.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub locale: String,
    #[serde(default, skip_serializing_if = "FontStyle::is_normal")]
    pub style: FontStyle,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ViewKind {
    Box,
    Text,
    Image,
    Editor,
    Button,
    Scroll,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum MountOp {
    Create {
        id: NodeId,
        view: ViewKind,
        initial: Props,
    },
    Insert {
        parent: NodeId,
        id: NodeId,
        index: u32,
    },
    Update {
        id: NodeId,
        patch: Props,
    },
    Move {
        id: NodeId,
        parent: NodeId,
        index: u32,
    },
    Remove {
        id: NodeId,
    },
    Destroy {
        id: NodeId,
    },
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MountBatch {
    pub surface_id: SurfaceId,
    pub generation: Generation,
    pub base_revision: Revision,
    pub revision: Revision,
    pub ops: Vec<MountOp>,
}
pub trait MountPort {
    fn apply(&mut self, batch: &MountBatch) -> PortResult<Revision>;
}

/// Bound language metadata independently of the host's locale parser.
/// An empty tag means unknown. This is a transport check, not a registry lookup.
pub fn valid_text_language(tag: &str) -> bool {
    tag.is_empty()
        || (tag.len() <= 255
            && tag.split('-').enumerate().all(|(index, part)| {
                (1..=8).contains(&part.len())
                    && part
                        .bytes()
                        .all(|c| c.is_ascii_alphabetic() || (index != 0 && c.is_ascii_digit()))
            }))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TextVersion {
    Legacy,
    Typography,
    Language,
}

/// DPM, little-endian, packed. See contracts/README.md. The byte stream is
/// self-contained. Native adapters validate the whole transaction before use.
impl MountBatch {
    pub fn encode(&self) -> PortResult<Vec<u8>> {
        self.encode_with_layout(false)
    }
    pub fn encode_with_layout(&self, layout: bool) -> PortResult<Vec<u8>> {
        self.encode_for_host(layout, false)
    }
    pub fn encode_for_host(&self, layout: bool, fonts: bool) -> PortResult<Vec<u8>> {
        self.encode_negotiated(layout, fonts, false)
    }
    pub fn encode_with_clipping(&self, layout: bool, clipping: bool) -> PortResult<Vec<u8>> {
        self.encode_negotiated(layout, false, clipping)
    }
    pub fn encode_negotiated(
        &self,
        layout: bool,
        fonts: bool,
        clipping: bool,
    ) -> PortResult<Vec<u8>> {
        self.encode_with_styles(layout, fonts, clipping, false)
    }
    pub fn encode_with_styles(
        &self,
        layout: bool,
        fonts: bool,
        clipping: bool,
        foreground: bool,
    ) -> PortResult<Vec<u8>> {
        self.encode_text(layout, fonts, clipping, foreground, TextVersion::Legacy)
    }
    /// Explicitly negotiate DPM2. Bit 5 additionally carries the style
    /// immediately after the family. An unscoped system font has revision 0.
    pub fn encode_with_typography(&self, layout: bool, clipping: bool) -> PortResult<Vec<u8>> {
        self.encode_text(layout, true, clipping, true, TextVersion::Typography)
    }
    /// DPM3 appends a byte count and language tag to every bit-5 field.
    pub fn encode_with_language(&self, layout: bool, clipping: bool) -> PortResult<Vec<u8>> {
        self.encode_text(layout, true, clipping, true, TextVersion::Language)
    }
    fn encode_text(
        &self,
        layout: bool,
        fonts: bool,
        clipping: bool,
        foreground: bool,
        version: TextVersion,
    ) -> PortResult<Vec<u8>> {
        use super::PortError;
        use MountOp::*;
        if clipping && !layout {
            return Err(PortError::Invalid);
        }
        fn props(
            out: &mut Vec<u8>,
            p: &Props,
            layout: bool,
            fonts: bool,
            clipping: bool,
            foreground: bool,
            version: TextVersion,
        ) -> PortResult<()> {
            let font = p.font.as_ref().filter(|_| fonts);
            out.push(
                u8::from(p.frame.is_some())
                    | (u8::from(p.background.is_some()) << 1)
                    | (u8::from(p.text.is_some()) << 2)
                    | (u8::from(layout && p.image.is_some()) << 3)
                    | (u8::from(layout && p.transform.is_some()) << 4)
                    | (u8::from(font.is_some()) << 5)
                    | (u8::from(clipping && p.clipping.is_some()) << 6)
                    | (u8::from(foreground && p.foreground.is_some()) << 7),
            );
            if let Some(f) = p.frame {
                if f.width < 0. || f.height < 0. {
                    return Err(PortError::Invalid);
                }
                for n in [f.x, f.y, f.width, f.height] {
                    if !n.is_finite() {
                        return Err(PortError::Invalid);
                    }
                    out.extend(n.to_le_bytes());
                }
            }
            if let Some(c) = p.background {
                out.extend(c.to_le_bytes());
            }
            if let Some(s) = &p.text {
                out.extend(
                    u32::try_from(s.len())
                        .map_err(|_| PortError::Quota)?
                        .to_le_bytes(),
                );
                out.extend(s.as_bytes());
            }
            if layout && let Some(key) = p.image {
                if key > i64::MAX as u64 {
                    return Err(PortError::Invalid);
                }
                out.extend(key.to_le_bytes());
            }
            if layout && let Some(matrix) = p.transform {
                for component in matrix {
                    if !component.is_finite() {
                        return Err(PortError::Invalid);
                    }
                    out.extend(component.to_le_bytes());
                }
            }
            if let Some(font) = font {
                if ((version == TextVersion::Legacy || font.revision != 0)
                    && font.revision >> 32 == 0)
                    || !font.size.is_finite()
                    || !(0.0..=16384.0).contains(&font.size)
                    || font.family.is_empty()
                    || font.family.len() > 4096
                    || font.family.contains('\0')
                {
                    return Err(PortError::Invalid);
                }
                out.extend(font.revision.to_le_bytes());
                out.extend(font.size.to_le_bytes());
                out.extend((font.family.len() as u32).to_le_bytes());
                out.extend(font.family.as_bytes());
                if version != TextVersion::Legacy {
                    font.style.encode(out)?;
                }
                if version == TextVersion::Language {
                    if !valid_text_language(&font.locale) {
                        return Err(PortError::Invalid);
                    }
                    out.push(font.locale.len() as u8);
                    out.extend(font.locale.as_bytes());
                }
            }
            if clipping && let Some(axes) = p.clipping {
                if axes > 3 {
                    return Err(PortError::Invalid);
                }
                out.push(axes);
            }
            if foreground && let Some(color) = p.foreground {
                out.extend(color.to_le_bytes());
            }
            Ok(())
        }
        if self.surface_id == 0
            || self.generation == 0
            || self.revision <= self.base_revision
            || self.ops.is_empty()
        {
            return Err(PortError::Invalid);
        }
        let mut bytes = match version {
            TextVersion::Legacy => b"DPM1",
            TextVersion::Typography => b"DPM2",
            TextVersion::Language => b"DPM3",
        }
        .to_vec();
        bytes.extend(
            u32::try_from(self.ops.len())
                .map_err(|_| PortError::Quota)?
                .to_le_bytes(),
        );
        for value in [
            self.surface_id,
            self.generation,
            self.base_revision,
            self.revision,
        ] {
            bytes.extend(value.to_le_bytes());
        }
        for op in &self.ops {
            let (tag, id) = match op {
                Create { id, .. } => (1, id),
                Insert { id, .. } => (2, id),
                Update { id, .. } => (3, id),
                Move { id, .. } => (4, id),
                Remove { id } => (5, id),
                Destroy { id } => (6, id),
            };
            if *id == 0 {
                return Err(PortError::Invalid);
            }
            bytes.push(tag);
            bytes.extend(id.to_le_bytes());
            match op {
                Create { view, initial, .. } => {
                    bytes.push(match view {
                        ViewKind::Box => 1,
                        ViewKind::Text => 2,
                        ViewKind::Image => 3,
                        ViewKind::Editor => 4,
                        ViewKind::Button => 5,
                        ViewKind::Scroll => 6,
                    });
                    if layout
                        && initial
                            .image
                            .is_some_and(|key| key == 0 || *view != ViewKind::Image)
                    {
                        return Err(PortError::Invalid);
                    }
                    if (fonts && initial.font.is_some()
                        || foreground && initial.foreground.is_some())
                        && !matches!(view, ViewKind::Text | ViewKind::Button | ViewKind::Editor)
                    {
                        return Err(PortError::Invalid);
                    }
                    if clipping && initial.clipping.is_some() && *view != ViewKind::Box {
                        return Err(PortError::Invalid);
                    }
                    props(
                        &mut bytes, initial, layout, fonts, clipping, foreground, version,
                    )?;
                }
                Insert { parent, index, .. } | Move { parent, index, .. } => {
                    if *parent == 0 || parent == id {
                        return Err(PortError::Invalid);
                    }
                    bytes.extend(parent.to_le_bytes());
                    bytes.extend(index.to_le_bytes());
                }
                Update { patch, .. } => props(
                    &mut bytes, patch, layout, fonts, clipping, foreground, version,
                )?,
                Remove { .. } | Destroy { .. } => {}
            }
        }
        Ok(bytes)
    }
}
