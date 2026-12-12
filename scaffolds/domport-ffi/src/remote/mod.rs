use crate::abi::*;
#[unsafe(no_mangle)]
pub extern "C" fn dp_load_url(_: DpHandle, _: DpBytes, _: *mut u64) -> DpStatus {
    DP_UNSUPPORTED
}
#[unsafe(no_mangle)]
pub extern "C" fn dp_cancel(_: DpHandle, _: u64) -> DpStatus {
    DP_UNSUPPORTED
}
