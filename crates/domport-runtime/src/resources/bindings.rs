//! Metadata exchanged with the realm is inert. Disconnected Image elements
//! are tracked only if script set a source. Parser-created template content
//! never initiates a fetch by being present in the document arena.
use super::*;
use crate::bindings::bridge;
use rquickjs::{Ctx, Function, Object, Result as JsResult};
use std::{cell::RefCell, collections::BTreeSet, rc::Rc};

#[derive(Default)]
struct State {
    base: Option<Url>,
    changed: BTreeSet<NodeId>,
    images: HashMap<NodeId, (String, bool)>,
}
#[derive(Clone, Default)]
pub(crate) struct Signals(Rc<RefCell<State>>);
impl Signals {
    pub(super) fn set_base(&self, base: &Url) {
        self.0.borrow_mut().base = Some(base.clone())
    }
    pub(super) fn changed(&self) -> BTreeSet<NodeId> {
        std::mem::take(&mut self.0.borrow_mut().changed)
    }
    pub(super) fn clear(&self) {
        *self.0.borrow_mut() = State::default()
    }
    pub(super) fn forget(&self, id: NodeId) {
        self.0.borrow_mut().images.remove(&id);
    }
    pub(super) fn publish(&self, id: NodeId, url: &str, complete: bool) {
        let mut state = self.0.borrow_mut();
        if state
            .images
            .get(&id)
            .is_none_or(|(u, c)| u != url || *c != complete)
        {
            state.images.insert(id, (url.to_owned(), complete));
        }
    }
}
pub(crate) fn install<'js>(
    ctx: &Ctx<'js>,
    port: &Object<'js>,
    signals: &Signals,
    doc: Rc<RefCell<Document>>,
) -> JsResult<()> {
    let state = signals.clone();
    port.set(
        "imageChanged",
        Function::new(ctx.clone(), move |node: NodeId| {
            let mut state = state.0.borrow_mut();
            state.changed.insert(node);
            state.images.remove(&node);
        })?,
    )?;
    let state = signals.clone();
    port.set(
        "resourceURL",
        Function::new(ctx.clone(), move |raw: String| {
            state
                .0
                .borrow()
                .base
                .as_ref()
                .and_then(|base| base.join(&raw).ok())
                .map_or(raw, Into::into)
        })?,
    )?;
    let state = signals.clone();
    port.set(
        "currentImage",
        Function::new(ctx.clone(), move |node: NodeId| {
            state
                .0
                .borrow()
                .images
                .get(&node)
                .map(|(url, _)| url.clone())
                .unwrap_or_default()
        })?,
    )?;
    let state = signals.clone();
    port.set(
        "imageComplete",
        Function::new(ctx.clone(), move |node: NodeId| {
            state
                .0
                .borrow()
                .images
                .get(&node)
                .is_some_and(|(_, complete)| *complete)
        })?,
    )?;
    port.set(
        "imageDimension",
        Function::new(
            ctx.clone(),
            move |cx: Ctx<'js>, node: NodeId, width: bool| {
                let value = doc
                    .try_borrow()
                    .map_err(|_| PortError::Busy)
                    .and_then(|doc| doc.loaded_image_size(node));
                bridge(
                    &cx,
                    value.map(|size| size.map_or(0, |s| if width { s.width } else { s.height })),
                )
            },
        )?,
    )
}
