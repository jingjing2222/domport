//! Native input is enqueued on the same document thread as script evaluation.
//! No callback below holds a DOM or router borrow while executing user JS.
use crate::{contract::*, vm::Vm, web};
use domport_core::{
    dom::Document,
    pointer::{
        Device, Router, Sample,
        plan::{Plan, Version},
    },
};

#[derive(Default)]
pub(crate) struct InputState {
    router: Router,
    native: bool,
    last: Option<Version>,
    sequence: u64,
    scrollers: std::collections::HashSet<NodeId>,
}

impl Vm<Document> {
    pub(crate) fn resume_presentation(&self, generation: Generation) -> PortResult<()> {
        self.with_document(|doc| {
            let mut input = self
                .web
                .input
                .try_borrow_mut()
                .map_err(|_| PortError::Busy)?;
            let mut editors = self
                .web
                .forms
                .try_borrow_mut()
                .map_err(|_| PortError::Busy)?;
            let mut tree = self
                .web
                .accessibility
                .try_borrow_mut()
                .map_err(|_| PortError::Busy)?;
            doc.resume_presentation(generation)?;
            *input = InputState {
                native: input.native,
                ..InputState::default()
            };
            editors.resume_presentation();
            *tree = Default::default();
            Ok(())
        })
    }
    pub fn enable_native_scroll(&self) -> PortResult<()> {
        self.with_document(|doc| doc.set_native_scroll(true))?;
        self.web
            .input
            .try_borrow_mut()
            .map_err(|_| PortError::Busy)?
            .native = true;
        Ok(())
    }

    /// Native offsets already moved on the UI thread. Mark that version as
    /// observed before invoking JS, so a synchronous scrollTo in the listener
    /// is still sent back to the native viewport.
    pub fn native_scroll(
        &self,
        mut position: Tap,
        sequence: u64,
        finished: bool,
    ) -> PortResult<()> {
        let (target, root) = self.with_document(|doc| {
            if position.generation != doc.presentation_id().generation {
                return Err(PortError::Stale);
            }
            position.generation = doc.identity().generation;
            let mut input = self
                .web
                .input
                .try_borrow_mut()
                .map_err(|_| PortError::Busy)?;
            if !input.native
                || sequence <= input.sequence
                || !input.scrollers.contains(&position.view_id)
            {
                return Err(PortError::Stale);
            }
            if position.monotonic_ns == 0 || position.x < 0. || position.y < 0. {
                return Err(PortError::Invalid);
            }
            let target = doc.click(position)?.target;
            let previous = doc.scroll_version();
            doc.set_scroll(target, position.x, position.y)?;
            if let Some(last) = &mut input.last {
                last.observe_native_position(previous, doc.scroll_version());
            }
            input.sequence = sequence;
            Ok((target, target == doc.body()?))
        })?;
        self.turn(|ctx| {
            web::call::<bool>(
                ctx,
                "nativeScroll",
                (
                    target,
                    root,
                    finished,
                    self.event_timestamp_ms(position.monotonic_ns),
                ),
            )
        })?;
        Ok(())
    }

    pub fn input_plan<T>(
        &self,
        transfer: impl FnOnce(Vec<u8>) -> PortResult<T>,
    ) -> PortResult<Option<T>> {
        self.with_document(|doc| {
            let mut input = self
                .web
                .input
                .try_borrow_mut()
                .map_err(|_| PortError::Busy)?;
            if !input.native
                || doc.applied_revision() == 0
                || input.last == Some(Version::current(doc))
            {
                return Ok(None);
            }
            let plan = Plan::prepare(doc, input.sequence)?;
            let retained = transfer(plan.bytes)?;
            input.scrollers = plan.scrollers;
            input.last = Some(Version::current(doc));
            Ok(Some(retained))
        })
    }

    /// Whether the event was accepted for its default action. Scrolling itself
    /// is negotiated by touch-action on the UI thread, never by a sync reply.
    pub fn pointer(&self, sample: Sample) -> PortResult<bool> {
        let route = self.route_pointer(sample, Ok(None), |_| true)?;
        self.deliver_pointer(route)
    }

    pub(crate) fn route_pointer(
        &self,
        mut sample: Sample,
        embedded: PortResult<Option<(DocumentId, NodeId)>>,
        live: impl FnMut(DocumentId) -> bool,
    ) -> PortResult<domport_core::pointer::Dispatch> {
        self.with_document(|doc| {
            if sample.hit.generation != doc.presentation_id().generation {
                return Err(PortError::Stale);
            }
            sample.hit.generation = doc.identity().generation;
            let mut input = self
                .web
                .input
                .try_borrow_mut()
                .map_err(|_| PortError::Busy)?;
            if sample.phase == domport_core::pointer::Phase::Down {
                input.router.retain_documents(live);
            }
            input.router.route_composite(doc, sample, embedded)
        })
    }

    pub(crate) fn deliver_pointer(
        &self,
        route: domport_core::pointer::Dispatch,
    ) -> PortResult<bool> {
        if self.identity() != route.document {
            return Err(PortError::Stale);
        }
        let sample = route.sample;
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
                        self.event_timestamp_ms(hit.monotonic_ns),
                    ],
                ),
            )
        })
    }
}

#[cfg(test)]
#[path = "../../../../tests/scroll/events.rs"]
mod tests;
