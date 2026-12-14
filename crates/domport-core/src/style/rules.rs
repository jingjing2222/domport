//! Compile active grouping rules in stylesheet order. Imported sheets inherit
//! the importing origin and layer, but keep their own URL after redirects.
use super::{
    CssRule, DeclarationBlock, MediaOptions, Origin, Selector, StyleSheet, cascade::Match, supports,
};
use crate::contract::Viewport;
use cssparser::Parser;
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
    names: HashMap<(Origin, Option<u32>, String), u32>,
    roots: Vec<u32>,
    children: Vec<Vec<u32>>,
    rules: Vec<Rule>,
}
impl Compiler {
    fn append_layer(&mut self, parent: Option<u32>) -> u32 {
        let id = self.children.len() as u32;
        self.children.push(vec![]);
        if let Some(parent) = parent {
            self.children[parent as usize].push(id);
        } else {
            self.roots.push(id);
        }
        id
    }
    fn layer(&mut self, origin: Origin, mut parent: Option<u32>, name: &str) -> Option<u32> {
        if name.is_empty() {
            return Some(self.append_layer(parent));
        }
        // The dotted form reserves each ancestor as soon as it is mentioned.
        // Parse identifiers so an escaped period isn't a layer separator.
        let mut parser = Parser::new(name);
        let mut path = vec![];
        loop {
            let name = parser.expect_ident().ok()?.to_string();
            if super::declaration::wide(&name) {
                return None;
            }
            path.push(name);
            if parser.is_exhausted() {
                break;
            }
            parser.expect_delim('.').ok()?;
        }
        for component in path {
            let key = (origin, parent, component);
            let id = if let Some(id) = self.names.get(&key) {
                *id
            } else {
                let id = self.append_layer(parent);
                self.names.insert(key, id);
                id
            };
            parent = Some(id);
        }
        parent
    }
    fn finish(mut self) -> Vec<Rule> {
        // A parent's direct declarations form its implicit last sublayer.
        // Assign dense postorder ranks once the entire sheet set is known.
        // This also keeps late additions inside a reopened layer, and the
        // cascade can reverse the same order for important declarations.
        let mut ranks = vec![0; self.children.len()];
        let mut next = 0;
        let mut work: Vec<_> = self.roots.into_iter().rev().map(|id| (id, false)).collect();
        while let Some((id, leaving)) = work.pop() {
            if leaving {
                ranks[id as usize] = next;
                next += 1;
            } else {
                work.push((id, true));
                work.extend(
                    self.children[id as usize]
                        .iter()
                        .rev()
                        .map(|&child| (child, false)),
                );
            }
        }
        for rule in &mut self.rules {
            if let Some(id) = rule.layer {
                rule.layer = Some(ranks[id as usize]);
            }
        }
        self.rules
    }
    fn active(&self, sheet: &StyleSheet) -> bool {
        !sheet.disabled && self.media.matches(&sheet.media, self.viewport)
    }
    fn visit(
        &mut self,
        rules: &[CssRule],
        origin: Origin,
        base: Option<&Url>,
        layer: Option<u32>,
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
                        layer,
                    });
                }
                CssRule::LayerOrder(names) => {
                    for name in names {
                        self.layer(origin, layer, name);
                    }
                }
                CssRule::Layer { name, rules } => {
                    if let Some(nested) = self.layer(origin, layer, name) {
                        self.visit(rules, origin, base, Some(nested), depth + 1);
                    }
                }
                CssRule::Import {
                    sheet,
                    layer: import_layer,
                    media,
                    ..
                } => {
                    let nested = match import_layer {
                        Some(name) => {
                            let Some(id) = self.layer(origin, layer, name) else {
                                continue;
                            };
                            Some(id)
                        }
                        None => layer,
                    };
                    if let Some(sheet) = sheet
                        && self.active(sheet)
                        && self.media.matches(media, self.viewport)
                    {
                        self.visit(
                            sheet.rules(),
                            origin,
                            sheet.base_url.as_ref(),
                            nested,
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
        names: HashMap::new(),
        roots: vec![],
        children: vec![],
        rules: vec![],
    };
    for sheet in sheets {
        if compiler.active(sheet) {
            compiler.visit(
                sheet.rules(),
                sheet.origin,
                sheet.base_url.as_ref(),
                None,
                0,
            )
        }
    }
    compiler.finish()
}
