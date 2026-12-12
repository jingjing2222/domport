//! Native input is enqueued on the same document thread as script evaluation.
//! No callback below holds a DOM or router borrow while executing user JS.
use crate::{contract::*, vm::Vm, web};
use domport_core::{
    dom::Document,
    pointer::{Device, Router, Sample},
};

#[derive(Default)]
pub(crate) struct InputState {
    router: Router,
}

impl Vm<Document> {
    /// Whether the event was accepted for its default action. Scrolling itself
    /// is negotiated by touch-action on the UI thread, never by a sync reply.
    pub fn pointer(&self, sample: Sample) -> PortResult<bool> {
        let route = self.with_document(|doc| {
            self.web
                .input
                .try_borrow_mut()
                .map_err(|_| PortError::Busy)?
                .router
                .route(doc, sample)
        })?;
        let hit = sample.hit;
        let device = match sample.device {
            Device::Mouse => "mouse",
            Device::Pen => "pen",
            Device::Touch => "touch",
        };
        self.turn(|ctx| {
            web::call(
                ctx,
                "nativePointer",
                (
                    route.target,
                    sample.phase as u32,
                    sample.pointer,
                    device,
                    route.primary,
                    vec![
                        hit.x as f64,
                        hit.y as f64,
                        sample.pressure as f64,
                        sample.width as f64,
                        sample.height as f64,
                        sample.buttons as f64,
                        hit.monotonic_ns as f64 / 1e6,
                    ],
                ),
            )
        })
    }
}

#[cfg(test)]
#[path = "../../../../tests/scroll/events.rs"]
mod tests;
