//! Pure page geometry helpers for the PDF facade.
//!
//! Everything here works in PDF points and stays independent of PDFium so the
//! tile arithmetic can be tested natively.

use crate::types::Rect;

/// Ceiling on tiles per axis. Anything beyond it is a bad scale, not a page the
/// viewer could ever display, and tiling it would hang the worker.
const MAX_TILES_PER_AXIS: f32 = 1024.0;

/// Split `page` into tiles of `tile_css_px` CSS pixels at the given `scale`.
///
/// The tile edge in PDF points is `tile_css_px / scale`, so the viewer pays for
/// rendering only the pixels it shows. Tiles are clipped at the page's right and
/// top edges, which keeps their union exactly equal to the page with no overlap.
/// They are returned row-major, starting at the bottom-left of the page.
///
/// Returns an empty vector when the page is empty, the arguments cannot produce
/// a sensible tile size (a zero, negative, or non-finite scale), or the request
/// would need more than [`MAX_TILES_PER_AXIS`] tiles along an axis.
pub fn tile_rects(page: Rect, tile_css_px: f32, scale: f32) -> Vec<Rect> {
    let tile_pt = tile_css_px / scale;
    if !tile_pt.is_finite()
        || tile_pt <= 0.0
        || !page.w.is_finite()
        || !page.h.is_finite()
        || page.w <= 0.0
        || page.h <= 0.0
    {
        return Vec::new();
    }

    let cols_f = (page.w / tile_pt).ceil();
    let rows_f = (page.h / tile_pt).ceil();
    if cols_f > MAX_TILES_PER_AXIS || rows_f > MAX_TILES_PER_AXIS {
        return Vec::new();
    }

    let cols = cols_f as u32;
    let rows = rows_f as u32;
    let mut tiles = Vec::with_capacity((cols as usize) * (rows as usize));

    for row in 0..rows {
        let y = page.y + row as f32 * tile_pt;
        let h = tile_pt.min(page.y + page.h - y);
        if h <= 0.0 {
            continue;
        }
        for col in 0..cols {
            let x = page.x + col as f32 * tile_pt;
            let w = tile_pt.min(page.x + page.w - x);
            if w <= 0.0 {
                continue;
            }
            tiles.push(Rect { x, y, w, h });
        }
    }

    tiles
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tiles_cover_the_page_without_overlap() {
        let page = Rect {
            x: 0.0,
            y: 0.0,
            w: 612.0,
            h: 792.0,
        };
        let tiles = tile_rects(page, 512.0, 1.0);
        assert!(tiles.len() >= 4);
        assert_eq!(tiles.iter().map(|t| t.w * t.h).sum::<f32>(), 612.0 * 792.0);
    }

    #[test]
    fn tile_edges_are_clipped_to_the_page() {
        let page = Rect {
            x: 0.0,
            y: 0.0,
            w: 612.0,
            h: 792.0,
        };
        let tiles = tile_rects(page, 512.0, 1.0);

        assert_eq!(
            tiles,
            vec![
                Rect {
                    x: 0.0,
                    y: 0.0,
                    w: 512.0,
                    h: 512.0
                },
                Rect {
                    x: 512.0,
                    y: 0.0,
                    w: 100.0,
                    h: 512.0
                },
                Rect {
                    x: 0.0,
                    y: 512.0,
                    w: 512.0,
                    h: 280.0
                },
                Rect {
                    x: 512.0,
                    y: 512.0,
                    w: 100.0,
                    h: 280.0
                },
            ]
        );
    }

    #[test]
    fn scale_shrinks_tiles_in_pdf_points() {
        let page = Rect {
            x: 0.0,
            y: 0.0,
            w: 612.0,
            h: 792.0,
        };
        // 512 CSS px at scale 2 is a 256 pt tile: 3 columns by 4 rows.
        let tiles = tile_rects(page, 512.0, 2.0);

        assert_eq!(tiles.len(), 12);
        assert_eq!(tiles.iter().map(|t| t.w * t.h).sum::<f32>(), 612.0 * 792.0);
        assert!(tiles.iter().all(|t| t.w <= 256.0 && t.h <= 256.0));
    }

    #[test]
    fn degenerate_inputs_yield_no_tiles() {
        let page = Rect {
            x: 0.0,
            y: 0.0,
            w: 612.0,
            h: 792.0,
        };
        assert!(tile_rects(page, 512.0, 0.0).is_empty());
        assert!(tile_rects(page, 512.0, -1.0).is_empty());
        assert!(tile_rects(page, 512.0, f32::NAN).is_empty());
        assert!(tile_rects(page, 0.0, 1.0).is_empty());
        assert!(tile_rects(Rect::default(), 512.0, 1.0).is_empty());
        // A near-zero tile size would tile the page billions of times.
        assert!(tile_rects(page, 512.0, f32::MAX).is_empty());
    }
}
