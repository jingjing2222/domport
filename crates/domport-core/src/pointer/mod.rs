//! Document-scoped input routing. Event delivery runs only after releasing
//! the DOM borrow. Native hit coordinates are always in viewport CSS pixels.
pub mod plan;
use crate::contract::{DocumentId, DocumentPort, NodeId, PortError, PortResult, Revision, Tap};
use crate::dom::Document;
use std::collections::HashMap;

impl Document {
    /// Event offsets use the target's padding edge. Apply the target's
    /// inverse transform first so the border width remains in local pixels.
    pub fn pointer_offset(&mut self, target: NodeId, x: f32, y: f32) -> PortResult<[f32; 2]> {
        let Some(inverse) = self.world_transform(target)?.and_then(|m| m.inverse()) else {
            return Ok([x, y]);
        };
        let (local_x, local_y) = inverse.apply(x, y);
        let [left, top] = self.client_origin(target)?;
        Ok([local_x - left, local_y - top])
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum Phase {
    Down = 1,
    Move = 2,
    Up = 3,
    Cancel = 4,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum Device {
    Touch = 1,
    Pen = 2,
    Mouse = 3,
}

#[derive(Debug, Clone, Copy)]
pub struct Sample {
    pub hit: Tap,
    pub pointer: u32,
    pub device: Device,
    pub phase: Phase,
    pub pressure: f32,
    pub width: f32,
    pub height: f32,
    pub buttons: u32,
}

#[derive(Debug, Clone, Copy)]
pub struct Dispatch {
    pub sample: Sample,
    pub document: DocumentId,
    pub target: NodeId,
    pub primary: bool,
}

#[derive(Debug, Clone, Copy)]
struct Contact {
    device: Device,
    document: DocumentId,
    target: NodeId,
    primary: bool,
    revision: Revision,
    monotonic_ns: u64,
}

#[derive(Default)]
pub struct Router {
    active: HashMap<u32, Contact>,
}

impl Router {
    pub fn route(&mut self, document: &Document, sample: Sample) -> PortResult<Dispatch> {
        self.route_composite(document, sample, Ok(None))
    }

    pub fn retain_documents(&mut self, mut live: impl FnMut(DocumentId) -> bool) {
        self.active.retain(|_, contact| live(contact.document));
    }

    /// The outer scene owns revisions and pointer IDs, including for child
    /// documents. An invalid hit can still retire a completed contact.
    pub fn route_composite(
        &mut self,
        document: &Document,
        mut sample: Sample,
        embedded: PortResult<Option<(DocumentId, NodeId)>>,
    ) -> PortResult<Dispatch> {
        let hit = sample.hit;
        let id = document.identity();
        if hit.surface_id != id.surface || hit.generation != id.generation {
            return Err(PortError::Stale);
        }
        if sample.pointer == 0
            || sample.pointer > i32::MAX as u32
            || !hit.x.is_finite()
            || !hit.y.is_finite()
            || !sample.width.is_finite()
            || !sample.height.is_finite()
            || sample.width < 0.0
            || sample.height < 0.0
            || !(0.0..=1.0).contains(&sample.pressure)
            || hit.monotonic_ns == 0
        {
            return Err(PortError::Invalid);
        }
        let resolve = || match embedded? {
            Some((owner, target)) if owner.surface == id.surface => Ok((owner, target)),
            Some(_) => Err(PortError::Stale),
            None => Ok((id, document.click(hit)?.target)),
        };
        let (owner, target, primary) = match sample.phase {
            Phase::Down => {
                if self.active.contains_key(&sample.pointer) {
                    return Err(PortError::Stale);
                }
                if self.active.len() >= 64 {
                    return Err(PortError::Quota);
                }
                let (owner, target) = resolve()?;
                // Primary never transfers to a second finger already on screen.
                let primary = !self.active.values().any(|p| p.device == sample.device);
                self.active.insert(
                    sample.pointer,
                    Contact {
                        device: sample.device,
                        document: owner,
                        target,
                        primary,
                        revision: hit.revision,
                        monotonic_ns: hit.monotonic_ns,
                    },
                );
                (owner, target, primary)
            }
            phase => {
                let active = self
                    .active
                    .get(&sample.pointer)
                    .copied()
                    .ok_or(PortError::Stale)?;
                if active.device != sample.device || hit.monotonic_ns < active.monotonic_ns {
                    return Err(PortError::Stale);
                }
                // A cancelled gesture no longer needs a live native view. The
                // JS dispatcher releases its capture, even after detachment.
                let target = if phase == Phase::Cancel {
                    active.target
                } else {
                    match resolve() {
                        Ok((owner, target)) if owner == active.document => target,
                        // The receiving realm owns capture and the JS contact.
                        // Never deliver a move or release to an unrelated realm.
                        Ok(_) => active.target,
                        // A listener can remove the hit view before the queued
                        // up reaches the VM. Native has already ended contact.
                        // Retire it without activating the missing target.
                        Err(PortError::Stale)
                            if phase == Phase::Up
                                && (active.revision..=document.applied_revision())
                                    .contains(&hit.revision) =>
                        {
                            sample.phase = Phase::Cancel;
                            sample.buttons = 0;
                            sample.pressure = 0.;
                            active.target
                        }
                        Err(error) => return Err(error),
                    }
                };
                if phase == Phase::Move {
                    let contact = self.active.get_mut(&sample.pointer).unwrap();
                    contact.monotonic_ns = hit.monotonic_ns;
                    contact.revision = hit.revision;
                } else {
                    self.active.remove(&sample.pointer);
                }
                (active.document, target, active.primary)
            }
        };
        Ok(Dispatch {
            sample,
            document: owner,
            target,
            primary,
        })
    }
}

/// Permitted initial directions of a direct manipulation gesture. Intersect
/// these values along the path from the hit target to the scrolling element.
pub const LEFT: u32 = 1;
pub const RIGHT: u32 = 2;
pub const UP: u32 = 4;
pub const DOWN: u32 = 8;
pub const PAN_X: u32 = LEFT | RIGHT;
pub const PAN_Y: u32 = UP | DOWN;
pub const PINCH: u32 = 16;
pub const AUTO: u32 = PAN_X | PAN_Y | PINCH;

pub fn touch_action(value: &str) -> u32 {
    parse_touch_action(value).unwrap_or(AUTO)
}

pub(crate) fn parse_touch_action(value: &str) -> Option<u32> {
    match value.trim() {
        "none" => return Some(0),
        "auto" | "manipulation" => return Some(AUTO),
        _ => {}
    }
    let mut mask = 0;
    for name in value.split_ascii_whitespace() {
        let (group, permission) = match name {
            "pan-x" => (PAN_X, PAN_X),
            "pan-y" => (PAN_Y, PAN_Y),
            "pan-left" => (PAN_X, LEFT),
            "pan-right" => (PAN_X, RIGHT),
            "pan-up" => (PAN_Y, UP),
            "pan-down" => (PAN_Y, DOWN),
            "pinch-zoom" => (PINCH, PINCH),
            _ => return None,
        };
        if mask & group != 0 {
            return None;
        }
        mask |= permission;
    }
    (mask != 0).then_some(mask)
}

#[cfg(test)]
#[path = "../../../../tests/scroll/router.rs"]
mod tests;
