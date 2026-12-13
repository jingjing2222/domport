//! These closures carry a document pointer into QuickJS, never a second tree.
//! Input types are converted before borrowing the port. The bootstrap receives
//! the object by argument, so its methods never appear on the global object.
use crate::contract::*;
use rquickjs::{Ctx, Exception, Function, Object, Result as JsResult};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};

pub(crate) fn bridge<T>(ctx: &Ctx<'_>, result: PortResult<T>) -> JsResult<T> {
    result.map_err(|error| Exception::throw_message(ctx, &error.to_string()))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WidthRead {
    pub node: NodeId,
    pub sequence: u64,
    pub width: i32,
}

pub(crate) fn install<'js, D: DocumentPort + 'static>(
    ctx: &Ctx<'js>,
    doc: Rc<RefCell<D>>,
    state: &crate::web::State,
    diagnostics: Rc<RefCell<Vec<String>>>,
    reads: Rc<Cell<Option<WidthRead>>>,
) -> JsResult<Function<'js>> {
    let port = Object::new(ctx.clone())?;
    #[cfg(feature = "engine-probe")]
    let port = crate::engine::observe_bindings(ctx, port)?;
    macro_rules! bind {
        ($name:literal, |$d:ident $(,$arg:ident:$ty:ty)*| $body:expr) => {{
            let handle=doc.clone();
            port.set($name,Function::new(ctx.clone(),move |cx:Ctx<'js>,$($arg:$ty),*|{
                let result = (||->PortResult<_>{
                    let $d=&mut *handle.try_borrow_mut().map_err(|_|PortError::Busy)?;
                    $body
                })();
                bridge(&cx,result)
            })?)?;
        }}
    }
    bind!("document", |d| Ok(d.root_document_node().unwrap_or(0)));
    bind!("body", |d| match d.body() {
        Err(PortError::NotFound) => Ok(0),
        result => result,
    });
    bind!("create", |d, name: String| d.create_element(&name));
    bind!("text", |d, value: String| d.create_text(&value));
    bind!("insert", |d, parent: u64, id: u64, before: u64| d
        .insert_before(parent, id, (before != 0).then_some(before)));
    bind!("remove", |d, parent: u64, id: u64| d
        .remove_child(parent, id));
    bind!("parent", |d, id: u64| Ok(d.node(id)?.parent.unwrap_or(0)));
    bind!("children", |d, id: u64| Ok(d.node(id)?.children));
    bind!("kind", |d, id: u64| Ok(match d.node(id)?.kind {
        NodeKind::Element(_) => 1,
        NodeKind::Text(_) => 3,
        NodeKind::Comment(_) => 8,
        NodeKind::Document => 9,
        NodeKind::Fragment => 11,
    }));
    bind!("name", |d, id: u64| Ok(match d.node(id)?.kind {
        NodeKind::Element(name) => name,
        NodeKind::Text(_) => "#text".into(),
        NodeKind::Comment(_) => "#comment".into(),
        NodeKind::Document => "#document".into(),
        NodeKind::Fragment => "#document-fragment".into(),
    }));
    bind!("data", |d, id: u64| Ok(match d.node(id)?.kind {
        NodeKind::Text(s) | NodeKind::Comment(s) => Some(s),
        _ => None,
    }));
    bind!("setText", |d, id: u64, text: String| d.set_text(id, &text));
    bind!("attribute", |d, id: u64, name: String| Ok(d
        .node(id)?
        .attributes
        .get(&name)
        .cloned()));
    bind!("attributes", |d, id: u64| Ok(d
        .node(id)?
        .attributes
        .into_keys()
        .collect::<Vec<_>>()));
    bind!(
        "setAttribute",
        |d, id: u64, name: String, value: Option<String>| d.set_attribute(
            id,
            &name,
            value.as_deref()
        )
    );
    bind!("style", |d, id: u64, name: String| d.style(id, &name));
    bind!("setStyle", |d, id: u64, name: String, value: String| d
        .set_style(id, &name, &value));
    bind!("rect", |d, id: u64| {
        let f = d.bounding_rect(id)?;
        Ok(vec![f.x, f.y, f.width, f.height])
    });
    bind!("scrollMetrics", |d, id: u64| Ok(d
        .scroll_metrics(id)?
        .to_vec()));
    bind!("setScroll", |d, id: u64, x: f32, y: f32| d
        .set_scroll(id, x, y));
    bind!("width", |d, id: u64| {
        let width = d.offset_width(id)?;
        let sequence = reads
            .get()
            .map_or(1, |last| last.sequence.saturating_add(1));
        reads.set(Some(WidthRead {
            node: id,
            sequence,
            width,
        }));
        Ok(width)
    });
    bind!("frame", |d, id: u64| {
        let f = d.frame(id)?;
        Ok(vec![f.x, f.y, f.width, f.height])
    });
    bind!("listen", |d,
                     id: u64,
                     kind: String,
                     listener: u64,
                     capture: bool,
                     once: bool,
                     passive: bool| d
        .add_listener(
            id,
            &kind,
            listener,
            ListenerOptions {
                capture,
                once,
                passive
            }
        ));
    bind!("unlisten", |d, id: u64, kind: String, listener: u64| d
        .remove_listener(id, &kind, listener));
    bind!("path", |d, id: u64, kind: String| {
        Ok(d.event_path(id, &kind)?.nodes)
    });
    port.set(
        "report",
        Function::new(ctx.clone(), move |message: String| {
            let mut messages = diagnostics.borrow_mut();
            if messages.len() < 128 {
                messages.push(message.chars().take(4096).collect());
            }
        })?,
    )?;
    let boot: Function = crate::vm::builtin::source!(include_str!("dom.js")).instantiate(ctx)?;
    let dom = boot.call((port.clone(),))?;
    crate::web::install(ctx, state, port, dom, doc)
}
