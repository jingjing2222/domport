//! Native input is enqueued on the same document thread as script evaluation.
//! No callback below holds a DOM or router borrow while executing user JS.
use crate::{contract::*, vm::Vm, web};
use std::{collections::HashMap, rc::Rc};

pub(crate) struct FrameInput {
    pub vm: Rc<Vm<Document>>,
    pub blocked: bool,
}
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
    frame_versions: HashMap<DocumentId, (Version, bool)>,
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

    pub(crate) fn native_scroll_enabled(&self) -> PortResult<bool> {
        self.web
            .input
            .try_borrow()
            .map(|input| input.native)
            .map_err(|_| PortError::Busy)
    }

    pub fn native_scroll(&self, position: Tap, sequence: u64, finished: bool) -> PortResult<()> {
        self.scroll_with_frames(position, sequence, finished, &[])
    }

    /// The outer surface owns the acknowledgment and monotonic native input
    /// sequence. The target document owns the scroll metrics and JS events.
    pub(crate) fn scroll_with_frames(
        &self,
        mut position: Tap,
        sequence: u64,
        finished: bool,
        frames: &[FrameInput],
    ) -> PortResult<()> {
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
        let embedded = self.with_document(|doc| {
            if position.generation != doc.presentation_id().generation {
                return Err(PortError::Stale);
            }
            position.generation = doc.identity().generation;
            doc.frame_target(position)
        })?;
        if position.monotonic_ns == 0 || position.x < 0. || position.y < 0. {
            return Err(PortError::Invalid);
        }
        let owner = if let Some((document, _)) = embedded {
            frames
                .iter()
                .find(|frame| frame.vm.identity() == document)
                .map(|frame| frame.vm.as_ref())
                .ok_or(PortError::Stale)?
        } else {
            self
        };
        let (target, root) = owner.with_document(|doc| {
            let target = if let Some((_, node)) = embedded {
                if !doc.is_connected(node)? {
                    return Err(PortError::Stale);
                }
                node
            } else {
                doc.click(position)?.target
            };
            let previous = doc.scroll_version();
            doc.set_scroll(target, position.x, position.y)?;
            let last = match embedded {
                Some((id, _)) => input.frame_versions.get_mut(&id).map(|entry| &mut entry.0),
                None => input.last.as_mut(),
            };
            // Suppress only this offset. A script may synchronously change it
            // again during the callback, which must produce another plan.
            if let Some(version) = last {
                version.observe_native_position(previous, doc.scroll_version());
            }
            input.sequence = sequence;
            Ok((target, target == doc.body()?))
        })?;
        drop(input);
        owner.turn(|ctx| {
            web::call::<bool>(
                ctx,
                "nativeScroll",
                (
                    target,
                    root,
                    finished,
                    owner.event_timestamp_ms(position.monotonic_ns),
                ),
            )
        })?;
        Ok(())
    }

    pub fn input_plan<T>(
        &self,
        transfer: impl FnOnce(Vec<u8>) -> PortResult<T>,
    ) -> PortResult<Option<T>> {
        self.input_plan_with(&[], transfer)
    }

    pub(crate) fn input_plan_with<T>(
        &self,
        frames: &[FrameInput],
        transfer: impl FnOnce(Vec<u8>) -> PortResult<T>,
    ) -> PortResult<Option<T>> {
        self.with_document(|doc| {
            let mut input = self
                .web
                .input
                .try_borrow_mut()
                .map_err(|_| PortError::Busy)?;
            if !input.native || doc.applied_revision() == 0 {
                return Ok(None);
            }
            let mut versions = HashMap::new();
            for frame in frames {
                let version = frame
                    .vm
                    .with_document(|child| Ok(Version::current(child)))?;
                versions.insert(frame.vm.identity(), (version, frame.blocked));
            }
            if input.last == Some(Version::current(doc)) && input.frame_versions == versions {
                return Ok(None);
            }
            let mut plan = Plan::prepare(doc, input.sequence)?;
            if !frames.is_empty() {
                let acknowledged = doc.frame_views()?;
                for frame in frames {
                    let id = frame.vm.identity();
                    if let Some(views) = acknowledged.get(&id) {
                        frame.vm.with_document(|child| {
                            plan.append_frame(child, views, frame.blocked)?;
                            versions.insert(id, (Version::current(child), frame.blocked));
                            Ok(())
                        })?;
                    }
                }
            }
            let retained = transfer(plan.bytes)?;
            input.scrollers = plan.scrollers;
            input.last = Some(Version::current(doc));
            input.frame_versions = versions;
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
