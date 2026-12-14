//! Isolated measurement builds only. Decode validated, size-limited scene
//! fonts with the actual runtime path. No file access or font registration.

/// Return the decoded byte length or zero on error. Pass (null, 0) to size.
///
/// # Safety
/// Input is readable for `length` bytes, output (if provided) is writable
/// for `capacity` bytes, both are live, disjoint and stable until return.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_scene_font(
    src: *const u8,
    length: usize,
    dest: *mut u8,
    capacity: usize,
) -> i32 {
    if src.is_null() || !(1..=8 << 20).contains(&length) {
        return 0;
    }
    std::panic::catch_unwind(|| {
        let input = unsafe { std::slice::from_raw_parts(src, length) };
        let Ok(bytes) = domport_runtime::lifecycle::decode_scene_font(input) else {
            return 0;
        };
        if dest.is_null() {
            if capacity != 0 {
                return 0;
            }
        } else {
            if capacity < bytes.len() {
                return 0;
            }
            unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), dest, bytes.len()) };
        }
        i32::try_from(bytes.len()).unwrap_or_default()
    })
    .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::dp_scene_font;
    use std::ptr::null_mut;

    #[test]
    fn bounded_scene_font_handles_ttf_and_both_woff_versions() {
        for input in [
            include_bytes!("../../lifecycle/fonts/square.ttf").as_slice(),
            include_bytes!("../../lifecycle/fonts/square.woff"),
            include_bytes!("../../lifecycle/fonts/square.woff2"),
        ] {
            let call = |dest, cap| unsafe { dp_scene_font(input.as_ptr(), input.len(), dest, cap) };
            let n = call(null_mut(), 0);
            assert!(n > 12);
            let mut out = vec![0xff; n as usize];
            assert_eq!(call(null_mut(), 1), 0);
            assert_eq!(call(out.as_mut_ptr(), out.len() - 1), 0);
            assert!(out.iter().all(|&v| v == 0xff));
            assert_eq!(call(out.as_mut_ptr(), out.len()), n);
            assert_eq!(&out[..4], &[0, 1, 0, 0]);
            assert_eq!(
                unsafe { dp_scene_font(input.as_ptr(), 8, null_mut(), 0) },
                0
            );
        }
    }
}
