//! Each native edit is one task. JS sees the old value during beforeinput
//! and the committed one during input, without a native UI round trip.
use crate::{bindings::bridge, contract::*, vm::Vm, web};
use domport_core::{
    dom::Document,
    forms::{Edit, Editors, Intent},
};
use rquickjs::{Ctx, Function, Object, Result as JsResult};
use std::{cell::RefCell, rc::Rc};

pub(crate) fn install<'js>(
    ctx: &Ctx<'js>,
    port: &Object<'js>,
    doc: &Rc<RefCell<Document>>,
    forms: &Rc<RefCell<Editors>>,
) -> JsResult<()> {
    macro_rules! bind {
        ($name:literal, |$model:ident,$document:ident $(,$arg:ident:$ty:ty)*| $body:expr) => {{
            let handle=doc.clone();
            let editors=forms.clone();
            port.set($name, Function::new(ctx.clone(),move |cx:Ctx<'js>,$($arg:$ty),*|{
                let result=(|| -> PortResult<_> {
                    let $document=&*handle.try_borrow().map_err(|_|PortError::Busy)?;
                    let $model=&mut *editors.try_borrow_mut().map_err(|_|PortError::Busy)?;
                    $body
                })();
                bridge(&cx,result)
            })?)?;
        }}
    }
    bind!("editorValue", |e, d, id: u64| e.value(d, id));
    bind!("editorWrite", |e, d, id: u64, value: String| e
        .write(d, id, &value));
    bind!("editorSelection", |e, d, id: u64| e.selection(d, id));
    bind!("editorSelect", |e,
                           d,
                           id: u64,
                           start: u32,
                           end: u32,
                           backward: bool| e
        .select(d, id, start, end, backward));
    bind!("editorFocus", |e, d, id: u64, focused: bool| e
        .focus(d, id, focused));
    bind!("editorReplace", |e,
                            d,
                            id: u64,
                            text: String,
                            start: u32,
                            end: u32,
                            mode: String| e
        .replace(d, id, &text, start..end, &mode));
    Ok(())
}

impl Vm<Document> {
    pub fn editor_plan<T>(
        &self,
        transfer: impl FnOnce(Vec<u8>) -> PortResult<T>,
    ) -> PortResult<Option<T>> {
        self.with_document(|doc| {
            self.web
                .forms
                .try_borrow_mut()
                .map_err(|_| PortError::Busy)?
                .plan(doc, transfer)
        })
    }

    pub fn edit(&self, event: Edit) -> PortResult<()> {
        let step = self.with_document(|doc| {
            self.web
                .forms
                .try_borrow_mut()
                .map_err(|_| PortError::Busy)?
                .prepare(doc, event)
        })?;
        let time = self.event_timestamp_ms(step.edit.source.monotonic_ns);
        let focus = match step.edit.intent {
            Intent::Focus => 1,
            Intent::Blur => 2,
            _ => 0,
        };
        self.turn(|ctx| {
            let allow = web::call::<bool>(
                ctx,
                "editorBefore",
                (
                    step.node,
                    step.input_type,
                    step.inserted.as_str(),
                    vec![step.changed, step.started, step.composing],
                    step.update.as_deref(),
                    time,
                ),
            )?;
            let commit = self
                .web
                .forms
                .try_borrow_mut()
                .map_err(|_| PortError::Busy)
                .and_then(|mut model| model.finish(&step, allow));
            bridge(ctx, commit)?;
            web::call(
                ctx,
                "editorAfter",
                (
                    step.node,
                    step.input_type,
                    step.inserted.as_str(),
                    vec![
                        allow && step.changed,
                        step.composing,
                        allow && step.selection_changed,
                    ],
                    step.end_data.as_deref(),
                    focus,
                    time,
                ),
            )
        })
    }
}

#[cfg(test)]
#[path = "../../../../tests/ime/events.rs"]
mod tests;
