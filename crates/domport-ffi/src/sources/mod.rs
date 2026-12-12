use crate::abi::*;
#[unsafe(no_mangle)]
pub extern "C" fn dp_open_app(_: DpHandle, _: DpBytes, _: *mut u64) -> DpStatus {
    DP_UNSUPPORTED
}
