//! CSSOM. Preserve rule order and the URL of each individual stylesheet.
//! Attaching an imported response fills its original slot in the parent sheet.
use super::{DeclarationBlock, Selector, bounded_tokens};
use crate::contract::{PortError, PortResult};
use cssparser::{
    AtRuleParser, CowRcStr, ParseError, Parser, ParserState, QualifiedRuleParser, StyleSheetParser,
    parse_one_rule,
};
use url::Url;

#[derive(Copy, Clone, Debug, Default, Eq, PartialEq, Hash)]
pub enum Origin {
    UserAgent,
    User,
    #[default]
    Author,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CssRule {
    Style {
        selector: Selector,
        declarations: DeclarationBlock,
    },
    Media {
        condition: String,
        rules: Vec<CssRule>,
    },
    Supports {
        condition: String,
        rules: Vec<CssRule>,
    },
    Layer {
        name: String,
        rules: Vec<CssRule>,
    },
    LayerOrder(Vec<String>),
    Import {
        href: String,
        media: String,
        layer: Option<String>,
        sheet: Option<Box<StyleSheet>>,
    },
    FontFace(DeclarationBlock),
    Keyframes {
        name: String,
        body: String,
    },
}

impl CssRule {
    pub fn declarations(&self) -> Option<&DeclarationBlock> {
        match self {
            Self::Style { declarations, .. } | Self::FontFace(declarations) => Some(declarations),
            _ => None,
        }
    }
    pub fn declarations_mut(&mut self) -> Option<&mut DeclarationBlock> {
        match self {
            Self::Style { declarations, .. } | Self::FontFace(declarations) => Some(declarations),
            _ => None,
        }
    }
    pub fn set_selector_text(&mut self, text: &str) -> PortResult<()> {
        let Self::Style { selector, .. } = self else {
            return Err(PortError::Invalid);
        };
        *selector = Selector::parse(text)?;
        Ok(())
    }
    pub fn css_text(&self) -> String {
        match self {
            Self::Style {
                selector,
                declarations,
            } => format!("{} {{ {} }}", selector.text(), declarations.serialize()),
            Self::Media { condition, rules } => {
                format!("@media {condition} {{ {} }}", serialize_rules(rules))
            }
            Self::Supports { condition, rules } => {
                format!("@supports {condition} {{ {} }}", serialize_rules(rules))
            }
            Self::Layer { name, rules } => {
                format!("@layer {name} {{ {} }}", serialize_rules(rules))
            }
            Self::LayerOrder(names) => format!("@layer {};", names.join(", ")),
            Self::Import {
                href, media, layer, ..
            } => {
                let mut text = String::from("@import ");
                cssparser::serialize_string(href, &mut text).unwrap();
                if let Some(layer) = layer {
                    text.push_str(" layer");
                    if !layer.is_empty() {
                        text.push_str(&format!("({layer})"))
                    }
                }
                if !media.is_empty() {
                    text.push(' ');
                    text.push_str(media);
                }
                text.push(';');
                text
            }
            Self::FontFace(declarations) => {
                format!("@font-face {{ {} }}", declarations.serialize())
            }
            Self::Keyframes { name, body } => format!("@keyframes {name} {{ {body} }}"),
        }
    }
}

fn serialize_rules(rules: &[CssRule]) -> String {
    rules
        .iter()
        .map(CssRule::css_text)
        .collect::<Vec<_>>()
        .join("\n")
}

#[derive(Clone, Debug, Eq, PartialEq, Default)]
pub struct StyleSheet {
    pub origin: Origin,
    pub base_url: Option<Url>,
    pub media: String,
    pub disabled: bool,
    rules: Vec<CssRule>,
}

impl StyleSheet {
    pub fn parse(css: &str) -> Self {
        Self {
            rules: Rules(0).read(&mut Parser::new(css)),
            ..Default::default()
        }
    }
    pub fn at_url(css: &str, base_url: &str) -> PortResult<Self> {
        let base = Url::parse(base_url).map_err(|_| PortError::Invalid)?;
        Ok(Self {
            base_url: Some(base),
            ..Self::parse(css)
        })
    }
    pub fn css_text(&self) -> String {
        serialize_rules(&self.rules)
    }
    pub fn rules(&self) -> &[CssRule] {
        &self.rules
    }
    pub fn rule_mut(&mut self, index: usize) -> PortResult<&mut CssRule> {
        self.rules.get_mut(index).ok_or(PortError::NotFound)
    }
    pub fn insert_rule(&mut self, css: &str, index: usize) -> PortResult<usize> {
        if index > self.rules.len() {
            return Err(PortError::NotFound);
        }
        let rule =
            parse_one_rule(&mut Parser::new(css), &mut Rules(0)).map_err(|_| PortError::Syntax)?;
        let is_import = |r: &CssRule| matches!(r, CssRule::Import { .. });
        if (is_import(&rule) && self.rules[..index].iter().any(|r| !may_precede_import(r)))
            || (!may_precede_import(&rule) && self.rules[index..].iter().any(is_import))
        {
            return Err(PortError::Hierarchy);
        }
        self.rules.insert(index, rule);
        Ok(index)
    }
    pub fn delete_rule(&mut self, index: usize) -> PortResult<CssRule> {
        if index >= self.rules.len() {
            return Err(PortError::NotFound);
        }
        Ok(self.rules.remove(index))
    }
    pub fn replace_sync(&mut self, css: &str) {
        self.rules = Self::parse(css).rules;
        self.rules.retain(|r| !matches!(r, CssRule::Import { .. }));
    }
    pub fn import_url(&self, index: usize) -> PortResult<Url> {
        let Some(CssRule::Import { href, .. }) = self.rules.get(index) else {
            return Err(PortError::NotFound);
        };
        Url::options()
            .base_url(self.base_url.as_ref())
            .parse(href)
            .map_err(|_| PortError::Invalid)
    }
    pub fn set_import(&mut self, index: usize, mut imported: StyleSheet) -> PortResult<()> {
        if imported.base_url.is_none() {
            imported.base_url = Some(self.import_url(index)?)
        }
        let CssRule::Import { sheet, .. } = self.rule_mut(index)? else {
            return Err(PortError::Invalid);
        };
        *sheet = Some(Box::new(imported));
        Ok(())
    }
}
fn may_precede_import(rule: &CssRule) -> bool {
    matches!(rule, CssRule::Import { .. } | CssRule::LayerOrder(_))
}

struct Rules(u8);
fn consume<'i>(input: &mut Parser<'i>) -> &'i str {
    let start = input.position();
    while input.next_including_whitespace_and_comments().is_ok() {}
    input.slice_from(start).trim()
}
impl Rules {
    fn read(&mut self, p: &mut Parser<'_>) -> Vec<CssRule> {
        if self.0 > 32 {
            return Vec::new();
        }
        let mut allow_import = self.0 == 0;
        let mut rules = vec![];
        for rule in StyleSheetParser::new(p, self).flatten() {
            if matches!(rule, CssRule::Import { .. }) && !allow_import {
                continue;
            }
            allow_import &= may_precede_import(&rule);
            rules.push(rule);
        }
        rules
    }
}

impl<'i> QualifiedRuleParser<'i> for Rules {
    type Prelude = Selector;
    type QualifiedRule = CssRule;
    type Error = ();
    fn parse_prelude(&mut self, p: &mut Parser<'i>) -> Result<Selector, ParseError<()>> {
        Selector::parse(consume(p)).map_err(|_| ParseError::unexpected_token())
    }
    fn parse_block(
        &mut self,
        selector: Selector,
        _: &ParserState,
        p: &mut Parser<'i>,
    ) -> Result<CssRule, ParseError<()>> {
        Ok(CssRule::Style {
            selector,
            declarations: DeclarationBlock::parse(consume(p)),
        })
    }
}
impl<'i> AtRuleParser<'i> for Rules {
    type Prelude = (String, String);
    type AtRule = CssRule;
    type Error = ();
    fn parse_prelude(
        &mut self,
        name: CowRcStr<'i>,
        p: &mut Parser<'i>,
    ) -> Result<Self::Prelude, ParseError<()>> {
        let name = name.to_ascii_lowercase();
        let prelude = consume(p);
        if !bounded_tokens(prelude) {
            return Err(ParseError::unexpected_token());
        }
        Ok((name, prelude.into()))
    }
    fn rule_without_block(
        &mut self,
        (name, prelude): Self::Prelude,
        _: &ParserState,
    ) -> Result<CssRule, ()> {
        match name.as_str() {
            "layer" if !prelude.is_empty() => Ok(CssRule::LayerOrder(
                prelude.split(',').map(|name| name.trim().into()).collect(),
            )),
            "import" if self.0 == 0 => {
                let mut p = Parser::new(&prelude);
                let href = p.expect_url_or_string().map_err(|_| ())?.to_string();
                let mut tail = consume(&mut p);
                let mut layer = None;
                if let Some(rest) = tail.strip_prefix("layer(") {
                    let (name, remaining) = rest.split_once(')').ok_or(())?;
                    layer = Some(name.trim().into());
                    tail = remaining.trim();
                } else if tail == "layer" || tail.starts_with("layer ") {
                    layer = Some(String::new());
                    tail = tail[5..].trim();
                }
                Ok(CssRule::Import {
                    href,
                    media: tail.into(),
                    layer,
                    sheet: None,
                })
            }
            _ => Err(()),
        }
    }
    fn parse_block(
        &mut self,
        (name, condition): Self::Prelude,
        _: &ParserState,
        p: &mut Parser<'i>,
    ) -> Result<CssRule, ParseError<()>> {
        let mut nested = Rules(self.0 + 1);
        match name.as_str() {
            "media" => Ok(CssRule::Media {
                condition,
                rules: nested.read(p),
            }),
            "supports" => Ok(CssRule::Supports {
                condition,
                rules: nested.read(p),
            }),
            "layer" => Ok(CssRule::Layer {
                name: condition,
                rules: nested.read(p),
            }),
            "font-face" if condition.is_empty() => {
                Ok(CssRule::FontFace(DeclarationBlock::parse(consume(p))))
            }
            "keyframes" | "-webkit-keyframes" => Ok(CssRule::Keyframes {
                name: condition,
                body: consume(p).into(),
            }),
            _ => Err(ParseError::unexpected_token()),
        }
    }
}
