//! The document thread requests paragraph shaping from the platform. All
//! coordinates, including caret positions, are in paragraph-local CSS pixels.
//! The same logical clusters drive layout, editing and accessibility.
mod wire;

use crate::contract::{Frame, LineFragment, Paragraph, PortError, PortResult, TextPort};
use std::{
    collections::VecDeque,
    ops::Range,
    rc::{Rc, Weak},
};

#[cfg(test)]
#[path = "../../../../tests/text/portable.rs"]
mod tests;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Affinity {
    Upstream,
    Downstream,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TextPosition {
    pub utf16: u32,
    pub affinity: Affinity,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Glyph {
    /// Font-local glyph index and the corresponding native face.
    pub index: u32,
    pub font: u32,
}
#[derive(Clone, Debug, PartialEq)]
pub struct Cluster {
    pub utf16: Range<u32>,
    pub glyphs: Range<usize>,
    pub leading: f32,
    pub trailing: f32,
    pub rtl: bool,
}
#[derive(Clone, Debug, PartialEq)]
pub struct ParagraphLayout {
    pub lines: Vec<LineFragment>,
    pub fonts: Vec<String>,
    pub clusters: Vec<Cluster>,
    pub glyphs: Vec<Glyph>,
    pub font_revision: u64,
    pub utf16_length: u32,
    line_clusters: Vec<Range<usize>>,
    font_extents: Vec<[f32; 2]>,
    /// Optional selected-face average advance and horizontal bounds in em.
    pub(crate) control_metrics: Option<[f32; 2]>,
}
impl ParagraphLayout {
    pub fn height(&self) -> f32 {
        self.lines.last().map_or(0., |l| l.frame.y + l.frame.height)
    }
    pub fn width(&self) -> f32 {
        self.lines
            .iter()
            .map(|line| line.frame.width)
            .fold(0., f32::max)
    }
    pub fn clusters_on_line(&self, index: usize) -> Option<&[Cluster]> {
        self.clusters.get(self.line_clusters.get(index)?.clone())
    }
    /// Font box in paragraph-local CSS pixels, excluding the leading above
    /// and below this line. Legacy backends supply only the full line box.
    pub fn font_bounds(&self, index: usize) -> Option<Frame> {
        let [ascent, descent] = *self.font_extents.get(index)?;
        let line = self.lines.get(index)?;
        Some(Frame {
            y: line.baseline - ascent,
            height: ascent + descent,
            ..line.frame
        })
    }
    pub fn cluster_at(&self, offset: u32) -> Option<&Cluster> {
        let index = self
            .clusters
            .partition_point(|cluster| cluster.utf16.end <= offset);
        self.clusters.get(index)
    }
    pub fn glyphs_at(&self, offset: u32) -> Option<&[Glyph]> {
        self.glyphs.get(self.cluster_at(offset)?.glyphs.clone())
    }
    /// Never split a grapheme, including surrogate pairs, decomposed Hangul,
    /// flags, skin-tone modifiers and emoji joined with a zero-width joiner.
    pub fn snap(&self, position: TextPosition) -> PortResult<TextPosition> {
        if position.utf16 > self.utf16_length {
            return Err(PortError::Invalid);
        }
        let Some(cluster) = self.cluster_at(position.utf16) else {
            return Ok(position);
        };
        if position.utf16 == cluster.utf16.start {
            return Ok(position);
        }
        Ok(TextPosition {
            utf16: match position.affinity {
                Affinity::Upstream => cluster.utf16.start,
                Affinity::Downstream => cluster.utf16.end,
            },
            ..position
        })
    }
    pub fn caret_rect(&self, position: TextPosition) -> PortResult<Frame> {
        let position = self.snap(position)?;
        let pos = position.utf16;
        let at = self
            .lines
            .partition_point(|line| line.utf16.start <= pos)
            .saturating_sub(1);
        let at = if at > 0
            && self.lines[at].utf16.start == pos
            && position.affinity == Affinity::Upstream
        {
            at - 1
        } else {
            at
        };
        let line = &self.lines[at];
        let clusters = self.clusters_on_line(at).ok_or(PortError::Invalid)?;
        let next = clusters.partition_point(|c| c.utf16.start < pos);
        let x = if (position.affinity == Affinity::Upstream || next == clusters.len()) && next > 0 {
            clusters[next - 1].trailing
        } else {
            clusters.get(next).map_or(line.frame.x, |c| c.leading)
        };
        Ok(Frame {
            x,
            y: line.frame.y,
            width: 0.,
            height: line.frame.height,
        })
    }
    /// Use visual edges, not monotonic logical offsets. Mixed-direction
    /// boundaries may legally have two different carets for the same index.
    pub fn hit_test(&self, x: f32, y: f32) -> PortResult<TextPosition> {
        if !x.is_finite() || !y.is_finite() {
            return Err(PortError::Invalid);
        }
        let at = self
            .lines
            .partition_point(|line| line.frame.y <= y)
            .saturating_sub(1);
        let line = &self.lines[at];
        let mut best = TextPosition {
            utf16: line.utf16.start,
            affinity: Affinity::Downstream,
        };
        let mut distance = f32::INFINITY;
        for cluster in self.clusters_on_line(at).ok_or(PortError::Invalid)? {
            for (edge, utf16, affinity) in [
                (cluster.leading, cluster.utf16.start, Affinity::Downstream),
                (cluster.trailing, cluster.utf16.end, Affinity::Upstream),
            ] {
                let d = (x - edge).abs();
                if d < distance {
                    distance = d;
                    best = TextPosition { utf16, affinity };
                }
            }
        }
        Ok(best)
    }
    /// A logical selection can have disjoint visual rectangles on one line.
    /// Return geometry in line order, then in left-to-right visual order.
    pub fn selection_rects(&self, range: Range<u32>) -> PortResult<Vec<Frame>> {
        if range.start > range.end || range.end > self.utf16_length {
            return Err(PortError::Invalid);
        }
        if range.is_empty() {
            return Ok(vec![]);
        }
        let mut result: Vec<Frame> = vec![];
        for (i, line) in self.lines.iter().enumerate() {
            if line.utf16.end <= range.start || line.utf16.start >= range.end {
                continue;
            }
            let mut intervals: Vec<_> = self
                .clusters_on_line(i)
                .ok_or(PortError::Invalid)?
                .iter()
                .filter(|c| c.utf16.start < range.end && c.utf16.end > range.start)
                .map(|c| (c.leading.min(c.trailing), c.leading.max(c.trailing)))
                .filter(|(a, b)| a < b)
                .collect();
            intervals.sort_by(|a, b| a.0.total_cmp(&b.0));
            for (left, right) in intervals {
                if let Some(last) = result.last_mut()
                    && last.y == line.frame.y
                    && left <= last.x + last.width + 0.01
                {
                    last.width = last.width.max(right - last.x);
                } else {
                    result.push(Frame {
                        x: left,
                        y: line.frame.y,
                        width: right - left,
                        height: line.frame.height,
                    });
                }
            }
        }
        Ok(result)
    }
}

type Measure = dyn Fn(&[u8]) -> PortResult<Vec<u8>>;
/// The native host's CSS line box convention. Keep this separate from the
/// device scale used by shaping and from the CSS value exposed through CSSOM.
#[derive(Clone, Copy, Default)]
pub(crate) enum LineProfile {
    #[default]
    Fractional,
    WebKit,
}

/// Only the surface owns the backend. A document retained past replacement
/// never extends the lifetime of a foreign callback or its context.
pub struct NativeTextBackend(Rc<Measure>, Option<LineProfile>);
impl NativeTextBackend {
    pub fn new(measure: impl Fn(&[u8]) -> PortResult<Vec<u8>> + 'static) -> Self {
        Self(Rc::new(measure), None)
    }
    /// Register a DPT2 reader accepting DPL1 or DPL2 replies. Callback
    /// lifetime remains the same after document replacement.
    pub fn with_typography(measure: impl Fn(&[u8]) -> PortResult<Vec<u8>> + 'static) -> Self {
        let profile = if cfg!(target_os = "ios") {
            LineProfile::WebKit
        } else {
            LineProfile::Fractional
        };
        Self::with_profile(measure, profile)
    }
    pub(crate) fn with_profile(
        measure: impl Fn(&[u8]) -> PortResult<Vec<u8>> + 'static,
        profile: LineProfile,
    ) -> Self {
        Self(Rc::new(measure), Some(profile))
    }
    pub fn port(&self) -> NativeTextPort {
        NativeTextPort {
            measure: Some(Rc::downgrade(&self.0)),
            typography: self.1,
            ..Default::default()
        }
    }
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct TextStats {
    pub backend_calls: u64,
    pub cache_hits: u64,
    pub request_bytes: u64,
    pub response_bytes: u64,
}

struct Cached {
    paragraph: Paragraph,
    style: crate::contract::FontStyle,
    layout: Rc<ParagraphLayout>,
    weight: usize,
}
#[derive(Default)]
pub struct NativeTextPort {
    measure: Option<Weak<Measure>>,
    typography: Option<LineProfile>,
    cache: VecDeque<Cached>,
    bytes: usize,
    stats: TextStats,
}
impl NativeTextPort {
    /// Keep the surface registration while dropping generation-local caches
    /// and counters. The owner remains the native surface.
    pub(crate) fn next_document(&self) -> Self {
        Self {
            measure: self.measure.clone(),
            typography: self.typography,
            ..Default::default()
        }
    }
    pub fn stats(&self) -> TextStats {
        self.stats
    }
    pub fn available(&self) -> bool {
        self.measure.as_ref().is_some_and(|m| m.strong_count() != 0)
    }
    pub(crate) fn line_profile(&self) -> LineProfile {
        if self.available() {
            self.typography.unwrap_or_default()
        } else {
            LineProfile::default()
        }
    }
    pub(crate) fn supports_typography(&self) -> bool {
        self.typography.is_some() && self.available()
    }
    pub fn clear(&mut self) {
        self.cache.clear();
        self.bytes = 0;
    }
    pub fn layout(&mut self, paragraph: &Paragraph) -> PortResult<Rc<ParagraphLayout>> {
        self.layout_styled(paragraph, Default::default())
    }
    pub fn layout_styled(
        &mut self,
        paragraph: &Paragraph,
        style: crate::contract::FontStyle,
    ) -> PortResult<Rc<ParagraphLayout>> {
        if !style.valid() {
            return Err(PortError::Invalid);
        }
        let style = if self.typography.is_some() {
            style
        } else {
            Default::default()
        };
        let measure = self
            .measure
            .as_ref()
            .ok_or(PortError::Unsupported)?
            .upgrade()
            .ok_or(PortError::Closed)?;
        if let Some(index) = self
            .cache
            .iter()
            .position(|entry| entry.style == style && entry.paragraph == *paragraph)
        {
            self.stats.cache_hits += 1;
            let entry = self.cache.remove(index).ok_or(PortError::Invalid)?;
            let result = entry.layout.clone();
            self.cache.push_front(entry);
            return Ok(result);
        }
        let request = if self.typography.is_some() {
            wire::Request::styled(paragraph, style)?
        } else {
            wire::Request::new(paragraph)?
        };
        self.stats.backend_calls += 1;
        self.stats.request_bytes += request.bytes.len() as u64;
        let bytes = measure(&request.bytes)?;
        self.stats.response_bytes += bytes.len() as u64;
        let result = Rc::new(request.decode(&bytes)?);
        let weight = bytes.len()
            + request.bytes.len()
            + result.lines.len() * size_of::<LineFragment>()
            + result.font_extents.len() * size_of::<[f32; 2]>()
            + result.clusters.len() * size_of::<Cluster>()
            + result.utf16_length as usize * size_of::<f32>();
        const LIMIT: usize = 8 << 20;
        if weight <= LIMIT {
            while self.cache.len() >= 32 || self.bytes + weight > LIMIT {
                let Some(old) = self.cache.pop_back() else {
                    break;
                };
                self.bytes -= old.weight;
            }
            self.cache.push_front(Cached {
                paragraph: paragraph.clone(),
                style,
                layout: result.clone(),
                weight,
            });
            self.bytes += weight;
        }
        Ok(result)
    }
}

impl TextPort for NativeTextPort {
    fn measure(&mut self, paragraph: &Paragraph) -> PortResult<Vec<LineFragment>> {
        Ok(self.layout(paragraph)?.lines.clone())
    }
}
