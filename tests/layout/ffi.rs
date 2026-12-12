use super::*;
use crate::surface::{dp_ack, dp_close, dp_create, dp_flush, dp_load, dp_release_buffer};
use std::ffi::c_void;

fn content(data: &[u8]) -> DpBytes {
    DpBytes {
        data: data.as_ptr(),
        len: data.len(),
    }
}
unsafe extern "C" fn inspect(_: *mut c_void, input: DpBytes, out: *mut DpImageSize) -> DpStatus {
    if input.len != 3 {
        return DP_INVALID;
    }
    unsafe {
        out.write(DpImageSize {
            width: 30,
            height: 20,
        })
    }
    DP_OK as DpStatus
}
fn open() -> DpHandle {
    let mut handle = 0;
    assert_eq!(
        unsafe {
            dp_create(
                11,
                DpViewport {
                    width: 300.,
                    height: 600.,
                    scale: 2.,
                },
                &mut handle,
            )
        },
        DP_OK as DpStatus
    );
    handle
}
fn load(handle: DpHandle) -> u64 {
    let html=b"<!doctype html><img style='transform:translate(3px,4px)' src='data:image/png;base64,AQID'>";
    let mut generation = 0;
    assert_eq!(
        unsafe {
            dp_load(
                handle,
                DP_HTML,
                content(html),
                content(b""),
                &mut generation,
            )
        },
        DP_OK as DpStatus
    );
    generation
}
fn batch(handle: DpHandle) -> Vec<u8> {
    let mut out = DpBuffer::default();
    assert_eq!(unsafe { dp_flush(handle, &mut out) }, DP_OK as DpStatus);
    let payload = unsafe { std::slice::from_raw_parts(out.data, out.len) }.to_vec();
    assert_eq!(dp_release_buffer(out.token), DP_OK as DpStatus);
    payload
}
#[test]
fn independent_clip_negotiation_preserves_layout_only_and_old_hosts() {
    let backend = DpImageBackend {
        context: std::ptr::null_mut(),
        inspect: Some(inspect),
    };
    let ok = DP_OK as DpStatus;
    let mut packets = Vec::new();
    for mode in 0..3 {
        let handle = open();
        assert_eq!(dp_enable_clipping(handle), DP_INVALID);
        if mode != 0 {
            assert_eq!(unsafe { dp_enable_layout(handle, backend) }, ok)
        }
        if mode == 2 {
            assert_eq!(dp_enable_clipping(handle), ok);
            assert_eq!(dp_enable_clipping(handle), DP_BUSY);
        }
        let mut generation = 0;
        let html = b"<!doctype html><div style='overflow-x:clip;width:32px;height:24px'></div>";
        assert_eq!(
            unsafe {
                dp_load(
                    handle,
                    DP_HTML,
                    content(html),
                    content(b""),
                    &mut generation,
                )
            },
            ok
        );
        if mode != 0 {
            assert_eq!(dp_enable_clipping(handle), DP_BUSY)
        }
        packets.push(batch(handle));
        assert_eq!(dp_close(handle), ok);
        assert_eq!(dp_enable_clipping(handle), DP_CLOSED);
    }
    assert_eq!(packets[0], packets[1]);
    let mut negotiated = packets.pop().unwrap();
    assert_eq!(negotiated[50], 65);
    assert_eq!(negotiated.remove(67), 1);
    negotiated[50] = 1;
    assert_eq!(packets[0], negotiated);
}

#[test]
fn native_layout_is_explicit_and_leases_are_owned_across_replacements() {
    let ok = DP_OK as DpStatus;
    let backend = DpImageBackend {
        context: std::ptr::null_mut(),
        inspect: Some(inspect),
    };
    let legacy = open();
    let first = load(legacy);
    let packet = batch(legacy);
    assert_eq!(&packet[..4], b"DPM1");
    assert_eq!(packet[49], 3);
    assert_eq!(packet[50], 1);
    let mut image = DpBuffer::default();
    assert_eq!(
        unsafe { dp_image_bytes(legacy, first, 1, &mut image) },
        DP_UNSUPPORTED
    );
    assert_eq!(unsafe { dp_enable_layout(legacy, backend) }, DP_BUSY);
    assert_eq!(dp_close(legacy), ok);

    let handle = open();
    assert_eq!(
        unsafe { dp_enable_layout(handle, DpImageBackend::default()) },
        DP_INVALID
    );
    assert_eq!(unsafe { dp_enable_layout(handle, backend) }, ok);
    assert_eq!(unsafe { dp_enable_layout(handle, backend) }, DP_BUSY);
    let first = load(handle);
    let packet = batch(handle);
    assert_eq!(packet[50], 1 | 8 | 16);
    let key = u64::from_le_bytes(packet[67..75].try_into().unwrap());
    assert_ne!(key, 0);
    assert_eq!(
        unsafe { dp_image_bytes(handle, first, 0, &mut image) },
        DP_INVALID
    );
    assert_eq!(
        unsafe { dp_image_bytes(handle, first, key + 1, &mut image) },
        DP_STALE
    );
    assert_eq!(
        unsafe { dp_image_bytes(handle, first, key, std::ptr::null_mut()) },
        DP_INVALID
    );
    assert_eq!(
        std::thread::spawn(move || unsafe {
            dp_image_bytes(handle, first, key, &mut DpBuffer::default())
        })
        .join()
        .unwrap(),
        DP_WRONG_THREAD
    );
    assert_eq!(
        unsafe { dp_image_bytes(handle, first, key, &mut image) },
        ok
    );
    assert_eq!(dp_ack(handle, first, 1, 1), ok);
    let second = load(handle);
    assert_ne!(second, first);
    let mut other = DpBuffer::default();
    assert_eq!(
        unsafe { dp_image_bytes(handle, first, key, &mut other) },
        DP_STALE
    );
    assert!(other.data.is_null() && other.token == 0 && other.len == 0);
    assert_eq!(dp_close(handle), ok);
    assert_eq!(
        unsafe { std::slice::from_raw_parts(image.data, image.len) },
        &[1, 2, 3]
    );
    let token = image.token;
    assert_eq!(
        std::thread::spawn(move || dp_release_buffer(token))
            .join()
            .unwrap(),
        ok
    );
    assert_eq!(dp_release_buffer(token), DP_STALE);
    assert_eq!(
        unsafe { dp_image_bytes(handle, second, key, &mut other) },
        DP_CLOSED
    );
}
