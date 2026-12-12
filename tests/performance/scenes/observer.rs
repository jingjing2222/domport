//! Surface-bound, read-only observation in the private comparative host.
//! No callback to author code, network, storage, or extension facilities.
use crate::{
    abi::*,
    buffers,
    surface::{bytes, check_out, guard, with_surface, write_out},
};
use domport_runtime::contract::PortError;

/// # Safety
/// The selector is borrowed and readable for the duration of the call.
/// The separate output points to writable aligned storage. The caller must
/// release the returned buffer exactly once, even for a stale UI reply.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_scene_observe(
    handle: DpHandle,
    generation: u64,
    revision: u64,
    selector: DpBytes,
    out: *mut DpBuffer,
) -> DpStatus {
    guard(|| {
        check_out(out)?;
        if !(1..=512).contains(&selector.len) {
            return Err(PortError::Invalid);
        }
        let selector =
            std::str::from_utf8(unsafe { bytes(selector)? }).map_err(|_| PortError::Invalid)?;
        let snapshot = with_surface(handle, |s| {
            if s.generation() != Some(generation) {
                return Err(PortError::Stale);
            }
            s.policy()?.require_live()?;
            s.vm()?
                .with_document(|doc| doc.observe_scene(generation, revision, selector))
        })?;
        unsafe { write_out(out, buffers::retain(snapshot)?) }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::surface::{dp_ack, dp_close, dp_create, dp_flush, dp_load, dp_release_buffer};
    fn input(s: &str) -> DpBytes {
        DpBytes {
            data: s.as_ptr(),
            len: s.len(),
        }
    }
    #[test]
    fn scene_receipt_obeys_surface_thread_generation_and_buffer_leases() {
        let mut handle = 0;
        let mut generation = 0;
        let mut out = DpBuffer {
            data: std::ptr::null(),
            len: 0,
            token: 0,
        };
        unsafe {
            assert_eq!(
                dp_create(
                    609,
                    DpViewport {
                        width: 360.,
                        height: 740.,
                        scale: 2.
                    },
                    &mut handle
                ),
                0
            );
            assert_eq!(
                dp_load(
                    handle,
                    DP_HTML,
                    input("<main id=x>one</main>"),
                    input("https://sample.test/"),
                    &mut generation
                ),
                0
            );
            assert_eq!(dp_flush(handle, &mut out), 0);
            assert_eq!(dp_release_buffer(out.token), 0);
            let observe =
                move |out: &mut DpBuffer| dp_scene_observe(handle, generation, 1, input("#x"), out);
            assert_eq!(observe(&mut out), DP_STALE);
            assert_eq!(dp_ack(handle, generation, 1, 1), 0);
            assert_eq!(
                std::thread::spawn(move || observe(&mut DpBuffer {
                    data: std::ptr::null(),
                    len: 0,
                    token: 0
                }))
                .join()
                .unwrap(),
                DP_WRONG_THREAD
            );
            assert_eq!(observe(&mut out), 0);
            let value: serde_json::Value =
                serde_json::from_slice(std::slice::from_raw_parts(out.data, out.len)).unwrap();
            assert_eq!(value["content"][0]["text"], "one");
            assert_eq!(dp_close(handle), 0);
            assert_eq!(dp_release_buffer(out.token), 0);
            assert_ne!(dp_release_buffer(out.token), 0);
            assert_eq!(observe(&mut out), DP_CLOSED);
        }
    }
}
