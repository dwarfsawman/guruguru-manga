//! ADR-002 / ADR-008: `manga-compositor` standalone Rust CLI binary.
//!
//! Subcommands:
//!   preview       --manifest <json> --out <preview.png>
//!   render-merged --manifest <json> --out <merged.png>
//!   export-psd    --manifest <json> --out <page.psd> [--merged-png <merged.png>]
//!   sfx-rgba      --manifest <json> --out <sfx.png>
//!   mask-stats    --in <mask.png>

use manga_compositor::compositor::{
    compute_mask_stats_from_file, export_psd_from_manifest, render_merged_png_from_manifest,
    render_preview_png, render_sfx_rgba_from_manifest, PreviewManifest, PsdExportManifest,
    SfxRgbaManifest,
};
use std::env;
use std::fs;
use std::path::PathBuf;
use std::process;

fn get_flag(args: &[String], flag: &str) -> Option<String> {
    let mut i = 0;
    while i < args.len() {
        if args[i] == flag {
            return args.get(i + 1).cloned();
        }
        if let Some(rest) = args[i].strip_prefix(&format!("{flag}=")) {
            return Some(rest.to_string());
        }
        i += 1;
    }
    None
}

fn require_flag(args: &[String], flag: &str) -> Result<String, String> {
    get_flag(args, flag).ok_or_else(|| format!("Missing required flag {flag}"))
}

fn run() -> Result<(), String> {
    let args: Vec<String> = env::args().collect();
    if args.len() < 2 || args[1] == "--help" || args[1] == "-h" {
        println!(
            "manga-compositor — ADR-002 / ADR-008 Rust CLI\n\
             Subcommands:\n\
               preview       --manifest <json> --out <preview.png>\n\
               render-merged --manifest <json> --out <merged.png>\n\
               export-psd    --manifest <json> --out <page.psd> [--merged-png <merged.png>]\n\
               sfx-rgba      --manifest <json> --out <sfx.png>\n\
               mask-stats    --in <mask.png>"
        );
        return Ok(());
    }

    let sub = args[1].as_str();
    let rest = &args[2..];

    match sub {
        "preview" => {
            let manifest_path = require_flag(rest, "--manifest")?;
            let out_path = PathBuf::from(require_flag(rest, "--out")?);
            let raw = fs::read_to_string(&manifest_path)
                .map_err(|e| format!("Failed to read manifest '{manifest_path}': {e}"))?;
            let manifest: PreviewManifest = serde_json::from_str(&raw)
                .map_err(|e| format!("Invalid preview manifest JSON: {e}"))?;
            render_preview_png(&manifest, &out_path)
        }
        "render-merged" => {
            let manifest_path = require_flag(rest, "--manifest")?;
            let out_path = PathBuf::from(require_flag(rest, "--out")?);
            let raw = fs::read_to_string(&manifest_path)
                .map_err(|e| format!("Failed to read manifest '{manifest_path}': {e}"))?;
            let manifest: PsdExportManifest = serde_json::from_str(&raw)
                .map_err(|e| format!("Invalid render-merged manifest JSON: {e}"))?;
            render_merged_png_from_manifest(&manifest, &out_path)
        }
        "export-psd" => {
            let manifest_path = require_flag(rest, "--manifest")?;
            let out_path = PathBuf::from(require_flag(rest, "--out")?);
            let merged_png = get_flag(rest, "--merged-png").map(PathBuf::from);
            let raw = fs::read_to_string(&manifest_path)
                .map_err(|e| format!("Failed to read manifest '{manifest_path}': {e}"))?;
            let manifest: PsdExportManifest = serde_json::from_str(&raw)
                .map_err(|e| format!("Invalid export-psd manifest JSON: {e}"))?;
            export_psd_from_manifest(&manifest, &out_path, merged_png.as_deref())
        }
        "sfx-rgba" => {
            let manifest_path = require_flag(rest, "--manifest")?;
            let out_path = PathBuf::from(require_flag(rest, "--out")?);
            let raw = fs::read_to_string(&manifest_path)
                .map_err(|e| format!("Failed to read manifest '{manifest_path}': {e}"))?;
            let manifest: SfxRgbaManifest = serde_json::from_str(&raw)
                .map_err(|e| format!("Invalid sfx-rgba manifest JSON: {e}"))?;
            render_sfx_rgba_from_manifest(&manifest, &out_path)
        }
        "mask-stats" => {
            let in_path = PathBuf::from(require_flag(rest, "--in")?);
            let stats = compute_mask_stats_from_file(&in_path)?;
            let json = serde_json::to_string(&stats)
                .map_err(|e| format!("JSON serialization failed: {e}"))?;
            println!("{json}");
            Ok(())
        }
        other => Err(format!("Unknown subcommand '{other}'")),
    }
}

fn main() {
    if let Err(err) = run() {
        eprintln!("manga-compositor error: {err}");
        process::exit(1);
    }
}
