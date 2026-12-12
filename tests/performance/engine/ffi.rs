use std::{
    ffi::{CStr, c_char},
    path::Path,
};

/// # Safety
/// The path must be a valid NUL-terminated UTF-8 string. The input must remain
/// readable for length bytes throughout this call. Neither pointer is retained.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_engine_probe(
    report_path: *const c_char,
    input: *const u8,
    length: usize,
) -> i32 {
    if report_path.is_null()
        || input.is_null()
        || !(1..=domport_runtime::engine::MAX_INPUT).contains(&length)
    {
        return -1;
    }
    std::panic::catch_unwind(|| {
        let Ok(name) = (unsafe { CStr::from_ptr(report_path) }).to_str() else {
            return -1;
        };
        let path = Path::new(name);
        if !path.is_absolute() || !path.ends_with("Documents/engine.json") {
            return -1;
        }
        let bytes = unsafe { std::slice::from_raw_parts(input, length) };
        match domport_runtime::engine::run(bytes, path) {
            Ok(()) => 0,
            Err(error) => {
                eprintln!("Engine probe failed: {error}");
                -2
            }
        }
    })
    .unwrap_or(-3)
}
