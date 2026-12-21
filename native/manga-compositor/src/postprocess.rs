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

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum SfxHaloStyle {
    #[default]
    Auto,
    Solid,
    ThinInvert,
    SoftGlow,
    None,
}

/// Samples the average Rec.601 luminance (`0.0..=255.0`) of `backdrop` inside `bounds_px`.
/// Returns `180.0` (bright neutral fallback) if the clamped sampling rectangle is empty.
pub fn sample_mean_luma_in_bounds(backdrop: &RgbaImage, bounds_px: [f64; 4]) -> f32 {
    let (w, h) = backdrop.dimensions();
    if w == 0 || h == 0 {
        return 180.0;
    }
    let x0 = bounds_px[0].floor().clamp(0.0, (w - 1) as f64) as u32;
    let y0 = bounds_px[1].floor().clamp(0.0, (h - 1) as f64) as u32;
    let x1 = bounds_px[2].ceil().clamp(0.0, w as f64) as u32;
    let y1 = bounds_px[3].ceil().clamp(0.0, h as f64) as u32;
    if x1 <= x0 || y1 <= y0 {
        return 180.0;
    }
    let step_x = ((x1 - x0) / 48).max(1);
    let step_y = ((y1 - y0) / 48).max(1);
    let mut sum: f64 = 0.0;
    let mut count: u64 = 0;
    let mut y = y0;
    while y < y1 {
        let mut x = x0;
        while x < x1 {
            let p = backdrop.get_pixel(x, y).0;
            let lum = 0.299 * (p[0] as f64) + 0.587 * (p[1] as f64) + 0.114 * (p[2] as f64);
            sum += lum;
            count += 1;
            x += step_x;
        }
        y += step_y;
    }
    if count == 0 {
        180.0
    } else {
        (sum / (count as f64)) as f32
    }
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
    render_sfx_rgba_from_svg_styled(
        svg_str,
        width,
        height,
        halo_hex,
        halo_radius_px,
        SfxHaloStyle::Solid,
        None,
        true,
    )
}

/// Draft SFX stage with adaptive halo/glow styling based on acoustic style & backdrop luminance.
pub fn render_sfx_rgba_from_svg_styled(
    svg_str: &str,
    width: u32,
    height: u32,
    halo_hex: &str,
    halo_radius_px: u32,
    style: SfxHaloStyle,
    backdrop_luma: Option<f32>,
    allow_auto_invert: bool,
) -> Result<RgbaImage, String> {
    let glyphs = rasterize_svg_rgba(svg_str, width, height)?;
    apply_styled_halo_to_sfx(
        &glyphs,
        halo_hex,
        halo_radius_px,
        style,
        backdrop_luma,
        allow_auto_invert,
    )
}

/// Clean SFX stage (ADR-008): extracts foreground ink alpha from a stylized raster image
/// (white paper background -> transparent) and applies a dilated halo behind the strokes.
pub fn render_sfx_rgba_from_stylized_image(
    source: &RgbaImage,
    halo_hex: &str,
    halo_radius_px: u32,
) -> Result<RgbaImage, String> {
    render_sfx_rgba_from_stylized_image_styled(
        source,
        halo_hex,
        halo_radius_px,
        SfxHaloStyle::Solid,
        None,
        true,
    )
}

/// Clean SFX stage with adaptive halo/glow styling.
pub fn render_sfx_rgba_from_stylized_image_styled(
    source: &RgbaImage,
    halo_hex: &str,
    halo_radius_px: u32,
    style: SfxHaloStyle,
    backdrop_luma: Option<f32>,
    allow_auto_invert: bool,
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
    apply_styled_halo_to_sfx(
        &fg,
        halo_hex,
        halo_radius_px,
        style,
        backdrop_luma,
        allow_auto_invert,
    )
}

pub fn apply_styled_halo_to_sfx(
    foreground: &RgbaImage,
    halo_hex: &str,
    halo_radius_px: u32,
    style: SfxHaloStyle,
    backdrop_luma: Option<f32>,
    allow_auto_invert: bool,
) -> Result<RgbaImage, String> {
    let effective_style = match style {
        SfxHaloStyle::Auto => {
            if backdrop_luma.unwrap_or(180.0) < 100.0 && allow_auto_invert {
                SfxHaloStyle::ThinInvert
            } else {
                SfxHaloStyle::Solid
            }
        }
        other => other,
    };

    match effective_style {
        SfxHaloStyle::None => Ok(foreground.clone()),
        SfxHaloStyle::Solid => apply_halo_behind_rgba(foreground, halo_hex, halo_radius_px),
        SfxHaloStyle::SoftGlow => {
            let (w, h) = foreground.dimensions();
            if halo_radius_px == 0 {
                return Ok(foreground.clone());
            }
            let fg_mask = BinaryMask::from_rgba_alpha(foreground, 32);
            let dist_sq = fg_mask.distance_squared_map();
            let halo_rgb = parse_hex_rgb(halo_hex);
            let outer_r = (halo_radius_px.max(2) as f64) * 1.45;
            let outer_r_sq = outer_r * outer_r;
            let mut out = RgbaImage::new(w, h);
            for y in 0..h {
                let row = (y as usize) * (w as usize);
                for x in 0..w {
                    let d2 = dist_sq[row + (x as usize)];
                    if d2 <= outer_r_sq {
                        let t = (1.0 - d2.sqrt() / outer_r).clamp(0.0, 1.0);
                        let alpha = (t * t * 215.0).round().clamp(0.0, 255.0) as u8;
                        if alpha > 0 {
                            out.put_pixel(x, y, Rgba([halo_rgb[0], halo_rgb[1], halo_rgb[2], alpha]));
                        }
                    }
                }
            }
            composite_over(&mut out, foreground);
            Ok(out)
        }
        SfxHaloStyle::ThinInvert => {
            let (w, h) = foreground.dimensions();
            let halo_rgb = parse_hex_rgb(halo_hex);
            let mut inverted_fg = foreground.clone();
            for p in inverted_fg.pixels_mut() {
                if p.0[3] > 0 {
                    let lum = 0.299 * (p.0[0] as f32)
                        + 0.587 * (p.0[1] as f32)
                        + 0.114 * (p.0[2] as f32);
                    if lum < 85.0 {
                        p.0[0] = halo_rgb[0];
                        p.0[1] = halo_rgb[1];
                        p.0[2] = halo_rgb[2];
                    }
                }
            }
            if halo_radius_px == 0 {
                return Ok(inverted_fg);
            }
            let fg_mask = BinaryMask::from_rgba_alpha(&inverted_fg, 32);
            let dist_sq = fg_mask.distance_squared_map();
            let inner_rim_r = ((halo_radius_px / 3).clamp(2, 4)) as f64;
            let inner_rim_r_sq = inner_rim_r * inner_rim_r + 1e-9;
            let outer_glow_r = (halo_radius_px.max(3) as f64) * 1.25;
            let outer_glow_r_sq = outer_glow_r * outer_glow_r;
            let mut out = RgbaImage::new(w, h);
            for y in 0..h {
                let row = (y as usize) * (w as usize);
                for x in 0..w {
                    let d2 = dist_sq[row + (x as usize)];
                    if d2 <= inner_rim_r_sq {
                        out.put_pixel(x, y, Rgba([11, 15, 25, 240]));
                    } else if d2 <= outer_glow_r_sq {
                        let t = (1.0 - (d2.sqrt() - inner_rim_r) / (outer_glow_r - inner_rim_r).max(1.0))
                            .clamp(0.0, 1.0);
                        let alpha = (t * t * 95.0).round().clamp(0.0, 255.0) as u8;
                        if alpha > 0 {
                            out.put_pixel(x, y, Rgba([halo_rgb[0], halo_rgb[1], halo_rgb[2], alpha]));
                        }
                    }
                }
            }
            composite_over(&mut out, &inverted_fg);
            Ok(out)
        }
        SfxHaloStyle::Auto => unreachable!(),
    }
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
