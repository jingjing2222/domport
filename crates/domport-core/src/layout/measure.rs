use super::ImageSize;
use crate::{
    contract::{Paragraph, PortResult},
    style::ComputedStyle,
    text::{NativeTextPort, ParagraphLayout},
};
use std::{collections::HashMap, rc::Rc};
use taffy::{NodeId, TaffyTree, geometry::Size, style::AvailableSpace};

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Constraint {
    Min,
    Max,
    Pixels(u32),
}
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Request {
    node: NodeId,
    width: Option<u32>,
    height: Option<u32>,
    available: Constraint,
}

/// Foreign frames must stay on the original document thread stack. In
/// particular, ART validates every JNI transition against that stack. Ask
/// Taffy for the missing constraints, measure them back on the caller stack,
/// then invalidate only the leaves for which an answer has arrived. These
/// intermediate layouts never reach geometry readers or the mount queue.
#[derive(Default)]
pub(super) struct Measurements {
    values: HashMap<Request, Option<Measured>>,
    pending: Vec<Request>,
}
#[derive(Clone, Copy, Default)]
struct Measured {
    size: Size<f32>,
    first_baseline: Option<f32>,
}
impl Measurements {
    pub fn solve(
        &mut self,
        tree: &mut TaffyTree<Content>,
        root: NodeId,
        dimensions: Size<AvailableSpace>,
        stack: usize,
        text: &mut NativeTextPort,
    ) -> PortResult<()> {
        use crate::contract::PortError;
        for _ in 0..32 {
            stacker::maybe_grow(stack, stack, || {
                for request in self.pending.drain(..) {
                    tree.mark_dirty(request.node)?;
                }
                tree.compute_layout_with_measure(
                    root,
                    dimensions,
                    |params, node, content, style| {
                        let mut baseline = None;
                        let mut editor = None;
                        let mut layout = taffy::compute_leaf_layout(
                            params,
                            style,
                            |_, _| 0.,
                            |known, available| match content {
                                None => Size::ZERO,
                                Some(Content::Image(size)) => intrinsic(*size, known),
                                Some(Content::Editor { center_to_baseline }) => {
                                    editor = Some(*center_to_baseline);
                                    Size::ZERO
                                }
                                Some(Content::Text { .. }) => {
                                    let line = self.lookup(node, known, available.width);
                                    baseline = line.first_baseline;
                                    line.size
                                }
                            },
                        );
                        // A block propagates its first in-flow child's baseline.
                        // Feed the actual native line to that same algorithm so
                        // inline siblings in different fonts share a baseline.
                        if let Some(offset) = editor {
                            baseline = Some(layout.size.height * 0.5 + offset);
                        }
                        if let Some(y) = baseline {
                            layout.baselines.first = Some(y);
                        }
                        layout
                    },
                )
            })
            .map_err(super::internal)?;
            if self.pending.is_empty() {
                return Ok(());
            }
            if self.values.len() > 1 << 18 {
                return Err(PortError::Quota);
            }
            // A later pass may reveal a new width after intrinsic sizing.
            for request in &self.pending {
                let known = Size {
                    width: request.width.map(f32::from_bits),
                    height: request.height.map(f32::from_bits),
                };
                let available = match request.available {
                    Constraint::Min => AvailableSpace::MinContent,
                    Constraint::Max => AvailableSpace::MaxContent,
                    Constraint::Pixels(bits) => AvailableSpace::Definite(f32::from_bits(bits)),
                };
                let data = tree
                    .get_node_context_mut(request.node)
                    .ok_or(PortError::Invalid)?;
                let measured = data.measure(known, available, text)?;
                self.values.insert(*request, Some(measured));
            }
        }
        Err(PortError::Quota)
    }
    fn lookup(
        &mut self,
        node: NodeId,
        known: Size<Option<f32>>,
        width: AvailableSpace,
    ) -> Measured {
        let request = Request {
            node,
            width: known.width.map(f32::to_bits),
            height: known.height.map(f32::to_bits),
            available: match width {
                AvailableSpace::MinContent => Constraint::Min,
                AvailableSpace::MaxContent => Constraint::Max,
                AvailableSpace::Definite(px) => Constraint::Pixels(px.to_bits()),
            },
        };
        self.values
            .entry(request)
            .or_insert_with(|| {
                self.pending.push(request);
                None
            })
            .unwrap_or_default()
    }
}

fn intrinsic(size: ImageSize, known: Size<Option<f32>>) -> Size<f32> {
    let ratio = size.width as f32 / size.height as f32;
    Size {
        width: known
            .width
            .unwrap_or_else(|| known.height.map_or(size.width as f32, |h| h * ratio)),
        height: known
            .height
            .unwrap_or_else(|| known.width.map_or(size.height as f32, |w| w / ratio)),
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Content {
    Text {
        paragraph: Paragraph,
        style: crate::contract::FontStyle,
        fixed_line: Option<f32>,
        min_line: f32,
        nowrap: bool,
    },
    Image(ImageSize),
    Editor {
        center_to_baseline: f32,
    },
}
impl Content {
    pub fn text(
        data: &str,
        css: &ComputedStyle,
        locale: &str,
        revision: u64,
        profile: crate::text::LineProfile,
    ) -> Option<Self> {
        if data
            .bytes()
            .all(|b| matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 12))
            && !matches!(css.get("white-space"), "pre" | "pre-wrap" | "break-spaces")
        {
            return None;
        }
        let size = css.font_size();
        if size <= 0. {
            return None;
        }
        let fixed_line = profile.line_height(css);
        Some(Self::Text {
            style: css.font_style(),
            paragraph: Paragraph {
                text: data.into(),
                family: css.native_families(),
                size,
                width: 0.,
                locale: locale.into(),
                rtl: css.get("direction") == "rtl",
                font_revision: revision,
            },
            fixed_line,
            min_line: 0.,
            nowrap: matches!(css.get("white-space"), "pre" | "nowrap"),
        })
    }
    pub fn shape(
        &mut self,
        width: f32,
        text: &mut NativeTextPort,
    ) -> PortResult<Option<Rc<ParagraphLayout>>> {
        let Self::Text {
            paragraph,
            style,
            fixed_line,
            min_line,
            nowrap,
        } = self
        else {
            return Ok(None);
        };
        let old = paragraph.width;
        paragraph.width = if *nowrap {
            1_000_000.
        } else {
            width.clamp(0., 1_000_000.)
        };
        let result = text.layout_styled(paragraph, *style);
        paragraph.width = old;
        let mut result = result?;
        if fixed_line.is_some()
            || (*min_line > 0. && result.lines.iter().any(|l| l.frame.height < *min_line))
        {
            let mut extra = 0.;
            for (idx, line) in Rc::make_mut(&mut result).lines.iter_mut().enumerate() {
                let height = fixed_line.unwrap_or(line.frame.height).max(*min_line);
                let delta = height - line.frame.height;
                let offset = line.baseline - line.frame.y + delta * 0.5;
                // Preserve native spacing between normal lines, including
                // fallback faces with different ascents and descents.
                line.frame.y = if fixed_line.is_some() {
                    idx as f32 * height
                } else {
                    line.frame.y + extra
                };
                line.frame.height = height;
                line.baseline = line.frame.y + offset;
                extra += delta;
            }
        }
        Ok(Some(result))
    }
    fn measure(
        &mut self,
        known: Size<Option<f32>>,
        available: AvailableSpace,
        text: &mut NativeTextPort,
    ) -> PortResult<Measured> {
        let width = known.width.unwrap_or(match available {
            AvailableSpace::Definite(width) => width,
            _ => 1_000_000.,
        });
        let measured = self.shape(width, text)?.unwrap();
        let first_baseline = measured.font_bounds(0).map(|_| measured.lines[0].baseline);
        if known.width.is_none()
            && available == AvailableSpace::MinContent
            && let Self::Text {
                paragraph,
                nowrap: false,
                ..
            } = self
        {
            // Derive the longest unbreakable run from native cluster advances.
            // Do not shape each individual word in isolation.
            let mut longest = 0_f32;
            let mut offset = 0;
            let mut last = 0;
            let mut clusters = measured.clusters.iter().peekable();
            for (idx, _) in unicode_linebreak::linebreaks(&paragraph.text) {
                offset += paragraph.text[last..idx].encode_utf16().count() as u32;
                last = idx;
                let mut length = 0.;
                while clusters.peek().is_some_and(|c| c.utf16.end <= offset) {
                    let cluster = clusters.next().unwrap();
                    length += (cluster.trailing - cluster.leading).abs();
                }
                longest = longest.max(length);
            }
            return Ok(Measured {
                size: Size {
                    width: longest,
                    height: measured.height(),
                },
                first_baseline,
            });
        }
        Ok(Measured {
            size: Size {
                width: known.width.unwrap_or_else(|| measured.width()),
                height: known.height.unwrap_or_else(|| measured.height()),
            },
            first_baseline,
        })
    }
}
