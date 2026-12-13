//! Parse the same CSS family tokens for resource discovery, shaping and
//! native projection. A quoted generic is a named font, not a fallback.
use super::ComputedStyle;
use cssparser::{ParseError, Parser, Token};

#[derive(Debug, PartialEq)]
pub struct FontFamily {
    pub name: String,
    pub generic: bool,
    quoted: bool,
}
impl FontFamily {
    pub(crate) fn append_to(&self, list: &mut String) {
        if !list.is_empty() {
            list.push(',');
        }
        if self.quoted || self.name.contains([',', '"', '\'', '\\']) {
            list.push('"');
            for ch in self.name.chars() {
                if matches!(ch, '"' | '\\') {
                    list.push('\\');
                }
                list.push(ch);
            }
            list.push('"');
        } else {
            list.push_str(&self.name);
        }
    }
}

pub fn font_families(value: &str) -> Vec<FontFamily> {
    Parser::new(value)
        .parse_comma_separated(|p| {
            let (mut name, quoted) = match p.next()? {
                Token::QuotedString(s) => (s.to_string(), true),
                Token::Ident(s) => (s.to_string(), false),
                _ => return Err(ParseError::<()>::unexpected_token()),
            };
            if !quoted {
                while !p.is_exhausted() {
                    let part = p.expect_ident()?;
                    name.push(' ');
                    name.push_str(part);
                }
            }
            let generic = !quoted
                && matches!(
                    name.to_ascii_lowercase().as_str(),
                    "sans-serif" | "system-ui" | "serif" | "monospace"
                );
            Ok(FontFamily {
                name,
                generic,
                quoted,
            })
        })
        .unwrap_or_default()
}

impl ComputedStyle {
    pub(crate) fn native_families(&self) -> String {
        let value = self.get("font-family");
        if !value.contains('\\') {
            return value.into();
        }
        let mut names = String::new();
        for face in font_families(value) {
            face.append_to(&mut names);
        }
        names
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parsed_family_names_keep_commas_escapes_and_quoted_generics() {
        let names =
            font_families(r#"A\,B, A\2c B, New York, "serif", SeRiF, 'A"Q', "Back\\slash""#);
        let expected = vec![
            ("A,B", false),
            ("A,B", false),
            ("New York", false),
            ("serif", false),
            ("SeRiF", true),
            ("A\"Q", false),
            ("Back\\slash", false),
        ];
        let mut wire = String::new();
        for face in &names {
            face.append_to(&mut wire);
        }
        for parsed in [names, font_families(&wire)] {
            assert_eq!(
                parsed
                    .iter()
                    .map(|n| (n.name.as_str(), n.generic))
                    .collect::<Vec<_>>(),
                expected
            );
        }
        assert_eq!(
            wire,
            r#""A,B","A,B",New York,"serif",SeRiF,"A\"Q","Back\\slash""#
        );
    }
}
