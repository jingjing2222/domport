use super::*;
use crate::surface::{dp_ack, dp_close, dp_create, dp_flush, dp_load, dp_release_buffer};

fn value(bytes: &[u8]) -> DpBytes {
    DpBytes {
        data: bytes.as_ptr(),
        len: bytes.len(),
    }
}

#[test]
fn editor_input_rejects_unacknowledged_wrong_generation_and_duplicate_packets() {
    let mut handle = 0;
    let mut generation = 0;
    let mut buffer = DpBuffer::default();
    let script=b"const field=document.createElement('input'); field.style.height='40px'; document.body.append(field)";
    let ok = DP_OK as DpStatus;
    unsafe {
        assert_eq!(
            dp_create(
                11,
                DpViewport {
                    width: 300.,
                    height: 460.,
                    scale: 2.
                },
                &mut handle
            ),
            ok
        );
        assert_eq!(
            dp_load(
                handle,
                DP_SCRIPT,
                value(script),
                value(b"edit.js"),
                &mut generation
            ),
            ok
        );
        assert_eq!(dp_flush(handle, &mut buffer), ok);
        assert_eq!(dp_release_buffer(buffer.token), ok);
        let mut edit = DpEdit {
            source: DpClick {
                surface_id: 11,
                generation,
                revision: 1,
                view_id: 2,
                x: 0.,
                y: 0.,
                monotonic_ns: 1,
            },
            sequence: 1,
            based_on: 1,
            intent: DP_EDIT_COMPOSITION,
            selection_start: 1,
            selection_end: 1,
            backward: 0,
            marked_start: 0,
            marked_end: 1,
            value: value("각".as_bytes()),
        };
        assert_eq!(dp_edit(handle, edit), DP_STALE);
        assert_eq!(dp_ack(handle, generation, 1, 1), ok);
        assert_eq!(dp_editor_plan(handle, generation, &mut buffer), ok);
        assert_eq!(dp_release_buffer(buffer.token), ok);
        assert_eq!(dp_edit(handle, edit), ok);
        assert_eq!(dp_edit(handle, edit), DP_STALE);
        edit.sequence += 1;
        edit.marked_end = u32::MAX;
        assert_eq!(dp_edit(handle, edit), DP_INVALID);
        edit.marked_start = u32::MAX;
        edit.value = value(&[0xff]);
        assert_eq!(dp_edit(handle, edit), DP_INVALID);
        edit.value = value("가가".as_bytes());
        edit.selection_start = 1;
        edit.selection_end = 2;
        edit.backward = 1;
        assert_eq!(dp_edit(handle, edit), ok);
        assert_eq!(dp_editor_plan(handle, generation, &mut buffer), ok);
        let wire = std::slice::from_raw_parts(buffer.data, buffer.len);
        assert_eq!(&wire[..4], b"DPE1");
        let word = |offset: usize| u32::from_le_bytes(wire[offset..offset + 4].try_into().unwrap());
        assert_eq!(word(4), 2);
        // DPE1 has a 32-byte header and 48 fixed bytes per record. The
        // second edit selects the last syllable backwards in UTF-16 units.
        let second = 32 + 48 + word(32 + 44) as usize;
        assert_eq!((word(second + 28), word(second + 32)), (1, 2));
        assert_ne!(word(second + 24) & (1 << 5), 0);
        assert_eq!(&wire[second + 48..], "가가".as_bytes());
        assert_eq!(
            dp_load(
                handle,
                DP_SCRIPT,
                value(script),
                value(b"edit.js"),
                &mut generation
            ),
            ok
        );
        assert_eq!(dp_edit(handle, edit), DP_STALE);
        assert_eq!(dp_close(handle), ok);
        assert_eq!(dp_release_buffer(buffer.token), ok);
        assert_ne!(dp_release_buffer(buffer.token), ok);
    }
}
