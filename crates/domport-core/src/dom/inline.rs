//! Inline declaration storage only. The cascade owns computed style.
use cssparser::{ParseError, Parser, Token, parse_important};
use std::fmt::Write;

#[derive(Default)]
pub(super) struct Declarations(Vec<Declaration>);

struct Declaration {
    name: String,
    value: String,
    important: bool,
}

fn normalize(name: &str) -> String {
    if name.starts_with("--") {
        name.into()
    } else {
        name.to_ascii_lowercase()
    }
}

impl Declarations {
    pub fn get(&self, name: &str) -> &str {
        self.0
            .iter()
            .find(|d| {
                if name.starts_with("--") {
                    d.name == name
                } else {
                    d.name.eq_ignore_ascii_case(name)
                }
            })
            .map_or("", |d| &d.value)
    }

    pub fn set(&mut self, name: &str, value: &str) -> bool {
        let name = normalize(name);
        let value = value.trim();
        if name.is_empty()
            || !name
                .chars()
                .all(|c| c.is_alphanumeric() || c == '-' || c == '_')
        {
            return false;
        }
        if value.is_empty() {
            let previous = self.0.len();
            self.0.retain(|d| d.name != name);
            return previous != self.0.len();
        }
        if !valid(&name, value) {
            return false;
        }
        // Keep a JS assignment to one property from inserting another.
        let mut parser = Parser::new(value);
        while let Ok(token) = parser.next() {
            if matches!(token, Token::Semicolon | Token::Delim('!')) || token.is_parse_error() {
                return false;
            }
        }
        if let Some(old) = self.0.iter_mut().find(|d| d.name == name) {
            if old.value == value && !old.important {
                return false;
            }
            old.value = value.into();
            old.important = false;
        } else {
            self.0.push(Declaration {
                name,
                value: value.into(),
                important: false,
            });
        }
        true
    }

    pub fn serialize(&self) -> String {
        let mut css = String::new();
        for d in &self.0 {
            if !css.is_empty() {
                css.push(' ');
            }
            let priority = if d.important { " !important" } else { "" };
            write!(&mut css, "{}: {}{};", d.name, d.value, priority).unwrap();
        }
        css
    }

    pub fn parse(css: &str) -> Self {
        let mut list = Self::default();
        let mut parser = Parser::new(css);
        while !parser.is_exhausted() {
            // cssparser skips nested blocks and quoted semicolons.
            let result = parser.parse_until_after(cssparser::Delimiter::Semicolon, |p| {
                let name = normalize(p.expect_ident()?);
                p.expect_colon()?;
                let start = p.position();
                let mut important = false;
                let value = loop {
                    let pos = p.position();
                    if p.try_parse(parse_important).is_ok() {
                        important = true;
                        p.expect_exhausted()?;
                        break p.slice(start..pos);
                    }
                    match p.next_including_whitespace_and_comments() {
                        Err(_) => break p.slice_from(start),
                        Ok(token) if token.is_parse_error() => {
                            return Err(ParseError::<()>::unexpected_token());
                        }
                        _ => {}
                    }
                }
                .trim();
                if value.is_empty() || !valid(&name, value) {
                    return Err(ParseError::<()>::unexpected_token());
                }
                Ok(Declaration {
                    name,
                    value: value.into(),
                    important,
                })
            });
            let Ok(decl) = result else { continue };
            if let Some(old) = list.0.iter_mut().find(|d| d.name == decl.name) {
                if decl.important || !old.important {
                    *old = decl;
                }
            } else {
                list.0.push(decl);
            }
        }
        list
    }
}

fn valid(name: &str, value: &str) -> bool {
    if matches!(
        name,
        "width" | "height" | "min-width" | "min-height" | "max-width" | "max-height"
    ) {
        let mut parser = Parser::new(value);
        let valid = match parser.next() {
            Ok(Token::Number { value, .. }) => *value == 0.,
            Ok(Token::Dimension { value, unit, .. }) => {
                *value >= 0.
                    && value.is_finite()
                    && matches!(
                        unit.to_ascii_lowercase().as_str(),
                        "px" | "em"
                            | "rem"
                            | "vh"
                            | "vw"
                            | "vmin"
                            | "vmax"
                            | "pt"
                            | "pc"
                            | "cm"
                            | "mm"
                            | "in"
                            | "ch"
                            | "ex"
                    )
            }
            Ok(Token::Percentage { unit_value, .. }) => *unit_value >= 0. && unit_value.is_finite(),
            Ok(Token::Function(f)) => matches!(
                f.to_ascii_lowercase().as_str(),
                "calc" | "min" | "max" | "clamp" | "var" | "fit-content"
            ),
            Ok(Token::Ident(i)) => matches!(
                i.to_ascii_lowercase().as_str(),
                "auto"
                    | "initial"
                    | "unset"
                    | "inherit"
                    | "revert"
                    | "min-content"
                    | "max-content"
                    | "fit-content"
                    | "none"
            ),
            _ => false,
        };
        return valid && parser.is_exhausted();
    }
    true
}
