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
            if backdrop_luma.unwrap_or(180.0) < 115.0 && allow_auto_invert {
                SfxHaloStyle::ThinInvert
            } else {
                SfxHaloStyle::Solid
            }
        }
        other => other,
    };

    match effective_style {
        SfxHaloStyle::None => Ok(foreground.clone()),
        SfxHaloStyle::Solid => apply_halo_behind_rgba_adaptive(
            foreground,
            halo_hex,
            halo_radius_px,
            backdrop_luma,
            allow_auto_invert,
        ),
        SfxHaloStyle::SoftGlow => {
            let (w, h) = foreground.dimensions();
            let halo_rgb = parse_hex_rgb(halo_hex);
            let dark_invert = backdrop_luma.unwrap_or(180.0) < 115.0 && allow_auto_invert;
            let effective_fg = if dark_invert {
                let mut inv = foreground.clone();
                for p in inv.pixels_mut() {
                    if p.0[3] > 0 {
                        let lum = 0.299 * (p.0[0] as f32)
                            + 0.587 * (p.0[1] as f32)
                            + 0.114 * (p.0[2] as f32);
                        if lum < 165.0 {
                            let t = ((165.0 - lum) / 85.0).clamp(0.0, 1.0);
                            p.0[0] = ((p.0[0] as f32) * (1.0 - t) + (halo_rgb[0] as f32) * t)
                                .round()
                                .clamp(0.0, 255.0) as u8;
                            p.0[1] = ((p.0[1] as f32) * (1.0 - t) + (halo_rgb[1] as f32) * t)
                                .round()
                                .clamp(0.0, 255.0) as u8;
                            p.0[2] = ((p.0[2] as f32) * (1.0 - t) + (halo_rgb[2] as f32) * t)
                                .round()
                                .clamp(0.0, 255.0) as u8;
                        }
                    }
                }
                inv
            } else {
                foreground.clone()
            };
            if halo_radius_px == 0 {
                return Ok(effective_fg);
            }
            let fg_mask = BinaryMask::from_rgba_alpha(&effective_fg, 32);
            let dist_sq = fg_mask.distance_squared_map();
            let outer_r = (halo_radius_px.max(2) as f64) * 1.45;
            let outer_r_sq = outer_r * outer_r;
            let inner_rim_r = 2.2f64;
            let mut out = RgbaImage::new(w, h);
            for y in 0..h {
                let row = (y as usize) * (w as usize);
                for x in 0..w {
                    let d2 = dist_sq[row + (x as usize)];
                    if d2 <= outer_r_sq {
                        let d = d2.sqrt();
                        if dark_invert && d <= inner_rim_r + 0.8 {
                            let rim_cov = ((inner_rim_r + 0.8 - d) / 1.0).clamp(0.0, 1.0);
                            let t_glow =
                                (1.0 - (d - inner_rim_r).max(0.0) / (outer_r - inner_rim_r).max(1.0))
                                    .clamp(0.0, 1.0);
                            let glow_a = t_glow * t_glow * 215.0;
                            let rim_a = rim_cov * 235.0;
                            let alpha = rim_a.max(glow_a).round().clamp(0.0, 255.0) as u8;
                            if alpha > 0 {
                                let mix = (rim_a / (rim_a + glow_a * (1.0 - rim_cov) + 1e-6))
                                    .clamp(0.0, 1.0);
                                let r = (11.0 * mix + (halo_rgb[0] as f64) * (1.0 - mix))
                                    .round()
                                    .clamp(0.0, 255.0) as u8;
                                let g = (15.0 * mix + (halo_rgb[1] as f64) * (1.0 - mix))
                                    .round()
                                    .clamp(0.0, 255.0) as u8;
                                let b = (25.0 * mix + (halo_rgb[2] as f64) * (1.0 - mix))
                                    .round()
                                    .clamp(0.0, 255.0) as u8;
                                out.put_pixel(x, y, Rgba([r, g, b, alpha]));
                            }
                        } else {
                            let start_r = if dark_invert { inner_rim_r } else { 0.0 };
                            let t = (1.0 - (d - start_r).max(0.0) / (outer_r - start_r).max(1.0))
                                .clamp(0.0, 1.0);
                            let alpha = (t * t * 215.0).round().clamp(0.0, 255.0) as u8;
                            if alpha > 0 {
                                out.put_pixel(
                                    x,
                                    y,
                                    Rgba([halo_rgb[0], halo_rgb[1], halo_rgb[2], alpha]),
                                );
                            }
                        }
                    }
                }
            }
            composite_over(&mut out, &effective_fg);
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
                    if lum < 170.0 {
                        let t = ((170.0 - lum) / 90.0).clamp(0.0, 1.0);
                        p.0[0] = ((p.0[0] as f32) * (1.0 - t) + (halo_rgb[0] as f32) * t)
                            .round()
                            .clamp(0.0, 255.0) as u8;
                        p.0[1] = ((p.0[1] as f32) * (1.0 - t) + (halo_rgb[1] as f32) * t)
                            .round()
                            .clamp(0.0, 255.0) as u8;
                        p.0[2] = ((p.0[2] as f32) * (1.0 - t) + (halo_rgb[2] as f32) * t)
                            .round()
                            .clamp(0.0, 255.0) as u8;
                    }
                }
            }
            if halo_radius_px == 0 {
                return Ok(inverted_fg);
            }
            let fg_mask = BinaryMask::from_rgba_alpha(&inverted_fg, 32);
            let dist_sq = fg_mask.distance_squared_map();
            let inner_rim_r = ((halo_radius_px / 3).clamp(2, 4)) as f64;
            let outer_glow_r = (halo_radius_px.max(3) as f64) * 1.25;
            let outer_glow_r_sq = outer_glow_r * outer_glow_r;
            let mut out = RgbaImage::new(w, h);
            for y in 0..h {
                let row = (y as usize) * (w as usize);
                for x in 0..w {
                    let d2 = dist_sq[row + (x as usize)];
                    if d2 <= outer_glow_r_sq {
                        let d = d2.sqrt();
                        if d <= inner_rim_r + 0.85 {
                            let rim_cov = ((inner_rim_r + 0.85 - d) / 1.15).clamp(0.0, 1.0);
                            let rim_a = (rim_cov * 240.0).round().clamp(0.0, 255.0) as u8;
                            if rim_a > 0 {
                                out.put_pixel(x, y, Rgba([11, 15, 25, rim_a]));
                            }
                        } else {
                            let t = (1.0
                                - (d - inner_rim_r) / (outer_glow_r - inner_rim_r).max(1.0))
                            .clamp(0.0, 1.0);
                            let alpha = (t * t * 110.0).round().clamp(0.0, 255.0) as u8;
                            if alpha > 0 {
                                out.put_pixel(
                                    x,
                                    y,
                                    Rgba([halo_rgb[0], halo_rgb[1], halo_rgb[2], alpha]),
                                );
                            }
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

fn apply_halo_behind_rgba_adaptive(
    foreground: &RgbaImage,
    halo_hex: &str,
    halo_radius_px: u32,
    backdrop_luma: Option<f32>,
    allow_auto_invert: bool,
) -> Result<RgbaImage, String> {
    let darken_mid_grays = backdrop_luma.unwrap_or(180.0) > 175.0 && allow_auto_invert;
    let effective_fg = if darken_mid_grays {
        let mut darkened = foreground.clone();
        for p in darkened.pixels_mut() {
            if p.0[3] > 48 {
                let lum = 0.299 * (p.0[0] as f32)
                    + 0.587 * (p.0[1] as f32)
                    + 0.114 * (p.0[2] as f32);
                if lum > 95.0 && lum < 210.0 {
                    p.0[0] = ((p.0[0] as f32) * 0.55).round().clamp(0.0, 255.0) as u8;
                    p.0[1] = ((p.0[1] as f32) * 0.55).round().clamp(0.0, 255.0) as u8;
                    p.0[2] = ((p.0[2] as f32) * 0.55).round().clamp(0.0, 255.0) as u8;
                }
            }
        }
        darkened
    } else {
        foreground.clone()
    };
    apply_halo_behind_rgba(&effective_fg, halo_hex, halo_radius_px)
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
    let dist_sq = fg_mask.distance_squared_map();
    let halo_rgb = parse_hex_rgb(halo_hex);
    let r = halo_radius_px as f64;
    let max_r_sq = (r + 0.85) * (r + 0.85);
    let mut out = RgbaImage::new(w, h);
    for y in 0..h {
        let row = (y as usize) * (w as usize);
        for x in 0..w {
            let d2 = dist_sq[row + (x as usize)];
            if d2 <= max_r_sq {
                let a = (((r + 0.75) - d2.sqrt()) / 1.25).clamp(0.0, 1.0);
                let alpha = (a * 255.0).round() as u8;
                if alpha > 0 {
                    out.put_pixel(x, y, Rgba([halo_rgb[0], halo_rgb[1], halo_rgb[2], alpha]));
                }
            }
        }
    }
    composite_over(&mut out, foreground);
    Ok(out)
}
