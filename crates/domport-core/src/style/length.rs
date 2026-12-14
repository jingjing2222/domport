//! Evaluate typed CSS calculations without consulting the host.
//! Percentages remain relative until the containing block is known.
use crate::contract::Viewport;
use cssparser::{ParseError, Parser, Token};

#[derive(Clone, Copy)]
pub(super) struct Units {
    pub viewport: Viewport,
    pub font: f32,
    pub root: f32,
    pub basis: Option<f32>,
}

#[derive(Clone, Copy)]
enum Quantity {
    Scalar(f32),
    Length { px: f32, percent: f32 },
}
type Result<T> = std::result::Result<T, ParseError<()>>;
fn invalid() -> ParseError<()> {
    ParseError::unexpected_token()
}
impl Quantity {
    fn multiply(self, by: f32) -> Self {
        match self {
            Self::Scalar(n) => Self::Scalar(n * by),
            Self::Length { px, percent } => Self::Length {
                px: px * by,
                percent: percent * by,
            },
        }
    }
    fn plus(self, other: Self) -> Result<Self> {
        match (self, other) {
            (Self::Scalar(x), Self::Scalar(y)) => Ok(Self::Scalar(x + y)),
            (Self::Length { px: x, percent: a }, Self::Length { px: y, percent: b }) => {
                Ok(Self::Length {
                    px: x + y,
                    percent: a + b,
                })
            }
            _ => Err(invalid()),
        }
    }
    fn choose(self, other: Self, max: bool) -> Result<Self> {
        let (a, b) = match (self, other) {
            (Self::Scalar(a), Self::Scalar(b)) => (a, b),
            (Self::Length { px: x, percent: a }, Self::Length { px: y, percent: b }) if a == b => {
                (x, y)
            }
            (Self::Length { px: x, percent: a }, Self::Length { px: y, percent: b }) if x == y => {
                (a, b)
            }
            _ => return Err(invalid()),
        };
        Ok(if (a > b) == max { self } else { other })
    }
    fn pixels(self) -> Option<f32> {
        match self {
            Self::Length { px, percent: 0. } if px.is_finite() => Some(px),
            Self::Scalar(0.) => Some(0.),
            _ => None,
        }
    }
    fn css(self) -> Option<String> {
        if let Some(n) = self.pixels() {
            return Some(format!("{n}px"));
        }
        let Self::Length { px, percent } = self else {
            return None;
        };
        if !px.is_finite() || !percent.is_finite() {
            return None;
        }
        let p = percent * 100.;
        if px == 0. {
            Some(format!("{p}%"))
        } else {
            Some(format!(
                "calc({p}% {} {}px)",
                if px < 0. { "-" } else { "+" },
                px.abs()
            ))
        }
    }
}
impl Units {
    fn factor(self, unit: &str) -> Option<f32> {
        let w = self.viewport.width / 100.;
        let h = self.viewport.height / 100.;
        Some(match unit.to_ascii_lowercase().as_str() {
            "px" => 1.,
            "em" => self.font,
            "rem" => self.root,
            "ch" | "ex" => self.font * 0.5,
            "lh" => self.font * 1.2,
            "rlh" => self.root * 1.2,
            "vw" | "svw" | "dvw" | "lvw" | "vi" => w,
            "vh" | "svh" | "dvh" | "lvh" | "vb" => h,
            "vmin" => w.min(h),
            "vmax" => w.max(h),
            "in" => 96.,
            "cm" => 96. / 2.54,
            "mm" => 96. / 25.4,
            "pt" => 96. / 72.,
            "pc" => 16.,
            "q" => 96. / 101.6,
            _ => return None,
        })
    }
    pub fn pixels(self, text: &str) -> Option<f32> {
        Expression::Length(self).parse(text)?.pixels()
    }
    pub fn css(self, text: &str) -> Option<String> {
        Expression::Length(self).parse(text)?.css()
    }
}

#[derive(Clone, Copy)]
enum Expression {
    Length(Units),
    Alpha,
}

impl Expression {
    fn atom(self, p: &mut Parser<'_>, depth: u8) -> Result<Quantity> {
        if depth > 48 {
            return Err(invalid());
        }
        match p.next()? {
            Token::Number { value, .. } => Ok(Quantity::Scalar(*value)),
            Token::Dimension { value, unit, .. } => {
                let Self::Length(units) = self else {
                    return Err(invalid());
                };
                Ok(Quantity::Length {
                    px: *value * units.factor(unit).ok_or_else(invalid)?,
                    percent: 0.,
                })
            }
            Token::Percentage { unit_value, .. } => match self {
                Self::Length(Units {
                    basis: Some(basis), ..
                }) => Ok(Quantity::Length {
                    px: *unit_value * basis,
                    percent: 0.,
                }),
                _ => Ok(Quantity::Length {
                    px: 0.,
                    percent: *unit_value,
                }),
            },
            Token::ParenthesisBlock if depth > 0 => {
                p.parse_nested_block(|nested| self.sum(nested, depth + 1))
            }
            Token::Function(name) => {
                let name = name.to_ascii_lowercase();
                p.parse_nested_block(|nested| {
                    if name == "env" {
                        let key = nested.expect_ident()?.to_string();
                        // The CSS viewport supplied by both hosts excludes
                        // system insets. No further safe-area space is owed.
                        if matches!(
                            key.as_str(),
                            "safe-area-inset-top"
                                | "safe-area-inset-right"
                                | "safe-area-inset-bottom"
                                | "safe-area-inset-left"
                        ) {
                            if nested.try_parse(|p| p.expect_comma()).is_ok() {
                                while nested.next_including_whitespace_and_comments().is_ok() {}
                            }
                            return Ok(Quantity::Length {
                                px: 0.,
                                percent: 0.,
                            });
                        }
                        nested.expect_comma()?;
                        return self.sum(nested, depth + 1);
                    }
                    if name == "calc" {
                        return self.sum(nested, depth + 1);
                    }
                    let args = nested.parse_comma_separated(|arg| self.sum(arg, depth + 1))?;
                    if name == "clamp" {
                        let [lo, pref, hi] = args.as_slice() else {
                            return Err(invalid());
                        };
                        return lo.choose(pref.choose(*hi, false)?, true);
                    }
                    if !matches!(name.as_str(), "min" | "max") {
                        return Err(invalid());
                    }
                    let mut args = args.into_iter();
                    let first = args.next().ok_or_else(invalid)?;
                    args.try_fold(first, |best, arg| best.choose(arg, name == "max"))
                })
            }
            _ => Err(invalid()),
        }
    }
    fn product(self, p: &mut Parser<'_>, depth: u8) -> Result<Quantity> {
        let mut value = self.atom(p, depth)?;
        loop {
            if p.try_parse(|p| p.expect_delim('*')).is_ok() {
                value = match (value, self.atom(p, depth)?) {
                    (Quantity::Scalar(n), v) | (v, Quantity::Scalar(n)) => v.multiply(n),
                    _ => return Err(invalid()),
                };
            } else if p.try_parse(|p| p.expect_delim('/')).is_ok() {
                let Quantity::Scalar(n) = self.atom(p, depth)? else {
                    return Err(invalid());
                };
                if n == 0. {
                    return Err(invalid());
                }
                value = value.multiply(1. / n);
            } else {
                break;
            }
        }
        Ok(value)
    }
    fn sum(self, p: &mut Parser<'_>, depth: u8) -> Result<Quantity> {
        let mut value = self.product(p, depth)?;
        loop {
            let sign = if p.try_parse(|p| p.expect_delim('+')).is_ok() {
                1.
            } else if p.try_parse(|p| p.expect_delim('-')).is_ok() {
                -1.
            } else {
                break;
            };
            value = value.plus(self.product(p, depth)?.multiply(sign))?;
        }
        Ok(value)
    }
    fn parse(self, text: &str) -> Option<Quantity> {
        let mut p = Parser::new(text);
        let quantity = self.atom(&mut p, 0).ok()?;
        p.is_exhausted().then_some(quantity)
    }
}

/// Alpha accepts a number or a percentage. Preserve that distinction through
/// the entire calculation, so e.g. adding a number to a percentage is invalid.
pub(super) fn opacity(text: &str) -> Option<f32> {
    let value = match Expression::Alpha.parse(text)? {
        Quantity::Scalar(n) => n,
        Quantity::Length { percent, .. } => percent,
    };
    value.is_finite().then_some(value.clamp(0., 1.))
}

/// Resolve a computed <length-percentage> at layout time. Use an indefinite
/// basis for auto heights. Absolute lengths still work in that case.
pub fn used_length(text: &str, basis: f32) -> Option<f32> {
    if text.is_empty() {
        return None;
    }
    if let Some(number) = text.strip_suffix("px").and_then(|s| s.parse::<f32>().ok()) {
        return number.is_finite().then_some(number);
    }
    Units {
        viewport: Viewport {
            width: f32::NAN,
            height: f32::NAN,
            scale: 1.,
        },
        font: f32::NAN,
        root: f32::NAN,
        basis: basis.is_finite().then_some(basis),
    }
    .pixels(text)
}
