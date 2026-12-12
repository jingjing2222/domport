//! The UI never receives a pointer to a VM or to mutable document state.
use crate::{
    abi::*,
    buffers,
    surface::{check_out, guard, guarded_status, with_surface, write_out},
};
use domport_core::{
    contract::*,
    pointer::{Device, Phase, Sample},
};

fn tap(hit: DpClick) -> Tap {
    Tap {
        surface_id: hit.surface_id,
        generation: hit.generation,
        revision: hit.revision,
        view_id: hit.view_id,
        x: hit.x,
        y: hit.y,
        monotonic_ns: hit.monotonic_ns,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn dp_enable_native_scroll(handle: DpHandle, generation: u64) -> DpStatus {
    guard(|| {
        with_surface(handle, |surface| {
            if surface.generation() != Some(generation) {
                return Err(PortError::Stale);
            }
            surface.vm()?.enable_native_scroll()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn dp_pointer(handle: DpHandle, event: DpPointerSample) -> DpStatus {
    guard(|| {
        with_surface(handle, |surface| {
            let phase = match event.phase {
                DP_POINTER_DOWN => Phase::Down,
                DP_POINTER_MOVE => Phase::Move,
                DP_POINTER_UP => Phase::Up,
                DP_POINTER_CANCEL => Phase::Cancel,
                _ => return Err(PortError::Invalid),
            };
            let device = match event.device {
                DP_POINTER_TOUCH => Device::Touch,
                DP_POINTER_PEN => Device::Pen,
                DP_POINTER_MOUSE => Device::Mouse,
                _ => return Err(PortError::Invalid),
            };
            surface.vm()?.pointer(Sample {
                hit: tap(event.hit),
                pointer: event.pointer,
                device,
                phase,
                pressure: event.pressure,
                width: event.width,
                height: event.height,
                buttons: event.buttons,
            })?;
            Ok(())
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn dp_scroll(handle: DpHandle, event: DpScrollSample) -> DpStatus {
    guard(|| {
        with_surface(handle, |surface| {
            if event.finished > 1 {
                return Err(PortError::Invalid);
            }
            surface
                .vm()?
                .native_scroll(tap(event.position), event.sequence, event.finished == 1)
        })
    })
}

/// # Safety
/// Pass aligned writable DpBuffer storage as specified by domport_pointer.h.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_input_plan(
    handle: DpHandle,
    generation: u64,
    out: *mut DpBuffer,
) -> DpStatus {
    guarded_status(|| {
        check_out(out)?;
        with_surface(handle, |surface| {
            if surface.generation() != Some(generation) {
                return Err(PortError::Stale);
            }
            let buffer = surface.vm()?.input_plan(buffers::retain)?;
            let status = if buffer.is_some() { DP_OK } else { DP_EMPTY };
            unsafe { write_out(out, buffer.unwrap_or_default())? }
            Ok(status as DpStatus)
        })
    })
}

const _: unsafe extern "C" fn(DpHandle, DpPointerSample) -> DpStatus = crate::abi::dp_pointer;
const _: unsafe extern "C" fn(DpHandle, DpScrollSample) -> DpStatus = crate::abi::dp_scroll;
const _: unsafe extern "C" fn(DpHandle, u64, *mut DpBuffer) -> DpStatus = crate::abi::dp_input_plan;

#[cfg(test)]
#[path = "../../../../tests/scroll/ffi.rs"]
mod tests;
