use super::*;
use crate::surface::{dp_close, dp_create, dp_load, with_surface};
use domport_core::contract::{Paragraph, PortResult};
use std::cell::Cell;

struct Context {
    calls: Cell<u32>,
    mode: Cell<u32>,
    handle: DpHandle,
}
fn input(bytes: &[u8]) -> DpBytes {
    DpBytes {
        data: bytes.as_ptr(),
        len: bytes.len(),
    }
}
unsafe extern "C" fn measure(
    context: *mut c_void,
    request: DpBytes,
    sink: *mut c_void,
    deliver: DpTextResult,
) -> DpStatus {
    let context = unsafe { &*context.cast::<Context>() };
    context.calls.set(context.calls.get() + 1);
    if dp_close(context.handle) != DP_BUSY {
        return DP_INVALID;
    }
    let Ok(request) = (unsafe { bytes(request) }) else {
        return DP_INVALID;
    };
    if context.mode.get() == 3 {
        if request.get(..4) != Some(b"DPT2") || request.get(24..27) != Some(&[0x8a, 2, 1]) {
            return DP_INVALID;
        }
    } else if request.get(..4) != Some(b"DPT1") {
        return DP_INVALID;
    }
    if context.mode.get() == 1 {
        return DP_OK as DpStatus;
    }
    let Some(result) = deliver else {
        return DP_INVALID;
    };
    let mut reply = b"DPL1".to_vec();
    reply.extend_from_slice(&request[4..12]);
    for n in [
        1,
        0,
        0,
        7f32.to_bits(),
        20f32.to_bits(),
        16f32.to_bits(),
        1,
        0,
        7f32.to_bits(),
        0,
        0,
        0,
    ] {
        reply.extend(n.to_le_bytes());
    }
    let status = unsafe { result(sink, input(&reply)) };
    if context.mode.get() == 2 {
        unsafe { result(sink, input(&reply)) };
    }
    // Release and overwrite immediately. Rust must already own its copy.
    reply.fill(0);
    status
}

#[test]
fn negotiation_is_independent_for_measurement_and_mount() {
    use crate::surface::{
        dp_ack, dp_flush, dp_flush_with_fonts, dp_flush_with_language, dp_flush_with_text_styles,
        dp_flush_with_typography, dp_release_buffer,
    };
    let ok = DP_OK as DpStatus;
    let mut legacy = None;
    let mut modern = None;
    let mut language = None;
    let mut colored = None;
    let html = input(b"<!doctype html><div id=p lang=ko-KR style='font-family:serif;font-weight:650;font-style:italic'>A</div><script>if(document.getElementById('p').offsetHeight!==20)throw Error('text')</script>");
    for mode in [0, 3] {
        for (version, flush) in [
            dp_flush,
            dp_flush_with_fonts,
            dp_flush_with_text_styles,
            dp_flush_with_typography,
            dp_flush_with_language,
        ]
        .into_iter()
        .enumerate()
        {
            let mut handle = 0;
            assert_eq!(
                unsafe {
                    dp_create(
                        922,
                        DpViewport {
                            width: 300.,
                            height: 500.,
                            scale: 2.,
                        },
                        &mut handle,
                    )
                },
                ok
            );
            let state = Context {
                calls: Cell::new(0),
                mode: Cell::new(mode),
                handle,
            };
            let backend = DpTextBackend {
                context: std::ptr::from_ref(&state).cast_mut().cast(),
                measure: Some(measure),
            };
            let register = if mode == 3 {
                dp_set_text_backend_v2
            } else {
                dp_set_text_backend
            };
            assert_eq!(unsafe { register(handle, backend) }, ok);
            let mut generation = 0;
            assert_eq!(
                unsafe { dp_load(handle, DP_HTML, html, input(b""), &mut generation) },
                ok
            );
            let mut out = DpBuffer::default();
            assert_eq!(unsafe { flush(handle, &mut out) }, ok);
            assert_eq!(state.calls.get(), 1);
            let packet = unsafe { std::slice::from_raw_parts(out.data, out.len) }.to_vec();
            assert_eq!(dp_release_buffer(out.token), ok);
            assert_eq!(dp_ack(handle, generation, 1, 1), ok);
            assert_eq!(unsafe { register(handle, DpTextBackend::default()) }, ok);
            assert_eq!(dp_close(handle), ok);
            let slot = match version {
                4 => {
                    assert_eq!(&packet[..4], b"DPM3");
                    assert!(
                        packet
                            .windows(14)
                            .any(|s| s == b"serif\x8a\x02\x01\x05ko-KR")
                    );
                    &mut language
                }
                3 => {
                    assert_eq!(&packet[..4], b"DPM2");
                    assert!(packet.windows(8).any(|s| s == b"serif\x8a\x02\x01"));
                    &mut modern
                }
                2 => {
                    assert_eq!(&packet[..4], b"DPM1");
                    assert!(!packet.windows(5).any(|s| s == b"serif"));
                    &mut colored
                }
                _ => {
                    assert_eq!(&packet[..4], b"DPM1");
                    &mut legacy
                }
            };
            assert_eq!(slot.get_or_insert_with(|| packet.clone()), &packet);
        }
    }
}

#[test]
fn registration_survives_navigation_and_rejects_wrong_thread_and_invalid_sinks() -> PortResult<()> {
    let mut handle = 0;
    let ok = DP_OK as DpStatus;
    assert_eq!(
        unsafe {
            dp_create(
                13,
                DpViewport {
                    width: 300.,
                    height: 500.,
                    scale: 2.,
                },
                &mut handle,
            )
        },
        ok
    );
    let state = Context {
        calls: Cell::new(0),
        mode: Cell::new(0),
        handle,
    };
    let backend = DpTextBackend {
        context: std::ptr::from_ref(&state).cast_mut().cast(),
        measure: Some(measure),
    };
    assert_eq!(unsafe { dp_set_text_backend(handle, backend) }, ok);
    assert_eq!(
        std::thread::spawn(move || unsafe {
            dp_set_text_backend(handle, DpTextBackend::default())
        })
        .join()
        .unwrap(),
        DP_WRONG_THREAD
    );
    assert_eq!(
        unsafe {
            dp_set_text_backend(
                handle,
                DpTextBackend {
                    measure: None,
                    ..backend
                },
            )
        },
        DP_INVALID
    );
    let mut generation = 0;
    let html=input(b"<!doctype html><p id=p>A</p><script>if(document.getElementById('p').offsetHeight!==20)throw Error('text')</script>");
    for _ in 0..2 {
        assert_eq!(
            unsafe { dp_load(handle, DP_HTML, html, input(b""), &mut generation) },
            ok
        );
        assert_eq!(
            unsafe {
                dp_load(
                    handle,
                    DP_SCRIPT,
                    input(b"throw Error()"),
                    input(b""),
                    &mut generation,
                )
            },
            DP_SCRIPT_ERROR
        );
    }
    assert_eq!(state.calls.get(), 2);
    let retained = with_surface(handle, |surface| surface.vm())?;
    let p = Paragraph {
        text: "A".into(),
        family: "serif".into(),
        size: 18.,
        width: 270.,
        locale: "en".into(),
        rtl: false,
        font_revision: 101,
    };
    for mode in [1, 2] {
        state.mode.set(mode);
        let status = with_surface(handle, |surface| {
            surface.vm()?.with_document(|doc| doc.measure_paragraph(&p))
        });
        assert_eq!(status, Err(PortError::Invalid));
    }
    state.mode.set(0);
    let layout = with_surface(handle, |surface| {
        surface.vm()?.with_document(|doc| doc.measure_paragraph(&p))
    })?;
    assert_eq!(layout.height(), 20.);
    assert_eq!(
        unsafe { dp_set_text_backend(handle, DpTextBackend::default()) },
        ok
    );
    assert_eq!(
        retained.with_document(|doc| doc.measure_paragraph(&p)),
        Err(PortError::Unsupported)
    );
    assert_eq!(dp_close(handle), ok);
    assert_eq!(
        retained.with_document(|doc| doc.measure_paragraph(&p)),
        Err(PortError::Closed)
    );
    assert_eq!(unsafe { dp_set_text_backend(handle, backend) }, DP_CLOSED);
    assert_eq!(state.calls.get(), 5);
    Ok(())
}
