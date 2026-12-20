//! ADR-002 / ADR-005 / ADR-008 Rust post-processing:
//! - Draft & clean SFX RGBA alpha extraction + dilated white halo
//! - Optional monochrome grayscale / manga halftone screentone conversion

use crate::mask::BinaryMask;
use crate::svg_raster::rasterize_svg_rgba;
use image::{Rgba, RgbaImage};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum ToneMode {
    #[default]
    Color,
    Grayscale,
    Halftone,
}

pub fn parse_hex_rgb(hex: &str) -> [u8; 3] {
    let trimmed = hex.trim().trim_start_matches('#');
    if trimmed.len() == 6 {
        if let (Ok(r), Ok(g), Ok(b)) = (
            u8::from_str_radix(&trimmed[0..2], 16),
            u8::from_str_radix(&trimmed[2..4], 16),
            u8::from_str_radix(&trimmed[4..6], 16),
        ) {
            return [r, g, b];
        }
    }
    [255, 255, 255]
}

/// Alpha-composites `src` over `dst` (straight RGBA) in place.
pub fn composite_over(dst: &mut RgbaImage, src: &RgbaImage) {
    let (dw, dh) = dst.dimensions();
    let (sw, sh) = src.dimensions();
    let w = dw.min(sw);
    let h = dh.min(sh);
    for y in 0..h {
        for x in 0..w {
            let sp = src.get_pixel(x, y).0;
            let sa = sp[3] as f32 / 255.0;
            if sa <= 0.0 {
                continue;
            }
            if sa >= 1.0 {
                dst.put_pixel(x, y, Rgba(sp));
                continue;
            }
            let dp = dst.get_pixel(x, y).0;
            let da = dp[3] as f32 / 255.0;
            let out_a = sa + da * (1.0 - sa);
            if out_a <= 0.0 {
                continue;
            }
            let blend = |sc: u8, dc: u8| -> u8 {
                let v = ((sc as f32) * sa + (dc as f32) * da * (1.0 - sa)) / out_a;
                v.round().clamp(0.0, 255.0) as u8
            };
            dst.put_pixel(
                x,
                y,
                Rgba([
                    blend(sp[0], dp[0]),
                    blend(sp[1], dp[1]),
                    blend(sp[2], dp[2]),
                    (out_a * 255.0).round().clamp(0.0, 255.0) as u8,
                ]),
            );
        }
    }
}

/// Applies optional grayscale or 4x4 ordered Bayer halftone screentone post-processing.
pub fn apply_tone_mode(img: &mut RgbaImage, mode: ToneMode) {
    if mode == ToneMode::Color {
        return;
    }
    const BAYER4: [[u8; 4]; 4] = [
        [0, 8, 2, 10],
        [12, 4, 14, 6],
        [3, 11, 1, 9],
        [15, 7, 13, 5],
    ];
    let (w, h) = img.dimensions();
    for y in 0..h {
        for x in 0..w {
            let p = img.get_pixel_mut(x, y);
            let lum = (0.299 * (p.0[0] as f32)
                + 0.587 * (p.0[1] as f32)
                + 0.114 * (p.0[2] as f32))
                .round()
                .clamp(0.0, 255.0) as u8;
            let v = match mode {
                ToneMode::Color => lum,
                ToneMode::Grayscale => lum,
                ToneMode::Halftone => {
                    if lum < 45 {
                        0
                    } else if lum > 225 {
                        255
                    } else {
                        let threshold = BAYER4[(y % 4) as usize][(x % 4) as usize] * 16 + 8;
                        if lum > threshold {
                            255
                        } else {
                            0
                        }
                    }
                }
            };
            p.0[0] = v;
            p.0[1] = v;
            p.0[2] = v;
        }
    }
}

/// Draft SFX stage (ADR-008): rasterizes `fontkit` glyph SVG and applies a dilated solid halo behind it.
pub fn render_sfx_rgba_from_svg(
    svg_str: &str,
    width: u32,
    height: u32,
    halo_hex: &str,
    halo_radius_px: u32,
) -> Result<RgbaImage, String> {
    let glyphs = rasterize_svg_rgba(svg_str, width, height)?;
    apply_halo_behind_rgba(&glyphs, halo_hex, halo_radius_px)
}

/// Clean SFX stage (ADR-008): extracts foreground ink alpha from a stylized raster image
/// (white paper background -> transparent) and applies a dilated halo behind the strokes.
pub fn render_sfx_rgba_from_stylized_image(
    source: &RgbaImage,
    halo_hex: &str,
    halo_radius_px: u32,
) -> Result<RgbaImage, String> {
    let (w, h) = source.dimensions();
    let has_transparency = source.pixels().any(|p| p.0[3] < 250);
    let mut fg = RgbaImage::new(w, h);
    if has_transparency {
        fg.clone_from(source);
    } else {
        for y in 0..h {
            for x in 0..w {
                let p = source.get_pixel(x, y).0;
                // Distance from pure white paper (#ffffff) drives ink alpha
                let lum = 0.299 * (p[0] as f32) + 0.587 * (p[1] as f32) + 0.114 * (p[2] as f32);
                let chroma = (p[0].max(p[1]).max(p[2]) - p[0].min(p[1]).min(p[2])) as f32;
                let ink_strength = ((255.0 - lum) * 1.45 + chroma * 0.85).clamp(0.0, 255.0);
                let alpha = if ink_strength < 24.0 {
                    0u8
                } else {
                    ink_strength.round() as u8
                };
                fg.put_pixel(x, y, Rgba([p[0], p[1], p[2], alpha]));
            }
        }
    }
    apply_halo_behind_rgba(&fg, halo_hex, halo_radius_px)
}

pub fn apply_halo_behind_rgba(
    foreground: &RgbaImage,
    halo_hex: &str,
    halo_radius_px: u32,
) -> Result<RgbaImage, String> {
    let (w, h) = foreground.dimensions();
    if halo_radius_px == 0 {
        return Ok(foreground.clone());
    }
    let fg_mask = BinaryMask::from_rgba_alpha(foreground, 32);
    let dilated = fg_mask.dilate(halo_radius_px);
    let halo_rgb = parse_hex_rgb(halo_hex);
    let mut out = RgbaImage::new(w, h);
    for y in 0..h {
        for x in 0..w {
            if dilated.get(x, y) {
                out.put_pixel(x, y, Rgba([halo_rgb[0], halo_rgb[1], halo_rgb[2], 255]));
            }
        }
    }
    composite_over(&mut out, foreground);
    Ok(out)
}
