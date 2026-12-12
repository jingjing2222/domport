use super::{
    Selector, bounded_tokens,
    declaration::{components, valid},
};
use crate::contract::Viewport;
use cssparser::{Parser, Token};

/// The host supplies preferences and input capabilities on the document thread.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct MediaOptions {
    pub dark: bool,
    pub reduce_motion: bool,
    pub hover: bool,
    pub fine_pointer: bool,
    pub print: bool,
}

impl MediaOptions {
    pub fn matches(self, condition: &str, viewport: Viewport) -> bool {
        if condition.trim().is_empty() {
            return true;
        }
        if !bounded_tokens(condition) {
            return false;
        }
        let lower = condition.to_ascii_lowercase();
        lower.split(',').any(|query| {
            let query = query.trim();
            let (negated, query) = query
                .strip_prefix("not ")
                .map_or((false, query), |q| (true, q));
            let query = query.strip_prefix("only ").unwrap_or(query);
            negated
                != boolean(query, |term| match term {
                    "all" => Some(true),
                    "screen" => Some(!self.print),
                    "print" => Some(self.print),
                    _ => self.feature(term, viewport),
                })
        })
    }
    fn feature(self, term: &str, v: Viewport) -> Option<bool> {
        let inner = group(term)?;
        if let Some((name, value)) = inner.split_once(':') {
            let value = value.trim();
            let name = name.trim();
            let (op, base) = if let Some(rest) = name.strip_prefix("min-") {
                (">=", rest)
            } else if let Some(rest) = name.strip_prefix("max-") {
                ("<=", rest)
            } else {
                ("=", name)
            };
            match base {
                "orientation" => Some(if v.width > v.height {
                    value == "landscape"
                } else {
                    value == "portrait"
                }),
                "prefers-color-scheme" => Some(if self.dark {
                    value == "dark"
                } else {
                    value == "light"
                }),
                "prefers-reduced-motion" => Some(if self.reduce_motion {
                    value == "reduce"
                } else {
                    value == "no-preference"
                }),
                "hover" | "any-hover" => Some(if self.hover {
                    value == "hover"
                } else {
                    value == "none"
                }),
                "pointer" | "any-pointer" => Some(if self.fine_pointer {
                    value == "fine"
                } else {
                    value == "coarse"
                }),
                "color" => Some(compare(8., op, value.parse().ok()?)),
                "aspect-ratio" => {
                    let (w, h) = value.split_once('/')?;
                    Some(compare(
                        v.width / v.height,
                        op,
                        w.trim().parse::<f32>().ok()? / h.trim().parse::<f32>().ok()?,
                    ))
                }
                _ => Some(compare(feature(base, v)?, op, number(value)?)),
            }
        } else {
            match inner {
                "color" | "width" | "height" => Some(true),
                "hover" | "any-hover" => Some(self.hover),
                "prefers-reduced-motion" => Some(self.reduce_motion),
                _ => range(inner, v),
            }
        }
    }
}
fn group(s: &str) -> Option<&str> {
    Some(s.strip_prefix('(')?.strip_suffix(')')?.trim())
}
fn feature(s: &str, v: Viewport) -> Option<f32> {
    match s {
        "width" | "device-width" => Some(v.width),
        "height" | "device-height" => Some(v.height),
        "resolution" | "-webkit-device-pixel-ratio" => Some(v.scale),
        _ => None,
    }
}
fn compare(a: f32, op: &str, b: f32) -> bool {
    match op {
        "<" => a < b,
        "<=" => a <= b,
        ">" => a > b,
        ">=" => a >= b,
        "=" => a == b,
        _ => false,
    }
}
fn number(s: &str) -> Option<f32> {
    let mut p = Parser::new(s);
    let n = match p.next().ok()? {
        Token::Number { value, .. } => *value,
        Token::Dimension { value, unit, .. } => {
            *value
                * match unit.as_ref() {
                    "px" | "dppx" | "x" => 1.,
                    "dpi" => 1. / 96.,
                    "dpcm" => 2.54 / 96.,
                    "em" | "rem" => 16.,
                    "in" => 96.,
                    "pt" => 96. / 72.,
                    "cm" => 96. / 2.54,
                    _ => return None,
                }
        }
        _ => return None,
    };
    (p.is_exhausted() && n.is_finite()).then_some(n)
}
fn range(mut s: &str, v: Viewport) -> Option<bool> {
    let value = |raw: &str| feature(raw.trim(), v).or_else(|| number(raw.trim()));
    let mut found = false;
    while let Some(at) = s.find(['<', '>', '=']) {
        let a = value(&s[..at])?;
        let tail = &s[at..];
        let len = if tail.as_bytes().get(1) == Some(&b'=') {
            2
        } else {
            1
        };
        let op = &tail[..len];
        s = &tail[len..];
        let right = s.split(['<', '>', '=']).next()?;
        if !compare(a, op, value(right)?) {
            return Some(false);
        }
        found = true;
    }
    found.then_some(true)
}

fn boolean(s: &str, atom: impl Fn(&str) -> Option<bool> + Copy) -> bool {
    let parts = components(s);
    let eval = |term: &str| {
        atom(term).unwrap_or_else(|| group(term).is_some_and(|inside| boolean(inside, atom)))
    };
    match parts.as_slice() {
        [term] => eval(term),
        [not, term] if not.eq_ignore_ascii_case("not") => !eval(term),
        [_, op, ..]
            if parts.len() % 2 == 1
                && parts
                    .iter()
                    .skip(1)
                    .step_by(2)
                    .all(|s| s.eq_ignore_ascii_case(op)) =>
        {
            let mut terms = parts.iter().step_by(2);
            (op.eq_ignore_ascii_case("and") && terms.all(|term| eval(term)))
                || (op.eq_ignore_ascii_case("or") && terms.any(|term| eval(term)))
        }
        _ => false,
    }
}

pub fn supports(condition: &str) -> bool {
    bounded_tokens(condition)
        && boolean(condition, |term| {
            if let Some(selector) = term
                .strip_prefix("selector(")
                .and_then(|s| s.strip_suffix(')'))
            {
                return Some(Selector::parse(selector).is_ok());
            }
            let inner = group(term)?;
            let (name, value) = inner.split_once(':')?;
            Some(valid(&name.trim().to_ascii_lowercase(), value.trim()))
        })
}
