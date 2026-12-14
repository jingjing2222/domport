#[allow(
    non_camel_case_types,
    non_snake_case,
    non_upper_case_globals,
    dead_code
)]
pub mod abi {
    include!(concat!(env!("OUT_DIR"), "/abi.rs"));
}
pub mod accessibility;
pub mod buffers;
#[cfg(feature = "engine-probe")]
#[path = "../../../tests/performance/engine/ffi.rs"]
mod engine;
pub mod extensions;
pub mod forms;
#[cfg(feature = "framework-fixtures")]
pub mod frameworks;
pub mod images;
pub mod pointer;
pub mod recovery;
pub mod remote;
#[cfg(feature = "web-scene")]
#[path = "../../../tests/performance/scenes/font.rs"]
mod scene_font;
#[cfg(feature = "web-scene")]
#[path = "../../../tests/performance/scenes/observer.rs"]
mod scene_observer;
pub mod sources;
#[cfg(feature = "startup-probe")]
#[path = "../../../tests/bench-startup/probe.rs"]
mod startup_probe;
pub mod surface;
pub mod text;
#[cfg(feature = "web-scene")]
#[path = "../../../tests/performance/web/replay.rs"]
mod web_scene;
