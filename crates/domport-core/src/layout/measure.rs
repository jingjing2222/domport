use super::ImageSize;
use crate::{
    contract::{Paragraph, PortResult},
    style::ComputedStyle,
    text::{NativeTextPort, ParagraphLayout},
};
use std::rc::Rc;
use taffy::{geometry::Size, style::AvailableSpace};

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Content {
    Text {
        paragraph: Paragraph,
        fixed_line: Option<f32>,
        nowrap: bool,
    },
    Image(ImageSize),
}
impl Content {
    pub fn text(data: &str, css: &ComputedStyle, locale: &str, revision: u64) -> Option<Self> {
        if data.trim().is_empty()
            && !matches!(css.get("white-space"), "pre" | "pre-wrap" | "break-spaces")
        {
            return None;
        }
        let size = css.font_size();
        if size <= 0. {
            return None;
        }
        let line = css.get("line-height");
        let fixed_line = line
            .strip_suffix("px")
            .and_then(|px| px.parse::<f32>().ok())
            .or_else(|| line.parse::<f32>().ok().map(|v| v * size))
            .filter(|n| n.is_finite() && *n > 0.);
        Some(Self::Text {
            paragraph: Paragraph {
                text: data.into(),
                family: css.get("font-family").into(),
                size,
                width: 0.,
                locale: locale.into(),
                rtl: css.get("direction") == "rtl",
                font_revision: revision,
            },
            fixed_line,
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
            fixed_line,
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
        let result = text.layout(paragraph);
        paragraph.width = old;
        let mut result = result?;
        if let Some(h) = fixed_line {
            for (idx, line) in Rc::make_mut(&mut result).lines.iter_mut().enumerate() {
                let offset = line.baseline - line.frame.y + (*h - line.frame.height) * 0.5;
                line.frame.y = idx as f32 * *h;
                line.frame.height = *h;
                line.baseline = line.frame.y + offset;
            }
        }
        Ok(Some(result))
    }
    pub fn measure(
        &mut self,
        known: Size<Option<f32>>,
        available: Size<AvailableSpace>,
        text: &mut NativeTextPort,
    ) -> PortResult<Size<f32>> {
        if let Self::Image(size) = self {
            let ratio = size.width as f32 / size.height as f32;
            return Ok(Size {
                width: known
                    .width
                    .unwrap_or_else(|| known.height.map_or(size.width as f32, |h| h * ratio)),
                height: known
                    .height
                    .unwrap_or_else(|| known.width.map_or(size.height as f32, |w| w / ratio)),
            });
        }
        let width = known.width.unwrap_or(match available.width {
            AvailableSpace::Definite(width) => width,
            _ => 1_000_000.,
        });
        let measured = self.shape(width, text)?.unwrap();
        if known.width.is_none()
            && available.width == AvailableSpace::MinContent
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
            return Ok(Size {
                width: longest,
                height: measured.height(),
            });
        }
        Ok(Size {
            width: known.width.unwrap_or_else(|| measured.width()),
            height: known.height.unwrap_or_else(|| measured.height()),
        })
    }
}
