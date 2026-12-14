//! A stylesheet occupies its owner's DOM slot. Imports occupy slots in the
//! parsed CSSOM tree, regardless of which transport operation finishes first.
use super::{
    Attributes, Environment, Failure, Options, Phase, Response, Ticket, fetch::Fetches, request,
};
use crate::contract::*;
use cssparser::{ParseError, Parser, Token};
use domport_core::{
    dom::Document,
    style::{CssRule, SheetId, StyleSheet, font_families, supports},
};
use encoding_rs::{Encoding, UTF_8};
use std::{
    collections::{BTreeMap, HashSet},
    rc::Rc,
};
use url::Url;

const MAX_DEPTH: usize = 32;
const MAX_IMPORTS: usize = 1024;

fn parse(response: &Response) -> Result<StyleSheet, Failure> {
    if !response.mime().eq_ignore_ascii_case("text/css") {
        return Err(Failure::Mime);
    }
    let charset = response
        .header("content-type")
        .unwrap_or_default()
        .split(';')
        .skip(1)
        .filter_map(|p| p.trim().split_once('='))
        .find(|(k, _)| k.trim().eq_ignore_ascii_case("charset"))
        .and_then(|(_, label)| {
            Encoding::for_label(label.trim().trim_matches(['"', '\'']).as_bytes())
        });
    let data = response.bytes();
    let declared = || {
        let start = data.strip_prefix(b"@charset \"")?;
        let n = start.iter().take(1012).position(|c| *c == b'"')?;
        (start.get(n + 1) == Some(&b';'))
            .then(|| Encoding::for_label(&start[..n]))
            .flatten()
    };
    // decode() also recognizes and removes a leading BOM, overriding labels.
    let (css, _, _) = charset.or_else(declared).unwrap_or(UTF_8).decode(data);
    StyleSheet::at_url(&css, &response.url).map_err(Into::into)
}

struct Import {
    path: Vec<usize>,
    ancestry: Vec<Url>,
}

pub(super) struct Bundle {
    root: Option<Ticket>,
    sheet: Option<StyleSheet>,
    imports: BTreeMap<Ticket, Import>,
    seen: HashSet<Vec<usize>>,
    inline: bool,
    attached: bool,
    dirty: bool,
    env: Option<Environment>,
    active: bool,
}

impl Bundle {
    pub fn external(ticket: Ticket) -> Self {
        Self {
            root: Some(ticket),
            sheet: None,
            imports: BTreeMap::new(),
            seen: HashSet::new(),
            inline: false,
            attached: false,
            dirty: false,
            env: None,
            active: false,
        }
    }
    pub fn inline(sheet: StyleSheet) -> Self {
        Self {
            root: None,
            sheet: Some(sheet),
            imports: BTreeMap::new(),
            seen: HashSet::new(),
            inline: true,
            attached: false,
            dirty: true,
            env: None,
            active: false,
        }
    }
    pub fn pending(&self) -> bool {
        self.sheet.is_none() || !self.imports.is_empty()
    }
    pub fn cancel(self, fetches: &mut Fetches) {
        for ticket in self.root.into_iter().chain(self.imports.into_keys()) {
            fetches.release(ticket, Some(Phase::Cancelled));
        }
    }
    pub fn advance(
        &mut self,
        doc: &mut Document,
        owner: NodeId,
        fetches: &mut Fetches,
        env: Environment,
        active: bool,
    ) -> Result<bool, Failure> {
        if self.sheet.is_none() {
            let ticket = self.root.ok_or(Failure::Decode)?;
            let Some(outcome) = fetches.outcome(ticket) else {
                return Ok(false);
            };
            self.sheet = Some(parse(outcome?.as_ref())?);
            self.dirty = true;
        }
        let mut expand = self.active != active || self.env != Some(env) || self.dirty;
        self.active = active;
        self.env = Some(env);
        loop {
            if expand && active {
                self.expand(fetches, env)?
            }
            let ready: Vec<_> = self
                .imports
                .keys()
                .filter_map(|&id| fetches.outcome(id).map(|r| (id, r)))
                .collect();
            if ready.is_empty() {
                break;
            }
            for (id, response) in ready {
                let import = self.imports.remove(&id).ok_or(Failure::Decode)?;
                let applied = self.attach_import(&import, response);
                fetches.release(
                    id,
                    Some(match applied {
                        Ok(()) => Phase::Applied,
                        Err(error) => Phase::Failed(error),
                    }),
                );
            }
            expand = true;
        }
        if !self.dirty || self.pending() {
            return Ok(false);
        }
        let sheet = self.sheet.as_ref().ok_or(Failure::Decode)?;
        let identity = doc.identity();
        if self.inline {
            doc.styles_mut()?
                .edit_sheet(SheetId::Element(owner), |current| {
                    transfer_imports(current, sheet)
                })?;
        } else if !self.attached {
            doc.styles_mut()?
                .attach_link(identity, owner, sheet.clone())?;
        } else {
            doc.styles_mut()?
                .edit_sheet(SheetId::Element(owner), |current| {
                    transfer_imports(current, sheet)
                })?;
        }
        self.dirty = false;
        let first = !self.attached;
        self.attached = true;
        if let Some(ticket) = self.root.take() {
            fetches.release(ticket, Some(Phase::Applied))
        }
        Ok(first)
    }
    fn attach_import(
        &mut self,
        import: &Import,
        response: Result<Rc<Response>, Failure>,
    ) -> Result<(), Failure> {
        let sheet = parse(response?.as_ref())?;
        if sheet
            .base_url
            .as_ref()
            .is_some_and(|base| import.ancestry.contains(base))
        {
            return Err(Failure::Cycle);
        }
        let (&index, parents) = import.path.split_last().ok_or(Failure::Decode)?;
        let mut parent = self.sheet.as_mut().ok_or(Failure::Decode)?;
        for &i in parents {
            let CssRule::Import {
                sheet: Some(child), ..
            } = parent.rule_mut(i)?
            else {
                return Err(Failure::Decode);
            };
            parent = child;
        }
        parent.set_import(index, sheet)?;
        self.dirty = true;
        Ok(())
    }
    fn expand(&mut self, fetches: &mut Fetches, env: Environment) -> PortResult<()> {
        let Some(root) = self.sheet.as_ref() else {
            return Ok(());
        };
        let mut stack = vec![(root, Vec::new(), Vec::new())];
        while let Some((sheet, path, mut ancestry)) = stack.pop() {
            let Some(base) = sheet.base_url.as_ref() else {
                continue;
            };
            if path.len() >= MAX_DEPTH {
                continue;
            }
            ancestry.push(base.clone());
            for (index, rule) in sheet.rules().iter().enumerate() {
                let CssRule::Import {
                    media,
                    sheet: child,
                    ..
                } = rule
                else {
                    continue;
                };
                if !env.media.matches(media, env.viewport) {
                    continue;
                }
                let mut path = path.clone();
                path.push(index);
                if let Some(child) = child {
                    stack.push((child.as_ref(), path, ancestry.clone()));
                    continue;
                }
                if self.seen.contains(&path) {
                    continue;
                }
                if self.seen.len() >= MAX_IMPORTS {
                    return Err(PortError::Quota);
                }
                self.seen.insert(path.clone());
                let Ok(mut url) = sheet.import_url(index) else {
                    continue;
                };
                url.set_fragment(None);
                if ancestry.contains(&url) {
                    continue;
                }
                let Ok(resource) = request(
                    fetches.policy.id(),
                    base,
                    url.as_str(),
                    "style",
                    &Attributes::new(),
                    Blockers::default(),
                    false,
                ) else {
                    continue;
                };
                let ticket = fetches.discover(resource, Options::default())?;
                self.imports.insert(
                    ticket,
                    Import {
                        path,
                        ancestry: ancestry.clone(),
                    },
                );
            }
        }
        Ok(())
    }
}

fn transfer_imports(target: &mut StyleSheet, source: &StyleSheet) -> PortResult<()> {
    for (i, rule) in source.rules().iter().enumerate() {
        if let CssRule::Import {
            href,
            sheet: Some(child),
            ..
        } = rule
            && matches!(target.rules().get(i), Some(CssRule::Import{href:current,..}) if current==href)
        {
            target.set_import(i, child.as_ref().clone())?;
        }
    }
    Ok(())
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub struct FontFace {
    pub family: String,
    pub weight: String,
    pub style: String,
    pub stretch: String,
    pub display: String,
}
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub enum Asset {
    Font(FontFace),
    CssImage,
}
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub(super) struct Dependency {
    pub asset: Asset,
    pub urls: Vec<Url>,
}

fn urls(value: &str, base: &Url) -> Vec<Url> {
    fn collect(
        p: &mut Parser<'_>,
        base: &Url,
        list: &mut Vec<Url>,
        depth: u8,
    ) -> Result<(), ParseError<()>> {
        if depth > 32 {
            return Err(ParseError::unexpected_token());
        }
        while !p.is_exhausted() {
            if let Ok(url) = p.try_parse(|p| p.expect_url()) {
                if !url.starts_with('#')
                    && let Ok(url) = base.join(&url)
                    && matches!(url.scheme(), "http" | "https")
                {
                    list.push(url)
                }
            } else if matches!(p.next()?, Token::Function(_) | Token::ParenthesisBlock) {
                p.parse_nested_block(|p| collect(p, base, list, depth + 1))?;
            }
        }
        Ok(())
    }
    let mut list = vec![];
    let _ = collect(&mut Parser::new(value), base, &mut list, 0);
    list
}

fn family(name: &str) -> String {
    let mut list = font_families(name);
    match list.pop() {
        Some(face) if list.is_empty() && !face.generic => face.name.to_lowercase(),
        _ => String::new(),
    }
}

/// Only referenced fonts and winning image declarations have consumers.
/// URL-bearing computed values already carry the declaring sheet's base.
pub(super) fn used(
    doc: &mut Document,
    base: &Url,
    env: Environment,
) -> PortResult<Vec<Dependency>> {
    let nodes: Vec<_> = doc
        .subtree(doc.document_node())?
        .filter_map(|n| {
            if !matches!(n.kind, NodeKind::Element(_)) {
                return None;
            }
            let has_text = n.children.iter().any(|&child| {
                doc.node_ref(child)
                    .is_ok_and(|n| matches!(&n.kind,NodeKind::Text(t)if !t.trim().is_empty()))
            });
            Some((n.id, has_text))
        })
        .collect();
    let mut families = HashSet::new();
    let mut deps = Vec::new();
    let engine = doc.styles()?;
    for (node, has_text) in nodes {
        let Some(css) = engine.cached(node) else {
            continue;
        };
        if css.get("display") == "none" {
            continue;
        }
        if has_text {
            families.extend(
                font_families(css.get("font-family"))
                    .into_iter()
                    .filter(|f| !f.generic)
                    .map(|f| f.name.to_lowercase()),
            )
        }
        for property in [
            "background-image",
            "border-image-source",
            "list-style-image",
            "mask-image",
            "content",
            "cursor",
        ] {
            let value = css.get(property);
            if value.contains('(') {
                for url in urls(value, base) {
                    deps.push(Dependency {
                        asset: Asset::CssImage,
                        urls: vec![url],
                    });
                }
            }
        }
    }
    for id in engine.sheet_ids() {
        let Some(sheet) = engine.sheet(id) else {
            continue;
        };
        if sheet.disabled || !env.media.matches(&sheet.media, env.viewport) {
            continue;
        }
        let mut stack = vec![(sheet.rules(), sheet.base_url.as_ref().unwrap_or(base))];
        while let Some((rules, base)) = stack.pop() {
            for rule in rules {
                match rule {
                    CssRule::FontFace(block) => {
                        let family = family(block.get("font-family"));
                        if family.is_empty() || !families.contains(&family) {
                            continue;
                        }
                        let urls = urls(block.get("src"), base);
                        if !urls.is_empty() {
                            let asset = Asset::Font(FontFace {
                                family,
                                weight: block.get("font-weight").into(),
                                style: block.get("font-style").into(),
                                stretch: block.get("font-stretch").into(),
                                display: block.get("font-display").into(),
                            });
                            deps.push(Dependency { asset, urls })
                        }
                    }
                    CssRule::Import {
                        sheet: Some(child),
                        media,
                        ..
                    } if env.media.matches(media, env.viewport) => {
                        stack.push((child.rules(), child.base_url.as_ref().unwrap_or(base)))
                    }
                    CssRule::Media { condition, rules }
                        if env.media.matches(condition, env.viewport) =>
                    {
                        stack.push((rules, base))
                    }
                    CssRule::Supports { condition, rules } if supports(condition) => {
                        stack.push((rules, base))
                    }
                    CssRule::Layer { rules, .. } => stack.push((rules, base)),
                    _ => {}
                }
            }
        }
    }
    Ok(deps)
}
