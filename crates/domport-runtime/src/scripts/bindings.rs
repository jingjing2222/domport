//! Only scripts created through the document creation APIs are candidates
//! for dynamic preparation. Fragment-parser nodes never acquire that flag.
use super::*;
use crate::{bindings::bridge, web};
use rquickjs::{CatchResultExt, Ctx, Function, Object, Result as JsResult};

#[derive(Clone, Default)]
pub(crate) struct Signals(Rc<RefCell<Weak<Scripts>>>);
impl Signals {
    pub(super) fn bind(&self, owner: Weak<Scripts>) {
        self.0.replace(owner);
    }
}
pub(crate) fn install<'js>(
    ctx: &Ctx<'js>,
    port: &Object<'js>,
    signals: &Signals,
    doc: Rc<RefCell<Document>>,
) -> JsResult<()> {
    let tree = doc.clone();
    port.set(
        "scriptTree",
        Function::new(ctx.clone(), move |cx: Ctx<'js>, root: NodeId| {
            let result = (|| -> PortResult<Vec<NodeId>> {
                let doc = tree.try_borrow().map_err(|_| PortError::Busy)?;
                if !doc.is_connected(root)? {
                    return Ok(vec![]);
                }
                Ok(doc
                    .subtree(root)?
                    .filter_map(|n| {
                        matches!(&n.kind,NodeKind::Element(tag)if tag=="script").then_some(n.id)
                    })
                    .collect())
            })();
            bridge(&cx, result)
        })?,
    )?;
    let signals = signals.clone();
    port.set(
        "prepareScript",
        Function::new(
            ctx.clone(),
            move |cx: Ctx<'js>, node: NodeId, force: bool| {
                let Some(owner) = signals.0.borrow().upgrade() else {
                    return Ok(false);
                };
                let read = (|| -> PortResult<_> {
                    let doc = doc.try_borrow().map_err(|_| PortError::Busy)?;
                    let snapshot = doc.node_ref(node)?;
                    if !matches!(&snapshot.kind,NodeKind::Element(tag)if tag=="script")
                        || !doc.is_connected(node)?
                    {
                        return Ok(None);
                    }
                    let text = doc.text_content(node)?;
                    if text.is_empty() && !snapshot.attributes.contains_key("src") {
                        return Ok(None);
                    }
                    if policy::classify(&snapshot.attributes).is_none() {
                        return Ok(None);
                    }
                    Ok(Some((snapshot.attributes.clone(), text)))
                })();
                let Some((attrs, source)) = bridge(&cx, read)? else {
                    return Ok(false);
                };
                bridge(&cx, owner.refresh(Discovery::Dynamic))?;
                let prepared = bridge(
                    &cx,
                    owner.prepare_element(node, attrs, source, None, Some(force), false),
                )?;
                if matches!(prepared, Prepared::External) {
                    web::call::<()>(&cx, "holdScript", (node,))?;
                }
                if let Prepared::Reentrant { source, url } = prepared {
                    // No document, queue or Ctx userdata borrow survives author code.
                    // This is the same JS stack as appendChild, not a new VM turn.
                    web::classic_with_result(&cx, node, &source, &url, |result| match result {
                        Ok(()) => {
                            owner.note(node, Queue::Blocking, Stage::Finished);
                            Ok(())
                        }
                        Err(error) => {
                            let message = error.to_string();
                            owner.note(node, Queue::Blocking, Stage::Exception(message.clone()));
                            web::call::<()>(&cx, "scriptReport", (false, message)).catch(&cx)
                        }
                    })?;
                }
                Ok::<_, rquickjs::Error>(true)
            },
        )?,
    )
}
pub(super) fn report(vm: &Vm<Document>, policy: bool, message: &str) -> PortResult<()> {
    vm.turn(|ctx| web::call(ctx, "scriptReport", (policy, message)))
}
