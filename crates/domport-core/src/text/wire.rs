//! Little-endian, length-delimited native measurement. The engine supplies
//! Unicode grapheme boundaries so both hosts return the same logical ranges.
use super::{Cluster, Glyph, ParagraphLayout};
use crate::contract::{FontStyle, Frame, LineFragment, Paragraph, PortError, PortResult};
use unicode_segmentation::UnicodeSegmentation;

pub struct Request {
    pub bytes: Vec<u8>,
    ends: Vec<u32>,
    revision: u64,
    typography: bool,
}

fn put_string(out: &mut Vec<u8>, value: &str) {
    out.extend_from_slice(&(value.len() as u32).to_le_bytes());
    out.extend_from_slice(value.as_bytes());
}
impl Request {
    pub fn new(p: &Paragraph) -> PortResult<Self> {
        Self::encode(p, None)
    }
    pub fn styled(p: &Paragraph, style: FontStyle) -> PortResult<Self> {
        Self::encode(p, Some(style))
    }
    fn encode(p: &Paragraph, style: Option<FontStyle>) -> PortResult<Self> {
        if !p.width.is_finite() || p.width < 0. || !p.size.is_finite() || p.size <= 0. {
            return Err(PortError::Invalid);
        }
        if p.width > 1_000_000.
            || p.size > 16384.
            || p.text.len() > 1 << 20
            || p.family.len() > 4096
            || p.locale.len() > 255
        {
            return Err(PortError::Quota);
        }
        let mut bytes = (if style.is_some() { b"DPT2" } else { b"DPT1" }).to_vec();
        bytes.extend_from_slice(&p.font_revision.to_le_bytes());
        bytes.extend_from_slice(&p.size.to_le_bytes());
        bytes.extend_from_slice(&p.width.to_le_bytes());
        bytes.extend_from_slice(&u32::from(p.rtl).to_le_bytes());
        if let Some(style) = style {
            style.encode(&mut bytes)?;
        }
        for text in [&p.family, &p.locale, &p.text] {
            put_string(&mut bytes, text)
        }
        let mut offset = 0;
        let ends: Vec<_> = p
            .text
            .graphemes(true)
            .map(|g| {
                offset += g.encode_utf16().count() as u32;
                offset
            })
            .collect();
        bytes.extend_from_slice(&(ends.len() as u32).to_le_bytes());
        for end in &ends {
            bytes.extend_from_slice(&end.to_le_bytes())
        }
        Ok(Self {
            bytes,
            ends,
            revision: p.font_revision,
            typography: style.is_some(),
        })
    }

    pub fn decode(&self, input: &[u8]) -> PortResult<ParagraphLayout> {
        if input.len() > 64 << 20 {
            return Err(PortError::Quota);
        }
        let mut data = Reader(input);
        let has_metrics = match data.take(4)? {
            b"DPL1" => false,
            b"DPL2" if self.typography => true,
            _ => return Err(PortError::Incompatible),
        };
        if data.u64()? != self.revision {
            return Err(PortError::Stale);
        }
        let count = data.u32()? as usize;
        if count == 0 || count > self.ends.len() + 1 {
            return Err(PortError::Invalid);
        }
        let mut lines = vec![];
        let mut font_extents = vec![];
        let mut line_clusters = vec![];
        let mut clusters = vec![];
        let mut glyphs = vec![];
        let mut offset = 0_u32;
        let mut prev_y = None;
        for index in 0..count {
            let start = offset;
            let frame = Frame {
                x: data.float()?,
                y: data.float()?,
                width: data.float()?,
                height: data.float()?,
            };
            let baseline = data.float()?;
            if frame.width < 0.
                || frame.height <= 0.
                || frame.y < 0.
                || baseline < frame.y
                || baseline > frame.y + frame.height
                || prev_y.is_some_and(|y| frame.y <= y)
            {
                return Err(PortError::Invalid);
            }
            prev_y = Some(frame.y);
            if has_metrics {
                let top = data.float()?;
                let bottom = data.float()?;
                let baseline_y = baseline - frame.y;
                if top < 0.
                    || bottom < 0.
                    || top > baseline_y
                    || bottom > frame.height - baseline_y
                    || top + bottom >= frame.height
                {
                    return Err(PortError::Invalid);
                }
                // Retain distances from the baseline. CSS line-height can
                // change the line box later without scaling the typeface.
                font_extents.push([baseline_y - top, frame.height - baseline_y - bottom]);
            }
            let n = data.u32()? as usize;
            if n > self.ends.len() - clusters.len() || n == 0 && index + 1 < count {
                return Err(PortError::Invalid);
            }
            let first = clusters.len();
            let mut caret_x = vec![];
            for &end in &self.ends[first..first + n] {
                let leading = data.float()?;
                let trailing = data.float()?;
                let rtl = match data.u32()? {
                    0 => false,
                    1 => true,
                    _ => return Err(PortError::Invalid),
                };
                if (rtl && trailing > leading + 0.05) || (!rtl && leading > trailing + 0.05) {
                    return Err(PortError::Invalid);
                }
                let glyph_start = glyphs.len();
                let glyph_count = data.u32()? as usize;
                if glyph_count > data.0.len() / 8 {
                    return Err(PortError::Invalid);
                }
                for _ in 0..glyph_count {
                    glyphs.push(Glyph {
                        index: data.u32()?,
                        font: data.u32()?,
                    });
                }
                clusters.push(Cluster {
                    utf16: offset..end,
                    leading,
                    trailing,
                    rtl,
                    glyphs: glyph_start..glyphs.len(),
                });
                caret_x.resize((end - start) as usize, leading);
                offset = end;
            }
            caret_x.push(
                clusters
                    .get(first..)
                    .and_then(|row| row.last())
                    .map_or(frame.x, |c| c.trailing),
            );
            lines.push(LineFragment {
                utf16: start..offset,
                frame,
                baseline,
                caret_x,
            });
            line_clusters.push(first..clusters.len());
        }
        if clusters.len() != self.ends.len() {
            return Err(PortError::Invalid);
        }
        let count = data.u32()? as usize;
        if count > 4096 {
            return Err(PortError::Quota);
        }
        let mut fonts = vec![];
        for _ in 0..count {
            let length = data.u32()? as usize;
            if length == 0 || length > 4096 {
                return Err(PortError::Invalid);
            }
            let name = std::str::from_utf8(data.take(length)?).map_err(|_| PortError::Invalid)?;
            fonts.push(name.into());
        }
        let control_metrics = if has_metrics && !data.0.is_empty() {
            if data.take(4)? != b"DPC1" {
                return Err(PortError::Incompatible);
            }
            let mean = data.float()?;
            let max = data.float()?;
            if mean <= 0. || max < mean || max > 64. {
                return Err(PortError::Invalid);
            }
            Some([mean, max])
        } else {
            None
        };
        if glyphs.iter().any(|g| g.font as usize >= fonts.len()) || !data.0.is_empty() {
            return Err(PortError::Invalid);
        }
        Ok(ParagraphLayout {
            lines,
            font_extents,
            control_metrics,
            line_clusters,
            clusters,
            glyphs,
            fonts,
            font_revision: self.revision,
            utf16_length: offset,
        })
    }
}
struct Reader<'a>(&'a [u8]);
impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> PortResult<&'a [u8]> {
        let (value, tail) = self.0.split_at_checked(n).ok_or(PortError::Invalid)?;
        self.0 = tail;
        Ok(value)
    }
    fn u32(&mut self) -> PortResult<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    fn u64(&mut self) -> PortResult<u64> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }
    fn float(&mut self) -> PortResult<f32> {
        let n = f32::from_bits(self.u32()?);
        if !n.is_finite() || n.abs() > 1.0e9 {
            return Err(PortError::Invalid);
        }
        Ok(n)
    }
}
