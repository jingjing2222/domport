use super::*;
use crate::surface::{dp_ack, dp_close, dp_create, dp_flush, dp_load, dp_release_buffer};

fn bytes(value: &[u8]) -> DpBytes {
    DpBytes {
        data: value.as_ptr(),
        len: value.len(),
    }
}

#[test]
fn only_current_leased_semantics_accept_actions() {
    let mut h = 0;
    let mut generation = 0;
    let mut output = DpBuffer::default();
    let ok = DP_OK as DpStatus;
    let source=b"const b=document.createElement('button'); b.style.height='48px'; b.setAttribute('aria-label','One'); document.body.append(b); b.onclick=()=>b.setAttribute('aria-label','Two')";
    unsafe {
        assert_eq!(
            dp_create(
                5,
                DpViewport {
                    width: 320.,
                    height: 640.,
                    scale: 2.
                },
                &mut h
            ),
            ok
        );
        assert_eq!(
            dp_load(
                h,
                DP_SCRIPT,
                bytes(source),
                bytes(b"accessible.js"),
                &mut generation
            ),
            ok
        );
        assert_eq!(dp_flush(h, &mut output), ok);
        assert_eq!(dp_release_buffer(output.token), ok);
        assert_eq!(
            dp_accessibility_plan(h, generation, &mut output),
            DP_EMPTY as DpStatus
        );
        assert_eq!(dp_ack(h, generation, 1, 1), ok);
        assert_eq!(
            dp_accessibility_plan(h, generation + 1, &mut output),
            DP_STALE
        );
        assert_eq!(dp_accessibility_plan(h, generation, &mut output), ok);
        let data = std::slice::from_raw_parts(output.data, output.len);
        assert_eq!(&data[..4], b"DPA1");
        assert!(data.ends_with(b"One"));
        assert_eq!(dp_release_buffer(output.token), ok);
        let request = DpAccessibilityAction {
            surface_id: 5,
            generation,
            revision: 1,
            sequence: 1,
            node_id: 2,
            monotonic_ns: 7,
            action: DP_AX_ACTIVATE,
        };
        assert_eq!(
            dp_accessibility_action(
                h,
                DpAccessibilityAction {
                    action: 0,
                    ..request
                }
            ),
            DP_INVALID
        );
        assert_eq!(
            dp_accessibility_action(
                h,
                DpAccessibilityAction {
                    node_id: 8,
                    ..request
                }
            ),
            DP_STALE
        );
        assert_eq!(
            dp_accessibility_action(
                h,
                DpAccessibilityAction {
                    action: DP_AX_INCREMENT,
                    ..request
                }
            ),
            DP_DENIED
        );
        // A mount revision is not an accessibility publication sequence.
        // Even the correct node and action need the exact issued sequence.
        assert_eq!(
            dp_accessibility_action(
                h,
                DpAccessibilityAction {
                    sequence: request.sequence + 1,
                    ..request
                }
            ),
            DP_STALE
        );
        assert_eq!(dp_accessibility_action(h, request), ok);
        assert_eq!(dp_accessibility_action(h, request), DP_STALE);
        assert_eq!(dp_accessibility_plan(h, generation, &mut output), ok);
        assert!(std::slice::from_raw_parts(output.data, output.len).ends_with(b"Two"));
        assert_eq!(dp_close(h), ok);
        assert_eq!(dp_release_buffer(output.token), ok);
        assert_ne!(dp_release_buffer(output.token), ok);
        assert_ne!(dp_accessibility_action(h, request), ok);
    }
}
