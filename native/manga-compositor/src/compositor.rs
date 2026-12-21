//! ADR-002 / ADR-004 / ADR-008: Manifest-driven page preview PNG compositing,
//! 5-layer PhotoCraft PSD generation, and 2-stage SFX RGBA rendering.

use crate::mask::{extract_protrusion_cutout, BinaryMask, MaskStats};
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
pub struct PreviewManifest {
    pub version: String,
    pub width_px: u32,
    pub height_px: u32,
    pub spec: PreviewSpecPage,
    #[serde(default)]
    pub slot_images: HashMap<String, String>,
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

fn load_mask_in_bounds(
    path: &str,
    bounds_px: [f64; 4],
    canvas_w: u32,
    canvas_h: u32,
) -> Result<BinaryMask, String> {
    let img = image::open(path)
        .map_err(|e| format!("Failed to open mask '{path}': {e}"))?
        .to_luma8();
    let target_x = bounds_px[0].round() as i64;
    let target_y = bounds_px[1].round() as i64;
    let target_w = (bounds_px[2] - bounds_px[0]).round().max(1.0) as u32;
    let target_h = (bounds_px[3] - bounds_px[1]).round().max(1.0) as u32;

    let resized = image::imageops::resize(&img, target_w, target_h, FilterType::Nearest);
    let mut mask = BinaryMask::empty(canvas_w, canvas_h);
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
            if resized.get_pixel(x, y).0[0] >= 128 {
                mask.set(dx as u32, dy as u32, true);
            }
        }
    }
    Ok(mask)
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

pub fn render_preview_png(manifest: &PreviewManifest, out_path: &Path) -> Result<(), String> {
    let w = manifest.width_px.max(1);
    let h = manifest.height_px.max(1);
    let scale = w as f64;
    let mut canvas = RgbaImage::from_pixel(w, h, Rgba([255, 255, 255, 255]));

    // 1. Panel artworks clipped to polygon shapes
    for panel in &manifest.spec.panels {
        let Some(poly_px) = shape_to_polygon_px(&panel.shape, scale) else {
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
                    } else {
                        let mask = rasterize_polygon_mask_px(&poly_px, w, h)?;
                        let clipped = apply_mask_to_rgba(&art, &mask);
                        composite_over(&mut canvas, &clipped);
                    }
                }
            }
        }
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
    composite_over(&mut canvas, &wireframe_rgba);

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

    let mut total_frame_knockout_mask = BinaryMask::empty(w, h);
    let mut total_white_halo_mask = BinaryMask::empty(w, h);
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
                        let fg = load_mask_in_bounds(p, panel.generation_bounds_px, w, h)?;
                        apply_mask_to_rgba(&art_rgba, &fg)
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

        // Partial breakout (`protrusion`): compute foreground ∩ sam3 ∩ (allowed_band \ panel_interior)
        if let Some(prot) = &panel.protrusion {
            let allowed_band = rasterize_rect_mask_px(prot.allowed_bounds_px, w, h);
            let birefnet_fg = match &prot.birefnet_mask_path {
                Some(p) if Path::new(p).exists() => {
                    load_mask_in_bounds(p, panel.generation_bounds_px, w, h)?
                }
                _ => BinaryMask::from_rgba_alpha(&art_rgba, 128),
            };
            let sam3_opt = match &prot.sam3_pawn_mask_path {
                Some(p) if Path::new(p).exists() => {
                    Some(load_mask_in_bounds(p, panel.generation_bounds_px, w, h)?)
                }
                _ => None,
            };
            let full_fg = match &sam3_opt {
                Some(sam3) => birefnet_fg.intersect(sam3)?,
                None => birefnet_fg.clone(),
            };
            let mut cutout_mask = extract_protrusion_cutout(
                &poly_mask,
                &allowed_band,
                &birefnet_fg,
                sam3_opt.as_ref(),
            )?;

            // Clip shallow micro-intrusions (< 4.5% page width or < 2.5% of neighbor panel area)
            // cleanly outside neighbor panel borders so accidental ear/hair slivers do not look
            // like cutout debris poking into the upper/adjacent panel, while intentional deep
            // cross-panel breakouts remain untouched.
            let min_penetration_px = (w as f64) * 0.045;
            let border_guard_px = ((w as f64) * 0.003).round().max(2.0) as u32;
            for (other_id, other_role, other_poly_opt) in &precomputed_poly_masks {
                if other_id == &panel.id || other_role.as_deref() == Some("figure") {
                    continue;
                }
                let Some(other_poly) = other_poly_opt else {
                    continue;
                };
                let intrusion = cutout_mask.intersect(other_poly)?;
                let intrusion_stats = intrusion.stats();
                if intrusion_stats.foreground_pixels == 0 {
                    continue;
                }
                let other_stats = other_poly.stats();
                let area_share = (intrusion_stats.foreground_pixels as f64)
                    / (other_stats.foreground_pixels.max(1) as f64);
                let penetration_px = intrusion_stats
                    .normalized_bbox
                    .map(|bb| {
                        let iw = (bb[2] - bb[0]) * (w as f64);
                        let ih = (bb[3] - bb[1]) * (h as f64);
                        iw.min(ih)
                    })
                    .unwrap_or(0.0);
                if area_share < 0.025 || penetration_px < min_penetration_px {
                    let guarded_other = other_poly.dilate(border_guard_px);
                    cutout_mask = cutout_mask.subtract(&guarded_other)?;
                }
            }

            let halo_mask = cutout_mask.dilate(prot.frame_knockout_halo_px);
            // White halo strictly surrounds the exterior breakout silhouette without slicing
            // inward across the subject's own face/hair/limbs or the owning panel's interior.
            let white_halo_mask = halo_mask.subtract(&full_fg)?.subtract(&poly_mask)?;
            // Bridge the subject cutout 2px inward along the breakout seam so limbs/ears/hair
            // cross the knocked-out frame stroke continuously with zero 1px seam gap.
            let seam_bridge = full_fg.intersect(&cutout_mask.dilate(2))?;
            let render_cutout_mask = cutout_mask.union(&seam_bridge)?;
            let cutout_rgba = apply_mask_to_rgba(&art_rgba, &render_cutout_mask);
            if halo_mask.data.iter().any(|&v| v != 0) {
                has_any_knockout = true;
                total_frame_knockout_mask = total_frame_knockout_mask.union(&halo_mask)?;
                total_white_halo_mask = total_white_halo_mask.union(&white_halo_mask)?;
            }
            sfx_and_figure_nodes.push(PsdNode::PixelLayer {
                name: format!("protrusion_{}", panel.id),
                top: 0,
                left: 0,
                image: cutout_rgba,
                mask: None,
                visible: true,
                opacity: 255,
            });
        }
    }

    // --- 4. Panel_Frames (independent frame strokes + non-destructive knockout layer mask & white halo) ---
    let frame_knockout_mask = if has_any_knockout {
        // White (255) keeps frame visible; Black (0) non-destructively knocks out halo intersection
        Some(total_frame_knockout_mask.invert())
    } else {
        None
    };

    if has_any_knockout {
        let mut halo_layer = RgbaImage::new(w, h);
        for y in 0..h {
            for x in 0..w {
                if total_white_halo_mask.get(x, y) {
                    halo_layer.put_pixel(x, y, Rgba([255, 255, 255, 255]));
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

    if let Some(ref mask) = frame_knockout_mask {
        let masked_frames = apply_mask_to_rgba(&frame_stroke_combined, mask);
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
            mask: frame_knockout_mask
                .as_ref()
                .map(|m| LayerMaskSpec::from_binary_mask(m, 255)),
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

    for sfx in &manifest.sfx_items {
        let sfx_rgba = if let Some(img_path) = &sfx.image_path {
            if Path::new(img_path).exists() {
                load_and_place_image_in_bounds(img_path, sfx.bounds_px, w, h, ToneMode::Color)?
            } else {
                RgbaImage::new(w, h)
            }
        } else if let Some(svg) = &sfx.glyph_svg {
            let backdrop_luma = sample_mean_luma_in_bounds(&merged, sfx.bounds_px);
            render_sfx_rgba_from_svg_styled(
                svg,
                w,
                h,
                &sfx.halo_color,
                sfx.halo_radius_px,
                sfx.halo_style,
                Some(backdrop_luma),
                sfx.allow_auto_invert,
            )?
        } else {
            RgbaImage::new(w, h)
        };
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
}
