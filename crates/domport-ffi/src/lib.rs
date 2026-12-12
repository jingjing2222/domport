#[allow(
    non_camel_case_types,
    non_snake_case,
    non_upper_case_globals,
    dead_code
)]
pub mod abi {
    include!(concat!(env!("OUT_DIR"), "/abi.rs"));
}
pub mod buffers;
pub mod extensions;
pub mod accessibility;
pub mod forms;
pub mod images;
pub mod pointer;
pub mod remote;
pub mod sources;
pub mod surface;
pub mod text;
