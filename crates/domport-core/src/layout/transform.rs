//! CSS transforms use column vectors in CSS pixels. Keep the local transform
//! separate from the layout box so offsetWidth still reports the used width.
use crate::{
    contract::Frame,
    style::{ComputedStyle, used_length},
};

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Affine(pub [f32; 6]);
impl Default for Affine {
    fn default() -> Self {
        Self::IDENTITY
    }
}
impl Affine {
    pub const IDENTITY: Self = Self([1., 0., 0., 1., 0., 0.]);
    pub fn translation(x: f32, y: f32) -> Self {
        Self([1., 0., 0., 1., x, y])
    }
    pub fn finite(self) -> bool {
        self.0.iter().all(|v| v.is_finite())
    }
    pub fn apply(self, x: f32, y: f32) -> (f32, f32) {
        let [a, b, c, d, e, f] = self.0;
        (a * x + c * y + e, b * x + d * y + f)
    }
    pub fn compose(self, right: Self) -> Self {
        let [a, b, c, d, e, f] = self.0;
        let [g, h, i, j, k, l] = right.0;
        Self([
            a * g + c * h,
            b * g + d * h,
            a * i + c * j,
            b * i + d * j,
            a * k + c * l + e,
            b * k + d * l + f,
        ])
    }
    pub fn inverse(self) -> Option<Self> {
        let [a, b, c, d, e, f] = self.0;
        let det = a * d - b * c;
        if det == 0. || !det.is_finite() {
            return None;
        }
        let result = Self([
            d / det,
            -b / det,
            -c / det,
            a / det,
            (c * f - d * e) / det,
            (b * e - a * f) / det,
        ]);
        result.finite().then_some(result)
    }
    pub fn bounds(self, width: f32, height: f32) -> Frame {
        let corners = [
            self.apply(0., 0.),
            self.apply(width, 0.),
            self.apply(0., height),
            self.apply(width, height),
        ];
        let (mut x, mut y) = corners[0];
        let (mut r, mut b) = (x, y);
        for (i, j) in corners {
            x = x.min(i);
            r = r.max(i);
            y = y.min(j);
            b = b.max(j);
        }
        Frame {
            x,
            y,
            width: r - x,
            height: b - y,
        }
    }
    pub(crate) fn for_style(css: &ComputedStyle, frame: Frame) -> Self {
        let resolve = |s: &str, axis: f32| {
            if let Some(n) = s.strip_suffix("em") {
                return Some(n.parse::<f32>().ok()? * css.font_size());
            }
            used_length(s, axis)
        };
        let x = |s: &str| resolve(s, frame.width);
        let y = |s: &str| resolve(s, frame.height);
        let mut matrix = Self::IDENTITY;
        let mut add = |name: &str, args: &str| -> Option<()> {
            let mut parts = vec![];
            let mut nesting = 0u32;
            let mut start = 0;
            for (pos, c) in args.char_indices() {
                match c {
                    '(' => nesting += 1,
                    ')' => nesting = nesting.checked_sub(1)?,
                    ',' | ' ' | '\n' | '\r' | '\t' if nesting == 0 => {
                        if pos > start {
                            parts.push(&args[start..pos]);
                        }
                        start = pos + 1;
                    }
                    _ => {}
                }
            }
            if start < args.len() {
                parts.push(&args[start..])
            }
            let arg = |idx: usize| parts.get(idx).copied();
            let first = arg(0)?;
            let value = match name.to_ascii_lowercase().as_str() {
                "translate" | "translate3d" => {
                    Self::translation(x(first)?, y(arg(1).unwrap_or("0"))?)
                }
                "translatex" => Self::translation(x(first)?, 0.),
                "translatey" => Self::translation(0., y(first)?),
                "scale" | "scale3d" => Self([
                    number(first)?,
                    0.,
                    0.,
                    number(arg(1).unwrap_or(first))?,
                    0.,
                    0.,
                ]),
                "scalex" => Self([number(first)?, 0., 0., 1., 0., 0.]),
                "scaley" => Self([1., 0., 0., number(first)?, 0., 0.]),
                "rotate" | "rotatez" => {
                    let (s, c) = radians(first)?.sin_cos();
                    Self([c, s, -s, c, 0., 0.])
                }
                "skew" | "skewx" => Self([
                    1.,
                    radians(arg(1).unwrap_or("0"))?.tan(),
                    radians(first)?.tan(),
                    1.,
                    0.,
                    0.,
                ]),
                "skewy" => Self([1., radians(first)?.tan(), 0., 1., 0., 0.]),
                "matrix" if parts.len() == 6 => Self([
                    number(first)?,
                    number(arg(1)?)?,
                    number(arg(2)?)?,
                    number(arg(3)?)?,
                    number(arg(4)?)?,
                    number(arg(5)?)?,
                ]),
                "matrix3d" if parts.len() == 16 => Self([
                    number(first)?,
                    number(arg(1)?)?,
                    number(arg(4)?)?,
                    number(arg(5)?)?,
                    number(arg(12)?)?,
                    number(arg(13)?)?,
                ]),
                _ => return None,
            };
            matrix = matrix.compose(value);
            Some(())
        };
        for name in ["translate", "rotate", "scale"] {
            let value = css.get(name);
            if !matches!(value, "" | "none") {
                let _ = add(name, value);
            }
        }
        let mut rest = css.get("transform").trim();
        while !matches!(rest, "" | "none") {
            let Some((name, args)) = rest.split_once('(') else {
                return Self::IDENTITY;
            };
            let mut depth = 1;
            let Some(end) = args.char_indices().find_map(|(i, ch)| {
                if ch == '(' {
                    depth += 1
                }
                if ch == ')' {
                    depth -= 1
                }
                (depth == 0).then_some(i)
            }) else {
                return Self::IDENTITY;
            };
            if add(name.trim(), &args[..end]).is_none() {
                return Self::IDENTITY;
            }
            rest = args[end + 1..].trim_start();
        }
        if matrix == Self::IDENTITY || !matrix.finite() {
            return Self::IDENTITY;
        }
        let mut origin = css.get("transform-origin").split_ascii_whitespace();
        let mut ox = origin.next().unwrap_or("50%");
        let mut oy = origin.next().unwrap_or("50%");
        if matches!(ox, "top" | "bottom") || matches!(oy, "left" | "right") {
            std::mem::swap(&mut ox, &mut oy);
        }
        let cx = match ox {
            "left" => 0.,
            "right" => frame.width,
            _ => x(ox).unwrap_or(frame.width / 2.),
        };
        let cy = match oy {
            "top" => 0.,
            "bottom" => frame.height,
            _ => y(oy).unwrap_or(frame.height / 2.),
        };
        Self::translation(cx, cy)
            .compose(matrix)
            .compose(Self::translation(-cx, -cy))
    }
}
fn radians(s: &str) -> Option<f32> {
    let (n, k) = if let Some(n) = s.strip_suffix("deg") {
        (n, std::f32::consts::PI / 180.)
    } else if let Some(n) = s.strip_suffix("grad") {
        (n, std::f32::consts::PI / 200.)
    } else if let Some(n) = s.strip_suffix("turn") {
        (n, std::f32::consts::TAU)
    } else if let Some(n) = s.strip_suffix("rad") {
        (n, 1.)
    } else if s == "0" {
        return Some(0.);
    } else {
        return None;
    };
    Some(number(n)? * k)
}
fn number(s: &str) -> Option<f32> {
    let value = if let Some(n) = s.strip_suffix('%') {
        n.parse::<f32>().ok()? / 100.
    } else {
        s.parse().ok()?
    };
    value.is_finite().then_some(value)
}
