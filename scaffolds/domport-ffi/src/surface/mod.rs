//! Unlinked entry points. No fake successful loads, handles, or frames.
use crate::abi::*;
#[unsafe(no_mangle)]
pub extern "C" fn dp_abi_version() -> u32 {
    DP_ABI_VERSION
}
macro_rules! unavailable {
    ($($f:ident($($arg:ident: $ty:ty),*));* $(;)?) => {$(
        #[unsafe(no_mangle)]
        pub extern "C" fn $f($($arg: $ty),*) -> DpStatus { DP_UNSUPPORTED }
        const _: unsafe extern "C" fn($($ty),*) -> DpStatus = crate::abi::$f;
        const _: extern "C" fn($($ty),*) -> DpStatus = $f;
    )*}
}
unavailable! {
    dp_create(_id:u64,_viewport:DpViewport,_out:*mut DpHandle);
    dp_resize(_h:DpHandle,_viewport:DpViewport);
    dp_load(_h:DpHandle,_kind:u32,_content:DpBytes,_base:DpBytes,_generation:*mut u64);
    dp_flush(_h:DpHandle,_out:*mut DpBuffer);
    dp_ack(_h:DpHandle,_generation:u64,_revision:u64,_applied:u8);
    dp_click(_h:DpHandle,_event:DpClick);
    dp_release_buffer(_token:u64);
    dp_close(_h:DpHandle);
}
