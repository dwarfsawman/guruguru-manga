//! ADR-002 / ADR-008: Independent Rust `psd` crate readback verification AND
//! headless `photocraft-cli` (`info` + `convert --no-gpu`) roundtrip integration tests.

use image::{GrayImage, Luma, Rgba, RgbaImage};
use manga_compositor::compositor::{
    export_psd_from_manifest, PsdBalloonSpec, PsdExportManifest, PsdPanelSpec, PsdProtrusionSpec,
    PsdSfxSpec, PsdTextSpec,
};
use psd::Psd;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use tempfile::tempdir;

fn locate_photocraft_cli() -> Option<PathBuf> {
    if let Ok(explicit) = env::var("PHOTOCRAFT_CLI_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            assert!(
                p.exists(),
                "PHOTOCRAFT_CLI_BIN was set to '{}' but does not exist",
                p.display()
            );
            return Some(p);
        }
    }

    let default_path = PathBuf::from(r"C:\Program Files\ArtCraft\PhotoCraft\photocraft-cli.exe");
    if default_path.exists() {
        return Some(default_path);
    }

    let exe_name = if cfg!(windows) {
        "photocraft-cli.exe"
    } else {
        "photocraft-cli"
    };
    if let Some(paths) = env::var_os("PATH") {
        for dir in env::split_paths(&paths) {
            let candidate = dir.join(exe_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    if env::var("GURUGURU_REQUIRE_PHOTOCRAFT").as_deref() == Ok("1") {
        panic!(
            "photocraft-cli not found (set PHOTOCRAFT_CLI_BIN or install PhotoCraft); GURUGURU_REQUIRE_PHOTOCRAFT=1 is enabled"
        );
    }

    None
}

fn build_synthetic_manga_manifest(
    dir: &Path,
    width_px: u32,
    height_px: u32,
    dpi: u32,
) -> PsdExportManifest {
    // Write a synthetic panel artwork PNG (vivid gradient + solid character block inside overscan)
    let art_path = dir.join("panel_hero_art.png");
    let mut art = RgbaImage::new(240, 200);
    for y in 0..200 {
        for x in 0..240 {
            art.put_pixel(
                x,
                y,
                Rgba([
                    ((x * 255) / 240) as u8,
                    ((y * 255) / 200) as u8,
                    180,
                    255,
                ]),
            );
        }
    }
    art.save(&art_path).unwrap();

    // Write synthetic BiRefNet foreground mask covering central protruding fist/head
    let fg_mask_path = dir.join("birefnet_fg.png");
    let mut fg_mask = GrayImage::new(240, 200);
    for y in 10..180 {
        for x in 80..160 {
            fg_mask.put_pixel(x, y, Luma([255]));
        }
    }
    fg_mask.save(&fg_mask_path).unwrap();

    let w = width_px as f64;
    let h = height_px as f64;

    let panel_top = PsdPanelSpec {
        id: "hero".to_string(),
        polygon_points_px: vec![
            [w * 0.08, h * 0.12],
            [w * 0.92, h * 0.12],
            [w * 0.92, h * 0.50],
            [w * 0.08, h * 0.46],
        ],
        generation_bounds_px: [w * 0.08, h * 0.04, w * 0.92, h * 0.50],
        art_image_path: Some(art_path.to_string_lossy().to_string()),
        frame_stroke_svg: None,
        role: None,
        protrusion: Some(PsdProtrusionSpec {
            allowed_bounds_px: [w * 0.08, h * 0.04, w * 0.92, h * 0.50],
            frame_knockout_halo_px: 4,
            birefnet_mask_path: Some(fg_mask_path.to_string_lossy().to_string()),
            sam3_pawn_mask_path: None,
        }),
    };

    let panel_bottom = PsdPanelSpec {
        id: "bottom".to_string(),
        polygon_points_px: vec![
            [w * 0.08, h * 0.54],
            [w * 0.92, h * 0.58],
            [w * 0.92, h * 0.92],
            [w * 0.08, h * 0.92],
        ],
        generation_bounds_px: [w * 0.08, h * 0.54, w * 0.92, h * 0.92],
        art_image_path: None,
        frame_stroke_svg: None,
        role: None,
        protrusion: None,
    };

    let balloon = PsdBalloonSpec {
        id: "b1".to_string(),
        fill_svg: format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width_px} {height_px}" width="{width_px}" height="{height_px}"><ellipse cx="{:.1}" cy="{:.1}" rx="{:.1}" ry="{:.1}" fill="#ffffff"/></svg>"##,
            w * 0.72,
            h * 0.25,
            w * 0.12,
            h * 0.08
        ),
        stroke_svg: format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width_px} {height_px}" width="{width_px}" height="{height_px}"><ellipse cx="{:.1}" cy="{:.1}" rx="{:.1}" ry="{:.1}" fill="none" stroke="#000000" stroke-width="2.5"/></svg>"##,
            w * 0.72,
            h * 0.25,
            w * 0.12,
            h * 0.08
        ),
        tail_svg: Some(format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width_px} {height_px}" width="{width_px}" height="{height_px}"><polygon points="{:.1},{:.1} {:.1},{:.1} {:.1},{:.1}" fill="#ffffff" stroke="#000000" stroke-width="2"/></svg>"##,
            w * 0.68,
            h * 0.30,
            w * 0.62,
            h * 0.35,
            w * 0.72,
            h * 0.32
        )),
    };

    let text_layer = PsdTextSpec {
        id: "b1".to_string(),
        glyph_svg: format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width_px} {height_px}" width="{width_px}" height="{height_px}"><path d="M {:.1} {:.1} L {:.1} {:.1} L {:.1} {:.1} Z" fill="#000000"/></svg>"##,
            w * 0.71,
            h * 0.21,
            w * 0.74,
            h * 0.21,
            w * 0.725,
            h * 0.29
        ),
    };

    let sfx_item = PsdSfxSpec {
        id: "sfx_boom".to_string(),
        bounds_px: [w * 0.15, h * 0.60, w * 0.45, h * 0.75],
        image_path: None,
        glyph_svg: Some(format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width_px} {height_px}" width="{width_px}" height="{height_px}"><rect x="{:.1}" y="{:.1}" width="{:.1}" height="{:.1}" fill="#111111"/></svg>"##,
            w * 0.18,
            h * 0.63,
            w * 0.22,
            h * 0.08
        )),
        halo_color: "#ffffff".to_string(),
        halo_radius_px: 3,
        halo_style: Default::default(),
        allow_auto_invert: true,
    };

    PsdExportManifest {
        width_px,
        height_px,
        dpi,
        tone_mode: Default::default(),
        panels: vec![panel_top, panel_bottom],
        sfx_items: vec![sfx_item],
        balloons: vec![balloon],
        texts: vec![text_layer],
    }
}

#[test]
fn psd_roundtrip_passes_independent_psd_crate_and_photocraft_cli_at_350_and_600_dpi() {
    let dir = tempdir().unwrap();
    let photocraft_cli = locate_photocraft_cli();
    if photocraft_cli.is_none() {
        eprintln!(
            "Skipping photocraft-cli roundtrip checks: photocraft-cli not found (set PHOTOCRAFT_CLI_BIN to enable)."
        );
    }

    for &(dpi, width, height) in &[(350u32, 364u32, 514u32), (600u32, 420u32, 594u32)] {
        let manifest = build_synthetic_manga_manifest(dir.path(), width, height, dpi);
        let psd_path = dir.path().join(format!("page_{dpi}dpi.psd"));
        let merged_path = dir.path().join(format!("page_{dpi}dpi_merged.png"));
        export_psd_from_manifest(&manifest, &psd_path, Some(&merged_path))
            .expect("export_psd_from_manifest must succeed");

        // 1. Independent Rust `psd` crate readback check (ADR-002 / ADR-008)
        let bytes = fs::read(&psd_path).expect("read exported psd");
        let parsed = Psd::from_bytes(&bytes).expect("independent psd crate must parse PSD cleanly");
        assert_eq!(parsed.width(), width);
        assert_eq!(parsed.height(), height);

        let group_names: Vec<&str> = parsed
            .groups()
            .values()
            .map(|g| g.name())
            .collect();
        for required_group in [
            "Texts",
            "Balloons",
            "SFX_and_Figures",
            "Panel_Frames",
            "Panels",
            "panel_hero",
            "panel_bottom",
        ] {
            assert!(
                group_names.contains(&required_group),
                "Missing expected PSD group '{required_group}' in parsed groups: {group_names:?}"
            );
        }

        let layer_names: Vec<&str> = parsed.layers().iter().map(|l| l.name()).collect();
        for required_layer in [
            "Paper",
            "art_hero",
            "art_bottom",
            "panel_frames_strokes",
            "frame_knockout_halo",
            "protrusion_hero",
            "sfx_sfx_boom",
            "balloon_b1_fill",
            "balloon_b1_stroke",
            "balloon_b1_tail",
            "text_b1",
        ] {
            assert!(
                layer_names.contains(&required_layer),
                "Missing expected PSD layer '{required_layer}' in parsed layers: {layer_names:?}"
            );
        }

        let composite_rgba = parsed.rgba();
        assert_eq!(composite_rgba.len(), (width as usize) * (height as usize) * 4);
        assert!(
            composite_rgba.chunks_exact(4).any(|px| px[0] < 240 || px[1] < 240 || px[2] < 240),
            "Merged PSD composite must contain non-white rendered manga content"
        );

        if let Some(ref photocraft_cli) = photocraft_cli {
            // 2. Headless `photocraft-cli info --compact` check
            let info_out = Command::new(photocraft_cli)
                .args(["info", "--compact"])
                .arg(&psd_path)
                .output()
                .expect("spawn photocraft-cli info");
            assert!(
                info_out.status.success(),
                "photocraft-cli info failed ({:?}): stderr={}",
                info_out.status,
                String::from_utf8_lossy(&info_out.stderr)
            );
            let info_stdout = String::from_utf8_lossy(&info_out.stdout);
            let info_json: serde_json::Value = serde_json::from_str(&info_stdout).unwrap_or_else(
                |e| panic!("photocraft-cli info output was not valid JSON ({e}): {info_stdout}"),
            );
            let serialized_info = info_json.to_string();
            for group_name in [
                "Texts",
                "Balloons",
                "SFX_and_Figures",
                "Panel_Frames",
                "Panels",
                "Paper",
            ] {
                assert!(
                    serialized_info.contains(group_name),
                    "photocraft-cli info JSON did not contain '{group_name}': {serialized_info}"
                );
            }

            // 3. Headless `photocraft-cli convert --no-gpu` rasterization roundtrip check
            let rendered_png = dir.path().join(format!("photocraft_roundtrip_{dpi}dpi.png"));
            let conv_out = Command::new(photocraft_cli)
                .args(["convert", "--no-gpu"])
                .arg(&psd_path)
                .arg(&rendered_png)
                .output()
                .expect("spawn photocraft-cli convert");
            assert!(
                conv_out.status.success(),
                "photocraft-cli convert failed ({:?}): stderr={}",
                conv_out.status,
                String::from_utf8_lossy(&conv_out.stderr)
            );
            let decoded = image::open(&rendered_png)
                .expect("decode photocraft-cli rasterized PNG")
                .to_rgba8();
            assert_eq!(decoded.dimensions(), (width, height));
            assert!(
                decoded
                    .pixels()
                    .any(|p| p.0[0] < 240 || p.0[1] < 240 || p.0[2] < 240),
                "photocraft-cli rasterized PNG must contain non-white composited content"
            );
        }
    }
}
