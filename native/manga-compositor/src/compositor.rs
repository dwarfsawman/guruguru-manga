//! ADR-002 / ADR-004 / ADR-008: Manifest-driven page preview PNG compositing,
//! 5-layer PhotoCraft PSD generation, and 2-stage SFX RGBA rendering.

use crate::mask::{BinaryMask, MaskStats};
use crate::postprocess::{
    apply_tone_mode, composite_over, parse_hex_rgb, render_sfx_rgba_from_stylized_image_styled,
    render_sfx_rgba_from_svg_styled, sample_mean_luma_in_bounds, SfxHaloStyle, ToneMode,
};
use crate::psd_writer::{write_psd_bytes, LayerMaskSpec, PsdNode};
use crate::svg_raster::{rasterize_polygon_mask_px, rasterize_rect_mask_px, rasterize_svg_rgba};
use image::imageops::FilterType;
use image::{Rgba, RgbaImage};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::Path;

// --- Preview Manifest (compatible with src/server/previewRenderer.ts) ---

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewProtrusionMask {
    #[serde(default)]
    pub birefnet_mask_path: Option<String>,
    #[serde(default)]
    pub sam3_pawn_mask_path: Option<String>,
    #[serde(default)]
    pub frame_knockout_halo_px: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewManifest {
    pub version: String,
    pub width_px: u32,
    pub height_px: u32,
    pub spec: PreviewSpecPage,
    #[serde(default)]
    pub slot_images: HashMap<String, String>,
    #[serde(default)]
    pub protrusion_masks: HashMap<String, PreviewProtrusionMask>,
    #[serde(default)]
    pub overlay_svg: Option<String>,
    #[serde(default)]
    pub tone_mode: ToneMode,
    #[serde(default = "default_true")]
    pub draw_wireframe: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSpecPage {
    pub page: PreviewPageMeta,
    #[serde(default)]
    pub panels: Vec<PreviewPanel>,
    #[serde(default)]
    pub balloons: Vec<PreviewBalloon>,
    #[serde(default)]
    pub sfx: Vec<PreviewSfx>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewPageMeta {
    pub height: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewPanel {
    pub id: String,
    pub slot_id: Option<String>,
    pub order: u32,
    pub shape: serde_json::Value,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub subjects: Vec<PreviewPawn>,
    #[serde(default)]
    pub feedback_pins: Vec<PreviewPin>,
    #[serde(default)]
    pub protrusion: Option<PreviewProtrusion>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewPawn {
    pub bbox: [f64; 4],
    pub facing: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewPin {
    pub position: [f64; 2],
    #[serde(default)]
    pub resolved: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewProtrusion {
    pub allowed_edges: Vec<String>,
    pub overscan_margin: f64,
    #[serde(default = "default_preview_halo")]
    pub frame_knockout_halo: f64,
}

fn default_preview_halo() -> f64 {
    0.008
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewBalloon {
    pub center: [f64; 2],
    pub size: [f64; 2],
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSfx {
    pub center: [f64; 2],
    pub size: [f64; 2],
    pub rendered_asset_path: Option<String>,
}

fn shape_to_polygon_px(shape: &serde_json::Value, scale: f64) -> Option<Vec<[f64; 2]>> {
    let kind = shape.get("type")?.as_str()?;
    match kind {
        "polygon" => {
            let pts = shape.get("points")?.as_array()?;
            let mut out = Vec::with_capacity(pts.len());
            for pt in pts {
                let arr = pt.as_array()?;
                if arr.len() >= 2 {
                    out.push([arr[0].as_f64()? * scale, arr[1].as_f64()? * scale]);
                }
            }
            if out.len() >= 3 {
                Some(out)
            } else {
                None
            }
        }
        "rect" => {
            let b = shape.get("bounds")?.as_array()?;
            if b.len() < 4 {
                return None;
            }
            let x1 = b[0].as_f64()? * scale;
            let y1 = b[1].as_f64()? * scale;
            let x2 = b[2].as_f64()? * scale;
            let y2 = b[3].as_f64()? * scale;
            Some(vec![[x1, y1], [x2, y1], [x2, y2], [x1, y2]])
        }
        "ellipse" => {
            let c = shape.get("center")?.as_array()?;
            let r = shape.get("radius")?.as_array()?;
            let cx = c.first()?.as_f64()? * scale;
            let cy = c.get(1)?.as_f64()? * scale;
            let rx = r.first()?.as_f64()? * scale;
            let ry = r.get(1)?.as_f64()? * scale;
            let segments = 24usize;
            let mut out = Vec::with_capacity(segments);
            for i in 0..segments {
                let theta = (i as f64) * std::f64::consts::TAU / (segments as f64);
                out.push([cx + rx * theta.cos(), cy + ry * theta.sin()]);
            }
            Some(out)
        }
        _ => None,
    }
}

fn polygon_bounds(pts: &[[f64; 2]]) -> [f64; 4] {
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for p in pts {
        min_x = min_x.min(p[0]);
        min_y = min_y.min(p[1]);
        max_x = max_x.max(p[0]);
        max_y = max_y.max(p[1]);
    }
    [min_x, min_y, max_x, max_y]
}

fn load_and_place_image_in_bounds(
    path: &str,
    bounds_px: [f64; 4],
    canvas_w: u32,
    canvas_h: u32,
    tone_mode: ToneMode,
) -> Result<RgbaImage, String> {
    let img = image::open(path)
        .map_err(|e| format!("Failed to open image '{path}': {e}"))?
        .to_rgba8();
    let target_x = bounds_px[0].round() as i64;
    let target_y = bounds_px[1].round() as i64;
    let target_w = (bounds_px[2] - bounds_px[0]).round().max(1.0) as u32;
    let target_h = (bounds_px[3] - bounds_px[1]).round().max(1.0) as u32;

    let mut resized = image::imageops::resize(&img, target_w, target_h, FilterType::Lanczos3);
    apply_tone_mode(&mut resized, tone_mode);

    let mut layer = RgbaImage::new(canvas_w, canvas_h);
    for y in 0..target_h {
        let dy = target_y + (y as i64);
        if dy < 0 || dy >= canvas_h as i64 {
            continue;
        }
        for x in 0..target_w {
            let dx = target_x + (x as i64);
            if dx < 0 || dx >= canvas_w as i64 {
                continue;
            }
            layer.put_pixel(dx as u32, dy as u32, *resized.get_pixel(x, y));
        }
    }
    Ok(layer)
}

/// Loads a grayscale alpha mask into full canvas coordinates using smooth bicubic (`CatmullRom`)
/// resampling and 1-pass separable `[1, 2, 1]/4` smoothing when upscaling, eliminating
/// nearest-neighbor stair-stepping along high-DPI (350/600dpi) protrusion contours.
fn load_alpha_mask_in_bounds(
    path: &str,
    bounds_px: [f64; 4],
    canvas_w: u32,
    canvas_h: u32,
) -> Result<Vec<u8>, String> {
    let img = image::open(path)
        .map_err(|e| format!("Failed to open mask '{path}': {e}"))?
        .to_luma8();
    let (src_w, src_h) = img.dimensions();
    let target_x = bounds_px[0].round() as i64;
    let target_y = bounds_px[1].round() as i64;
    let target_w = (bounds_px[2] - bounds_px[0]).round().max(1.0) as u32;
    let target_h = (bounds_px[3] - bounds_px[1]).round().max(1.0) as u32;

    let resized = if (src_w, src_h) == (target_w, target_h) {
        img
    } else {
        image::imageops::resize(&img, target_w, target_h, FilterType::CatmullRom)
    };

    let tw = target_w as usize;
    let th = target_h as usize;
    let mut buf: Vec<u8> = resized.into_raw();

    // When upscaling a lower-res neural mask (e.g., ~1024px -> 2500..4300px), apply one
    // lightweight separable [1, 2, 1]/4 tent smoothing pass to remove source-grid stair-steps.
    if (target_w > src_w || target_h > src_h) && tw >= 3 && th >= 3 {
        let mut horiz = vec![0u8; tw * th];
        for y in 0..th {
            let row = y * tw;
            horiz[row] = buf[row];
            for x in 1..(tw - 1) {
                let v = (buf[row + x - 1] as u16)
                    + (buf[row + x] as u16) * 2
                    + (buf[row + x + 1] as u16);
                horiz[row + x] = ((v + 2) >> 2) as u8;
            }
            horiz[row + tw - 1] = buf[row + tw - 1];
        }
        let mut vert = vec![0u8; tw * th];
        vert[0..tw].copy_from_slice(&horiz[0..tw]);
        for y in 1..(th - 1) {
            let prev = (y - 1) * tw;
            let curr = y * tw;
            let next = (y + 1) * tw;
            for x in 0..tw {
                let v = (horiz[prev + x] as u16)
                    + (horiz[curr + x] as u16) * 2
                    + (horiz[next + x] as u16);
                vert[curr + x] = ((v + 2) >> 2) as u8;
            }
        }
        vert[(th - 1) * tw..th * tw].copy_from_slice(&horiz[(th - 1) * tw..th * tw]);
        buf = vert;
    }

    let cw = canvas_w as usize;
    let ch = canvas_h as usize;
    let mut alpha = vec![0u8; cw.saturating_mul(ch)];
    for y in 0..target_h {
        let dy = target_y + (y as i64);
        if dy < 0 || dy >= canvas_h as i64 {
            continue;
        }
        let src_row = (y as usize) * tw;
        let dst_row = (dy as usize) * cw;
        for x in 0..target_w {
            let dx = target_x + (x as i64);
            if dx < 0 || dx >= canvas_w as i64 {
                continue;
            }
            alpha[dst_row + (dx as usize)] = buf[src_row + (x as usize)];
        }
    }
    Ok(alpha)
}

fn apply_mask_to_rgba(img: &RgbaImage, mask: &BinaryMask) -> RgbaImage {
    let (w, h) = img.dimensions();
    let mut out = RgbaImage::new(w, h);
    for y in 0..h {
        for x in 0..w {
            if mask.get(x, y) {
                out.put_pixel(x, y, *img.get_pixel(x, y));
            }
        }
    }
    out
}

fn apply_alpha_mask_to_rgba(img: &RgbaImage, alpha_mask: &[u8]) -> RgbaImage {
    let (w, h) = img.dimensions();
    let mut out = RgbaImage::new(w, h);
    let wu = w as usize;
    for y in 0..h {
        let row = (y as usize) * wu;
        for x in 0..w {
            let ma = alpha_mask[row + (x as usize)];
            if ma == 0 {
                continue;
            }
            let mut px = *img.get_pixel(x, y);
            if ma < 255 {
                px.0[3] = (((px.0[3] as u16) * (ma as u16) + 127) / 255) as u8;
            }
            if px.0[3] > 0 {
                out.put_pixel(x, y, px);
            }
        }
    }
    out
}

/// Applies a smooth 8-bit foreground alpha matte and local interior RGB color decontamination
/// (defringing) on semi-transparent boundary pixels so hair/fabric generated over dark backgrounds
/// does not leave a dark crusty ring against a white knockout halo.
fn decontaminate_cutout_edge_rgb(art: &RgbaImage, alpha_mask: &[u8]) -> RgbaImage {
    let (w, h) = art.dimensions();
    let wu = w as usize;
    let hu = h as usize;
    let mut out = RgbaImage::new(w, h);

    for y in 0..hu {
        let row = y * wu;
        for x in 0..wu {
            let raw_a = alpha_mask[row + x];
            if raw_a <= 24 {
                continue;
            }
            let px = art.get_pixel(x as u32, y as u32).0;
            if px[3] == 0 {
                continue;
            }
            let remapped_a: u8 = if raw_a >= 236 {
                255
            } else {
                let t = ((raw_a as f32) - 24.0) / (236.0 - 24.0);
                // Smoothstep keeps anti-aliased edges crisp without muddy wide haze
                let s = t * t * (3.0 - 2.0 * t);
                (s * 255.0).round().clamp(1.0, 255.0) as u8
            };
            let final_a = (((px[3] as u16) * (remapped_a as u16) + 127) / 255) as u8;
            if final_a == 0 {
                continue;
            }

            if raw_a >= 236 {
                out.put_pixel(x as u32, y as u32, Rgba([px[0], px[1], px[2], final_a]));
                continue;
            }

            // Pull boundary RGB toward nearby opaque interior foreground pixels to strip background spill
            let mut sum_r = 0.0f32;
            let mut sum_g = 0.0f32;
            let mut sum_b = 0.0f32;
            let mut sum_w = 0.0f32;
            let y0 = y.saturating_sub(4);
            let y1 = (y + 4).min(hu - 1);
            let x0 = x.saturating_sub(4);
            let x1 = (x + 4).min(wu - 1);
            for ny in y0..=y1 {
                let nrow = ny * wu;
                let dy = (ny as i32 - y as i32) as f32;
                for nx in x0..=x1 {
                    if alpha_mask[nrow + nx] >= 232 {
                        let dx = (nx as i32 - x as i32) as f32;
                        let d2 = (dx * dx + dy * dy).max(1.0);
                        let weight = 1.0 / d2;
                        let npx = art.get_pixel(nx as u32, ny as u32).0;
                        sum_r += (npx[0] as f32) * weight;
                        sum_g += (npx[1] as f32) * weight;
                        sum_b += (npx[2] as f32) * weight;
                        sum_w += weight;
                    }
                }
            }

            if sum_w > 0.0 {
                let mr = sum_r / sum_w;
                let mg = sum_g / sum_w;
                let mb = sum_b / sum_w;
                let cur_luma =
                    0.299 * (px[0] as f32) + 0.587 * (px[1] as f32) + 0.114 * (px[2] as f32);
                let mean_luma = 0.299 * mr + 0.587 * mg + 0.114 * mb;
                let edge_strength = 1.0 - (remapped_a as f32 / 255.0);
                // Stronger pull when dark background contaminates brighter interior hair/fabric
                let blend = if mean_luma > cur_luma + 10.0 {
                    (edge_strength * 0.90).clamp(0.0, 0.90)
                } else {
                    (edge_strength * 0.45).clamp(0.0, 0.45)
                };
                let r = ((px[0] as f32) * (1.0 - blend) + mr * blend)
                    .round()
                    .clamp(0.0, 255.0) as u8;
                let g = ((px[1] as f32) * (1.0 - blend) + mg * blend)
                    .round()
                    .clamp(0.0, 255.0) as u8;
                let b = ((px[2] as f32) * (1.0 - blend) + mb * blend)
                    .round()
                    .clamp(0.0, 255.0) as u8;
                out.put_pixel(x as u32, y as u32, Rgba([r, g, b, final_a]));
            } else {
                out.put_pixel(x as u32, y as u32, Rgba([px[0], px[1], px[2], final_a]));
            }
        }
    }
    out
}

struct ComputedProtrusionLayers {
    cutout_rgba: RgbaImage,
    frame_knockout_alpha: Vec<u8>,
    white_halo_alpha: Vec<u8>,
    has_knockout: bool,
}

/// Computes anti-aliased protrusion cutout, Euclidean SDF white halo, and 8-bit frame knockout
/// while stripping tiny isolated noise speckles and shallow neighbor micro-intrusions (< 3.8% page width)
/// without clipping intentional head/weapon breakouts (even when straddling a neighbor gutter).
fn compute_protrusion_layers(
    w: u32,
    h: u32,
    art_rgba: &RgbaImage,
    poly_mask: &BinaryMask,
    all_neighbors_mask: &BinaryMask,
    allowed_bounds_px: [f64; 4],
    generation_bounds_px: [f64; 4],
    frame_knockout_halo_px: u32,
    birefnet_mask_path: Option<&str>,
    sam3_pawn_mask_path: Option<&str>,
) -> Result<ComputedProtrusionLayers, String> {
    let len = (w as usize).saturating_mul(h as usize);
    let allowed_band = rasterize_rect_mask_px(allowed_bounds_px, w, h);

    let birefnet_alpha: Vec<u8> = match birefnet_mask_path {
        Some(p) if Path::new(p).exists() => {
            load_alpha_mask_in_bounds(p, generation_bounds_px, w, h)?
        }
        _ => art_rgba.pixels().map(|p| p.0[3]).collect(),
    };
    let sam3_alpha_opt: Option<Vec<u8>> = match sam3_pawn_mask_path {
        Some(p) if Path::new(p).exists() => {
            Some(load_alpha_mask_in_bounds(p, generation_bounds_px, w, h)?)
        }
        _ => None,
    };

    let full_fg_alpha: Vec<u8> = match &sam3_alpha_opt {
        Some(sam3) => birefnet_alpha
            .iter()
            .zip(sam3.iter())
            .map(|(&b, &s)| (((b as u16) * (s as u16) + 127) / 255) as u8)
            .collect(),
        None => birefnet_alpha,
    };

    let full_fg_core = BinaryMask::from_raw_threshold(w, h, &full_fg_alpha, 120)?;
    let outside_band = allowed_band.subtract(poly_mask)?;
    let raw_cutout_core = full_fg_core.intersect(&outside_band)?;

    // Strip isolated tiny hair/noise dust speckles so they cannot inflate into lumpy halo blobs.
    let min_speckle = if w >= 256 && h >= 256 {
        ((w as usize) * (h as usize) / 45_000).max(16)
    } else {
        1
    };
    let mut cutout_core = raw_cutout_core.remove_small_components(min_speckle);

    // Clip shallow accidental micro-intrusions into neighbor panels based on penetration
    // depth along the breakout direction across all neighbor panels (preserving gutter-straddling
    // heads and narrow vertical sword/hair breakouts while clipping shallow border slivers).
    let mut clipped_neighbor_mask = BinaryMask::empty(w, h);
    if all_neighbors_mask.data.iter().any(|&v| v != 0)
        && cutout_core
            .data
            .iter()
            .zip(all_neighbors_mask.data.iter())
            .any(|(&c, &n)| c != 0 && n != 0)
    {
        let (mut px0, mut py0, mut px1, mut py1) = (w, h, 0u32, 0u32);
        for y in 0..h {
            let row = (y as usize) * (w as usize);
            for x in 0..w {
                if poly_mask.data[row + (x as usize)] != 0 {
                    px0 = px0.min(x);
                    py0 = py0.min(y);
                    px1 = px1.max(x);
                    py1 = py1.max(y);
                }
            }
        }
        let min_penetration_px = (w as f64) * 0.038;
        let border_guard_px = ((w as f64) * 0.003).round().max(2.0) as u32;
        let guarded_neighbors = all_neighbors_mask.dilate(border_guard_px);

        for comp in cutout_core.connected_components() {
            let mut n_min_x = w;
            let mut n_min_y = h;
            let mut n_max_x = 0u32;
            let mut n_max_y = 0u32;
            let mut n_sum_x = 0u64;
            let mut n_sum_y = 0u64;
            let mut n_count = 0u64;
            for &idx in &comp {
                if all_neighbors_mask.data[idx] != 0 {
                    let x = (idx % (w as usize)) as u32;
                    let y = (idx / (w as usize)) as u32;
                    n_min_x = n_min_x.min(x);
                    n_min_y = n_min_y.min(y);
                    n_max_x = n_max_x.max(x);
                    n_max_y = n_max_y.max(y);
                    n_sum_x += x as u64;
                    n_sum_y += y as u64;
                    n_count += 1;
                }
            }
            if n_count == 0 {
                continue;
            }
            let iw = (n_max_x - n_min_x + 1) as f64;
            let ih = (n_max_y - n_min_y + 1) as f64;
            let cx = (n_sum_x as f64) / (n_count as f64);
            let cy = (n_sum_y as f64) / (n_count as f64);
            let outside_y = cy < (py0 as f64) || cy > (py1 as f64);
            let outside_x = cx < (px0 as f64) || cx > (px1 as f64);
            let penetration_px = if outside_y && !outside_x {
                ih
            } else if outside_x && !outside_y {
                iw
            } else {
                iw.max(ih)
            };
            if penetration_px < min_penetration_px {
                for &idx in &comp {
                    if guarded_neighbors.data[idx] != 0 {
                        cutout_core.data[idx] = 0;
                        clipped_neighbor_mask.data[idx] = 255;
                    }
                }
            }
        }
    }

    let cutout_dist_sq = cutout_core.distance_squared_map();
    let has_cutout = cutout_core.data.iter().any(|&v| v != 0);

    // Build smooth 8-bit cutout alpha supported by a 3px envelope around the cleaned cutout core
    // (seam-bridging 2.5px inward across the panel border while suppressing removed speckles/clips).
    let mut render_cutout_alpha = vec![0u8; len];
    if has_cutout {
        for idx in 0..len {
            if allowed_band.data[idx] == 0 || clipped_neighbor_mask.data[idx] != 0 {
                continue;
            }
            let d2 = cutout_dist_sq[idx];
            if poly_mask.data[idx] == 0 {
                // Exterior: allow up to 3px soft anti-aliased edge ramp around cleaned core
                if d2 <= 9.0 {
                    render_cutout_alpha[idx] = full_fg_alpha[idx];
                }
            } else if d2 <= 6.25 {
                // Interior seam bridge (~2.5px) prevents any 1px hairline seam across knocked-out frames
                render_cutout_alpha[idx] = full_fg_alpha[idx];
            }
        }
    }
    let cutout_rgba = decontaminate_cutout_edge_rgb(art_rgba, &render_cutout_alpha);

    let mut frame_knockout_alpha = vec![0u8; len];
    let mut white_halo_alpha = vec![0u8; len];
    let mut has_knockout = false;
    if has_cutout && frame_knockout_halo_px > 0 {
        let r_f = frame_knockout_halo_px as f64;
        let max_d = r_f + 1.0;
        let max_d_sq = max_d * max_d;
        for idx in 0..len {
            let d2 = cutout_dist_sq[idx];
            if d2 > max_d_sq {
                continue;
            }
            let dist = d2.sqrt();
            let halo_cov = ((r_f + 0.85 - dist) / 1.35).clamp(0.0, 1.0);
            if halo_cov <= 0.0 {
                continue;
            }
            let ko_u8 = (halo_cov * 255.0).round() as u8;
            if ko_u8 > 0 {
                has_knockout = true;
                frame_knockout_alpha[idx] = ko_u8;
                // White halo strictly stays outside the owning panel interior and opaque subject core,
                // while sitting directly behind semi-transparent anti-aliased cutout edges.
                if poly_mask.data[idx] == 0 && full_fg_alpha[idx] < 236 {
                    white_halo_alpha[idx] = ko_u8;
                }
            }
        }
    }

    Ok(ComputedProtrusionLayers {
        cutout_rgba,
        frame_knockout_alpha,
        white_halo_alpha,
        has_knockout,
    })
}

pub fn render_preview_png(manifest: &PreviewManifest, out_path: &Path) -> Result<(), String> {
    let w = manifest.width_px.max(1);
    let h = manifest.height_px.max(1);
    let scale = w as f64;
    let mut canvas = RgbaImage::from_pixel(w, h, Rgba([255, 255, 255, 255]));

    // 1. Panel artworks clipped to polygon shapes (+ collect protrusion art/masks for preview parity)
    let mut preview_poly_masks: Vec<(String, Option<String>, Option<BinaryMask>)> =
        Vec::with_capacity(manifest.spec.panels.len());
    let mut preview_panel_arts: HashMap<String, ([f64; 4], RgbaImage)> = HashMap::new();

    for panel in &manifest.spec.panels {
        let Some(poly_px) = shape_to_polygon_px(&panel.shape, scale) else {
            preview_poly_masks.push((panel.id.clone(), panel.role.clone(), None));
            continue;
        };
        let bounds = polygon_bounds(&poly_px);
        let mut gen_bounds = bounds;
        if let Some(prot) = &panel.protrusion {
            let m = prot.overscan_margin * scale;
            if prot.allowed_edges.iter().any(|e| e == "left") {
                gen_bounds[0] -= m;
            }
            if prot.allowed_edges.iter().any(|e| e == "top") {
                gen_bounds[1] -= m;
            }
            if prot.allowed_edges.iter().any(|e| e == "right") {
                gen_bounds[2] += m;
            }
            if prot.allowed_edges.iter().any(|e| e == "bottom") {
                gen_bounds[3] += m;
            }
        }

        let poly_mask_opt = if panel.role.as_deref() == Some("figure") {
            None
        } else {
            Some(rasterize_polygon_mask_px(&poly_px, w, h)?)
        };

        if let Some(slot_id) = &panel.slot_id {
            if let Some(img_path) = manifest.slot_images.get(slot_id) {
                if Path::new(img_path).exists() {
                    let art = load_and_place_image_in_bounds(
                        img_path,
                        gen_bounds,
                        w,
                        h,
                        manifest.tone_mode,
                    )?;
                    if panel.role.as_deref() == Some("figure") {
                        composite_over(&mut canvas, &art);
                    } else if let Some(ref mask) = poly_mask_opt {
                        let clipped = apply_mask_to_rgba(&art, mask);
                        composite_over(&mut canvas, &clipped);
                        if panel.protrusion.is_some()
                            && manifest.protrusion_masks.contains_key(&panel.id)
                        {
                            preview_panel_arts.insert(panel.id.clone(), (gen_bounds, art));
                        }
                    }
                }
            }
        }
        preview_poly_masks.push((panel.id.clone(), panel.role.clone(), poly_mask_opt));
    }

    // 2. Panel frames & optional spatial wireframe gizmos (SVG -> resvg)
    let mut svg_parts = vec![format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}">"##
    )];

    for panel in &manifest.spec.panels {
        if let Some(poly_px) = shape_to_polygon_px(&panel.shape, scale) {
            if let Some(prot) = &panel.protrusion {
                let mut gb = polygon_bounds(&poly_px);
                let m = prot.overscan_margin * scale;
                if prot.allowed_edges.iter().any(|e| e == "left") {
                    gb[0] -= m;
                }
                if prot.allowed_edges.iter().any(|e| e == "top") {
                    gb[1] -= m;
                }
                if prot.allowed_edges.iter().any(|e| e == "right") {
                    gb[2] += m;
                }
                if prot.allowed_edges.iter().any(|e| e == "bottom") {
                    gb[3] += m;
                }
                if manifest.draw_wireframe {
                    svg_parts.push(format!(
                        r##"<rect x="{:.2}" y="{:.2}" width="{:.2}" height="{:.2}" fill="none" stroke="#f97316" stroke-width="1.5" stroke-dasharray="6 4"/>"##,
                        gb[0],
                        gb[1],
                        (gb[2] - gb[0]).max(1.0),
                        (gb[3] - gb[1]).max(1.0)
                    ));
                }
            }

            if panel.role.as_deref() != Some("figure") {
                let pts = poly_px
                    .iter()
                    .map(|p| format!("{:.2},{:.2}", p[0], p[1]))
                    .collect::<Vec<_>>()
                    .join(" ");
                let stroke_w = (0.0045 * scale).max(1.5);
                svg_parts.push(format!(
                    r##"<polygon points="{pts}" fill="none" stroke="#111827" stroke-width="{stroke_w:.2}"/>"##
                ));
            }
        }

        if manifest.draw_wireframe {
            for pawn in &panel.subjects {
                let x1 = pawn.bbox[0] * scale;
                let y1 = pawn.bbox[1] * scale;
                let bw = ((pawn.bbox[2] - pawn.bbox[0]) * scale).max(1.0);
                let bh = ((pawn.bbox[3] - pawn.bbox[1]) * scale).max(1.0);
                let cx = x1 + bw * 0.5;
                let cy = y1 + bh * 0.5;
                let (vx, vy) = facing_vec(&pawn.facing);
                let len = bw.min(bh) * 0.28;
                svg_parts.push(format!(
                    r##"<rect x="{x1:.2}" y="{y1:.2}" width="{bw:.2}" height="{bh:.2}" fill="rgba(37,99,235,0.08)" stroke="#2563eb" stroke-width="2"/>"##
                ));
                svg_parts.push(format!(
                    r##"<line x1="{cx:.2}" y1="{cy:.2}" x2="{:.2}" y2="{:.2}" stroke="#1d4ed8" stroke-width="2.5"/>"##,
                    cx + vx * len,
                    cy + vy * len
                ));
            }
            for pin in &panel.feedback_pins {
                if !pin.resolved {
                    svg_parts.push(format!(
                        r##"<circle cx="{:.2}" cy="{:.2}" r="5" fill="#dc2626"/>"##,
                        pin.position[0] * scale,
                        pin.position[1] * scale
                    ));
                }
            }
        }
    }

    if manifest.overlay_svg.is_none() {
        for balloon in &manifest.spec.balloons {
            svg_parts.push(format!(
                r##"<ellipse cx="{:.2}" cy="{:.2}" rx="{:.2}" ry="{:.2}" fill="#ffffff" stroke="#111827" stroke-width="2"/>"##,
                balloon.center[0] * scale,
                balloon.center[1] * scale,
                (balloon.size[0] * 0.5 * scale).max(1.0),
                (balloon.size[1] * 0.5 * scale).max(1.0),
            ));
        }
    }
    svg_parts.push("</svg>".to_string());
    let wireframe_rgba = rasterize_svg_rgba(&svg_parts.join("\n"), w, h)?;

    // 2b. Preview protrusion parity: when cached BiRefNet/SAM3 masks exist on disk,
    // knock out panel frames and composite white halo + smooth protrusion cutouts in preview too.
    let len = (w as usize).saturating_mul(h as usize);
    let mut preview_knockout_alpha = vec![0u8; len];
    let mut preview_white_halo_alpha = vec![0u8; len];
    let mut preview_cutouts: Vec<RgbaImage> = Vec::new();
    let mut has_preview_knockout = false;

    for (panel_idx, panel) in manifest.spec.panels.iter().enumerate() {
        let Some(prot) = &panel.protrusion else {
            continue;
        };
        let Some(mask_info) = manifest.protrusion_masks.get(&panel.id) else {
            continue;
        };
        let Some((gen_bounds, art_rgba)) = preview_panel_arts.get(&panel.id) else {
            continue;
        };
        let Some(poly_mask) = preview_poly_masks[panel_idx].2.as_ref() else {
            continue;
        };
        let mut all_neighbors = BinaryMask::empty(w, h);
        for (other_id, other_role, other_poly_opt) in &preview_poly_masks {
            if other_id == &panel.id || other_role.as_deref() == Some("figure") {
                continue;
            }
            if let Some(other_poly) = other_poly_opt {
                for (dst, &src) in all_neighbors.data.iter_mut().zip(other_poly.data.iter()) {
                    if src != 0 {
                        *dst = 255;
                    }
                }
            }
        }
        let halo_px = mask_info
            .frame_knockout_halo_px
            .unwrap_or_else(|| (prot.frame_knockout_halo * scale).round().max(2.0) as u32);
        let computed = compute_protrusion_layers(
            w,
            h,
            art_rgba,
            poly_mask,
            &all_neighbors,
            *gen_bounds,
            *gen_bounds,
            halo_px,
            mask_info.birefnet_mask_path.as_deref(),
            mask_info.sam3_pawn_mask_path.as_deref(),
        )?;
        if computed.has_knockout {
            has_preview_knockout = true;
            for i in 0..len {
                preview_knockout_alpha[i] =
                    preview_knockout_alpha[i].max(computed.frame_knockout_alpha[i]);
                preview_white_halo_alpha[i] =
                    preview_white_halo_alpha[i].max(computed.white_halo_alpha[i]);
            }
        }
        preview_cutouts.push(computed.cutout_rgba);
    }

    if has_preview_knockout {
        let mut halo_layer = RgbaImage::new(w, h);
        for y in 0..h {
            let row = (y as usize) * (w as usize);
            for x in 0..w {
                let a = preview_white_halo_alpha[row + (x as usize)];
                if a > 0 {
                    halo_layer.put_pixel(x, y, Rgba([255, 255, 255, a]));
                }
            }
        }
        composite_over(&mut canvas, &halo_layer);
        let inv_ko: Vec<u8> = preview_knockout_alpha.iter().map(|&v| 255 - v).collect();
        let masked_frames = apply_alpha_mask_to_rgba(&wireframe_rgba, &inv_ko);
        composite_over(&mut canvas, &masked_frames);
    } else {
        composite_over(&mut canvas, &wireframe_rgba);
    }
    for cutout in &preview_cutouts {
        composite_over(&mut canvas, cutout);
    }

    // 3. SFX RGBA overlays
    for sfx in &manifest.spec.sfx {
        if let Some(asset_path) = &sfx.rendered_asset_path {
            if Path::new(asset_path).exists() {
                let bounds = [
                    (sfx.center[0] - sfx.size[0] * 0.5) * scale,
                    (sfx.center[1] - sfx.size[1] * 0.5) * scale,
                    (sfx.center[0] + sfx.size[0] * 0.5) * scale,
                    (sfx.center[1] + sfx.size[1] * 0.5) * scale,
                ];
                let sfx_layer =
                    load_and_place_image_in_bounds(asset_path, bounds, w, h, ToneMode::Color)?;
                composite_over(&mut canvas, &sfx_layer);
            }
        }
    }

    // 4. Optional pre-built balloons + fontkit texts SVG overlay
    if let Some(overlay) = &manifest.overlay_svg {
        let overlay_rgba = rasterize_svg_rgba(overlay, w, h)?;
        composite_over(&mut canvas, &overlay_rgba);
    }

    canvas
        .save(out_path)
        .map_err(|e| format!("Failed to save preview PNG: {e}"))?;
    Ok(())
}

fn facing_vec(facing: &str) -> (f64, f64) {
    let d = std::f64::consts::FRAC_1_SQRT_2;
    match facing {
        "N" => (0.0, -1.0),
        "NE" => (d, -d),
        "E" => (1.0, 0.0),
        "SE" => (d, d),
        "S" => (0.0, 1.0),
        "SW" => (-d, d),
        "W" => (-1.0, 0.0),
        "NW" => (-d, -d),
        _ => (0.0, 1.0),
    }
}

// --- 5-Layer PhotoCraft PSD Export Manifest (ADR-008) ---

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PsdExportManifest {
    pub width_px: u32,
    pub height_px: u32,
    pub dpi: u32,
    #[serde(default)]
    pub tone_mode: ToneMode,
    #[serde(default)]
    pub panels: Vec<PsdPanelSpec>,
    #[serde(default)]
    pub sfx_items: Vec<PsdSfxSpec>,
    #[serde(default)]
    pub balloons: Vec<PsdBalloonSpec>,
    #[serde(default)]
    pub texts: Vec<PsdTextSpec>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PsdPanelSpec {
    pub id: String,
    pub polygon_points_px: Vec<[f64; 2]>,
    pub generation_bounds_px: [f64; 4],
    #[serde(default)]
    pub art_image_path: Option<String>,
    #[serde(default)]
    pub frame_stroke_svg: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub protrusion: Option<PsdProtrusionSpec>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PsdProtrusionSpec {
    pub allowed_bounds_px: [f64; 4],
    pub frame_knockout_halo_px: u32,
    #[serde(default)]
    pub birefnet_mask_path: Option<String>,
    #[serde(default)]
    pub sam3_pawn_mask_path: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PsdSfxSpec {
    pub id: String,
    pub bounds_px: [f64; 4],
    #[serde(default)]
    pub image_path: Option<String>,
    #[serde(default)]
    pub glyph_svg: Option<String>,
    #[serde(default = "default_white_hex")]
    pub halo_color: String,
    #[serde(default)]
    pub halo_radius_px: u32,
    #[serde(default)]
    pub halo_style: SfxHaloStyle,
    #[serde(default = "default_true")]
    pub allow_auto_invert: bool,
}

fn default_white_hex() -> String {
    "#ffffff".to_string()
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PsdBalloonSpec {
    pub id: String,
    pub fill_svg: String,
    pub stroke_svg: String,
    #[serde(default)]
    pub tail_svg: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PsdTextSpec {
    pub id: String,
    pub glyph_svg: String,
}

/// Composes the ADR-008 5-layer manga page (`Texts`, `Balloons`, `SFX_and_Figures`,
/// `Panel_Frames`, `Panels` + `Paper`) and returns both the flattened RGBA composite and
/// the top-to-bottom PSD layer tree.
fn compose_five_layer_document(
    manifest: &PsdExportManifest,
) -> Result<(RgbaImage, Vec<PsdNode>), String> {
    let w = manifest.width_px.max(1);
    let h = manifest.height_px.max(1);
    let paper_rgba = RgbaImage::from_pixel(w, h, Rgba([255, 255, 255, 255]));
    let mut merged = paper_rgba.clone();

    // --- 5. Panels (each panel is a Normal group with polygon layer mask + full overscan art) ---
    let mut panel_group_nodes: Vec<PsdNode> = Vec::new();
    let mut sfx_and_figure_nodes: Vec<PsdNode> = Vec::new();
    let mut frame_nodes: Vec<PsdNode> = Vec::new();

    let len = (w as usize).saturating_mul(h as usize);
    let mut total_frame_knockout_alpha = vec![0u8; len];
    let mut total_white_halo_alpha = vec![0u8; len];
    let mut has_any_knockout = false;

    // Precompute polygon masks for all non-figure panels so protrusion micro-intrusion
    // detection can inspect neighbor panel interiors before emitting white knockout halos.
    let mut precomputed_poly_masks: Vec<(String, Option<String>, Option<BinaryMask>)> =
        Vec::with_capacity(manifest.panels.len());
    for panel in &manifest.panels {
        if panel.role.as_deref() == Some("figure") {
            precomputed_poly_masks.push((panel.id.clone(), panel.role.clone(), None));
        } else {
            let pm = rasterize_polygon_mask_px(&panel.polygon_points_px, w, h)?;
            precomputed_poly_masks.push((panel.id.clone(), panel.role.clone(), Some(pm)));
        }
    }

    for (panel_idx, panel) in manifest.panels.iter().enumerate() {
        let art_rgba = match &panel.art_image_path {
            Some(path) if Path::new(path).exists() => load_and_place_image_in_bounds(
                path,
                panel.generation_bounds_px,
                w,
                h,
                manifest.tone_mode,
            )?,
            _ => {
                // Light neutral placeholder inside generation bounds if no artwork exists yet
                let mut placeholder = RgbaImage::new(w, h);
                let rect = rasterize_rect_mask_px(panel.generation_bounds_px, w, h);
                for y in 0..h {
                    for x in 0..w {
                        if rect.get(x, y) {
                            placeholder.put_pixel(x, y, Rgba([244, 246, 250, 255]));
                        }
                    }
                }
                placeholder
            }
        };

        if panel.role.as_deref() == Some("figure") {
            let figure_rgba = if let Some(prot) = &panel.protrusion {
                if let Some(p) = &prot.birefnet_mask_path {
                    if Path::new(p).exists() {
                        let fg_alpha =
                            load_alpha_mask_in_bounds(p, panel.generation_bounds_px, w, h)?;
                        decontaminate_cutout_edge_rgb(&art_rgba, &fg_alpha)
                    } else {
                        art_rgba
                    }
                } else {
                    art_rgba
                }
            } else {
                art_rgba
            };
            composite_over(&mut merged, &figure_rgba);
            sfx_and_figure_nodes.push(PsdNode::PixelLayer {
                name: format!("figure_{}", panel.id),
                top: 0,
                left: 0,
                image: figure_rgba,
                mask: None,
                visible: true,
                opacity: 255,
            });
            continue;
        }

        let poly_mask = precomputed_poly_masks[panel_idx]
            .2
            .as_ref()
            .cloned()
            .unwrap_or_else(|| BinaryMask::empty(w, h));
        let clipped_art = apply_mask_to_rgba(&art_rgba, &poly_mask);
        composite_over(&mut merged, &clipped_art);

        // Panel folder itself holds polygon layer mask (`default_color = 0`, clipped outside)
        panel_group_nodes.push(PsdNode::Group {
            name: format!("panel_{}", panel.id),
            mask: Some(LayerMaskSpec::from_binary_mask(&poly_mask, 0)),
            visible: true,
            opacity: 255,
            children: vec![PsdNode::PixelLayer {
                name: format!("art_{}", panel.id),
                top: 0,
                left: 0,
                image: art_rgba.clone(),
                mask: None,
                visible: true,
                opacity: 255,
            }],
        });

        // Partial breakout (`protrusion`): smooth 8-bit BiRefNet/SAM3 matte + SDF anti-aliased halo
        if let Some(prot) = &panel.protrusion {
            let mut all_neighbors = BinaryMask::empty(w, h);
            for (other_id, other_role, other_poly_opt) in &precomputed_poly_masks {
                if other_id == &panel.id || other_role.as_deref() == Some("figure") {
                    continue;
                }
                if let Some(other_poly) = other_poly_opt {
                    for (dst, &src) in all_neighbors.data.iter_mut().zip(other_poly.data.iter()) {
                        if src != 0 {
                            *dst = 255;
                        }
                    }
                }
            }

            let computed = compute_protrusion_layers(
                w,
                h,
                &art_rgba,
                &poly_mask,
                &all_neighbors,
                prot.allowed_bounds_px,
                panel.generation_bounds_px,
                prot.frame_knockout_halo_px,
                prot.birefnet_mask_path.as_deref(),
                prot.sam3_pawn_mask_path.as_deref(),
            )?;

            if computed.has_knockout {
                has_any_knockout = true;
                for i in 0..len {
                    total_frame_knockout_alpha[i] =
                        total_frame_knockout_alpha[i].max(computed.frame_knockout_alpha[i]);
                    total_white_halo_alpha[i] =
                        total_white_halo_alpha[i].max(computed.white_halo_alpha[i]);
                }
            }
            sfx_and_figure_nodes.push(PsdNode::PixelLayer {
                name: format!("protrusion_{}", panel.id),
                top: 0,
                left: 0,
                image: computed.cutout_rgba,
                mask: None,
                visible: true,
                opacity: 255,
            });
        }
    }

    // --- 4. Panel_Frames (independent frame strokes + non-destructive 8-bit knockout layer mask & anti-aliased white halo) ---
    let frame_knockout_alpha_inv: Option<Vec<u8>> = if has_any_knockout {
        // White (255) keeps frame visible; Black (0) non-destructively knocks out halo intersection (smooth 8-bit AA)
        Some(total_frame_knockout_alpha.iter().map(|&v| 255 - v).collect())
    } else {
        None
    };

    if has_any_knockout {
        let mut halo_layer = RgbaImage::new(w, h);
        for y in 0..h {
            let row = (y as usize) * (w as usize);
            for x in 0..w {
                let a = total_white_halo_alpha[row + (x as usize)];
                if a > 0 {
                    halo_layer.put_pixel(x, y, Rgba([255, 255, 255, a]));
                }
            }
        }
        composite_over(&mut merged, &halo_layer);
        frame_nodes.push(PsdNode::PixelLayer {
            name: "frame_knockout_halo".to_string(),
            top: 0,
            left: 0,
            image: halo_layer,
            mask: None,
            visible: true,
            opacity: 255,
        });
    }

    let mut frame_stroke_combined = RgbaImage::new(w, h);
    for panel in &manifest.panels {
        if panel.role.as_deref() == Some("figure") {
            continue;
        }
        let stroke_svg = if let Some(custom) = &panel.frame_stroke_svg {
            custom.clone()
        } else {
            let pts = panel
                .polygon_points_px
                .iter()
                .map(|p| format!("{:.2},{:.2}", p[0], p[1]))
                .collect::<Vec<_>>()
                .join(" ");
            let sw = ((w as f64) * 0.0045).max(2.0);
            format!(
                r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}"><polygon points="{pts}" fill="none" stroke="#000000" stroke-width="{sw:.2}"/></svg>"##
            )
        };
        let stroke_rgba = rasterize_svg_rgba(&stroke_svg, w, h)?;
        composite_over(&mut frame_stroke_combined, &stroke_rgba);
    }

    if let Some(ref mask_alpha) = frame_knockout_alpha_inv {
        let masked_frames = apply_alpha_mask_to_rgba(&frame_stroke_combined, mask_alpha);
        composite_over(&mut merged, &masked_frames);
    } else {
        composite_over(&mut merged, &frame_stroke_combined);
    }

    frame_nodes.insert(
        0,
        PsdNode::PixelLayer {
            name: "panel_frames_strokes".to_string(),
            top: 0,
            left: 0,
            image: frame_stroke_combined,
            mask: frame_knockout_alpha_inv.map(|data| LayerMaskSpec {
                top: 0,
                left: 0,
                bottom: h as i32,
                right: w as i32,
                default_color: 255,
                data,
            }),
            visible: true,
            opacity: 255,
        },
    );

    // --- 3. SFX_and_Figures (composite protrusions + RGBA SFX over merged) ---
    for node in &sfx_and_figure_nodes {
        if let PsdNode::PixelLayer { image, .. } = node {
            composite_over(&mut merged, image);
        }
    }

    let sfx_tone_mode = match manifest.tone_mode {
        ToneMode::Color => ToneMode::Color,
        ToneMode::Grayscale | ToneMode::Halftone => ToneMode::Grayscale,
    };

    for sfx in &manifest.sfx_items {
        let mut sfx_rgba = if let Some(img_path) = &sfx.image_path {
            if Path::new(img_path).exists() {
                load_and_place_image_in_bounds(img_path, sfx.bounds_px, w, h, sfx_tone_mode)?
            } else {
                RgbaImage::new(w, h)
            }
        } else if let Some(svg) = &sfx.glyph_svg {
            let backdrop_luma = sample_mean_luma_in_bounds(&merged, sfx.bounds_px);
            let mut rendered = render_sfx_rgba_from_svg_styled(
                svg,
                w,
                h,
                &sfx.halo_color,
                sfx.halo_radius_px,
                sfx.halo_style,
                Some(backdrop_luma),
                sfx.allow_auto_invert,
            )?;
            if sfx_tone_mode != ToneMode::Color {
                apply_tone_mode(&mut rendered, sfx_tone_mode);
            }
            rendered
        } else {
            RgbaImage::new(w, h)
        };
        if sfx_tone_mode != ToneMode::Color && sfx.image_path.is_none() && sfx.glyph_svg.is_none() {
            apply_tone_mode(&mut sfx_rgba, sfx_tone_mode);
        }
        composite_over(&mut merged, &sfx_rgba);
        sfx_and_figure_nodes.insert(
            0,
            PsdNode::PixelLayer {
                name: format!("sfx_{}", sfx.id),
                top: 0,
                left: 0,
                image: sfx_rgba,
                mask: None,
                visible: true,
                opacity: 255,
            },
        );
    }

    // --- 2. Balloons (independent fill, stroke, and tail layers per balloon) ---
    let mut balloon_nodes: Vec<PsdNode> = Vec::new();
    for balloon in &manifest.balloons {
        let fill_rgba = rasterize_svg_rgba(&balloon.fill_svg, w, h)?;
        let stroke_rgba = rasterize_svg_rgba(&balloon.stroke_svg, w, h)?;
        let tail_rgba = match &balloon.tail_svg {
            Some(tsvg) if !tsvg.trim().is_empty() => Some(rasterize_svg_rgba(tsvg, w, h)?),
            _ => None,
        };
        // Composite order: tail -> fill -> stroke
        if let Some(ref t) = tail_rgba {
            composite_over(&mut merged, t);
        }
        composite_over(&mut merged, &fill_rgba);
        composite_over(&mut merged, &stroke_rgba);

        // Top-to-bottom layer ordering inside `Balloons` group: stroke over fill over tail
        balloon_nodes.push(PsdNode::PixelLayer {
            name: format!("balloon_{}_stroke", balloon.id),
            top: 0,
            left: 0,
            image: stroke_rgba,
            mask: None,
            visible: true,
            opacity: 255,
        });
        balloon_nodes.push(PsdNode::PixelLayer {
            name: format!("balloon_{}_fill", balloon.id),
            top: 0,
            left: 0,
            image: fill_rgba,
            mask: None,
            visible: true,
            opacity: 255,
        });
        if let Some(t) = tail_rgba {
            balloon_nodes.push(PsdNode::PixelLayer {
                name: format!("balloon_{}_tail", balloon.id),
                top: 0,
                left: 0,
                image: t,
                mask: None,
                visible: true,
                opacity: 255,
            });
        }
    }

    // --- 1. Texts (high-res rasterized individual dialogue layers from fontkit glyph SVGs) ---
    let mut text_nodes: Vec<PsdNode> = Vec::new();
    for text_item in &manifest.texts {
        let text_rgba = rasterize_svg_rgba(&text_item.glyph_svg, w, h)?;
        composite_over(&mut merged, &text_rgba);
        text_nodes.push(PsdNode::PixelLayer {
            name: format!("text_{}", text_item.id),
            top: 0,
            left: 0,
            image: text_rgba,
            mask: None,
            visible: true,
            opacity: 255,
        });
    }

    // Assemble top-to-bottom 5-layer PhotoCraft PSD tree + Paper
    let top_to_bottom = vec![
        PsdNode::Group {
            name: "Texts".to_string(),
            children: text_nodes,
            mask: None,
            visible: true,
            opacity: 255,
        },
        PsdNode::Group {
            name: "Balloons".to_string(),
            children: balloon_nodes,
            mask: None,
            visible: true,
            opacity: 255,
        },
        PsdNode::Group {
            name: "SFX_and_Figures".to_string(),
            children: sfx_and_figure_nodes,
            mask: None,
            visible: true,
            opacity: 255,
        },
        PsdNode::Group {
            name: "Panel_Frames".to_string(),
            children: frame_nodes,
            mask: None,
            visible: true,
            opacity: 255,
        },
        PsdNode::Group {
            name: "Panels".to_string(),
            children: panel_group_nodes,
            mask: None,
            visible: true,
            opacity: 255,
        },
        PsdNode::PixelLayer {
            name: "Paper".to_string(),
            top: 0,
            left: 0,
            image: paper_rgba,
            mask: None,
            visible: true,
            opacity: 255,
        },
    ];

    Ok((merged, top_to_bottom))
}

/// Builds the ADR-008 PhotoCraft-compatible 5-layer PSD (`Texts`, `Balloons`,
/// `SFX_and_Figures`, `Panel_Frames`, `Panels` + `Paper`) and writes it to `out_psd_path`.
pub fn export_psd_from_manifest(
    manifest: &PsdExportManifest,
    out_psd_path: &Path,
    merged_png_path: Option<&Path>,
) -> Result<(), String> {
    let w = manifest.width_px.max(1);
    let h = manifest.height_px.max(1);
    let (merged, top_to_bottom) = compose_five_layer_document(manifest)?;

    let psd_bytes = write_psd_bytes(w, h, manifest.dpi, &top_to_bottom, &merged)?;
    fs::write(out_psd_path, psd_bytes).map_err(|e| format!("Failed to write PSD file: {e}"))?;

    if let Some(png_out) = merged_png_path {
        merged
            .save(png_out)
            .map_err(|e| format!("Failed to write merged PNG preview: {e}"))?;
    }
    Ok(())
}

/// Renders the final reader-facing 5-layer merged PNG directly from a `PsdExportManifest`
/// (with zero debug wireframes and without paying PSD serialization overhead).
pub fn render_merged_png_from_manifest(
    manifest: &PsdExportManifest,
    out_png_path: &Path,
) -> Result<(), String> {
    let (merged, _tree) = compose_five_layer_document(manifest)?;
    merged
        .save(out_png_path)
        .map_err(|e| format!("Failed to write merged PNG: {e}"))?;
    Ok(())
}

// --- 2-Stage SFX RGBA CLI Manifest ---

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SfxRgbaManifest {
    pub stage: String, // "draft" | "clean"
    pub width_px: u32,
    pub height_px: u32,
    #[serde(default)]
    pub glyph_svg: Option<String>,
    #[serde(default)]
    pub source_image_path: Option<String>,
    #[serde(default = "default_white_hex")]
    pub halo_color: String,
    #[serde(default)]
    pub halo_radius_px: u32,
    #[serde(default)]
    pub halo_style: SfxHaloStyle,
    #[serde(default)]
    pub backdrop_luma: Option<f32>,
    #[serde(default)]
    pub backdrop_image_path: Option<String>,
    #[serde(default)]
    pub backdrop_sample_norm_bounds: Option<[f64; 4]>,
    #[serde(default = "default_true")]
    pub allow_auto_invert: bool,
}

pub fn render_sfx_rgba_from_manifest(
    manifest: &SfxRgbaManifest,
    out_png_path: &Path,
) -> Result<(), String> {
    let w = manifest.width_px.max(1);
    let h = manifest.height_px.max(1);
    let _ = parse_hex_rgb(&manifest.halo_color);
    let resolved_backdrop_luma = if manifest.backdrop_luma.is_some() {
        manifest.backdrop_luma
    } else if let Some(bg_path) = manifest.backdrop_image_path.as_deref() {
        if Path::new(bg_path).exists() {
            if let Ok(bg_img) = image::open(bg_path) {
                let bg_rgba = bg_img.to_rgba8();
                let (bw, bh) = bg_rgba.dimensions();
                let norm = manifest
                    .backdrop_sample_norm_bounds
                    .unwrap_or([0.0, 0.0, 1.0, 1.0]);
                let sample_bounds = [
                    norm[0].clamp(0.0, 1.0) * (bw as f64),
                    norm[1].clamp(0.0, 1.0) * (bh as f64),
                    norm[2].clamp(0.0, 1.0) * (bw as f64),
                    norm[3].clamp(0.0, 1.0) * (bh as f64),
                ];
                Some(sample_mean_luma_in_bounds(&bg_rgba, sample_bounds))
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };

    let out_img = if manifest.stage == "clean" {
        let src_path = manifest
            .source_image_path
            .as_deref()
            .ok_or_else(|| "clean stage requires sourceImagePath".to_string())?;
        let src = image::open(src_path)
            .map_err(|e| format!("Failed to open SFX image '{src_path}': {e}"))?
            .to_rgba8();
        let resized = if src.dimensions() != (w, h) {
            image::imageops::resize(&src, w, h, FilterType::Lanczos3)
        } else {
            src
        };
        render_sfx_rgba_from_stylized_image_styled(
            &resized,
            &manifest.halo_color,
            manifest.halo_radius_px,
            manifest.halo_style,
            resolved_backdrop_luma,
            manifest.allow_auto_invert,
        )?
    } else {
        let svg = manifest
            .glyph_svg
            .as_deref()
            .ok_or_else(|| "draft stage requires glyphSvg".to_string())?;
        render_sfx_rgba_from_svg_styled(
            svg,
            w,
            h,
            &manifest.halo_color,
            manifest.halo_radius_px,
            manifest.halo_style,
            resolved_backdrop_luma,
            manifest.allow_auto_invert,
        )?
    };
    out_img
        .save(out_png_path)
        .map_err(|e| format!("Failed to save SFX RGBA PNG: {e}"))?;
    Ok(())
}

/// Computes `MaskStats` from a grayscale/RGBA mask PNG file.
pub fn compute_mask_stats_from_file(path: &Path) -> Result<MaskStats, String> {
    let img = image::open(path)
        .map_err(|e| format!("Failed to open mask PNG '{}': {e}", path.display()))?
        .to_luma8();
    let mask = BinaryMask::from_gray_image(&img, 128);
    Ok(mask.stats())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    #[test]
    fn protrusion_halo_never_slices_interior_subject_at_border_seam() {
        let tmp = env::temp_dir().join(format!(
            "guruguru_protrusion_seam_{}",
            std::process::id()
        ));
        let _ = fs::create_dir_all(&tmp);
        let art_path = tmp.join("art.png");
        let mask_path = tmp.join("fg_mask.png");

        // 80x80 artwork: dark crimson subject spanning x=30..50, y=5..75 (crosses top border y=25)
        let mut art = RgbaImage::from_pixel(80, 80, Rgba([40, 40, 60, 255]));
        let mut fg = image::GrayImage::from_pixel(80, 80, image::Luma([0]));
        for y in 5..75 {
            for x in 30..50 {
                art.put_pixel(x, y, Rgba([180, 20, 30, 255]));
                fg.put_pixel(x, y, image::Luma([255]));
            }
        }
        art.save(&art_path).unwrap();
        fg.save(&mask_path).unwrap();

        let manifest = PsdExportManifest {
            width_px: 100,
            height_px: 100,
            dpi: 350,
            tone_mode: ToneMode::Color,
            panels: vec![PsdPanelSpec {
                id: "p_hero".to_string(),
                polygon_points_px: vec![
                    [10.0, 35.0],
                    [90.0, 35.0],
                    [90.0, 90.0],
                    [10.0, 90.0],
                ],
                generation_bounds_px: [10.0, 10.0, 90.0, 90.0],
                art_image_path: Some(art_path.to_string_lossy().to_string()),
                frame_stroke_svg: None,
                role: None,
                protrusion: Some(PsdProtrusionSpec {
                    allowed_bounds_px: [10.0, 10.0, 90.0, 90.0],
                    frame_knockout_halo_px: 8,
                    birefnet_mask_path: Some(mask_path.to_string_lossy().to_string()),
                    sam3_pawn_mask_path: None,
                }),
            }],
            sfx_items: vec![],
            balloons: vec![],
            texts: vec![],
        };

        let (merged, _tree) = compose_five_layer_document(&manifest).unwrap();
        // Subject spans x=40..60 in page coordinates (10 + 30..50), y=15..85 across border y=35.
        // At y=34 (outside), y=35 (border seam), y=37 and y=40 (inside panel within halo=8px),
        // the subject pixel at x=50 MUST stay crimson — NEVER sliced by a white halo stripe!
        for y in [20u32, 34, 35, 36, 38, 41] {
            let px = merged.get_pixel(50, y).0;
            assert!(
                px[0] > 140 && px[1] < 60 && px[2] < 60,
                "Expected unbroken crimson subject at (50, {y}), got RGBA={px:?}"
            );
        }
        // Outside the subject on the exterior side (x=37, y=25 — 3px left of x=40, inside halo=8px),
        // white knockout halo should be white.
        let halo_px = merged.get_pixel(37, 25).0;
        assert_eq!(halo_px, [255, 255, 255, 255]);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn protrusion_clips_shallow_micro_intrusion_into_neighbor_panel_but_keeps_gutter_breakout() {
        let tmp = env::temp_dir().join(format!(
            "guruguru_protrusion_micro_{}",
            std::process::id()
        ));
        let _ = fs::create_dir_all(&tmp);
        let top_art_path = tmp.join("top_art.png");
        let bot_art_path = tmp.join("bot_art.png");
        let bot_mask_path = tmp.join("bot_fg.png");

        // Canvas 200x200:
        // Upper panel y=10..80 (solid navy blue), gutter y=80..90 (10px),
        // Lower panel y=90..190, overscan top starts at y=74 (pokes 6px into upper panel = 3% of width < 4.5%).
        let top_art = RgbaImage::from_pixel(160, 70, Rgba([20, 40, 120, 255]));
        top_art.save(&top_art_path).unwrap();

        let mut bot_art = RgbaImage::from_pixel(160, 116, Rgba([50, 50, 50, 255]));
        let mut bot_fg = image::GrayImage::from_pixel(160, 116, image::Luma([0]));
        // Narrow ear tip pokes from y=0..116 (page y=74..190) at x=75..85 (page x=95..105)
        for y in 0..116 {
            for x in 75..85 {
                bot_art.put_pixel(x, y, Rgba([220, 30, 30, 255]));
                bot_fg.put_pixel(x, y, image::Luma([255]));
            }
        }
        bot_art.save(&bot_art_path).unwrap();
        bot_fg.save(&bot_mask_path).unwrap();

        let manifest = PsdExportManifest {
            width_px: 200,
            height_px: 200,
            dpi: 350,
            tone_mode: ToneMode::Color,
            panels: vec![
                PsdPanelSpec {
                    id: "upper".to_string(),
                    polygon_points_px: vec![
                        [20.0, 10.0],
                        [180.0, 10.0],
                        [180.0, 80.0],
                        [20.0, 80.0],
                    ],
                    generation_bounds_px: [20.0, 10.0, 180.0, 80.0],
                    art_image_path: Some(top_art_path.to_string_lossy().to_string()),
                    frame_stroke_svg: None,
                    role: None,
                    protrusion: None,
                },
                PsdPanelSpec {
                    id: "lower".to_string(),
                    polygon_points_px: vec![
                        [20.0, 90.0],
                        [180.0, 90.0],
                        [180.0, 190.0],
                        [20.0, 190.0],
                    ],
                    generation_bounds_px: [20.0, 74.0, 180.0, 190.0],
                    art_image_path: Some(bot_art_path.to_string_lossy().to_string()),
                    frame_stroke_svg: None,
                    role: None,
                    protrusion: Some(PsdProtrusionSpec {
                        allowed_bounds_px: [20.0, 74.0, 180.0, 190.0],
                        frame_knockout_halo_px: 4,
                        birefnet_mask_path: Some(bot_mask_path.to_string_lossy().to_string()),
                        sam3_pawn_mask_path: None,
                    }),
                },
            ],
            sfx_items: vec![],
            balloons: vec![],
            texts: vec![],
        };

        let (merged, _tree) = compose_five_layer_document(&manifest).unwrap();
        // Inside upper panel at (100, 76), the micro-intrusion MUST be clipped so upper panel stays navy blue!
        let upper_px = merged.get_pixel(100, 76).0;
        assert!(
            upper_px[2] > 90 && upper_px[0] < 60,
            "Expected clipped upper panel navy pixel at (100, 76), got {upper_px:?}"
        );
        // Inside gutter at (100, 85), the breakout crimson subject MUST still appear!
        let gutter_px = merged.get_pixel(100, 85).0;
        assert!(
            gutter_px[0] > 180 && gutter_px[2] < 60,
            "Expected crimson breakout in gutter at (100, 85), got {gutter_px:?}"
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn protrusion_preserves_intentional_deep_cross_panel_breakout() {
        let tmp = env::temp_dir().join(format!(
            "guruguru_protrusion_deep_{}",
            std::process::id()
        ));
        let _ = fs::create_dir_all(&tmp);
        let top_art_path = tmp.join("top_art.png");
        let bot_art_path = tmp.join("bot_art.png");
        let bot_mask_path = tmp.join("bot_fg.png");

        let top_art = RgbaImage::from_pixel(160, 70, Rgba([20, 40, 120, 255]));
        top_art.save(&top_art_path).unwrap();

        // Deep overscan y=45..190 (pokes 35px into upper panel = 17.5% width, width 40px -> >12% upper area)
        let mut bot_art = RgbaImage::from_pixel(160, 145, Rgba([50, 50, 50, 255]));
        let mut bot_fg = image::GrayImage::from_pixel(160, 145, image::Luma([0]));
        for y in 0..145 {
            for x in 60..100 {
                bot_art.put_pixel(x, y, Rgba([220, 30, 30, 255]));
                bot_fg.put_pixel(x, y, image::Luma([255]));
            }
        }
        bot_art.save(&bot_art_path).unwrap();
        bot_fg.save(&bot_mask_path).unwrap();

        let manifest = PsdExportManifest {
            width_px: 200,
            height_px: 200,
            dpi: 350,
            tone_mode: ToneMode::Color,
            panels: vec![
                PsdPanelSpec {
                    id: "upper".to_string(),
                    polygon_points_px: vec![
                        [20.0, 10.0],
                        [180.0, 10.0],
                        [180.0, 80.0],
                        [20.0, 80.0],
                    ],
                    generation_bounds_px: [20.0, 10.0, 180.0, 80.0],
                    art_image_path: Some(top_art_path.to_string_lossy().to_string()),
                    frame_stroke_svg: None,
                    role: None,
                    protrusion: None,
                },
                PsdPanelSpec {
                    id: "lower".to_string(),
                    polygon_points_px: vec![
                        [20.0, 90.0],
                        [180.0, 90.0],
                        [180.0, 190.0],
                        [20.0, 190.0],
                    ],
                    generation_bounds_px: [20.0, 45.0, 180.0, 190.0],
                    art_image_path: Some(bot_art_path.to_string_lossy().to_string()),
                    frame_stroke_svg: None,
                    role: None,
                    protrusion: Some(PsdProtrusionSpec {
                        allowed_bounds_px: [20.0, 45.0, 180.0, 190.0],
                        frame_knockout_halo_px: 4,
                        birefnet_mask_path: Some(bot_mask_path.to_string_lossy().to_string()),
                        sam3_pawn_mask_path: None,
                    }),
                },
            ],
            sfx_items: vec![],
            balloons: vec![],
            texts: vec![],
        };

        let (merged, _tree) = compose_five_layer_document(&manifest).unwrap();
        // Bold deep breakout at (100, 60) inside upper panel MUST stay crimson!
        let deep_px = merged.get_pixel(100, 60).0;
        assert!(
            deep_px[0] > 180 && deep_px[2] < 60,
            "Expected bold deep crimson breakout at (100, 60), got {deep_px:?}"
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn sfx_thin_invert_and_soft_glow_produce_smooth_dark_backdrop_halos() {
        let mut glyph_fg = RgbaImage::new(64, 64);
        for y in 24..40 {
            for x in 24..40 {
                glyph_fg.put_pixel(x, y, Rgba([10, 10, 10, 255]));
            }
        }
        let soft = crate::postprocess::apply_styled_halo_to_sfx(
            &glyph_fg,
            "#38bdf8",
            8,
            SfxHaloStyle::SoftGlow,
            Some(20.0),
            true,
        )
        .unwrap();
        // Pixel right outside foreground should have smooth partial alpha (< 255, > 0)
        let near_px = soft.get_pixel(20, 32).0;
        assert!(near_px[3] > 0 && near_px[3] < 255, "soft glow alpha={}", near_px[3]);

        // Auto on dark backdrop (< 100 luma) should invert dark ink to bright halo color
        let inverted = crate::postprocess::apply_styled_halo_to_sfx(
            &glyph_fg,
            "#ffffff",
            8,
            SfxHaloStyle::Auto,
            Some(25.0),
            true,
        )
        .unwrap();
        let center_px = inverted.get_pixel(32, 32).0;
        assert_eq!(center_px, [255, 255, 255, 255]);
        // Inner dark rim 2px outside center box should be dark, NOT flat white sticker
        let rim_px = inverted.get_pixel(22, 32).0;
        assert!(rim_px[0] < 40 && rim_px[3] > 150, "expected thin dark rim, got {rim_px:?}");
    }

    #[test]
    fn protrusion_emits_smooth_8bit_aa_halo_and_psd_mask_and_preserves_gutter_straddling_head() {
        let tmp = env::temp_dir().join(format!(
            "guruguru_protrusion_gutter_aa_{}",
            std::process::id()
        ));
        let _ = fs::create_dir_all(&tmp);
        let top_l_path = tmp.join("top_l.png");
        let top_r_path = tmp.join("top_r.png");
        let bot_art_path = tmp.join("bot_art.png");
        let bot_mask_path = tmp.join("bot_fg.png");

        RgbaImage::from_pixel(75, 70, Rgba([20, 40, 120, 255]))
            .save(&top_l_path)
            .unwrap();
        RgbaImage::from_pixel(75, 70, Rgba([20, 120, 60, 255]))
            .save(&top_r_path)
            .unwrap();

        // Lower panel y=90..190, overscan y=66..190 (pokes 14px = 7.0% width into TWO upper panels straddling x=100 gutter!)
        let mut bot_art = RgbaImage::from_pixel(160, 124, Rgba([40, 40, 40, 255]));
        let mut bot_fg = image::GrayImage::from_pixel(160, 124, image::Luma([0]));
        // Draw a curved head circle centered at local (80, 24) radius 20 (straddles vertical gutter between x=95 and x=105)
        for y in 0..124u32 {
            for x in 0..160u32 {
                let dx = (x as f32) - 80.0;
                let dy = (y as f32) - 24.0;
                if dx * dx + dy * dy <= 20.0 * 20.0 || (x >= 65 && x <= 95 && y >= 24) {
                    bot_art.put_pixel(x, y, Rgba([225, 45, 45, 255]));
                    bot_fg.put_pixel(x, y, image::Luma([255]));
                }
            }
        }
        bot_art.save(&bot_art_path).unwrap();
        bot_fg.save(&bot_mask_path).unwrap();

        let manifest = PsdExportManifest {
            width_px: 200,
            height_px: 200,
            dpi: 350,
            tone_mode: ToneMode::Color,
            panels: vec![
                PsdPanelSpec {
                    id: "upper_left".to_string(),
                    polygon_points_px: vec![
                        [20.0, 10.0],
                        [95.0, 10.0],
                        [95.0, 80.0],
                        [20.0, 80.0],
                    ],
                    generation_bounds_px: [20.0, 10.0, 95.0, 80.0],
                    art_image_path: Some(top_l_path.to_string_lossy().to_string()),
                    frame_stroke_svg: None,
                    role: None,
                    protrusion: None,
                },
                PsdPanelSpec {
                    id: "upper_right".to_string(),
                    polygon_points_px: vec![
                        [105.0, 10.0],
                        [180.0, 10.0],
                        [180.0, 80.0],
                        [105.0, 80.0],
                    ],
                    generation_bounds_px: [105.0, 10.0, 180.0, 80.0],
                    art_image_path: Some(top_r_path.to_string_lossy().to_string()),
                    frame_stroke_svg: None,
                    role: None,
                    protrusion: None,
                },
                PsdPanelSpec {
                    id: "lower".to_string(),
                    polygon_points_px: vec![
                        [20.0, 90.0],
                        [180.0, 90.0],
                        [180.0, 190.0],
                        [20.0, 190.0],
                    ],
                    generation_bounds_px: [20.0, 66.0, 180.0, 190.0],
                    art_image_path: Some(bot_art_path.to_string_lossy().to_string()),
                    frame_stroke_svg: None,
                    role: None,
                    protrusion: Some(PsdProtrusionSpec {
                        allowed_bounds_px: [20.0, 66.0, 180.0, 190.0],
                        frame_knockout_halo_px: 5,
                        birefnet_mask_path: Some(bot_mask_path.to_string_lossy().to_string()),
                        sam3_pawn_mask_path: None,
                    }),
                },
            ],
            sfx_items: vec![],
            balloons: vec![],
            texts: vec![],
        };

        let (merged, tree) = compose_five_layer_document(&manifest).unwrap();
        // Gutter-straddling head poking into upper_left (90, 74) and upper_right (110, 74) MUST be preserved!
        let left_head = merged.get_pixel(90, 74).0;
        let right_head = merged.get_pixel(110, 74).0;
        assert!(
            left_head[0] > 180 && left_head[2] < 70,
            "Expected gutter-straddling head preserved in upper_left, got {left_head:?}"
        );
        assert!(
            right_head[0] > 180 && right_head[2] < 70,
            "Expected gutter-straddling head preserved in upper_right, got {right_head:?}"
        );

        // Verify Panel_Frames has smooth 8-bit anti-aliased values (0 < v < 255) on both halo layer & knockout mask
        let mut saw_aa_halo = false;
        let mut saw_aa_mask = false;
        for node in &tree {
            if let PsdNode::Group { name, children, .. } = node {
                if name == "Panel_Frames" {
                    for child in children {
                        if let PsdNode::PixelLayer { name: lname, image, mask, .. } = child {
                            if lname == "frame_knockout_halo" {
                                saw_aa_halo = image.pixels().any(|p| p.0[3] > 0 && p.0[3] < 255);
                            }
                            if lname == "panel_frames_strokes" {
                                if let Some(m) = mask {
                                    saw_aa_mask = m.data.iter().any(|&v| v > 0 && v < 255);
                                }
                            }
                        }
                    }
                }
            }
        }
        assert!(saw_aa_halo, "Expected smooth 8-bit anti-aliased alpha in frame_knockout_halo");
        assert!(saw_aa_mask, "Expected smooth 8-bit anti-aliased values in panel_frames_strokes mask");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn sfx_dark_soft_glow_inverts_and_halftone_keeps_sfx_monochrome() {
        let mut glyph_fg = RgbaImage::new(64, 64);
        for y in 24..40 {
            for x in 24..40 {
                glyph_fg.put_pixel(x, y, Rgba([18, 18, 18, 255]));
            }
        }
        let soft = crate::postprocess::apply_styled_halo_to_sfx(
            &glyph_fg,
            "#ffffff",
            8,
            SfxHaloStyle::SoftGlow,
            Some(35.0),
            true,
        )
        .unwrap();
        // Dark ink on dark backdrop (< 115 luma) MUST invert to bright white for readability
        let center_px = soft.get_pixel(32, 32).0;
        assert!(
            center_px[0] > 220 && center_px[1] > 220 && center_px[2] > 220,
            "Expected inverted bright stroke in dark SoftGlow, got {center_px:?}"
        );
        // Dark inner rim at 2px outside stroke improves contrast
        let rim_px = soft.get_pixel(22, 32).0;
        assert!(
            rim_px[0] < 60 && rim_px[3] > 100,
            "Expected dark inner rim on dark SoftGlow, got {rim_px:?}"
        );

        // Halftone document export MUST convert colored SFX assets to monochrome grayscale (r == g == b)
        let tmp = env::temp_dir().join(format!("guruguru_sfx_halftone_{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp);
        let sfx_path = tmp.join("colored_sfx.png");
        let mut colored_sfx = RgbaImage::new(40, 40);
        for y in 10..30 {
            for x in 10..30 {
                colored_sfx.put_pixel(x, y, Rgba([220, 40, 40, 255]));
            }
        }
        colored_sfx.save(&sfx_path).unwrap();

        let manifest = PsdExportManifest {
            width_px: 100,
            height_px: 100,
            dpi: 350,
            tone_mode: ToneMode::Halftone,
            panels: vec![],
            sfx_items: vec![PsdSfxSpec {
                id: "sfx_red".to_string(),
                image_path: Some(sfx_path.to_string_lossy().to_string()),
                glyph_svg: None,
                bounds_px: [20.0, 20.0, 60.0, 60.0],
                halo_color: "#ffffff".to_string(),
                halo_radius_px: 4,
                halo_style: SfxHaloStyle::Solid,
                allow_auto_invert: true,
            }],
            balloons: vec![],
            texts: vec![],
        };
        let (merged, _tree) = compose_five_layer_document(&manifest).unwrap();
        let px = merged.get_pixel(40, 40).0;
        assert_eq!(px[0], px[1], "Expected grayscale R==G in halftone SFX, got {px:?}");
        assert_eq!(px[1], px[2], "Expected grayscale G==B in halftone SFX, got {px:?}");

        let _ = fs::remove_dir_all(&tmp);
    }
}
