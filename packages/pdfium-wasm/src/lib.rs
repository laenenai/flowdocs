//! WebAssembly build of PDFium behind the FlowDoc PDF facade.
//!
//! This crate is the placeholder for the PDFium spike: it proves the Rust to
//! WASM toolchain works before the real binding is wired up.

use wasm_bindgen::prelude::*;

pub mod geometry;
pub mod types;

pub use geometry::tile_rects;
pub use types::{PageInfo, Rect, TextChar};

/// Version of the PDF facade surface, taken from the crate manifest.
pub fn facade_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// [`facade_version`] exposed to JavaScript callers through wasm-bindgen.
#[wasm_bindgen(js_name = facadeVersion)]
pub fn wasm_facade_version() -> String {
    facade_version().to_string()
}

#[cfg(test)]
mod tests {
    #[test]
    fn version_is_non_empty() {
        assert!(!super::facade_version().is_empty());
    }
}
