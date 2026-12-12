//! Only built in fixture binaries. Measure the actual OS allocation on the
//! thread running JS, including dedicated workers. No access from a page.
#[cfg(target_os = "ios")]
fn bytes() -> Option<usize> {
    // SAFETY: the current pthread remains alive throughout this call.
    Some(unsafe { libc::pthread_get_stacksize_np(libc::pthread_self()) })
}

#[cfg(target_os = "android")]
fn bytes() -> Option<usize> {
    let mut attr = std::mem::MaybeUninit::uninit();
    let mut size = 0;
    // SAFETY: libc initializes the attribute for the current thread on
    // success. We read it only after success and destroy it exactly once.
    unsafe {
        if libc::pthread_getattr_np(libc::pthread_self(), attr.as_mut_ptr()) != 0 {
            return None;
        }
        let mut attr = attr.assume_init();
        let result = libc::pthread_attr_getstacksize(&attr, &mut size);
        libc::pthread_attr_destroy(&mut attr);
        (result == 0).then_some(size)
    }
}

pub fn verify(label: &str, minimum: usize) -> Result<(), String> {
    let actual = bytes().ok_or_else(|| format!("Cannot measure {label} thread stack"))?;
    eprintln!("native stack {label} {actual}");
    if actual < minimum {
        Err(format!("{label} stack {actual} below {minimum}"))
    } else {
        Ok(())
    }
}
