use crate::{
    abi::*,
    buffers,
    surface::{bytes, check_out, guard, guarded_status, with_surface, write_out},
};
use domport_core::{
    contract::*,
    forms::{Edit, Intent, Snapshot},
};

/// # Safety
/// The value bytes must remain readable, immutable and live during this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_edit(handle: DpHandle, edit: DpEdit) -> DpStatus {
    guard(|| {
        with_surface(handle, |surface| {
            if surface.generation() != Some(edit.source.generation) {
                return Err(PortError::Stale);
            }
            if edit.backward > 1 || edit.value.len > 1 << 20 {
                return Err(PortError::Invalid);
            }
            let intent = match edit.intent {
                DP_EDIT_FOCUS => Intent::Focus,
                DP_EDIT_BLUR => Intent::Blur,
                DP_EDIT_SELECTION => Intent::Selection,
                DP_EDIT_INSERT => Intent::Insert,
                DP_EDIT_COMPOSITION => Intent::Composition,
                DP_EDIT_BACKSPACE => Intent::DeleteBackward,
                DP_EDIT_DELETE => Intent::DeleteForward,
                DP_EDIT_PASTE => Intent::Paste,
                DP_EDIT_LINE_BREAK => Intent::LineBreak,
                DP_EDIT_REPLACE => Intent::Replacement,
                DP_EDIT_UNDO => Intent::Undo,
                DP_EDIT_REDO => Intent::Redo,
                _ => return Err(PortError::Invalid),
            };
            let marked = match (edit.marked_start, edit.marked_end) {
                (u32::MAX, u32::MAX) => None,
                (start, end) if start <= end && end != u32::MAX => Some(start..end),
                _ => return Err(PortError::Invalid),
            };
            let value = std::str::from_utf8(unsafe { bytes(edit.value)? })
                .map_err(|_| PortError::Invalid)?
                .to_owned();
            let hit = edit.source;
            surface.vm()?.edit(Edit {
                source: Tap {
                    surface_id: hit.surface_id,
                    generation: hit.generation,
                    revision: hit.revision,
                    view_id: hit.view_id,
                    x: hit.x,
                    y: hit.y,
                    monotonic_ns: hit.monotonic_ns,
                },
                sequence: edit.sequence,
                based_on: edit.based_on,
                intent,
                text: Snapshot {
                    value,
                    selection: edit.selection_start..edit.selection_end,
                    marked,
                    backward: edit.backward == 1,
                },
            })
        })
    })
}

/// # Safety
/// The output must be aligned, non-null and writable for one DpBuffer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_editor_plan(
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
            let value = surface.vm()?.editor_plan(buffers::retain)?;
            let status = if value.is_some() { DP_OK } else { DP_EMPTY };
            unsafe { write_out(out, value.unwrap_or_default())? }
            Ok(status as DpStatus)
        })
    })
}
const _: unsafe extern "C" fn(DpHandle, DpEdit) -> DpStatus = crate::abi::dp_edit;
const _: unsafe extern "C" fn(DpHandle, u64, *mut DpBuffer) -> DpStatus =
    crate::abi::dp_editor_plan;

#[cfg(test)]
#[path = "../../../../tests/ime/ffi.rs"]
mod tests;
