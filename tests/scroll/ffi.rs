use super::*;
use crate::surface::{dp_ack, dp_close, dp_create, dp_flush, dp_load, dp_release_buffer};

fn bytes(data: &[u8]) -> DpBytes {
    DpBytes {
        data: data.as_ptr(),
        len: data.len(),
    }
}

#[test]
fn scroll_lease_replay_and_programmatic_reply_are_guarded_by_revision() {
    let mut handle = 0;
    let mut generation = 0;
    let mut out = DpBuffer::default();
    let script = br#"
        const box = document.createElement("div")
        box.style.cssText = "height:120px;width:260px;overflow:auto;touch-action:pan-y"
        const child = document.createElement("div")
        child.style.cssText = "height:500px;width:180px;background:blue"
        box.append(child)
        document.body.append(box)
        box.addEventListener('scroll', () => { if (box.scrollTop === 42) box.scrollTop = 67 })
    "#;
    unsafe {
        assert_eq!(
            dp_create(
                90,
                DpViewport {
                    width: 320.,
                    height: 480.,
                    scale: 2.
                },
                &mut handle
            ),
            DP_OK as DpStatus
        );
        assert_eq!(
            dp_load(
                handle,
                DP_SCRIPT,
                bytes(script),
                bytes(b"test.js"),
                &mut generation
            ),
            DP_OK as DpStatus
        );
        assert_eq!(dp_enable_native_scroll(handle, generation + 1), DP_STALE);
        assert_eq!(
            dp_enable_native_scroll(handle, generation),
            DP_OK as DpStatus
        );
        assert_eq!(
            dp_input_plan(handle, generation, &mut out),
            DP_EMPTY as DpStatus
        );
        assert_eq!(dp_flush(handle, &mut out), DP_OK as DpStatus);
        assert_eq!(dp_release_buffer(out.token), DP_OK as DpStatus);
        assert_eq!(dp_ack(handle, generation, 1, 1), DP_OK as DpStatus);
        assert_eq!(
            dp_input_plan(handle, generation, &mut out),
            DP_OK as DpStatus
        );
        let data = std::slice::from_raw_parts(out.data, out.len);
        assert_eq!(&data[0..4], b"DPS2");
        assert_eq!(data.len(), 40 + 2 * 88);
        assert_eq!(u32::from_le_bytes(data[148..152].try_into().unwrap()), 12);
        assert_eq!(dp_release_buffer(out.token), DP_OK as DpStatus);
        assert_ne!(dp_release_buffer(out.token), DP_OK as DpStatus);
        let mut sample = DpScrollSample {
            position: DpClick {
                surface_id: 90,
                generation,
                revision: 1,
                view_id: 2,
                x: 0.,
                y: 42.,
                monotonic_ns: 2000,
            },
            sequence: 1,
            finished: 0,
        };
        // A malformed flag must not consume the sequence of the next sample.
        assert_eq!(
            dp_scroll(
                handle,
                DpScrollSample {
                    finished: 2,
                    ..sample
                }
            ),
            DP_INVALID
        );
        assert_eq!(dp_scroll(handle, sample), DP_OK as DpStatus);
        assert_eq!(dp_scroll(handle, sample), DP_STALE);
        assert_eq!(
            dp_input_plan(handle, generation, &mut out),
            DP_OK as DpStatus
        );
        let data = std::slice::from_raw_parts(out.data, out.len);
        assert_eq!(u64::from_le_bytes(data[32..40].try_into().unwrap()), 1);
        assert_eq!(f32::from_le_bytes(data[156..160].try_into().unwrap()), 67.);
        assert_eq!(dp_release_buffer(out.token), DP_OK as DpStatus);
        sample.sequence += 1;
        sample.position.y = 68.;
        assert_eq!(dp_scroll(handle, sample), DP_OK as DpStatus);
        assert_eq!(dp_flush(handle, &mut out), DP_EMPTY as DpStatus);
        assert_eq!(
            dp_input_plan(handle, generation, &mut out),
            DP_EMPTY as DpStatus
        );
        sample.sequence += 1;
        sample.position.revision += 1;
        assert_eq!(dp_scroll(handle, sample), DP_STALE);
        sample.position.revision = 1;
        sample.position.view_id = 3;
        assert_eq!(dp_scroll(handle, sample), DP_STALE);
        assert_eq!(dp_close(handle), DP_OK as DpStatus);
        assert_eq!(dp_scroll(handle, sample), DP_CLOSED);
    }
}
