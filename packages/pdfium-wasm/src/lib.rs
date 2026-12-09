//! WebAssembly build of PDFium behind the FlowDoc PDF facade.
//!
//! The crate compiles to WASM with `wasm-pack` and exposes a coarse,
//! buffer-in/buffer-out facade: `open_document` parses raw bytes into a
//! [`PdfDocument`], and every failure is a typed [`PdfError`] with a stable
//! code such as `OpenFailed`. Untrusted bytes are never unwrapped; a rejected
//! or malformed file surfaces as an error, never a panic.
//!
//! The actual PDF engine is the pinned prebuilt PDFium WASM module vendored
//! under `vendor/pdfium/` (see that directory's README). Because a
//! `wasm32-unknown-unknown` crate cannot statically link an
//! Emscripten-built library, the host registers one engine object with the
//! facade through `init_engine` (created by `js/pdfium-glue.mjs`), and the
//! facade drives it through a small synchronous surface.

use wasm_bindgen::prelude::*;

pub mod geometry;
pub mod types;

pub use geometry::tile_rects;
pub use types::{PageInfo, Rect, TextChar};

/// Error code for a document that could not be opened, parsed, or decrypted.
pub const OPEN_FAILED: &str = "OpenFailed";
/// Error code for a missing PDFium engine, i.e. `init_engine` was not called.
pub const ENGINE_UNAVAILABLE: &str = "EngineUnavailable";

/// Typed error surfaced by the facade: a stable machine-readable `code`
/// plus a human-readable `message`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PdfError {
    /// Stable error code, e.g. `OpenFailed`.
    pub code: &'static str,
    /// Human-readable detail; safe for logs and test output.
    pub message: String,
}

impl PdfError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// A document load rejected by PDFium, e.g. malformed bytes.
    fn open_failed(message: impl Into<String>) -> Self {
        Self::new(OPEN_FAILED, message)
    }

    /// The host never registered an engine with `init_engine`.
    #[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
    fn engine_unavailable() -> Self {
        Self::new(
            ENGINE_UNAVAILABLE,
            "no PDFium engine has been registered with the facade; call init_engine first",
        )
    }
}

impl std::fmt::Display for PdfError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for PdfError {}

/// An open PDF document behind the facade.
///
/// `handle` identifies the document inside the registered PDFium engine;
/// `0` is the "no document" sentinel. JavaScript callers hold instances of
/// the wasm-bindgen class and must not construct the sentinel themselves.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
#[derive(Debug)]
pub struct PdfDocument {
    handle: u32,
}

impl PdfDocument {
    /// Parses raw PDF bytes and opens a document.
    ///
    /// Untrusted input never panics: an empty or rejected file returns
    /// `PdfError { code: "OpenFailed", .. }` instead.
    pub fn open(bytes: &[u8]) -> Result<PdfDocument, PdfError> {
        if bytes.is_empty() {
            return Err(PdfError::open_failed("the PDF data is empty"));
        }
        Ok(PdfDocument {
            handle: engine::open(bytes)?,
        })
    }

    /// Number of pages in the document, `0` for a document without pages.
    pub fn page_count(&self) -> u32 {
        if self.handle == 0 {
            return 0;
        }
        engine::pages(self.handle)
    }
}

/// Closing a facade document releases the underlying PDFium document and its
/// scratch buffer (see `js/pdfium-glue.mjs`), so callers never manage PDFium
/// handles directly.
#[cfg(target_arch = "wasm32")]
impl Drop for PdfDocument {
    fn drop(&mut self) {
        if self.handle != 0 {
            engine::close(self.handle);
        }
    }
}

/// JavaScript surface of the document, exported as the `PdfDocument` class.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
impl PdfDocument {
    /// Page count of the opened document, the facade's `page_count`.
    #[wasm_bindgen(js_name = page_count)]
    pub fn page_count_js(&self) -> u32 {
        PdfDocument::page_count(self)
    }
}

/// Registers the PDFium engine object created by `js/pdfium-glue.mjs` with
/// the facade. Must be called once before any other facade call.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen(js_name = init_engine)]
pub fn wasm_init_engine(engine: JsValue) {
    engine::register(engine);
}

/// Facade `open_document`: parses raw PDF bytes and either returns an open
/// `PdfDocument` or throws a JS `Error` whose message starts with the facade
/// error code, e.g. `OpenFailed: File not in PDF format or corrupted`.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen(js_name = open_document)]
pub fn wasm_open_document(bytes: &[u8]) -> Result<PdfDocument, JsError> {
    PdfDocument::open(bytes).map_err(|error| JsError::new(&error.to_string()))
}

/// Binding to the registered PDFium engine.
///
/// On WASM the engine is the object from `js/pdfium-glue.mjs`, called through
/// wasm-bindgen's imported-type support. Everywhere else PDFium cannot run,
/// so the facade reports `EngineUnavailable` and the tests that need a real
/// engine run against the WASM build under Node.
#[cfg(target_arch = "wasm32")]
mod engine {
    use super::PdfError;
    use std::cell::RefCell;
    use wasm_bindgen::{prelude::*, JsCast, JsValue};

    #[wasm_bindgen]
    extern "C" {
        pub type PdfiumEngine;

        /// Opens a document; `catch` keeps JavaScript exceptions from escaping
        /// the facade as untyped errors.
        #[wasm_bindgen(method, catch, js_name = "openDocument")]
        fn open_document(this: &PdfiumEngine, bytes: &[u8]) -> Result<u32, JsValue>;

        /// Reason for the most recent `openDocument` failure.
        #[wasm_bindgen(method, catch, js_name = "lastError")]
        fn last_error(this: &PdfiumEngine) -> Result<String, JsValue>;

        /// Page count of the document behind `handle`.
        #[wasm_bindgen(method, catch, js_name = "pageCount")]
        fn page_count(this: &PdfiumEngine, handle: u32) -> Result<u32, JsValue>;

        /// Closes the document behind `handle` and frees its buffer.
        #[wasm_bindgen(method, catch, js_name = "closeDocument")]
        fn close_document(this: &PdfiumEngine, handle: u32) -> Result<(), JsValue>;
    }

    thread_local! {
        static ENGINE: RefCell<Option<JsValue>> = const { RefCell::new(None) };
    }

    /// Remembers the engine object for the lifetime of the module.
    pub fn register(engine: JsValue) {
        ENGINE.with_borrow_mut(|slot| *slot = Some(engine));
    }

    fn registered_engine() -> Result<PdfiumEngine, PdfError> {
        let Some(engine) = ENGINE.with_borrow(|slot| slot.clone()) else {
            return Err(PdfError::engine_unavailable());
        };
        Ok(engine.unchecked_into::<PdfiumEngine>())
    }

    fn js_failure(error: &JsValue) -> PdfError {
        let detail = error.as_string().unwrap_or_else(|| format!("{error:?}"));
        PdfError::open_failed(format!(
            "the PDFium engine threw at the JS boundary: {detail}"
        ))
    }

    /// Loads `bytes` into the engine; `Ok(handle)` or the typed failure.
    pub fn open(bytes: &[u8]) -> Result<u32, PdfError> {
        let engine = registered_engine()?;
        let handle = engine
            .open_document(bytes)
            .map_err(|error| js_failure(&error))?;
        if handle == 0 {
            // If even error reporting fails, keep the error typed and provide
            // a useful fallback instead of allowing an exception to escape.
            let message = engine.last_error().unwrap_or_else(|_| {
                "the PDFium engine failed without reporting a reason".to_string()
            });
            return Err(PdfError::open_failed(message));
        }
        Ok(handle)
    }

    /// Page count of the document behind `handle`. A failed query keeps the
    /// existing return-0 contract and never throws across the JS boundary.
    pub fn pages(handle: u32) -> u32 {
        registered_engine()
            .and_then(|engine| {
                engine
                    .page_count(handle)
                    .map_err(|error| js_failure(&error))
            })
            .unwrap_or(0)
    }

    /// Closes the document behind `handle`; Drop must never throw.
    pub fn close(handle: u32) {
        if let Ok(engine) = registered_engine() {
            let _ = engine.close_document(handle);
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod engine {
    use super::{PdfError, ENGINE_UNAVAILABLE};

    pub fn open(_bytes: &[u8]) -> Result<u32, PdfError> {
        Err(PdfError {
            code: ENGINE_UNAVAILABLE,
            message: "the PDFium engine only runs inside the WebAssembly build; \
                      exercise document loading through the Node tests (npm test -w pdfium-wasm)"
                .to_string(),
        })
    }

    pub fn pages(_handle: u32) -> u32 {
        0
    }

    /// Signature parity with the WASM engine: the only caller is
    /// `Drop for PdfDocument`, which exists on WASM targets only.
    #[allow(dead_code)]
    pub fn close(_handle: u32) {}
}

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
    use super::*;

    #[test]
    fn version_is_non_empty() {
        assert!(!super::facade_version().is_empty());
    }

    #[test]
    fn open_rejects_empty_bytes_with_open_failed() {
        let error = PdfDocument::open(&[]).unwrap_err();
        assert_eq!(error.code, "OpenFailed");
        assert!(!error.message.is_empty());
    }

    #[test]
    fn native_open_reports_the_missing_engine() {
        // Outside WASM there is no PDFium engine, and the bytes are still
        // never unwrapped: the facade fails with a typed error.
        let error = PdfDocument::open(b"%PDF-1.4\n%%EOF").unwrap_err();
        assert_eq!(error.code, "EngineUnavailable");
    }

    #[test]
    fn page_count_of_the_sentinel_document_is_zero() {
        let sentinel = PdfDocument { handle: 0 };
        assert_eq!(sentinel.page_count(), 0);
    }

    #[test]
    fn error_display_leads_with_the_code() {
        let error = PdfError::open_failed("the PDF data is empty");
        assert_eq!(error.to_string(), "OpenFailed: the PDF data is empty");
    }
}
