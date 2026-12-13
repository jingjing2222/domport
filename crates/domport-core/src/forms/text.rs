//! DOM control ranges, UITextInput and InputConnection all count UTF-16
//! units. Use the same extended grapheme segmentation as W03 measurement.
use crate::contract::{PortError, PortResult};
use std::ops::Range;
use unicode_segmentation::UnicodeSegmentation;

pub fn length(text: &str) -> u32 {
    text.encode_utf16().count() as u32
}

pub fn slice(text: &str, range: Range<u32>) -> PortResult<String> {
    let units: Vec<_> = text.encode_utf16().collect();
    let cut = units
        .get(range.start as usize..range.end as usize)
        .ok_or(PortError::Invalid)?;
    String::from_utf16(cut).map_err(|_| PortError::Invalid)
}

/// A collapsed caret inside a grapheme moves downstream. For a replacement
/// range, expand both ends outwards instead of stranding a joiner or a mark.
pub fn snap(text: &str, range: Range<u32>) -> Range<u32> {
    let start = range.start.min(range.end);
    let mut previous = 0;
    let mut left = None;
    for grapheme in text.graphemes(true) {
        let next = previous + length(grapheme);
        if left.is_none() && start < next {
            left = Some(previous);
        }
        if range.end <= next {
            let end = if range.end == previous {
                previous
            } else {
                next
            };
            return if start == range.end {
                end..end
            } else {
                left.unwrap_or(previous)..end
            };
        }
        previous = next;
    }
    left.unwrap_or(previous)..previous
}

/// Compare immutable OS snapshots. In particular, a Korean IME may replace
/// one composed syllable with two in a single transaction.
pub fn difference(previous: &str, next: &str) -> (Range<u32>, String) {
    let mut a = previous.graphemes(true);
    let mut b = next.graphemes(true);
    let mut start = 0;
    while let (Some(x), Some(y)) = (a.clone().next(), b.clone().next()) {
        if x != y {
            break;
        }
        start += length(x);
        a.next();
        b.next();
    }
    while let (Some(x), Some(y)) = (a.clone().next_back(), b.clone().next_back()) {
        if x != y {
            break;
        }
        a.next_back();
        b.next_back();
    }
    let count: u32 = a.map(length).sum();
    (start..start + count, b.collect())
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Snapshot {
    pub value: String,
    pub selection: Range<u32>,
    pub backward: bool,
    pub marked: Option<Range<u32>>,
}

impl Snapshot {
    pub fn validate(&self) -> PortResult<()> {
        if self.value.len() > 1 << 20 {
            return Err(PortError::Quota);
        }
        if self.selection.start > self.selection.end || self.selection.end > length(&self.value) {
            return Err(PortError::Invalid);
        }
        // The input method owns its active range. Never reinterpret a
        // composed segment as a second insertion or split a surrogate pair.
        if let Some(marked) = &self.marked {
            slice(&self.value, marked.clone())?;
        }
        Ok(())
    }

    pub fn composition(&self) -> PortResult<Option<String>> {
        self.marked
            .clone()
            .map(|range| slice(&self.value, range))
            .transpose()
    }

    pub fn normalize_selection(&mut self) {
        if self.marked.is_none() {
            self.selection = snap(&self.value, self.selection.clone());
        }
        self.backward &= !self.selection.is_empty();
    }

    pub fn replace(&mut self, range: Range<u32>, replacement: &str, mode: &str) -> PortResult<()> {
        self.splice(range, replacement, length(replacement), mode)
    }

    pub(super) fn replace_control(
        &mut self,
        range: Range<u32>,
        input: &str,
        multiline: bool,
        mode: &str,
    ) -> PortResult<()> {
        let replacement = super::sanitize(input, multiline);
        self.splice(range, &replacement, length(input), mode)
    }

    fn splice(
        &mut self,
        range: Range<u32>,
        replacement: &str,
        input_units: u32,
        mode: &str,
    ) -> PortResult<()> {
        if range.start > range.end {
            return Err(PortError::Invalid);
        }
        let max = length(&self.value);
        let requested = range.start.min(max)..range.end.min(max);
        let cut = snap(&self.value, requested.clone());
        // setRangeText counts the argument's UTF-16 units before control
        // sanitization. When W03 expands an interior grapheme boundary,
        // use the actual inserted span for the new native-safe range.
        let units = if requested == cut {
            input_units
        } else {
            length(replacement)
        };
        let end = cut.start.checked_add(units).ok_or(PortError::Quota)?;
        let adjust = |position: u32, is_start: bool| {
            if position > cut.end {
                position - cut.end + end
            } else if position <= cut.start {
                position
            } else if is_start {
                cut.start
            } else {
                end
            }
        };
        let selection = match mode {
            "select" => cut.start..end,
            "start" => cut.start..cut.start,
            "end" => end..end,
            "preserve" => adjust(self.selection.start, true)..adjust(self.selection.end, false),
            _ => return Err(PortError::Invalid),
        };
        let mut value = slice(&self.value, 0..cut.start)?;
        value.push_str(replacement);
        value.push_str(&slice(&self.value, cut.end..length(&self.value))?);
        if value.len() > 1 << 20 {
            return Err(PortError::Quota);
        }
        self.value = value;
        self.selection = selection;
        self.backward = false;
        self.normalize_selection();
        Ok(())
    }
}
