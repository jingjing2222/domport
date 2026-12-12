//! Compile active grouping rules in stylesheet order. Imported sheets inherit
//! the importing origin and layer, but keep their own URL after redirects.
use super::{
    CssRule, DeclarationBlock, MediaOptions, Origin, Selector, StyleSheet, cascade::Match, supports,
};
use crate::contract::Viewport;
use std::collections::HashMap;
use url::Url;

#[derive(Clone)]
pub(super) struct Rule {
    pub selector: Selector,
    declarations: DeclarationBlock,
    base: Option<Url>,
    origin: Origin,
    layer: Option<u32>,
}
impl Rule {
    pub fn matched(&self, specificity: u32) -> Match<'_> {
        Match {
            origin: self.origin,
            layer: self.layer,
            specificity,
            inline: false,
            declarations: &self.declarations,
            base: self.base.as_ref(),
        }
    }
}

struct Compiler {
    media: MediaOptions,
    viewport: Viewport,
    layers: HashMap<(Origin, String), u32>,
    rules: Vec<Rule>,
}
impl Compiler {
    fn layer(&mut self, origin: Origin, parent: &str, name: &str) -> String {
        let next = self.layers.len() as u32;
        let name = if name.is_empty() {
            format!("#anonymous-{next}")
        } else {
            name.into()
        };
        let key = if parent.is_empty() {
            name
        } else {
            format!("{parent}.{name}")
        };
        self.layers.entry((origin, key.clone())).or_insert(next);
        key
    }
    fn active(&self, sheet: &StyleSheet) -> bool {
        !sheet.disabled && self.media.matches(&sheet.media, self.viewport)
    }
    fn visit(
        &mut self,
        rules: &[CssRule],
        origin: Origin,
        base: Option<&Url>,
        layer: &str,
        depth: u8,
    ) {
        if depth > 48 {
            return;
        }
        for rule in rules {
            match rule {
                CssRule::Style {
                    selector,
                    declarations,
                } if !declarations.is_empty() => {
                    self.rules.push(Rule {
                        selector: selector.clone(),
                        declarations: declarations.clone(),
                        origin,
                        base: base.cloned(),
                        layer: self.layers.get(&(origin, layer.to_owned())).copied(),
                    });
                }
                CssRule::LayerOrder(names) => {
                    for name in names {
                        self.layer(origin, layer, name);
                    }
                }
                CssRule::Layer { name, rules } => {
                    let nested = self.layer(origin, layer, name);
                    self.visit(rules, origin, base, &nested, depth + 1);
                }
                CssRule::Import {
                    sheet,
                    layer: import_layer,
                    media,
                    ..
                } => {
                    let nested = import_layer
                        .as_ref()
                        .map(|name| self.layer(origin, layer, name));
                    if let Some(sheet) = sheet
                        && self.active(sheet)
                        && self.media.matches(media, self.viewport)
                    {
                        self.visit(
                            sheet.rules(),
                            origin,
                            sheet.base_url.as_ref(),
                            nested.as_deref().unwrap_or(layer),
                            depth + 1,
                        )
                    }
                }
                CssRule::Media { condition, rules }
                    if self.media.matches(condition, self.viewport) =>
                {
                    self.visit(rules, origin, base, layer, depth + 1)
                }
                CssRule::Supports { condition, rules } if supports(condition) => {
                    self.visit(rules, origin, base, layer, depth + 1)
                }
                _ => {}
            }
        }
    }
}

pub(super) fn compile<'a>(
    sheets: impl Iterator<Item = &'a StyleSheet>,
    media: MediaOptions,
    viewport: Viewport,
) -> Vec<Rule> {
    let mut compiler = Compiler {
        media,
        viewport,
        layers: HashMap::new(),
        rules: vec![],
    };
    for sheet in sheets {
        if compiler.active(sheet) {
            compiler.visit(sheet.rules(), sheet.origin, sheet.base_url.as_ref(), "", 0)
        }
    }
    compiler.rules
}
