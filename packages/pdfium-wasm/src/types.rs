//! Plain data types shared by the PDF facade.
//!
//! These mirror the TypeScript facade contract one-for-one and deliberately
//! stay free of PDFium or `wasm-bindgen` types so they can be constructed and
//! tested natively. All lengths are PDF points unless the field says otherwise.

/// Axis-aligned rectangle in PDF points.
///
/// The origin is the page's bottom-left corner, matching the PDF user space.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect {
    /// Left edge.
    pub x: f32,
    /// Bottom edge.
    pub y: f32,
    /// Width.
    pub w: f32,
    /// Height.
    pub h: f32,
}

/// Page dimensions and box metadata reported to the viewer.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PageInfo {
    /// Page width in points, after rotation.
    pub width_pt: f32,
    /// Page height in points, after rotation.
    pub height_pt: f32,
    /// Page rotation in degrees, a multiple of 90.
    pub rotation: i32,
    /// The page's media box.
    pub media_box: Rect,
    /// The page's crop box, or the media box when the PDF omits it.
    pub crop_box: Rect,
    /// User-space units per point; usually `1.0`.
    pub user_unit: f32,
}

/// One extracted character with its position in PDF points.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct TextChar {
    /// Unicode scalar value of the glyph.
    pub unicode: u32,
    /// Left edge of the glyph's bounding box.
    pub x: f32,
    /// Bottom edge of the glyph's bounding box.
    pub y: f32,
    /// Width of the glyph's bounding box.
    pub w: f32,
    /// Height of the glyph's bounding box.
    pub h: f32,
    /// Font size in points.
    pub size: f32,
    /// Writing direction in degrees, counter-clockwise from horizontal.
    pub dir: f32,
}
