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
/// Error code for an invalid tile request or a PDFium rendering failure.
pub const RENDER_FAILED: &str = "RenderFailed";
/// Error code for a PDFium text-extraction failure.
pub const TEXT_FAILED: &str = "TextFailed";
/// Error code for a page that could not be loaded or queried.
pub const PAGE_FAILED: &str = "PageFailed";
/// Error code for an input that exceeds an explicit availability budget.
pub const RESOURCE_LIMIT_EXCEEDED: &str = "ResourceLimitExceeded";

/// Maximum page side in PDF points (200 inches), from the security threat model.
pub const MAX_PAGE_SIDE_PT: f64 = 14_400.0;
/// Maximum page area in square PDF points.
pub const MAX_PAGE_AREA_PT2: f64 = 25_000_000.0;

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

    /// A tile could not be rendered, or its dimensions are invalid.
    fn render_failed(message: impl Into<String>) -> Self {
        Self::new(RENDER_FAILED, message)
    }

    /// A page's text could not be extracted.
    fn text_failed(message: impl Into<String>) -> Self {
        Self::new(TEXT_FAILED, message)
    }

    /// A page could not be loaded or its geometry queried.
    fn page_failed(message: impl Into<String>) -> Self {
        Self::new(PAGE_FAILED, message)
    }

    /// An input exceeds a declared page, stream, or document resource budget.
    fn resource_limit(message: impl Into<String>) -> Self {
        Self::new(RESOURCE_LIMIT_EXCEEDED, message)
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

fn enforce_page_limits(info: &PageInfo) -> Result<(), PdfError> {
    let displayed = (info.width_pt, info.height_pt);
    let media = (info.media_box.w, info.media_box.h);
    let crop = (info.crop_box.w, info.crop_box.h);
    for (name, (width, height)) in [
        ("displayed page", displayed),
        ("MediaBox", media),
        ("CropBox", crop),
    ] {
        let width = f64::from(width).abs();
        let height = f64::from(height).abs();
        if !width.is_finite()
            || !height.is_finite()
            || width > MAX_PAGE_SIDE_PT
            || height > MAX_PAGE_SIDE_PT
        {
            return Err(PdfError::resource_limit(format!(
                "{name} side exceeds the {MAX_PAGE_SIDE_PT} pt limit"
            )));
        }
        if width * height > MAX_PAGE_AREA_PT2 {
            return Err(PdfError::resource_limit(format!(
                "{name} area exceeds the {MAX_PAGE_AREA_PT2} pt^2 limit"
            )));
        }
    }
    Ok(())
}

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

    /// Reports a page's dimensions, rotation, and media/crop boxes.
    ///
    /// Rotation is clockwise degrees, a multiple of 90. A page without an
    /// explicit crop box reports the media box, matching the `PageInfo`
    /// contract.
    pub fn page_info(&self, page: u32) -> Result<PageInfo, PdfError> {
        if self.handle == 0 {
            return Err(PdfError::page_failed("unknown document handle 0"));
        }
        let info = engine::page_info(self.handle, page)?;
        enforce_page_limits(&info)?;
        Ok(info)
    }

    /// Renders a clipped page tile into top-to-bottom RGBA pixels.
    ///
    /// `clip` uses the PDF bottom-left origin. Rotation is clockwise and must
    /// be a multiple of 90 degrees; 90/270 swap the tile's output dimensions.
    pub fn render_tile(
        &self,
        page: u32,
        clip: Rect,
        scale: f32,
        rotation: i32,
    ) -> Result<Vec<u8>, PdfError> {
        if self.handle == 0 {
            return Err(PdfError::render_failed("unknown document handle 0"));
        }
        if !scale.is_finite() || scale <= 0.0 {
            return Err(PdfError::render_failed("scale must be finite and positive"));
        }
        if ![clip.x, clip.y, clip.w, clip.h]
            .iter()
            .all(|value| value.is_finite())
            || clip.w <= 0.0
            || clip.h <= 0.0
        {
            return Err(PdfError::render_failed(
                "clip must be finite with a positive width and height",
            ));
        }
        if rotation % 90 != 0 {
            return Err(PdfError::render_failed(
                "rotation must be a multiple of 90 degrees",
            ));
        }
        if let Err(error) = PdfDocument::page_info(self, page) {
            if error.code == RESOURCE_LIMIT_EXCEEDED {
                return Err(error);
            }
            return Err(PdfError::render_failed(error.message));
        }
        engine::render(self.handle, page, clip, scale, rotation.rem_euclid(360))
    }

    /// Extracts Unicode scalars and page-space character boxes in PDFium's
    /// native reading order. Empty mappings and surrogate-only entries are
    /// omitted rather than reordered or replaced.
    pub fn text_page(&self, page: u32) -> Result<Vec<TextChar>, PdfError> {
        if self.handle == 0 {
            return Err(PdfError::text_failed("unknown document handle 0"));
        }
        engine::text(self.handle, page)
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

#[cfg(target_arch = "wasm32")]
fn js_pdf_error(error: PdfError) -> JsValue {
    if error.code == RESOURCE_LIMIT_EXCEEDED {
        // RangeError is already fatal to the render worker. Add the stable,
        // public name/code so callers can distinguish a budget rejection from
        // an engine trap or an actual allocation failure.
        let value = js_sys::RangeError::new(&error.to_string());
        let _ = js_sys::Reflect::set(
            value.as_ref(),
            &JsValue::from_str("name"),
            &JsValue::from_str("ResourceLimitError"),
        );
        let _ = js_sys::Reflect::set(
            value.as_ref(),
            &JsValue::from_str("code"),
            &JsValue::from_str(RESOURCE_LIMIT_EXCEEDED),
        );
        value.into()
    } else {
        JsError::new(&error.to_string()).into()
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

    /// Reports a JavaScript `{width_pt, height_pt, rotation, media_box,
    /// crop_box, user_unit}` record for a page.
    #[wasm_bindgen(js_name = page_info)]
    pub fn page_info_js(&self, page: u32) -> Result<JsValue, JsValue> {
        let info = PdfDocument::page_info(self, page).map_err(js_pdf_error)?;
        page_info_to_js(&info).map_err(JsValue::from)
    }

    /// Renders a JavaScript `{x, y, w, h}` clip into an RGBA `Uint8Array`.
    #[wasm_bindgen(js_name = render_tile)]
    pub fn render_tile_js(
        &self,
        page: u32,
        clip: JsValue,
        scale: f32,
        rotation: i32,
    ) -> Result<Vec<u8>, JsValue> {
        let clip = rect_from_js(&clip).map_err(JsValue::from)?;
        PdfDocument::render_tile(self, page, clip, scale, rotation).map_err(js_pdf_error)
    }

    /// Extracts an array of page-space character records in reading order.
    #[wasm_bindgen(js_name = text_page)]
    pub fn text_page_js(&self, page: u32) -> Result<JsValue, JsValue> {
        let chars = PdfDocument::text_page(self, page).map_err(js_pdf_error)?;
        text_chars_to_js(&chars).map_err(JsValue::from)
    }
}

#[cfg(target_arch = "wasm32")]
fn set_number(object: &JsValue, key: &str, value: f64) -> Result<(), JsError> {
    const MESSAGE: &str = "PageFailed: unable to expose page information";
    let ok = js_sys::Reflect::set(object, &JsValue::from_str(key), &JsValue::from_f64(value))
        .map_err(|_| JsError::new(MESSAGE))?;
    if !ok {
        return Err(JsError::new(MESSAGE));
    }
    Ok(())
}

#[cfg(target_arch = "wasm32")]
fn rect_to_js(rect: Rect) -> Result<JsValue, JsError> {
    let object = js_sys::Object::new();
    set_number(object.as_ref(), "x", rect.x as f64)?;
    set_number(object.as_ref(), "y", rect.y as f64)?;
    set_number(object.as_ref(), "w", rect.w as f64)?;
    set_number(object.as_ref(), "h", rect.h as f64)?;
    Ok(object.into())
}

#[cfg(target_arch = "wasm32")]
fn page_info_to_js(info: &PageInfo) -> Result<JsValue, JsError> {
    const MESSAGE: &str = "PageFailed: unable to expose page information";
    let object = js_sys::Object::new();
    set_number(object.as_ref(), "width_pt", info.width_pt as f64)?;
    set_number(object.as_ref(), "height_pt", info.height_pt as f64)?;
    set_number(object.as_ref(), "rotation", info.rotation as f64)?;
    set_number(object.as_ref(), "user_unit", info.user_unit as f64)?;
    let media_box = rect_to_js(info.media_box)?;
    let crop_box = rect_to_js(info.crop_box)?;
    let ok = js_sys::Reflect::set(object.as_ref(), &JsValue::from_str("media_box"), &media_box)
        .map_err(|_| JsError::new(MESSAGE))?;
    if !ok {
        return Err(JsError::new(MESSAGE));
    }
    let ok = js_sys::Reflect::set(object.as_ref(), &JsValue::from_str("crop_box"), &crop_box)
        .map_err(|_| JsError::new(MESSAGE))?;
    if !ok {
        return Err(JsError::new(MESSAGE));
    }
    Ok(object.into())
}

#[cfg(target_arch = "wasm32")]
fn text_chars_to_js(chars: &[TextChar]) -> Result<JsValue, JsError> {
    let result = js_sys::Array::new();
    for character in chars {
        let object = js_sys::Object::new();
        for (key, value) in [
            ("unicode", character.unicode as f64),
            ("x", character.x as f64),
            ("y", character.y as f64),
            ("w", character.w as f64),
            ("h", character.h as f64),
            ("size", character.size as f64),
            ("dir", character.dir as f64),
        ] {
            if !js_sys::Reflect::set(
                object.as_ref(),
                &JsValue::from_str(key),
                &JsValue::from_f64(value),
            )
            .map_err(|_| JsError::new("TextFailed: unable to expose extracted text"))?
            {
                return Err(JsError::new("TextFailed: unable to expose extracted text"));
            }
        }
        result.push(&object);
    }
    Ok(result.into())
}

#[cfg(target_arch = "wasm32")]
fn rect_from_js(value: &JsValue) -> Result<Rect, JsError> {
    fn coordinate(value: &JsValue, key: &str) -> Result<f32, JsError> {
        let property = js_sys::Reflect::get(value, &JsValue::from_str(key)).map_err(|_| {
            JsError::new("RenderFailed: clip must be an object with numeric x, y, w, and h")
        })?;
        property
            .as_f64()
            .map(|number| number as f32)
            .ok_or_else(|| {
                JsError::new("RenderFailed: clip must be an object with numeric x, y, w, and h")
            })
    }

    Ok(Rect {
        x: coordinate(value, "x")?,
        y: coordinate(value, "y")?,
        w: coordinate(value, "w")?,
        h: coordinate(value, "h")?,
    })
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
pub fn wasm_open_document(bytes: &[u8]) -> Result<PdfDocument, JsValue> {
    PdfDocument::open(bytes).map_err(js_pdf_error)
}

/// Binding to the registered PDFium engine.
///
/// On WASM the engine is the object from `js/pdfium-glue.mjs`, called through
/// wasm-bindgen's imported-type support. Everywhere else PDFium cannot run,
/// so the facade reports `EngineUnavailable` and the tests that need a real
/// engine run against the WASM build under Node.
#[cfg(target_arch = "wasm32")]
mod engine {
    use super::{PageInfo, PdfError, Rect, TextChar};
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

        /// Stable code for the most recent `openDocument` failure.
        #[wasm_bindgen(method, catch, js_name = "lastErrorCode")]
        fn last_error_code(this: &PdfiumEngine) -> Result<String, JsValue>;

        /// Page count of the document behind `handle`.
        #[wasm_bindgen(method, catch, js_name = "pageCount")]
        fn page_count(this: &PdfiumEngine, handle: u32) -> Result<u32, JsValue>;

        /// Reads a page's numeric metadata record, or null on failure.
        #[wasm_bindgen(method, catch, js_name = "pageInfo")]
        fn page_info(this: &PdfiumEngine, handle: u32, page: u32) -> Result<JsValue, JsValue>;

        /// Closes the document behind `handle` and frees its buffer.
        #[wasm_bindgen(method, catch, js_name = "closeDocument")]
        fn close_document(this: &PdfiumEngine, handle: u32) -> Result<(), JsValue>;

        /// Renders a tile as `[bitmap, RGBA view]`, or null on failure. The
        /// caller must release the bitmap after copying the engine-owned view.
        #[wasm_bindgen(method, catch, js_name = "renderTile")]
        #[allow(clippy::too_many_arguments)]
        fn render_tile(
            this: &PdfiumEngine,
            handle: u32,
            page: u32,
            x: f32,
            y: f32,
            w: f32,
            h: f32,
            scale: f32,
            rotation: i32,
        ) -> Result<JsValue, JsValue>;

        /// Extracts numeric character rows from a page, or null on failure.
        #[wasm_bindgen(method, catch, js_name = "textPage")]
        fn text_page(this: &PdfiumEngine, handle: u32, page: u32) -> Result<JsValue, JsValue>;

        /// Releases a bitmap whose engine-owned RGBA view has been copied.
        #[wasm_bindgen(method, catch, js_name = "releaseBitmap")]
        fn release_bitmap(this: &PdfiumEngine, bitmap: u32) -> Result<(), JsValue>;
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
            let code = engine
                .last_error_code()
                .unwrap_or_else(|_| "OpenFailed".to_string());
            if code == super::RESOURCE_LIMIT_EXCEEDED {
                return Err(PdfError::resource_limit(message));
            }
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

    /// Copies the engine's page metadata record into the facade's `PageInfo`.
    pub fn page_info(handle: u32, page: u32) -> Result<PageInfo, PdfError> {
        const INVALID: &str = "the PDFium engine returned an invalid page info record";
        let engine = registered_engine().map_err(|error| PdfError::page_failed(error.message))?;
        let record = engine.page_info(handle, page).map_err(|error| {
            PdfError::page_failed(format!(
                "the PDFium engine threw at the JS boundary: {error:?}"
            ))
        })?;
        if record.is_null() || record.is_undefined() {
            let message = engine.last_error().unwrap_or_else(|_| {
                "the PDFium engine failed without reporting a reason".to_string()
            });
            return Err(PdfError::page_failed(message));
        }
        let object = record.unchecked_into::<js_sys::Object>();
        let number = |key: &str| -> Result<f64, PdfError> {
            js_sys::Reflect::get(object.as_ref(), &JsValue::from_str(key))
                .map_err(|_| PdfError::page_failed(INVALID))?
                .as_f64()
                .ok_or_else(|| {
                    PdfError::page_failed(format!(
                        "the PDFium engine returned a non-numeric {key} in the page info record"
                    ))
                })
        };
        let rect = |key: &str| -> Result<Rect, PdfError> {
            let value = js_sys::Reflect::get(object.as_ref(), &JsValue::from_str(key))
                .map_err(|_| PdfError::page_failed(INVALID))?;
            let Some(box_object) = value.dyn_ref::<js_sys::Object>() else {
                return Err(PdfError::page_failed(INVALID));
            };
            let number = |key: &str| -> Result<f64, PdfError> {
                js_sys::Reflect::get(box_object.as_ref(), &JsValue::from_str(key))
                    .map_err(|_| PdfError::page_failed(INVALID))?
                    .as_f64()
                    .ok_or_else(|| {
                        PdfError::page_failed(format!(
                            "the PDFium engine returned a non-numeric {key} in the page info box"
                        ))
                    })
            };
            Ok(Rect {
                x: number("x")? as f32,
                y: number("y")? as f32,
                w: number("w")? as f32,
                h: number("h")? as f32,
            })
        };
        Ok(PageInfo {
            width_pt: number("widthPt")? as f32,
            height_pt: number("heightPt")? as f32,
            rotation: number("rotation")? as i32,
            media_box: rect("mediaBox")?,
            crop_box: rect("cropBox")?,
            user_unit: number("userUnit")? as f32,
        })
    }

    /// Renders a clipped tile and copies the engine-owned bitmap into Rust.
    pub fn render(
        handle: u32,
        page: u32,
        clip: Rect,
        scale: f32,
        rotation: i32,
    ) -> Result<Vec<u8>, PdfError> {
        let engine = registered_engine().map_err(|error| PdfError::render_failed(error.message))?;
        let pixels = engine
            .render_tile(
                handle, page, clip.x, clip.y, clip.w, clip.h, scale, rotation,
            )
            .map_err(|error| {
                PdfError::render_failed(format!(
                    "the PDFium engine threw at the JS boundary: {error:?}"
                ))
            })?;
        if pixels.is_null() || pixels.is_undefined() {
            let message = engine.last_error().unwrap_or_else(|_| {
                "the PDFium engine failed without reporting a reason".to_string()
            });
            return Err(PdfError::render_failed(message));
        }
        if !js_sys::Array::is_array(&pixels) {
            return Err(PdfError::render_failed(
                "the PDFium engine returned an invalid tile result",
            ));
        }
        let tile = pixels.unchecked_into::<js_sys::Array>();
        let bitmap = tile.get(0).as_f64().map_or(0, |value| value as u32);
        let view = tile.get(1);
        if bitmap == 0 || !view.is_instance_of::<js_sys::Uint8Array>() {
            if bitmap != 0 {
                let _ = engine.release_bitmap(bitmap);
            }
            return Err(PdfError::render_failed(
                "the PDFium engine returned an invalid bitmap or RGBA view",
            ));
        }
        // The instance check above makes the cast safe and, unlike calling the
        // Uint8Array constructor, borrows the existing view without a JS copy.
        let rgba = view.unchecked_into::<js_sys::Uint8Array>().to_vec();
        engine.release_bitmap(bitmap).map_err(|error| {
            PdfError::render_failed(format!(
                "the PDFium engine threw while releasing a bitmap: {error:?}"
            ))
        })?;
        Ok(rgba)
    }

    /// Copies PDFium's numeric character rows into Rust, preserving their order.
    pub fn text(handle: u32, page: u32) -> Result<Vec<TextChar>, PdfError> {
        let engine = registered_engine().map_err(|error| PdfError::text_failed(error.message))?;
        let value = engine.text_page(handle, page).map_err(|error| {
            PdfError::text_failed(format!(
                "the PDFium engine threw at the JS boundary: {error:?}"
            ))
        })?;
        if value.is_null() || value.is_undefined() {
            let message = engine.last_error().unwrap_or_else(|_| {
                "the PDFium engine failed without reporting a reason".to_string()
            });
            return Err(PdfError::text_failed(message));
        }
        if !js_sys::Array::is_array(&value) {
            return Err(PdfError::text_failed(
                "the PDFium engine returned an invalid text result",
            ));
        }

        let rows = value.unchecked_into::<js_sys::Array>();
        let mut chars = Vec::with_capacity(rows.length() as usize);
        for (index, value) in rows.iter().enumerate() {
            if !js_sys::Array::is_array(&value) {
                return Err(PdfError::text_failed(format!(
                    "the PDFium engine returned an invalid character row at index {index}"
                )));
            }
            let row = value.unchecked_into::<js_sys::Array>();
            if row.length() != 7 {
                return Err(PdfError::text_failed(format!(
                    "the PDFium engine returned an invalid character row at index {index}"
                )));
            }
            let number = |column: u32| {
                row.get(column)
                    .as_f64()
                    .map(|number| number as f32)
                    .ok_or_else(|| {
                        PdfError::text_failed(format!(
                        "the PDFium engine returned a non-numeric character row at index {index}"
                    ))
                    })
            };
            let unicode = number(0)? as u32;
            if unicode == 0 || char::from_u32(unicode).is_none() {
                continue;
            }
            chars.push(TextChar {
                unicode,
                x: number(1)?,
                y: number(2)?,
                w: number(3)?,
                h: number(4)?,
                size: number(5)?,
                dir: number(6)?,
            });
        }
        Ok(chars)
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
    use super::{PageInfo, PdfError, Rect, TextChar, ENGINE_UNAVAILABLE};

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

    pub fn page_info(_handle: u32, _page: u32) -> Result<PageInfo, PdfError> {
        Err(PdfError::page_failed(
            "the PDFium engine only runs inside the WebAssembly build",
        ))
    }

    pub fn render(
        _handle: u32,
        _page: u32,
        _clip: Rect,
        _scale: f32,
        _rotation: i32,
    ) -> Result<Vec<u8>, PdfError> {
        Err(PdfError::render_failed(
            "the PDFium engine only runs inside the WebAssembly build",
        ))
    }

    pub fn text(_handle: u32, _page: u32) -> Result<Vec<TextChar>, PdfError> {
        Err(PdfError::text_failed(
            "the PDFium engine only runs inside the WebAssembly build",
        ))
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
    fn page_info_of_the_sentinel_document_is_page_failed() {
        let sentinel = PdfDocument { handle: 0 };
        let error = sentinel.page_info(0).unwrap_err();
        assert_eq!(error.code, PAGE_FAILED);
        assert_eq!(error.to_string(), "PageFailed: unknown document handle 0");
    }

    #[test]
    fn error_display_leads_with_the_code() {
        let error = PdfError::open_failed("the PDF data is empty");
        assert_eq!(error.to_string(), "OpenFailed: the PDF data is empty");
    }
}
