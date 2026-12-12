//! Custom properties are inherited after substitution. A fallback edge still
//! participates in cycle detection, even when the preferred value is defined.
use cssparser::{ParseError, Parser, Token};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    rc::Rc,
};
use url::Url;

pub(super) type Variables = Rc<BTreeMap<String, Rc<str>>>;
const MAX_EXPANSION: usize = 1 << 20;
const MAX_DEPTH: usize = 64;

enum Part<'a> {
    Literal(&'a str),
    Reference(String, Option<Vec<Part<'a>>>),
}

fn parse<'a>(p: &mut Parser<'a>, depth: usize) -> Result<Vec<Part<'a>>, ParseError<()>> {
    if depth > MAX_DEPTH {
        return Err(ParseError::unexpected_token());
    }
    let mut parts = Vec::new();
    let mut start = p.position();
    loop {
        let at = p.position();
        let Ok(token) = p.next_including_whitespace_and_comments() else {
            break;
        };
        let close = match token {
            Token::Function(name) if name.eq_ignore_ascii_case("var") => {
                parts.push(Part::Literal(p.slice(start..at)));
                parts.push(p.parse_nested_block(|nested| {
                    let name = nested.expect_ident()?.to_string();
                    if !name.starts_with("--") || name.len() == 2 {
                        return Err(ParseError::unexpected_token());
                    }
                    let fallback = if nested.try_parse(|arg| arg.expect_comma()).is_ok() {
                        Some(parse(nested, depth + 1)?)
                    } else {
                        None
                    };
                    Ok(Part::Reference(name, fallback))
                })?);
                start = p.position();
                continue;
            }
            Token::Function(_) | Token::ParenthesisBlock => ")",
            Token::SquareBracketBlock => "]",
            Token::CurlyBracketBlock => "}",
            token if token.is_parse_error() => return Err(ParseError::unexpected_token()),
            _ => continue,
        };
        parts.push(Part::Literal(p.slice_from(start)));
        parts.extend(p.parse_nested_block(|nested| parse(nested, depth + 1))?);
        parts.push(Part::Literal(close));
        start = p.position();
    }
    parts.push(Part::Literal(p.slice_from(start)));
    Ok(parts)
}

fn dependencies<'a>(parts: &'a [Part<'_>], names: &mut Vec<&'a str>) {
    for part in parts {
        if let Part::Reference(name, fallback) = part {
            names.push(name);
            if let Some(parts) = fallback {
                dependencies(parts, names)
            }
        }
    }
}

fn render(parts: &[Part<'_>], vars: &BTreeMap<String, Rc<str>>, output: &mut String) -> Option<()> {
    for part in parts {
        let piece = match part {
            Part::Literal(text) => *text,
            Part::Reference(name, fallback) => match vars.get(name) {
                Some(value) => value,
                None => {
                    render(fallback.as_deref()?, vars, output)?;
                    continue;
                }
            },
        };
        // A numeric token followed by an identifier must not turn into a
        // dimension as an accidental consequence of string concatenation.
        let joins = |c: char| c.is_alphanumeric() || !c.is_ascii() || matches!(c, '_' | '-' | '.');
        if output.ends_with(joins) && piece.starts_with(joins) {
            output.push_str("/**/")
        }
        if output.len().checked_add(piece.len())? > MAX_EXPANSION {
            return None;
        }
        output.push_str(piece)
    }
    Some(())
}

fn evaluate(parts: &[Part<'_>], values: &BTreeMap<String, Rc<str>>) -> Option<String> {
    let mut out = String::new();
    render(parts, values, &mut out)?;
    Some(out.trim().into())
}

pub(super) fn substitute(value: &str, variables: &Variables) -> Option<String> {
    if !value.contains('(') {
        return Some(value.into());
    }
    let parts = parse(&mut Parser::new(value), 0).ok()?;
    evaluate(&parts, variables)
}

struct Resolver<'a> {
    definitions: HashMap<&'a str, Vec<Part<'a>>>,
    done: HashSet<&'a str>,
    invalid: HashSet<&'a str>,
    stack: Vec<&'a str>,
    values: BTreeMap<String, Rc<str>>,
}
impl<'a> Resolver<'a> {
    fn visit(&mut self, name: &'a str) {
        if self.done.contains(name) {
            return;
        }
        if let Some(i) = self.stack.iter().position(|n| *n == name) {
            self.invalid.extend(self.stack[i..].iter().copied());
            return;
        }
        if self.stack.len() >= MAX_DEPTH {
            self.invalid.extend(self.stack.iter().copied());
            return;
        }
        self.stack.push(name);
        let mut refs = vec![];
        dependencies(&self.definitions[name], &mut refs);
        let targets: Vec<_> = refs
            .into_iter()
            .filter_map(|key| self.definitions.get_key_value(key).map(|(&k, _)| k))
            .collect();
        for key in targets {
            self.visit(key)
        }
        self.stack.pop();
        self.done.insert(name);
        if !self.invalid.contains(name)
            && let Some(value) = evaluate(&self.definitions[name], &self.values)
        {
            self.values.insert(name.into(), value.into());
        }
    }
}

pub(super) fn resolve<'a>(
    parent: &Variables,
    custom: impl Iterator<Item = (&'a str, &'a str)>,
) -> Variables {
    let mut properties = custom.peekable();
    if properties.peek().is_none() {
        return parent.clone();
    }
    let mut resolver = Resolver {
        definitions: HashMap::new(),
        done: HashSet::new(),
        invalid: HashSet::new(),
        stack: vec![],
        values: (**parent).clone(),
    };
    for (name, value) in properties {
        if value.eq_ignore_ascii_case("inherit") || value.eq_ignore_ascii_case("unset") {
            continue;
        }
        resolver.values.remove(name);
        if !value.eq_ignore_ascii_case("initial")
            && let Ok(parts) = parse(&mut Parser::new(value), 0)
        {
            resolver.definitions.insert(name, parts);
        }
    }
    let mut keys: Vec<_> = resolver.definitions.keys().copied().collect();
    keys.sort_unstable();
    for name in keys {
        resolver.visit(name)
    }
    if resolver.values == **parent {
        parent.clone()
    } else {
        Rc::new(resolver.values)
    }
}

/// Resolve url() tokens at the use site. Do not alter quoted text, including
/// strings in generated content that merely look like url() functions.
pub(super) fn absolute_urls(value: &str, base: Option<&Url>) -> String {
    let Some(base) = base else {
        return value.into();
    };
    if !value.to_ascii_lowercase().contains("url(") {
        return value.into();
    }
    fn rewrite(p: &mut Parser<'_>, base: &Url, depth: u8) -> Result<String, ParseError<()>> {
        if depth > 48 {
            return Err(ParseError::unexpected_token());
        }
        let mut output = String::new();
        loop {
            let whitespace = p.position();
            p.skip_whitespace();
            output.push_str(p.slice_from(whitespace));
            let start = p.position();
            if let Ok(href) = p.try_parse(|arg| arg.expect_url()) {
                if let Ok(url) = base.join(&href) {
                    output.push_str("url(");
                    cssparser::serialize_string(url.as_str(), &mut output).unwrap();
                    output.push(')');
                } else {
                    output.push_str(p.slice_from(start))
                }
                continue;
            }
            let Ok(token) = p.next_including_whitespace_and_comments() else {
                break;
            };
            let close = match token {
                Token::Function(_) | Token::ParenthesisBlock => Some(')'),
                Token::SquareBracketBlock => Some(']'),
                Token::CurlyBracketBlock => Some('}'),
                _ => None,
            };
            output.push_str(p.slice_from(start));
            if let Some(close) = close {
                output.push_str(&p.parse_nested_block(|nested| rewrite(nested, base, depth + 1))?);
                output.push(close)
            }
        }
        Ok(output)
    }
    rewrite(&mut Parser::new(value), base, 0).unwrap_or_else(|_| value.into())
}
