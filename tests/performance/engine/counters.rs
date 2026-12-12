//! Compiled only in the instrumented test binary. Count on the document thread
//! and inside one operation. Background work and report generation are excluded.
use serde::Serialize;
use std::{
    alloc::{GlobalAlloc, Layout, System},
    cell::Cell,
};

#[derive(Clone, Copy, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Counters {
    pub allocations: u64,
    pub allocated_bytes: u64,
    pub reallocations: u64,
    pub node_copies: u64,
    pub binding_calls: u64,
    pub layout_visits: u64,
    pub flushes: u64,
    pub mounts: u64,
    pub acknowledgements: u64,
}

thread_local! {
    static ACTIVE: Cell<Option<Counters>> = const { Cell::new(None) };
}

#[inline]
pub fn record(operation: impl FnOnce(&mut Counters)) {
    // Allocation is possible during thread teardown. Never allocate or panic in
    // the accounting path, including before the first instrumented operation.
    let _ = ACTIVE.try_with(|slot| {
        if let Some(mut c) = slot.get() {
            operation(&mut c);
            slot.set(Some(c));
        }
    });
}

pub fn active() -> bool {
    ACTIVE.get().is_some()
}

pub fn collect<T>(operation: impl FnOnce() -> T) -> (T, Counters) {
    struct Restore;
    impl Drop for Restore {
        fn drop(&mut self) {
            ACTIVE.set(None);
        }
    }
    assert!(!active(), "overlapping document measurements");
    ACTIVE.set(Some(Counters::default()));
    let _guard = Restore;
    let value = operation();
    (value, ACTIVE.take().unwrap())
}

struct CountingSystem;

#[global_allocator]
static ALLOCATOR: CountingSystem = CountingSystem;

#[inline]
fn account(p: *mut u8, size: usize, realloc: bool) -> *mut u8 {
    if !p.is_null() {
        record(|c| {
            c.allocations = c.allocations.wrapping_add(1);
            c.allocated_bytes = c.allocated_bytes.wrapping_add(size as u64);
            c.reallocations = c.reallocations.wrapping_add(u64::from(realloc));
        });
    }
    p
}

// SAFETY: the same System allocator handles every call, preserving the caller's
// layout, pointer and alignment. No pointer or allocation is retained here.
unsafe impl GlobalAlloc for CountingSystem {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        account(unsafe { System.alloc(layout) }, layout.size(), false)
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        account(unsafe { System.alloc_zeroed(layout) }, layout.size(), false)
    }
    unsafe fn realloc(&self, p: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        account(unsafe { System.realloc(p, layout, size) }, size, true)
    }
    unsafe fn dealloc(&self, p: *mut u8, layout: Layout) {
        unsafe { System.dealloc(p, layout) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attribution_ends_at_scope_exit_and_excludes_other_threads() {
        let (_, c) = collect(|| {
            record(|c| c.mounts += 1);
            std::thread::spawn(|| {
                assert!(!active());
                record(|c| c.mounts += 50);
            })
            .join()
            .unwrap();
            std::hint::black_box(vec![1_u8; 8192]);
        });
        assert_eq!(c.mounts, 1);
        assert!(c.allocated_bytes >= 8192);
        assert!(!active());
        assert_eq!(collect(|| ()).1.allocations, 0);
        let _ = std::panic::catch_unwind(|| collect(|| panic!("abandoned sample")));
        assert!(!active());
    }
}
