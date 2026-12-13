//! Handles are never Rust addresses. Only IDs and thread identities travel
//! through the global index. QuickJS and the DOM never leave their thread.
use crate::{abi::*, buffers};
use domport_runtime::contract::*;
pub use domport_runtime::document::Surface;
use std::{
    cell::RefCell,
    collections::BTreeMap,
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
    thread::{self, ThreadId},
};

static NEXT: AtomicU64 = AtomicU64::new(1);
static OWNERS: Mutex<BTreeMap<DpHandle, ThreadId>> = Mutex::new(BTreeMap::new());

struct Entry {
    handle: DpHandle,
    surface: Surface,
}
impl Drop for Entry {
    fn drop(&mut self) {
        // Thread shutdown retires abandoned handles too.
        OWNERS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.handle);
    }
}
thread_local! {
    static LOCAL: RefCell<BTreeMap<DpHandle, Entry>> = const { RefCell::new(BTreeMap::new()) };
}

fn check_owner(handle: DpHandle) -> PortResult<()> {
    if handle == 0 {
        return Err(PortError::Invalid);
    }
    let current = thread::current().id();
    let owners = OWNERS.lock().unwrap_or_else(|e| e.into_inner());
    match owners.get(&handle) {
        Some(thread) if *thread == current => Ok(()),
        Some(_) => Err(PortError::WrongThread),
        None => Err(PortError::Closed),
    }
}

pub(crate) fn with_surface<T>(
    handle: DpHandle,
    action: impl FnOnce(&mut Surface) -> PortResult<T>,
) -> PortResult<T> {
    check_owner(handle)?;
    LOCAL
        .try_with(|local| {
            let mut entries = local.try_borrow_mut().map_err(|_| PortError::Busy)?;
            let entry = entries.get_mut(&handle).ok_or(PortError::Closed)?;
            action(&mut entry.surface)
        })
        .map_err(|_| PortError::Closed)?
}

pub(crate) fn status(error: PortError) -> DpStatus {
    match error {
        PortError::Unsupported => DP_UNSUPPORTED,
        PortError::Closed => DP_CLOSED,
        PortError::WrongThread => DP_WRONG_THREAD,
        PortError::Busy => DP_BUSY,
        PortError::Stale | PortError::WrongDocument | PortError::NotFound => DP_STALE,
        PortError::Denied => DP_DENIED,
        PortError::Incompatible => DP_INCOMPATIBLE,
        PortError::Io => DP_IO,
        PortError::Exception(_) => DP_SCRIPT_ERROR,
        PortError::Invalid | PortError::Hierarchy | PortError::Syntax | PortError::Quota => {
            DP_INVALID
        }
    }
}
pub(crate) fn guarded_status(run: impl FnOnce() -> PortResult<DpStatus>) -> DpStatus {
    match catch_unwind(AssertUnwindSafe(run)) {
        Ok(Ok(code)) => code,
        Ok(Err(error)) => status(error),
        Err(_) => DP_INTERNAL,
    }
}
pub(crate) fn guard(run: impl FnOnce() -> PortResult<()>) -> DpStatus {
    guarded_status(|| run().map(|_| DP_OK as DpStatus))
}

/// # Safety
/// Input must point to len initialized immutable bytes in one live allocation
/// for the returned borrow. Never let it escape this native call.
pub(crate) unsafe fn bytes<'a>(input: DpBytes) -> PortResult<&'a [u8]> {
    if input.len == 0 {
        return Ok(&[]);
    }
    if input.data.is_null()
        || input.len > isize::MAX as usize
        || input.data.addr().checked_add(input.len).is_none()
    {
        return Err(PortError::Invalid);
    }
    Ok(unsafe { std::slice::from_raw_parts(input.data, input.len) })
}
pub(crate) fn check_out<T>(out: *mut T) -> PortResult<()> {
    if out.is_null() || !out.is_aligned() {
        return Err(PortError::Invalid);
    }
    Ok(())
}
/// # Safety
/// A non-null aligned out argument must point to writable, exclusive storage.
pub(crate) unsafe fn write_out<T>(out: *mut T, value: T) -> PortResult<()> {
    check_out(out)?;
    unsafe {
        out.write(value);
    }
    Ok(())
}

fn viewport(v: DpViewport) -> Viewport {
    Viewport {
        width: v.width,
        height: v.height,
        scale: v.scale,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn dp_abi_version() -> u32 {
    DP_ABI_VERSION
}

/// # Safety
/// Pass writable DpHandle storage as specified by domport.h.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_create(id: u64, size: DpViewport, out: *mut DpHandle) -> DpStatus {
    guard(|| {
        check_out(out)?;
        let surface = Surface::new(id, viewport(size))?;
        let handle = NEXT
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
            .map_err(|_| PortError::Quota)?;
        LOCAL
            .try_with(|local| {
                let mut entries = local.try_borrow_mut().map_err(|_| PortError::Busy)?;
                entries.insert(handle, Entry { handle, surface });
                Ok(())
            })
            .map_err(|_| PortError::Closed)??;
        OWNERS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(handle, thread::current().id());
        unsafe { write_out(out, handle) }
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn dp_resize(handle: DpHandle, size: DpViewport) -> DpStatus {
    guard(|| with_surface(handle, |surface| surface.resize(viewport(size))))
}

/// # Safety
/// Both inputs must remain readable and immutable for this call. The output
/// must be writable, aligned and distinct from the inputs. See domport.h.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_load(
    handle: DpHandle,
    kind: u32,
    content: DpBytes,
    base: DpBytes,
    generation: *mut u64,
) -> DpStatus {
    guard(|| {
        check_out(generation)?;
        with_surface(handle, |surface| {
            let source = unsafe { bytes(content)? };
            let url =
                std::str::from_utf8(unsafe { bytes(base)? }).map_err(|_| PortError::Invalid)?;
            if url.contains('\0') {
                return Err(PortError::Invalid);
            }
            let id = match kind {
                DP_SCRIPT => surface.load_script(
                    std::str::from_utf8(source).map_err(|_| PortError::Invalid)?,
                    url,
                )?,
                DP_HTML => surface.load_html(source, url)?,
                _ => return Err(PortError::Invalid),
            };
            unsafe { write_out(generation, id) }
        })
    })
}

/// # Safety
/// Pass writable DpBuffer storage. Synchronize the last reader with the
/// releasing thread. Never read the data after dp_release_buffer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_flush(handle: DpHandle, out: *mut DpBuffer) -> DpStatus {
    unsafe { flush(handle, out, TextEncoding::Legacy) }
}

/// # Safety
/// Apply the same buffer ownership and thread rules as dp_flush. The caller
/// must understand the additional font bit and resolve faces before delivery.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_flush_with_fonts(handle: DpHandle, out: *mut DpBuffer) -> DpStatus {
    unsafe { flush(handle, out, TextEncoding::Fonts) }
}
const _: unsafe extern "C" fn(DpHandle, *mut DpBuffer) -> DpStatus =
    crate::abi::dp_flush_with_fonts;
/// # Safety
/// Apply the buffer ownership and thread rules of dp_flush_with_fonts. The
/// decoder must additionally understand negotiated DPM1 foreground colors.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_flush_with_text_styles(
    handle: DpHandle,
    out: *mut DpBuffer,
) -> DpStatus {
    unsafe { flush(handle, out, TextEncoding::Foreground) }
}
const _: unsafe extern "C" fn(DpHandle, *mut DpBuffer) -> DpStatus =
    crate::abi::dp_flush_with_text_styles;
/// # Safety
/// Use the same thread, buffer ownership and ACK rules as dp_flush. The
/// caller must understand DPM2 before requesting this encoding.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_flush_with_typography(
    handle: DpHandle,
    out: *mut DpBuffer,
) -> DpStatus {
    unsafe { flush(handle, out, TextEncoding::Typography) }
}
const _: unsafe extern "C" fn(DpHandle, *mut DpBuffer) -> DpStatus =
    crate::abi::dp_flush_with_typography;
/// # Safety
/// Same thread, ownership and ACK contract as dp_flush. Use only with a
/// DPM3 decoder, consistently from the first flush of the surface.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_flush_with_language(handle: DpHandle, out: *mut DpBuffer) -> DpStatus {
    unsafe { flush(handle, out, TextEncoding::Language) }
}
const _: unsafe extern "C" fn(DpHandle, *mut DpBuffer) -> DpStatus =
    crate::abi::dp_flush_with_language;

#[derive(Clone, Copy)]
enum TextEncoding {
    Legacy,
    Fonts,
    Foreground,
    Typography,
    Language,
}

unsafe fn flush(handle: DpHandle, out: *mut DpBuffer, encoding: TextEncoding) -> DpStatus {
    guarded_status(|| {
        check_out(out)?;
        with_surface(handle, |surface| {
            let pending = if matches!(encoding, TextEncoding::Typography | TextEncoding::Language) {
                surface.flush_with_typography()?
            } else {
                surface.flush()?
            };
            let Some(batch) = pending else {
                unsafe {
                    write_out(out, DpBuffer::default())?;
                }
                return Ok(DP_EMPTY as DpStatus);
            };
            let layout = surface.layout_enabled();
            let clipping = surface.clipping_enabled();
            let bytes = match encoding {
                TextEncoding::Legacy => batch.encode_with_clipping(layout, clipping),
                TextEncoding::Fonts => batch.encode_negotiated(layout, true, clipping),
                TextEncoding::Foreground => batch.encode_with_styles(layout, true, clipping, true),
                TextEncoding::Typography => batch.encode_with_typography(layout, clipping),
                TextEncoding::Language => batch.encode_with_language(layout, clipping),
            };
            let buffer = match bytes.and_then(buffers::retain) {
                Ok(buffer) => buffer,
                Err(error) => {
                    // No lease reached the adapter. Keep the changes eligible
                    // for the next diff instead of stranding a pending revision.
                    surface.ack(batch.generation, batch.base_revision, false)?;
                    return Err(error);
                }
            };
            unsafe {
                write_out(out, buffer)?;
            }
            Ok(DP_OK as DpStatus)
        })
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn dp_ack(
    handle: DpHandle,
    generation: u64,
    revision: u64,
    applied: u8,
) -> DpStatus {
    guard(|| {
        with_surface(handle, |surface| {
            if applied > 1 {
                return Err(PortError::Invalid);
            }
            surface.ack(generation, revision, applied == 1)
        })
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn dp_click(handle: DpHandle, event: DpClick) -> DpStatus {
    guard(|| {
        with_surface(handle, |surface| {
            surface.click(Tap {
                surface_id: event.surface_id,
                generation: event.generation,
                revision: event.revision,
                view_id: event.view_id,
                x: event.x,
                y: event.y,
                monotonic_ns: event.monotonic_ns,
            })?;
            Ok(())
        })
    })
}
/// # Safety
/// Pass aligned writable storage as described in domport.h.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_last_width_read(
    handle: DpHandle,
    generation: u64,
    out: *mut DpWidthRead,
) -> DpStatus {
    guarded_status(|| {
        check_out(out)?;
        with_surface(handle, |surface| {
            if surface.generation() != Some(generation) {
                return Err(PortError::Stale);
            }
            let Some(value) = surface.vm()?.last_width_read()? else {
                return Ok(DP_EMPTY as DpStatus);
            };
            unsafe {
                write_out(
                    out,
                    DpWidthRead {
                        node_id: value.node,
                        sequence: value.sequence,
                        width: value.width,
                    },
                )?;
            }
            Ok(DP_OK as DpStatus)
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn dp_release_buffer(token: u64) -> DpStatus {
    guard(|| buffers::release(token))
}
#[unsafe(no_mangle)]
pub extern "C" fn dp_close(handle: DpHandle) -> DpStatus {
    guard(|| {
        match check_owner(handle) {
            Err(PortError::Closed) if handle < NEXT.load(Ordering::Relaxed) => return Ok(()),
            other => other?,
        }
        let removed = LOCAL
            .try_with(|local| {
                let mut entries = local.try_borrow_mut().map_err(|_| PortError::Busy)?;
                entries.remove(&handle).ok_or(PortError::Closed)
            })
            .map_err(|_| PortError::Closed)??;
        crate::recovery::detach(handle);
        drop(removed);
        Ok(())
    })
}

// Generated C signatures must match argument order and struct passing mode.
macro_rules! check_abi {
    ($($name:ident ($($arg:ty),*) -> $ret:ty;)*) => {$(
        const _: unsafe extern "C" fn($($arg),*) -> $ret = crate::abi::$name;
        const _: unsafe extern "C" fn($($arg),*) -> $ret = $name;
    )*};
}
check_abi! {
    dp_abi_version() -> u32;
    dp_create(u64, DpViewport, *mut DpHandle) -> DpStatus;
    dp_resize(DpHandle, DpViewport) -> DpStatus;
    dp_load(DpHandle, u32, DpBytes, DpBytes, *mut u64) -> DpStatus;
    dp_flush(DpHandle, *mut DpBuffer) -> DpStatus;
    dp_ack(DpHandle, u64, u64, u8) -> DpStatus;
    dp_click(DpHandle, DpClick) -> DpStatus;
    dp_last_width_read(DpHandle, u64, *mut DpWidthRead) -> DpStatus;
    dp_release_buffer(u64) -> DpStatus;
    dp_close(DpHandle) -> DpStatus;
}

#[cfg(test)]
#[path = "../../tests/surface/mod.rs"]
mod tests;
