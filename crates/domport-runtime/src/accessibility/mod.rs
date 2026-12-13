use crate::{contract::*, vm::Vm, web};
use domport_core::{accessibility::Request, dom::Document};

impl Vm<Document> {
    pub fn accessibility_plan<T>(
        &self,
        transfer: impl FnOnce(Vec<u8>) -> PortResult<T>,
    ) -> PortResult<Option<T>> {
        self.with_document(|doc| {
            let mut tree = self
                .web
                .accessibility
                .try_borrow_mut()
                .map_err(|_| PortError::Busy)?;
            let mut editors = self
                .web
                .forms
                .try_borrow_mut()
                .map_err(|_| PortError::Busy)?;
            tree.snapshot(doc, &mut editors, transfer)
        })
    }

    pub fn accessibility_action(&self, request: Request) -> PortResult<()> {
        self.with_document(|doc| {
            let tree = self
                .web
                .accessibility
                .try_borrow()
                .map_err(|_| PortError::Busy)?;
            let editors = self.web.forms.try_borrow().map_err(|_| PortError::Busy)?;
            tree.validate(doc, &editors, request)
        })?;
        self.turn(|ctx| {
            web::call(
                ctx,
                "assistiveAction",
                (
                    request.node,
                    request.action,
                    self.event_timestamp_ms(request.monotonic_ns),
                ),
            )
        })
    }
}

#[cfg(test)]
#[path = "../../../../tests/accessibility/events.rs"]
mod tests;
