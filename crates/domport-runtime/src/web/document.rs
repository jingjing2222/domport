//! Operations beyond the minimal DocumentPort. The real document implements
//! these synchronously. Borrow guards never outlive a call into Rust.
use crate::{bindings::bridge, contract::*};
use domport_core::{
    dom::{Document, Mutation, MutationKind},
    html::{HtmlMetadata, parse_fragment_qualified},
};
use rquickjs::{Ctx, Function, Object, Result as JsResult};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};

type DoctypeInfo = dyn Fn() -> Option<[String; 3]>;
pub(crate) type ParserInfo = dyn Fn(NodeId) -> (Option<String>, Option<NodeId>);

#[derive(Clone, Default)]
pub(crate) struct Metadata {
    pub(crate) doctype: Rc<RefCell<Option<Box<DoctypeInfo>>>>,
    pub(crate) parser: Rc<RefCell<Option<Box<ParserInfo>>>>,
    fragments: Rc<RefCell<HtmlMetadata>>,
}

impl Metadata {
    pub(crate) fn preserve(&self, info: &HtmlMetadata) {
        let mut retained = self.fragments.borrow_mut();
        retained
            .templates
            .extend(info.templates.iter().map(|(&k, &v)| (k, v)));
        retained
            .namespaces
            .extend(info.namespaces.iter().map(|(&k, v)| (k, v.clone())));
    }
    fn get(&self, id: NodeId) -> (Option<String>, Option<NodeId>) {
        let metadata = self.fragments.borrow();
        let namespace = metadata.namespaces.get(&id).cloned();
        let template = metadata.templates.get(&id).copied();
        if namespace.is_none()
            && template.is_none()
            && let Some(parser) = self.parser.borrow().as_ref()
        {
            return parser(id);
        }
        (namespace, template)
    }
}

// HTML hyperlink components follow the URL Standard setters, including
// default-port removal and percent encoding. An invalid href stays literal.
fn hyperlink(base: String, raw: String, key: String, value: Option<String>) -> Option<String> {
    use url::{Url, quirks::*};
    let base = Url::parse(&base).ok();
    let mut url = Url::options().base_url(base.as_ref()).parse(&raw).ok()?;
    if let Some(value) = value {
        match key.as_str() {
            "protocol" => set_protocol(&mut url, &value).ok()?,
            "host" => set_host(&mut url, &value).ok()?,
            "hostname" => set_hostname(&mut url, &value).ok()?,
            "port" => set_port(&mut url, &value).ok()?,
            "username" => set_username(&mut url, &value).ok()?,
            "password" => set_password(&mut url, &value).ok()?,
            "pathname" => set_pathname(&mut url, &value),
            "search" => set_search(&mut url, &value),
            "hash" => set_hash(&mut url, &value),
            _ => return None,
        }
        return Some(url.into());
    }
    Some(
        match key.as_str() {
            "href" => href(&url),
            "protocol" => protocol(&url),
            "host" => host(&url),
            "hostname" => hostname(&url),
            "port" => port(&url),
            "username" => username(&url),
            "password" => password(&url),
            "pathname" => pathname(&url),
            "search" => search(&url),
            "hash" => hash(&url),
            "origin" => return Some(origin(&url)),
            _ => return None,
        }
        .into(),
    )
}

pub(super) fn install<'js>(
    ctx: &Ctx<'js>,
    port: &Object<'js>,
    doc: Rc<RefCell<Document>>,
    info: &Metadata,
) -> JsResult<()> {
    macro_rules! bind {
        ($name:literal, |$d:ident $(,$arg:ident:$ty:ty)*| $body:expr) => {{
            let handle = doc.clone();
            port.set($name, Function::new(ctx.clone(), move |cx: Ctx<'js>, $($arg:$ty),*| {
                let result = (|| -> PortResult<_> {
                    let $d = &mut *handle.try_borrow_mut().map_err(|_| PortError::Busy)?;
                    $body
                })();
                bridge(&cx, result)
            })?)?;
        }}
    }
    bind!("attribute", |d, id: u64, name: String| Ok(d
        .attribute(id, &name)?
        .map(str::to_owned)));
    bind!("attributes", |d, id: u64| d.attribute_names(id));
    bind!("attributeList", |d, id: u64| Ok(d
        .attribute_list(id)?
        .into_iter()
        .map(Vec::from)
        .collect::<Vec<_>>()));
    bind!("attributeNS", |d, id: u64, ns: String, local: String| Ok(d
        .attribute_ns(id, &ns, &local)?
        .map(str::to_owned)));
    bind!(
        "setAttributeNS",
        |d, id: u64, ns: String, name: String, value: Option<String>| d.set_attribute_ns(
            id,
            &ns,
            &name,
            value.as_deref()
        )
    );
    bind!("copyControl", |d, original: u64, clone: u64| d
        .copy_control_state(original, clone));
    bind!("formOwner", |d, id: u64| d.form_owner(id));
    bind!("checked", |d, id: u64| d.control_checked(id));
    bind!("setChecked", |d, id: u64, value: bool| d
        .set_control_checked(id, value));
    bind!("indeterminate", |d, id: u64| d.control_indeterminate(id));
    bind!("setIndeterminate", |d, id: u64, value: bool| d
        .set_control_indeterminate(id, value));
    bind!("selectIndex", |d, id: u64, index: i32| d
        .select_index(id, index));
    bind!("comment", |d, value: String| d.create_comment(&value));
    bind!("fragment", |d| d.create_fragment());
    port.set("hyperlink", Function::new(ctx.clone(), hyperlink)?)?;
    let doctype = info.doctype.clone();
    port.set(
        "parserDoctype",
        Function::new(ctx.clone(), move || {
            doctype
                .borrow()
                .as_ref()
                .and_then(|read| read())
                .map(Vec::from)
        })?,
    )?;
    bind!("inertDocument", |d| d.create_inert_document());
    bind!("elementById", |d, id: u64, value: String| {
        if value.is_empty() {
            return Ok(None);
        }
        Ok(d.subtree(id)?
            .skip(1)
            .find(|n| n.attributes.get("id").is_some_and(|v| v == &value))
            .map(|n| n.id))
    });
    bind!("nodeDocument", |d, id: u64| d.node_document(id));
    bind!("adopt", |d, owner: u64, id: u64| d.adopt_node(owner, id));
    bind!("query", |d, id: u64, selector: String| d
        .query_selector(id, &selector));
    bind!("queryAll", |d, id: u64, selector: String| d
        .query_selector_all(id, &selector));
    bind!("matches", |d, id: u64, selector: String| d
        .matches(id, &selector));
    bind!("closest", |d, id: u64, selector: String| d
        .closest(id, &selector));
    bind!("pointerLocal", |d, target: u64, x: f32, y: f32| {
        Ok(d.pointer_offset(target, x, y)?.to_vec())
    });
    bind!("viewport", |d| {
        let vp = d.viewport();
        Ok(vec![vp.width, vp.height, vp.scale])
    });
    bind!("computed", |d, id: u64, name: String, pseudo: String| {
        if !d.is_connected(id)? {
            if d.node_document(id)? == d.document_node() || !d.contains(d.node_document(id)?, id)? {
                return Ok(String::new());
            }
            Ok(d.attached_styles(id)?
                .cached(id)
                .map_or_else(String::new, |s| s.property_value(&name)))
        } else if pseudo.is_empty() {
            d.resolved_property(id, &name)
        } else {
            Ok(d.pseudo_style(id, &pseudo)?.property_value(&name))
        }
    });
    bind!("sheetRules", |d, id: u64| {
        let detached;
        let style = if d.is_connected(id)? {
            d.styles()?
        } else if d.node_document(id)? != d.document_node()
            && d.contains(d.node_document(id)?, id)?
        {
            detached = d.attached_styles(id)?;
            &detached
        } else {
            return Ok(None);
        };
        Ok(style
            .sheet(domport_core::style::SheetId::Element(id))
            .map(|sheet| {
                sheet
                    .rules()
                    .iter()
                    .map(|r| r.css_text())
                    .collect::<Vec<_>>()
            }))
    });
    bind!("setProperty", |d,
                          id: u64,
                          key: String,
                          value: String,
                          priority: String| {
        d.set_style_property(id, &key, &value, &priority)
    });
    bind!("priority", |d, id: u64, key: String| {
        Ok(d.inline_style(id).map_or("", |s| s.priority(&key)))
    });
    bind!("setCssText", |d, id: u64, value: String| d
        .set_css_text(id, &value));
    bind!("cssText", |d, id: u64| {
        Ok(d.inline_style(id)
            .map(|s| s.serialize())
            .unwrap_or_default())
    });
    bind!("properties", |d, id: u64, computed: bool| {
        if computed && d.is_connected(id)? {
            Ok(d.computed_style(id)?
                .properties()
                .map(|(k, _)| k.to_owned())
                .collect::<Vec<_>>())
        } else {
            Ok(d.inline_style(id)
                .into_iter()
                .flat_map(|s| s.iter().map(|decl| decl.name.clone()))
                .collect())
        }
    });
    bind!("focus", |d, id: u64, value: bool| {
        let mut cursor = Some(id);
        while let Some(node) = cursor {
            let style = d.styles_mut()?;
            if node == id {
                style.set_state(node, "focus", Some(value));
            }
            style.set_state(node, "focus-within", Some(value));
            cursor = d.parent(node)?;
        }
        Ok(())
    });
    bind!("createNS", |d, ns: String, name: String| d
        .create_element_ns(&ns, &name));
    let ns = info.clone();
    port.set(
        "namespace",
        Function::new(ctx.clone(), move |id: u64| ns.get(id).0)?,
    )?;
    bind!("template", |d, id: u64| d.template_contents(id));
    let fragments = info.fragments.clone();
    let tree = doc.clone();
    port.set(
        "parse",
        Function::new(
            ctx.clone(),
            move |cx: Ctx<'js>, id: u64, html: String, namespace: String, local: String| {
                let fragment = bridge(
                    &cx,
                    parse_fragment_qualified(tree.clone(), id, &html, &namespace, &local),
                )?;
                let mut meta = fragments.borrow_mut();
                meta.namespaces.extend(fragment.metadata.namespaces);
                meta.templates.extend(fragment.metadata.templates);
                Ok::<_, rquickjs::Error>(fragment.root)
            },
        )?,
    )?;

    // Consumers (style, render and the test harness) share the same log. Do
    // not drain it just because a script started or stopped observing.
    let cursor = Rc::new(Cell::new(0));
    let reset = cursor.clone();
    // When no observer is registered, avoid serializing character data,
    // previous values or unrelated attributes to update wrapper lifetimes.
    let moved = cursor.clone();
    bind!("moved", |d| {
        let log = d.mutations();
        let start = log.partition_point(|m| m.sequence <= moved.get());
        moved.set(d.mutation_version());
        let mut handles = Vec::new();
        for m in &log[start..] {
            if let MutationKind::ChildList { removed, added, .. } = &m.kind {
                handles.extend_from_slice(removed);
                handles.extend_from_slice(added);
            }
        }
        Ok(handles)
    });
    bind!("retireChanges", |d| {
        d.retire_observations();
        Ok(())
    });
    bind!("resetChanges", |d| {
        reset.set(d.mutation_version());
        Ok(())
    });
    bind!("oldText", |d, seq: u64| {
        let log = d.mutations();
        let i = log
            .binary_search_by_key(&seq, |entry| entry.sequence)
            .map_err(|_| PortError::NotFound)?;
        if let MutationKind::CharacterDataAppend(append) = &log[i].kind {
            Ok(append.old_value())
        } else {
            Err(PortError::Invalid)
        }
    });
    port.set(
        "changes",
        Function::new(ctx.clone(), move |cx: Ctx<'js>| {
            let changes = {
                let source = bridge(&cx, doc.try_borrow().map_err(|_| PortError::Busy))?;
                let log = source.mutations();
                let start = log.partition_point(|m| m.sequence <= cursor.get());
                cursor.set(source.mutation_version());
                log[start..].to_vec()
            };
            changes
                .into_iter()
                .map(|m| record(&cx, m))
                .collect::<JsResult<Vec<_>>>()
        })?,
    )?;
    Ok(())
}

fn record<'js>(ctx: &Ctx<'js>, record: Mutation) -> JsResult<Object<'js>> {
    let result = Object::new_proto(ctx.clone(), None)?;
    result.set("target", record.target)?;
    match record.kind {
        MutationKind::Attributes {
            name,
            namespace,
            old_value,
            ..
        } => {
            result.set("type", "attributes")?;
            result.set("namespace", namespace)?;
            result.set("name", name)?;
            result.set("oldValue", old_value)?;
        }
        MutationKind::CharacterData { old_value, .. } => {
            result.set("type", "characterData")?;
            result.set("oldValue", old_value)?;
        }
        MutationKind::CharacterDataAppend(_) => {
            result.set("type", "characterData")?;
            result.set("oldText", record.sequence)?;
        }
        MutationKind::ChildList {
            added,
            removed,
            previous_sibling,
            next_sibling,
        } => {
            result.set("type", "childList")?;
            result.set("added", added)?;
            result.set("removed", removed)?;
            result.set("previous", previous_sibling)?;
            result.set("next", next_sibling)?;
        }
    }
    Ok(result)
}
