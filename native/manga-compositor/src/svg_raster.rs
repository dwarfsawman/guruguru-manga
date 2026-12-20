//! High-resolution SVG / `fontkit` glyph-path rasterization via `resvg` + `tiny-skia`.

use crate::mask::BinaryMask;
use image::{Rgba, RgbaImage};
use resvg::tiny_skia::{Pixmap, Transform};
use resvg::usvg::{Options, Tree};

/// Rasterizes an SVG fragment into a straight-alpha (non-premultiplied) `RgbaImage`.
pub fn rasterize_svg_rgba(svg_str: &str, width: u32, height: u32) -> Result<RgbaImage, String> {
    if width == 0 || height == 0 {
        return Ok(RgbaImage::new(width, height));
    }
    let opt = Options::default();
    let tree = Tree::from_str(svg_str, &opt).map_err(|e| format!("SVG parse error: {e}"))?;
    let mut pixmap =
        Pixmap::new(width, height).ok_or_else(|| format!("Invalid pixmap size {width}x{height}"))?;

    let tree_size = tree.size();
    let sx = if tree_size.width() > 0.0 {
        (width as f32) / tree_size.width()
    } else {
        1.0
    };
    let sy = if tree_size.height() > 0.0 {
        (height as f32) / tree_size.height()
    } else {
        1.0
    };
    resvg::render(&tree, Transform::from_scale(sx, sy), &mut pixmap.as_mut());

    // Un-premultiply tiny-skia RGBA bytes into straight RGBA for image/PSD pipelines.
    let mut img = RgbaImage::new(width, height);
    let raw = pixmap.data();
    for (idx, chunk) in raw.chunks_exact(4).enumerate() {
        let a = chunk[3];
        let (r, g, b) = if a == 0 {
            (0, 0, 0)
        } else if a == 255 {
            (chunk[0], chunk[1], chunk[2])
        } else {
            let a16 = a as u16;
            let unpremul = |c: u8| -> u8 { (((c as u16) * 255 + a16 / 2) / a16).min(255) as u8 };
            (unpremul(chunk[0]), unpremul(chunk[1]), unpremul(chunk[2]))
        };
        let x = (idx as u32) % width;
        let y = (idx as u32) / width;
        img.put_pixel(x, y, Rgba([r, g, b, a]));
    }
    Ok(img)
}

/// Rasterizes a closed polygon (coordinates in target pixel space) into a `BinaryMask`.
pub fn rasterize_polygon_mask_px(
    points_px: &[[f64; 2]],
    width: u32,
    height: u32,
) -> Result<BinaryMask, String> {
    if width == 0 || height == 0 || points_px.len() < 3 {
        return Ok(BinaryMask::empty(width, height));
    }
    let pts: String = points_px
        .iter()
        .map(|p| format!("{:.3},{:.3}", p[0], p[1]))
        .collect::<Vec<_>>()
        .join(" ");
    let svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}"><polygon points="{pts}" fill="#ffffff"/></svg>"##
    );
    let rgba = rasterize_svg_rgba(&svg, width, height)?;
    Ok(BinaryMask::from_rgba_alpha(&rgba, 128))
}

/// Rasterizes an axis-aligned rectangle `[x1, y1, x2, y2]` in pixel space into a `BinaryMask`.
pub fn rasterize_rect_mask_px(bounds_px: [f64; 4], width: u32, height: u32) -> BinaryMask {
    let mut mask = BinaryMask::empty(width, height);
    if width == 0 || height == 0 {
        return mask;
    }
    let x1 = bounds_px[0].floor().max(0.0).min(width as f64) as u32;
    let y1 = bounds_px[1].floor().max(0.0).min(height as f64) as u32;
    let x2 = bounds_px[2].ceil().max(0.0).min(width as f64) as u32;
    let y2 = bounds_px[3].ceil().max(0.0).min(height as f64) as u32;
    for y in y1..y2 {
        for x in x1..x2 {
            mask.set(x, y, true);
        }
    }
    mask
}
