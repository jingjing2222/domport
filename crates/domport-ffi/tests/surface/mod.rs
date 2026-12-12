use super::*;
use std::{cell::Cell, ptr, rc::Rc};

const OK: DpStatus = DP_OK as DpStatus;
const EMPTY: DpStatus = DP_EMPTY as DpStatus;
const SCRIPT: &[u8] = include_bytes!("../../../../contracts/fixtures/render.js");
const INITIAL: &[u8] = include_bytes!("../../../../contracts/fixtures/mount-1.bin");
const UPDATED: &[u8] = include_bytes!("../../../../contracts/fixtures/mount-2.bin");
const REMOVED: &[u8] = include_bytes!("../../../../contracts/fixtures/mount-3.bin");
const SIZE: DpViewport = DpViewport {
    width: 360.,
    height: 800.,
    scale: 2.625,
};
const TAP: DpClick = DpClick {
    surface_id: 7,
    generation: 1,
    revision: 1,
    view_id: 2,
    x: 25.,
    y: 24.,
    monotonic_ns: 120000000,
};

fn input(value: &[u8]) -> DpBytes {
    DpBytes {
        data: value.as_ptr(),
        len: value.len(),
    }
}
fn create() -> DpHandle {
    let mut h = 0;
    assert_eq!(unsafe { dp_create(7, SIZE, &mut h) }, OK);
    assert_ne!(h, 0);
    h
}
fn load(h: DpHandle, script: &[u8]) -> u64 {
    let mut g = 0;
    assert_eq!(
        unsafe { dp_load(h, DP_SCRIPT, input(script), DpBytes::default(), &mut g) },
        OK
    );
    g
}
fn flush(h: DpHandle) -> DpBuffer {
    let mut out = DpBuffer::default();
    assert_eq!(unsafe { dp_flush(h, &mut out) }, OK);
    assert_ne!(out.token, 0);
    assert!(!out.data.is_null());
    out
}
fn contents(buf: &DpBuffer) -> &[u8] {
    // All reads finish before release, including releases on another thread.
    unsafe { std::slice::from_raw_parts(buf.data, buf.len) }
}
fn empty(h: DpHandle) {
    let mut out = DpBuffer {
        token: 42,
        ..Default::default()
    };
    assert_eq!(unsafe { dp_flush(h, &mut out) }, EMPTY);
    assert_eq!(out.token, 0);
    assert!(out.data.is_null());
}

#[test]
fn real_realm_to_all_three_independent_binary_fixtures() -> PortResult<()> {
    let h = create();
    empty(h);
    assert_eq!(load(h, SCRIPT), 1);
    assert_eq!(unsafe { dp_flush(h, ptr::null_mut()) }, DP_INVALID);
    let first = flush(h);
    assert_eq!(contents(&first), INITIAL);
    empty(h);
    assert_eq!(dp_click(h, TAP), DP_STALE);
    assert_eq!(dp_ack(h, 1, 1, 2), DP_INVALID);
    assert_eq!(dp_ack(h, 1, 1, 1), OK);
    assert_eq!(dp_ack(h, 1, 1, 1), DP_STALE);
    empty(h);
    assert_eq!(dp_click(h, TAP), OK);
    let patch = flush(h);
    assert_eq!(contents(&patch), UPDATED);
    assert_eq!(dp_release_buffer(patch.token), OK);
    assert_eq!(dp_release_buffer(patch.token), DP_STALE);
    with_surface(h, |s| {
        s.vm()?
            .execute("document.body.removeChild(document.body.firstChild)")
    })?;
    empty(h);
    assert_eq!(dp_ack(h, 1, 2, 1), OK);
    let remove = flush(h);
    assert_eq!(contents(&remove), REMOVED);
    assert_eq!(dp_ack(h, 1, 3, 1), OK);
    assert_eq!(dp_release_buffer(remove.token), OK);
    empty(h);
    assert_eq!(dp_close(h), OK);
    assert_eq!(dp_close(h), OK);
    assert_eq!(dp_click(h, TAP), DP_CLOSED);
    assert_eq!(contents(&first), INITIAL);
    let token = first.token;
    assert_eq!(
        thread::spawn(move || dp_release_buffer(token))
            .join()
            .unwrap(),
        OK
    );
    assert_eq!(dp_release_buffer(token), DP_STALE);
    Ok(())
}

#[test]
fn failed_navigation_is_atomic_and_old_realms_lose_even_non_dom_callbacks() -> PortResult<()> {
    let h = create();
    let g = load(h, SCRIPT);
    let first = flush(h);
    let disposed = Rc::new(Cell::new(0));
    let count = disposed.clone();
    let previous = with_surface(h, |s| {
        s.on_dispose(move || count.set(count.get() + 1))?;
        s.vm()
    })?;
    let mut output = 991;
    assert_eq!(
        unsafe {
            dp_load(
                h,
                DP_SCRIPT,
                input(b"throw new Error('bad page')"),
                DpBytes::default(),
                &mut output,
            )
        },
        DP_SCRIPT_ERROR
    );
    assert_eq!(output, 991);
    assert_eq!(disposed.get(), 0);
    assert_eq!(dp_ack(h, g, 1, 1), OK);
    assert_eq!(dp_click(h, TAP), OK);
    let pending = flush(h);
    let next = load(h, SCRIPT);
    assert!(next > g);
    assert_eq!(disposed.get(), 1);
    assert_eq!(
        previous.execute("globalThis.leak = 1"),
        Err(PortError::Closed)
    );
    assert_eq!(previous.collect_garbage(), Err(PortError::Closed));
    assert_eq!(
        previous.with_document(|doc| doc.body()),
        Err(PortError::Closed)
    );
    let replacement = flush(h);
    assert_eq!(dp_ack(h, g, 2, 1), DP_STALE);
    assert_eq!(dp_click(h, TAP), DP_STALE);
    assert_eq!(dp_ack(h, next, 1, 1), OK);
    assert_eq!(dp_click(h, TAP), DP_STALE);
    empty(h);
    assert_eq!(
        dp_click(
            h,
            DpClick {
                generation: next,
                ..TAP
            }
        ),
        OK
    );
    let updated = flush(h);
    assert_eq!(&contents(&updated)[40..], &UPDATED[40..]);
    assert_eq!(dp_close(h), OK);
    assert_eq!(disposed.get(), 1);
    for buffer in [first, pending, replacement, updated] {
        assert_eq!(dp_release_buffer(buffer.token), OK);
    }
    Ok(())
}

#[test]
fn discarded_frame_uses_latest_promised_changes_and_new_revision() -> PortResult<()> {
    let h = create();
    load(h, SCRIPT);
    let lost = flush(h);
    with_surface(h, |s| {
        s.vm()?.execute(
        "Promise.resolve().then(()=>{let s=document.body.firstChild.style; s.width='179px'; s.backgroundColor='red'})"
    )
    })?;
    empty(h);
    assert_eq!(dp_ack(h, 1, 99, 0), DP_STALE);
    assert_eq!(dp_ack(h, 1, 0, 0), OK);
    let retry = flush(h);
    assert_ne!(lost.token, retry.token);
    assert_eq!(contents(&lost), INITIAL);
    let mut expected = INITIAL.to_vec();
    expected[32..40].copy_from_slice(&2u64.to_le_bytes());
    expected[59..63].copy_from_slice(&179f32.to_le_bytes());
    expected[67..71].copy_from_slice(&0xff0000ffu32.to_le_bytes());
    assert_eq!(contents(&retry), expected);
    assert_eq!(dp_ack(h, 1, 1, 1), DP_STALE);
    assert_eq!(dp_ack(h, 1, 2, 1), OK);
    assert_eq!(dp_release_buffer(lost.token), OK);
    assert_eq!(dp_release_buffer(retry.token), OK);
    assert_eq!(dp_close(h), OK);
    Ok(())
}

#[test]
fn local_html_uses_parser_and_same_mount_path_with_synchronous_geometry() {
    let h = create();
    let mut generation = 0;
    let html = br#"<body><div id="box" style="width:137px;height:20px"></div><script>
    const b=document.getElementById('box');
    if (b.offsetWidth !== 137 || document.URL!=='https://example.test/local/') throw Error('load');
    b.addEventListener('click',()=>b.style.width='111px')</script>"#;
    assert_eq!(
        unsafe {
            dp_load(
                h,
                DP_HTML,
                input(html),
                input(b"https://example.test/local/"),
                &mut generation,
            )
        },
        OK
    );
    let initial = flush(h);
    let data = contents(&initial);
    assert_eq!(generation, 1);
    assert_eq!(&data[59..63], &137f32.to_le_bytes());
    let view_id = u64::from_le_bytes(data[41..49].try_into().unwrap());
    assert_eq!(dp_ack(h, generation, 1, 1), OK);
    assert_eq!(
        dp_click(
            h,
            DpClick {
                view_id,
                y: 8.,
                ..TAP
            }
        ),
        OK
    );
    let next = flush(h);
    assert_eq!(&contents(&next)[58..62], &111f32.to_le_bytes());
    assert_eq!(dp_release_buffer(initial.token), OK);
    assert_eq!(dp_release_buffer(next.token), OK);
    assert_eq!(dp_close(h), OK);
}

#[test]
fn malformed_calls_do_not_consume_a_handle_or_document() {
    let mut h = 0;
    let mut generation = 0;
    assert_eq!(unsafe { dp_create(0, SIZE, &mut h) }, DP_INVALID);
    assert_eq!(
        unsafe {
            dp_create(
                7,
                DpViewport {
                    scale: f32::NAN,
                    ..SIZE
                },
                &mut h,
            )
        },
        DP_INVALID
    );
    assert_eq!(unsafe { dp_create(7, SIZE, ptr::null_mut()) }, DP_INVALID);
    assert_eq!(dp_close(0), DP_INVALID);
    assert_eq!(dp_release_buffer(0), DP_INVALID);
    let h = create();
    assert_eq!(dp_resize(h, DpViewport { width: -1., ..SIZE }), DP_INVALID);
    assert_eq!(
        unsafe { dp_load(h, DP_SCRIPT, input(SCRIPT), input(b""), ptr::null_mut()) },
        DP_INVALID
    );
    for value in [
        input(b"\xff"),
        DpBytes {
            data: ptr::null(),
            len: 1,
        },
        DpBytes {
            data: SCRIPT.as_ptr(),
            len: usize::MAX,
        },
    ] {
        assert_eq!(
            unsafe { dp_load(h, DP_SCRIPT, value, input(b""), &mut generation) },
            DP_INVALID
        );
    }
    assert_eq!(
        unsafe { dp_load(h, 7, input(b""), input(b""), &mut generation) },
        DP_INVALID
    );
    assert_eq!(
        unsafe { dp_load(h, DP_SCRIPT, input(SCRIPT), input(b"a\0b"), &mut generation) },
        DP_INVALID
    );
    assert_eq!(load(h, SCRIPT), 1);
    assert_eq!(
        dp_click(
            h,
            DpClick {
                x: f32::INFINITY,
                ..TAP
            }
        ),
        DP_INVALID
    );
    assert_eq!(dp_close(h), OK);
}

#[test]
fn owners_are_confined_and_abandoned_handles_cannot_be_recycled() {
    let h = create();
    let other = thread::spawn(move || {
        assert_eq!(dp_close(h), DP_WRONG_THREAD);
        assert_eq!(dp_resize(h, SIZE), DP_WRONG_THREAD);
        let other = create();
        load(other, SCRIPT);
        other
    })
    .join()
    .unwrap();
    assert_ne!(h, other);
    assert_eq!(dp_resize(other, SIZE), DP_CLOSED);
    assert_eq!(dp_resize(h, SIZE), OK);
    with_surface(h, |_| {
        assert_eq!(dp_close(h), DP_BUSY);
        assert_eq!(dp_resize(h, SIZE), DP_BUSY);
        Ok(())
    })
    .unwrap();
    assert_eq!(dp_close(h), OK);
}

#[test]
fn replacement_during_an_engine_borrow_revokes_retained_vm() -> PortResult<()> {
    let h = create();
    load(h, SCRIPT);
    let old = with_surface(h, |s| s.vm())?;
    let result = old.with_document(|doc| {
        assert_eq!(doc.body()?, 1);
        load(h, SCRIPT);
        assert_eq!(old.execute("1"), Err(PortError::Closed));
        Ok(())
    });
    assert_eq!(result, Err(PortError::Closed));
    assert_eq!(old.execute("1"), Err(PortError::Closed));
    assert_eq!(dp_close(h), OK);
    Ok(())
}

#[test]
fn disposal_marks_realm_closed_before_every_callback_even_if_another_panics() -> PortResult<()> {
    let h = create();
    load(h, SCRIPT);
    let seen = Rc::new(Cell::new(false));
    let old = with_surface(h, |surface| {
        let old = surface.vm()?;
        let report = seen.clone();
        let observing = old.clone();
        surface.on_dispose(move || {
            report.set(matches!(
                observing.execute("globalThis.late=true"),
                Err(PortError::Closed)
            ));
        })?;
        surface.on_dispose(|| panic!("isolated failed cleanup"))?;
        Ok(old)
    })?;
    let next = load(h, SCRIPT);
    assert!(seen.get());
    assert_eq!(old.eval::<i32>("1"), Err(PortError::Closed));
    let batch = flush(h);
    assert_eq!(dp_ack(h, next, 1, 1), OK);
    assert_eq!(dp_release_buffer(batch.token), OK);
    assert_eq!(dp_close(h), OK);
    Ok(())
}

#[test]
fn width_observation_is_the_js_read_even_when_the_frame_already_changed() -> PortResult<()> {
    let h = create();
    let mut out = DpWidthRead::default();
    let g=load(h, b"const b=document.createElement('div');document.body.appendChild(b); b.style.width='137px'");
    assert_eq!(unsafe { dp_last_width_read(h, g, &mut out) }, EMPTY);
    with_surface(h, |s| {
        s.vm()?.execute("void b.offsetWidth; b.style.width='243px'")
    })?;
    let batch = flush(h);
    assert_eq!(&contents(&batch)[59..63], &243f32.to_le_bytes());
    assert_eq!(unsafe { dp_last_width_read(h, g, &mut out) }, OK);
    assert_eq!((out.node_id, out.sequence, out.width), (2, 1, 137));
    assert_eq!(dp_release_buffer(batch.token), OK);
    let next = load(h, SCRIPT);
    assert_eq!(unsafe { dp_last_width_read(h, g, &mut out) }, DP_STALE);
    assert_eq!(unsafe { dp_last_width_read(h, next, &mut out) }, OK);
    assert_eq!((out.sequence, out.width), (1, 300));
    assert_eq!(dp_close(h), OK);
    Ok(())
}
