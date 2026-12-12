//! Shared contracts. The core never imports the VM or a platform SDK.
mod document;
mod host;
mod mount;
mod pipeline;
pub use document::*;
pub use host::*;
pub use mount::*;
pub use pipeline::*;
#[cfg(any(test, feature = "test-ports"))]
pub mod doubles;
#[cfg(test)]
mod tests;
