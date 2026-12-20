/**
 * ADR-002 / ADR-008: PhotoCraft 対応 5 層標準 PSD（350/600dpi）・2 段階 SFX（draft/clean）・
 * 部分ぶち抜き（protrusion）マスク準備・高解像度 PNG・マルチページ PDF・読み順セリフ（.txt/.json）エクスポートサービス。
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  balloonBodyPath,
  balloonContentMaxWidth,
  balloonInscribedFactor,
  balloonTailFillPath,
  balloonThoughtCircles,
  balloonUnionPath,
} from "../shared/balloonShape";
import {
  formatDialogueReadingOrderJson,
  formatDialogueReadingOrderTxt,
} from "../shared/dialogueExport";
import { escapeHtml } from "../shared/htmlEscape";
import { panelBounds } from "../shared/pageLayout";
import type { BalloonShape, TextStyle } from "../shared/pageObjects";
import { panelShapeToPolygon } from "../shared/panelShapeEdit";
import {
  panelGenerationBounds,
  projectPawnToCanvas,
  snapPanelCanvasDimensions,
  type SpecBalloonV04,
  type SpecPageV04,
  type SpecPanelV04,
} from "../shared/specV04";
import { layoutText, type FontMetricsProvider } from "../shared/textLayout";
import { renderTextSvg } from "../shared/textSvg";
import { CommandEngine, NotFoundError } from "./commandEngine";
import type { MangaStore } from "./db";
import { resolveFontProvider } from "./fonts";
import { saveProjectAssetBytes } from "./generationPipeline";
import { buildPdfFromPngPages } from "./pdfExport";
import { renderSpecPagePreviewPng } from "./previewRenderer";
import type { ImageGenerationProvider } from "./providers/types";

const DEFAULT_COMPOSITOR_CANDIDATES = [
  resolve(
    import.meta.dir,
    "..",
    "..",
    "native",
    "manga-compositor",
    "target",
    "release",
    process.platform === "win32" ? "manga-compositor.exe" : "manga-compositor",
  ),
  resolve(
    import.meta.dir,
    "..",
    "..",
    "native",
    "manga-compositor",
    "target",
    "debug",
    process.platform === "win32" ? "manga-compositor.exe" : "manga-compositor",
  ),
];

export function resolveCompositorBinary(
  explicit?: string | null,
): string | null {
  if (explicit && existsSync(explicit)) return explicit;
  const fromEnv = process.env.GURUGURU_COMPOSITOR_BIN;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  for (const candidate of DEFAULT_COMPOSITOR_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** フォント未検出環境でもクラッシュせず決定論的パスを返すフォールバックプロバイダ。 */
function fallbackMetricsProvider(): FontMetricsProvider {
  return {
    unitsPerEm: 1000,
    ascent: 800,
    descent: -200,
    getGlyph() {
      return {
        pathD: "M120,0 L880,0 L880,760 L120,760 Z",
        advanceWidth: 960,
      };
    },
  };
}

function safeFontProvider(fontId: string): FontMetricsProvider {
  try {
    return resolveFontProvider(fontId).provider;
  } catch {
    return fallbackMetricsProvider();
  }
}

function normalizeBalloonShape(shape: SpecBalloonV04["shape"]): BalloonShape {
  switch (shape) {
    case "ellipse":
    case "rounded":
    case "cloud":
    case "jagged":
    case "thought":
    case "compound":
    case "spike":
    case "roundRect":
    case "caption":
      return shape;
  }
}

function buildBalloonLayerSvgs(
  balloon: SpecBalloonV04,
  widthPx: number,
  heightPx: number,
): { fillSvg: string; strokeSvg: string; tailSvg: string | null } {
  const shape = normalizeBalloonShape(balloon.shape);
  const size = { x: balloon.size[0], y: balloon.size[1] };
  const tail = balloon.tail
    ? {
        tip: { x: balloon.tail.tip[0], y: balloon.tail.tip[1] },
        width: balloon.tail.width,
      }
    : undefined;
  const deg = (balloon.rotation * 180) / Math.PI;
  const transform = `scale(${widthPx}) translate(${balloon.center[0]} ${balloon.center[1]})${deg ? ` rotate(${deg})` : ""}`;
  const fill = escapeHtml(balloon.fill);
  const stroke = escapeHtml(balloon.strokeColor);
  const sw = balloon.strokeWidth;

  const wrap = (inner: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${widthPx} ${heightPx}" width="${widthPx}" height="${heightPx}"><g transform="${transform}">${inner}</g></svg>`;

  if (tail && shape !== "thought") {
    const bodyD = balloonBodyPath(shape, size);
    const tailD = balloonTailFillPath(shape, size, tail);
    if (shape === "compound") {
      // For compound balloons, tail renders behind body fill so the root seam is hidden cleanly
      const tailSvg = wrap(
        `<path d="${tailD}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}" stroke-linejoin="round" />`,
      );
      return {
        fillSvg: wrap(`<path d="${bodyD}" fill="${fill}" stroke="none" />`),
        strokeSvg: wrap(
          `<path d="${bodyD}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linejoin="round" />`,
        ),
        tailSvg,
      };
    }
    const unionD = balloonUnionPath(shape, size, tail);
    // Tail fill wedge uses exact local tail coordinates & union gap roots (zero double-subtraction, zero internal seam)
    const tailSvg = wrap(`<path d="${tailD}" fill="${fill}" stroke="none" />`);
    return {
      fillSvg: wrap(`<path d="${bodyD}" fill="${fill}" stroke="none" />`),
      strokeSvg: wrap(
        `<path d="${unionD}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linejoin="round" />`,
      ),
      tailSvg,
    };
  }

  const bodyD = balloonBodyPath(shape, size);
  let tailSvg: string | null = null;
  if (tail && shape === "thought") {
    const circles = balloonThoughtCircles(size, tail)
      .map(
        (c) =>
          `<circle cx="${c.cx}" cy="${c.cy}" r="${c.r}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}" />`,
      )
      .join("");
    tailSvg = wrap(circles);
  }
  return {
    fillSvg: wrap(`<path d="${bodyD}" fill="${fill}" stroke="none" />`),
    strokeSvg: wrap(
      `<path d="${bodyD}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linejoin="round" />`,
    ),
    tailSvg,
  };
}

function buildDialogueTextSvg(
  balloon: SpecBalloonV04,
  widthPx: number,
  heightPx: number,
): string {
  const provider = safeFontProvider(balloon.fontId);
  const shape = normalizeBalloonShape(balloon.shape);
  const direction =
    balloon.writingMode === "vertical-rl" ? "vertical" : "horizontal";
  const inscribed = balloonInscribedFactor(shape);
  const availW = Math.max(0.02, balloon.size[0] * inscribed * 0.88);
  const availH = Math.max(0.02, balloon.size[1] * inscribed * 0.88);
  const maxWidth = balloonContentMaxWidth(
    shape,
    { x: balloon.size[0], y: balloon.size[1] },
    direction,
  );

  let fontSize = balloon.fontSize;
  let style: TextStyle = {
    fontId: balloon.fontId,
    size: fontSize,
    direction,
    color: "#000000",
    align: "center",
    lineSpacing: 1.5,
  };
  let layout = layoutText(
    provider,
    { text: balloon.text, style },
    { maxWidth },
  );

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const bw = Math.max(1e-6, layout.bbox.maxX - layout.bbox.minX);
    const bh = Math.max(1e-6, layout.bbox.maxY - layout.bbox.minY);
    if (bw <= availW && bh <= availH) break;
    const ratio = Math.min(availW / bw, availH / bh);
    const nextSize = Math.max(0.012, fontSize * Math.min(0.92, ratio * 0.96));
    if (Math.abs(nextSize - fontSize) < 1e-4) break;
    fontSize = nextSize;
    style = { ...style, size: fontSize };
    layout = layoutText(provider, { text: balloon.text, style }, { maxWidth });
  }

  const fragment = renderTextSvg(
    layout,
    { x: balloon.center[0], y: balloon.center[1] },
    balloon.rotation,
    style,
  );
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${widthPx} ${heightPx}" width="${widthPx}" height="${heightPx}"><g transform="scale(${widthPx})">${fragment}</g></svg>`;
}

function fitSfxFontSize(
  provider: FontMetricsProvider,
  text: string,
  fontId: string,
  availW: number,
  availH: number,
  maxSize: number,
): number {
  const unitStyle: TextStyle = {
    fontId,
    size: 1,
    direction: "horizontal",
    color: "#000000",
    align: "center",
  };
  const unitLayout = layoutText(provider, { text, style: unitStyle });
  const rawW = Math.max(0.5, unitLayout.bbox.maxX - unitLayout.bbox.minX);
  const rawH = Math.max(0.5, unitLayout.bbox.maxY - unitLayout.bbox.minY);
  return Math.max(0.01, Math.min(maxSize, availW / rawW, availH / rawH));
}

function buildSfxGlyphSvg(
  sfx: SpecPageV04["sfx"][number],
  widthPx: number,
  heightPx: number,
  withInlineOutline = false,
): string {
  const provider = safeFontProvider(sfx.fontId);
  const availW = Math.max(0.04, sfx.size[0] - sfx.haloWidth * 2) * 0.9;
  const availH = Math.max(0.03, sfx.size[1] - sfx.haloWidth * 2) * 0.84;
  const fontSize = fitSfxFontSize(
    provider,
    sfx.text,
    sfx.fontId,
    availW,
    availH,
    0.16,
  );
  const style: TextStyle = {
    fontId: sfx.fontId,
    size: fontSize,
    direction: "horizontal",
    color: sfx.color,
    align: "center",
    ...(withInlineOutline
      ? {
          outlineColor: sfx.haloColor,
          outlineWidth: Math.min(
            0.35,
            Math.max(0.12, (sfx.haloWidth * 2) / fontSize),
          ),
        }
      : {}),
  };
  const layout = layoutText(provider, { text: sfx.text, style });
  const fragment = renderTextSvg(
    layout,
    { x: sfx.center[0], y: sfx.center[1] },
    sfx.rotation,
    style,
  );
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${widthPx} ${heightPx}" width="${widthPx}" height="${heightPx}"><g transform="scale(${widthPx})">${fragment}</g></svg>`;
}

function resolveSlotActiveImageMap(
  store: MangaStore,
  spec: SpecPageV04,
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const panel of spec.panels) {
    if (!panel.slotId) continue;
    const active = store
      .listRevisionsForSlot(panel.slotId)
      .find((r) => r.isActive);
    if (active?.imagePath) {
      map[panel.slotId] = active.imagePath;
    }
  }
  return map;
}

async function runCompositorCli(
  compositorBin: string,
  args: string[],
): Promise<string> {
  const proc = Bun.spawn([compositorBin, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    const errText = await new Response(proc.stderr).text();
    throw new Error(
      `manga-compositor ${args[0]} failed (exit ${exitCode}): ${errText.trim()}`,
    );
  }
  return await new Response(proc.stdout).text();
}

/**
 * ADR-008 2 段階擬音（SFX）レンダリング:
 * - `draft`: GPU 不使用で `fontkit` 文字パス SVG ＋ Rust 白フチ加工を即時実行
 * - `clean`: プレーン文字ガイド PNG を `FLUX 3 Klein` で変形後、Rust アルファ抽出・白フチ付与で透過 RGBA 化
 */
export async function renderPageSfxAsset(
  deps: {
    store: MangaStore;
    engine: CommandEngine;
    imageProvider?: ImageGenerationProvider;
    compositorBinPath?: string | null;
  },
  opts: {
    projectId: string;
    pageId: string;
    sfxId: string;
    stage?: "draft" | "clean";
    seed?: number;
  },
): Promise<{ assetPath: string; stage: "draft" | "clean"; bytes: Uint8Array }> {
  const page = deps.store.getPage(opts.projectId, opts.pageId);
  if (!page) throw new NotFoundError(`Page "${opts.pageId}" was not found`);
  const sfx = page.spec.sfx.find((s) => s.id === opts.sfxId);
  if (!sfx) throw new NotFoundError(`SFX "${opts.sfxId}" was not found`);

  const compositorBin = resolveCompositorBinary(deps.compositorBinPath);
  if (!compositorBin) {
    throw new Error(
      "manga-compositor binary is required for SFX RGBA rendering",
    );
  }

  const stage = opts.stage ?? sfx.stage;
  const widthPx = Math.max(128, Math.round(sfx.size[0] * 1200));
  const heightPx = Math.max(128, Math.round(sfx.size[1] * 1200));
  const haloRadiusPx = Math.max(1, Math.round(sfx.haloWidth * 1200));

  const provider = safeFontProvider(sfx.fontId);
  const normH = heightPx / widthPx;
  const haloNorm = (haloRadiusPx * 2) / widthPx;
  const availW = Math.max(0.12, 1 - haloNorm) * 0.9;
  const availH = Math.max(0.08, normH - haloNorm) * 0.84;
  const fittedSize = fitSfxFontSize(
    provider,
    sfx.text,
    sfx.fontId,
    availW,
    availH,
    normH * 0.85,
  );
  const style: TextStyle = {
    fontId: sfx.fontId,
    size: fittedSize,
    direction: "horizontal",
    color: sfx.color,
    align: "center",
  };
  const layout = layoutText(provider, { text: sfx.text, style });
  const localSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${widthPx} ${heightPx}" width="${widthPx}" height="${heightPx}"><g transform="scale(${widthPx})">${renderTextSvg(layout, { x: 0.5, y: normH * 0.5 }, sfx.rotation, style)}</g></svg>`;

  const scratch = mkdtempSync(join(tmpdir(), "guruguru-sfx-"));
  try {
    let finalBytes: Uint8Array;
    if (stage === "clean" && deps.imageProvider) {
      // Step 1: Plain glyph guide PNG (halo = 0)
      const guideManifest = join(scratch, "guide_manifest.json");
      const guidePng = join(scratch, "guide.png");
      await Bun.write(
        guideManifest,
        JSON.stringify({
          stage: "draft",
          widthPx,
          heightPx,
          glyphSvg: localSvg,
          haloColor: "#ffffff",
          haloRadiusPx: 0,
        }),
      );
      await runCompositorCli(compositorBin, [
        "sfx-rgba",
        "--manifest",
        guideManifest,
        "--out",
        guidePng,
      ]);

      // Step 2: Stylized FLUX pass guided by plain glyph image
      const stylized = await deps.imageProvider.inpaintRegion({
        slotId: `sfx_${sfx.id}`,
        sourceImagePath: guidePng,
        maskImagePath: guidePng,
        prompt: `hand-lettered Japanese manga sound effect "${sfx.text}", dramatic brush ink on pure white background`,
        denoise: 0.55,
        seed: opts.seed ?? 3030,
      });
      const stylizedPath = join(scratch, "stylized.png");
      await Bun.write(stylizedPath, stylized.pngBytes);

      // Step 3: Rust alpha extraction + dilated white halo
      const cleanManifest = join(scratch, "clean_manifest.json");
      const outPng = join(scratch, "clean_rgba.png");
      await Bun.write(
        cleanManifest,
        JSON.stringify({
          stage: "clean",
          widthPx,
          heightPx,
          sourceImagePath: stylizedPath,
          haloColor: sfx.haloColor,
          haloRadiusPx,
        }),
      );
      await runCompositorCli(compositorBin, [
        "sfx-rgba",
        "--manifest",
        cleanManifest,
        "--out",
        outPng,
      ]);
      finalBytes = await Bun.file(outPng).bytes();
    } else {
      const draftManifest = join(scratch, "draft_manifest.json");
      const outPng = join(scratch, "draft_rgba.png");
      await Bun.write(
        draftManifest,
        JSON.stringify({
          stage: "draft",
          widthPx,
          heightPx,
          glyphSvg: localSvg,
          haloColor: sfx.haloColor,
          haloRadiusPx,
        }),
      );
      await runCompositorCli(compositorBin, [
        "sfx-rgba",
        "--manifest",
        draftManifest,
        "--out",
        outPng,
      ]);
      finalBytes = await Bun.file(outPng).bytes();
    }

    const assetPath = await saveProjectAssetBytes(
      deps.store,
      opts.projectId,
      `sfx/${opts.pageId}_${sfx.id}_${stage}.png`,
      finalBytes,
    );

    // Record renderedAssetPath & stage via CommandEngine (never mutating SQLite directly!)
    deps.engine.execute({
      actor: "agent",
      command: {
        type: "upsert-sfx",
        projectId: opts.projectId,
        pageId: opts.pageId,
        expectedVersion: page.version,
        sfx: {
          ...sfx,
          stage,
          renderedAssetPath: assetPath,
        },
      },
    });

    return { assetPath, stage, bytes: finalBytes };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function buildPagePsdManifest(
  deps: {
    store: MangaStore;
    imageProvider?: ImageGenerationProvider;
  },
  page: { id: string; spec: SpecPageV04 },
  opts: {
    dpi: 350 | 600;
    widthPx: number;
    heightPx: number;
    toneMode: "color" | "grayscale" | "halftone";
  },
  scratch: string,
): Promise<Record<string, unknown>> {
  const { widthPx, heightPx, dpi, toneMode } = opts;
  const scale = widthPx;
  const slotImages = resolveSlotActiveImageMap(deps.store, page.spec);

  const panelsManifest = [];
  for (const panel of page.spec.panels) {
    const poly = panelShapeToPolygon(panel.shape) ?? [
      [0, 0],
      [1, 0],
      [1, page.spec.page.height],
      [0, page.spec.page.height],
    ];
    const polygonPointsPx = poly.map(([x, y]) => [x * scale, y * scale]);
    const genBounds = panelGenerationBounds(panel);
    const generationBoundsPx: [number, number, number, number] = [
      genBounds[0] * scale,
      genBounds[1] * scale,
      genBounds[2] * scale,
      genBounds[3] * scale,
    ];
    const artImagePath = panel.slotId
      ? (slotImages[panel.slotId] ?? null)
      : null;

    let protrusionEntry: Record<string, unknown> | null = null;
    if (panel.protrusion) {
      let birefnetMaskPath: string | null = null;
      let sam3PawnMaskPath: string | null = null;
      if (artImagePath && existsSync(artImagePath) && deps.imageProvider) {
        const cutout = await deps.imageProvider.cutoutBiRefNet({
          slotId: panel.slotId ?? panel.id,
          sourceImagePath: artImagePath,
        });
        birefnetMaskPath = join(scratch, `${panel.id}_birefnet_mask.png`);
        await Bun.write(birefnetMaskPath, cutout.alphaMaskPngBytes);

        // Multi-character breakout: intersect with SAM3 detection on allowBreakout pawn(s)
        const breakoutPawn = panel.subjects.find((s) => s.allowBreakout);
        if (panel.subjects.length > 1 && breakoutPawn) {
          const snapped = snapPanelCanvasDimensions(
            genBounds[2] - genBounds[0],
            genBounds[3] - genBounds[1],
          );
          const proj = projectPawnToCanvas(breakoutPawn, genBounds, snapped);
          const sam3 = await deps.imageProvider.detectSam3({
            slotId: panel.slotId ?? panel.id,
            sourceImagePath: artImagePath,
            targetNoun: "person",
            ...(proj ? { restrictPixelBBox: proj.pixelBBox } : {}),
          });
          sam3PawnMaskPath = join(scratch, `${panel.id}_sam3_breakout.png`);
          await Bun.write(sam3PawnMaskPath, sam3.maskPngBytes);
        }
      }
      protrusionEntry = {
        allowedBoundsPx: generationBoundsPx,
        frameKnockoutHaloPx: Math.max(
          2,
          Math.round(panel.protrusion.frameKnockoutHalo * scale),
        ),
        birefnetMaskPath,
        sam3PawnMaskPath,
      };
    }

    panelsManifest.push({
      id: panel.id,
      polygonPointsPx,
      generationBoundsPx,
      artImagePath,
      role: panel.role ?? null,
      protrusion: protrusionEntry,
    });
  }

  const sfxItems = page.spec.sfx.map((sfx) => ({
    id: sfx.id,
    boundsPx: [
      (sfx.center[0] - sfx.size[0] * 0.5) * scale,
      (sfx.center[1] - sfx.size[1] * 0.5) * scale,
      (sfx.center[0] + sfx.size[0] * 0.5) * scale,
      (sfx.center[1] + sfx.size[1] * 0.5) * scale,
    ],
    imagePath: sfx.renderedAssetPath ?? null,
    glyphSvg: sfx.renderedAssetPath
      ? null
      : buildSfxGlyphSvg(sfx, widthPx, heightPx),
    haloColor: sfx.haloColor,
    haloRadiusPx: Math.max(1, Math.round(sfx.haloWidth * scale)),
  }));

  const balloons = page.spec.balloons.map((balloon) => {
    const svgs = buildBalloonLayerSvgs(balloon, widthPx, heightPx);
    return {
      id: balloon.id,
      fillSvg: svgs.fillSvg,
      strokeSvg: svgs.strokeSvg,
      tailSvg: svgs.tailSvg,
    };
  });

  const texts = page.spec.balloons
    .filter((b) => b.text.trim().length > 0)
    .map((balloon) => ({
      id: balloon.id,
      glyphSvg: buildDialogueTextSvg(balloon, widthPx, heightPx),
    }));

  return {
    widthPx,
    heightPx,
    dpi,
    toneMode,
    panels: panelsManifest,
    sfxItems,
    balloons,
    texts,
  };
}

/**
 * ADR-008: PhotoCraft 対応 5 層標準 PSD（350dpi / 600dpi 選択式）エクスポート。
 * `protrusion` が設定されたコマでは `birefnet_cutout` (+ 複数人コマの `allowBreakout` ポーン `sam3_detect`)
 * を事前抽出し、Rust `manga-compositor export-psd` に渡して非破壊マスク合成を行う。
 */
export async function exportPagePsdBytes(
  deps: {
    store: MangaStore;
    imageProvider?: ImageGenerationProvider;
    compositorBinPath?: string | null;
  },
  opts: {
    projectId: string;
    pageId: string;
    dpi?: 350 | 600;
    /** 省略時は B5 幅 (182mm) × dpi。CI/軽量出力時は明示指定可能。 */
    widthPx?: number;
    toneMode?: "color" | "grayscale" | "halftone";
  },
): Promise<{
  psdBytes: Uint8Array;
  widthPx: number;
  heightPx: number;
  dpi: 350 | 600;
}> {
  const page = deps.store.getPage(opts.projectId, opts.pageId);
  if (!page) {
    throw new NotFoundError(`Page "${opts.pageId}" was not found`);
  }
  const compositorBin = resolveCompositorBinary(deps.compositorBinPath);
  if (!compositorBin) {
    throw new Error(
      "manga-compositor binary not found; build with `cargo build --release --manifest-path native/manga-compositor/Cargo.toml`",
    );
  }

  const dpi: 350 | 600 = opts.dpi === 600 ? 600 : 350;
  const physicalWidthMm = page.spec.page.aspectRatio[0] || 182;
  const defaultWidthPx = Math.round((physicalWidthMm / 25.4) * dpi);
  const widthPx = Math.max(128, Math.round(opts.widthPx ?? defaultWidthPx));
  const heightPx = Math.max(128, Math.round(widthPx * page.spec.page.height));
  const toneMode = opts.toneMode ?? "color";

  const scratch = mkdtempSync(join(tmpdir(), "guruguru-psd-"));
  try {
    const manifest = await buildPagePsdManifest(
      deps,
      page,
      { dpi, widthPx, heightPx, toneMode },
      scratch,
    );
    const manifestPath = join(scratch, "psd_manifest.json");
    const outPsdPath = join(scratch, `${page.id}.psd`);
    await Bun.write(manifestPath, JSON.stringify(manifest));

    await runCompositorCli(compositorBin, [
      "export-psd",
      "--manifest",
      manifestPath,
      "--out",
      outPsdPath,
    ]);

    const psdBytes = await Bun.file(outPsdPath).bytes();
    return { psdBytes, widthPx, heightPx, dpi };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function exportPagePngBytes(
  deps: {
    store: MangaStore;
    imageProvider?: ImageGenerationProvider;
    compositorBinPath?: string | null;
  },
  opts: {
    projectId: string;
    pageId: string;
    widthPx?: number;
    toneMode?: "color" | "grayscale" | "halftone";
  },
): Promise<Uint8Array> {
  const page = deps.store.getPage(opts.projectId, opts.pageId);
  if (!page) throw new NotFoundError(`Page "${opts.pageId}" was not found`);
  const widthPx = Math.min(
    4096,
    Math.max(128, Math.round(opts.widthPx ?? 1200)),
  );
  const heightPx = Math.max(128, Math.round(widthPx * page.spec.page.height));
  const toneMode = opts.toneMode ?? "color";
  const compositorBin = resolveCompositorBinary(deps.compositorBinPath);

  if (compositorBin && existsSync(compositorBin)) {
    const scratch = mkdtempSync(join(tmpdir(), "guruguru-merged-png-"));
    try {
      const manifest = await buildPagePsdManifest(
        deps,
        page,
        { dpi: 350, widthPx, heightPx, toneMode },
        scratch,
      );
      const manifestPath = join(scratch, "merged_manifest.json");
      const outPngPath = join(scratch, `${page.id}.png`);
      await Bun.write(manifestPath, JSON.stringify(manifest));
      await runCompositorCli(compositorBin, [
        "render-merged",
        "--manifest",
        manifestPath,
        "--out",
        outPngPath,
      ]);
      return await Bun.file(outPngPath).bytes();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  return await renderSpecPagePreviewPng(page.spec, {
    widthPx,
    compositorBinPath: compositorBin,
    slotImages: resolveSlotActiveImageMap(deps.store, page.spec),
    overlaySvg: buildPanelPreviewOverlaySvg(page.spec, widthPx, heightPx),
    drawWireframe: false,
  });
}

export async function exportProjectPdfBytes(
  deps: {
    store: MangaStore;
    imageProvider?: ImageGenerationProvider;
    compositorBinPath?: string | null;
  },
  opts: {
    projectId: string;
    widthPx?: number;
    toneMode?: "color" | "grayscale" | "halftone";
  },
): Promise<Uint8Array> {
  const project = deps.store.getProject(opts.projectId);
  if (!project) {
    throw new NotFoundError(`Project "${opts.projectId}" was not found`);
  }
  const pages = deps.store.listPages(opts.projectId);
  if (pages.length === 0) {
    throw new Error(
      `Project "${opts.projectId}" has no pages to export as PDF`,
    );
  }
  const pagePngs: Uint8Array[] = [];
  for (const page of pages) {
    const png = await exportPagePngBytes(deps, {
      projectId: opts.projectId,
      pageId: page.id,
      widthPx: opts.widthPx ?? 1024,
      ...(opts.toneMode ? { toneMode: opts.toneMode } : {}),
    });
    pagePngs.push(png);
  }
  return await buildPdfFromPngPages(pagePngs);
}

export function exportProjectDialogueTxt(
  store: MangaStore,
  projectId: string,
): string {
  const project = store.getProject(projectId);
  if (!project) throw new NotFoundError(`Project "${projectId}" was not found`);
  const pages = store.listPages(projectId);
  return formatDialogueReadingOrderTxt(pages, project.title);
}

export function exportProjectDialogueJson(
  store: MangaStore,
  projectId: string,
) {
  const project = store.getProject(projectId);
  if (!project) throw new NotFoundError(`Project "${projectId}" was not found`);
  const pages = store.listPages(projectId);
  return formatDialogueReadingOrderJson(projectId, pages, project.title);
}

export function buildPanelPreviewOverlaySvg(
  spec: SpecPageV04,
  widthPx: number,
  heightPx: number,
  options: { includePanelBadges?: boolean } = {},
): string {
  const pieces: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${widthPx} ${heightPx}" width="${widthPx}" height="${heightPx}">`,
  ];
  const stripOuter = (s: string) =>
    s.replace(/^<svg[^>]*>/, "").replace(/<\/svg>$/, "");

  // Unrendered draft SFX glyphs (renderedAssetPath items are composited directly by Rust)
  for (const sfx of spec.sfx) {
    if (!sfx.renderedAssetPath) {
      pieces.push(stripOuter(buildSfxGlyphSvg(sfx, widthPx, heightPx, true)));
    }
  }

  for (const balloon of spec.balloons) {
    const svgs = buildBalloonLayerSvgs(balloon, widthPx, heightPx);
    if (svgs.tailSvg) pieces.push(stripOuter(svgs.tailSvg));
    pieces.push(stripOuter(svgs.fillSvg));
    pieces.push(stripOuter(svgs.strokeSvg));
    if (balloon.text.trim()) {
      pieces.push(stripOuter(buildDialogueTextSvg(balloon, widthPx, heightPx)));
    }
  }

  // Optional fontkit-outlined panel reading order badges (#1, #2, ...) for spatial preview PNGs
  if (options.includePanelBadges) {
    const provider = safeFontProvider("default");
    const badgeStyle: TextStyle = {
      fontId: "default",
      size: 0.022,
      direction: "horizontal",
      color: "#ffffff",
      align: "center",
    };
    const badgeParts: string[] = [];
    for (const panel of spec.panels) {
      const [bx1, by1] = panelBounds(panel.shape);
      const cx = Math.min(0.95, Math.max(0.03, bx1 + 0.028));
      const cy = Math.min(spec.page.height - 0.03, Math.max(0.03, by1 + 0.024));
      badgeParts.push(
        `<rect x="${(cx - 0.024).toFixed(4)}" y="${(cy - 0.017).toFixed(4)}" width="0.048" height="0.034" rx="0.008" fill="#1d4ed8" fill-opacity="0.88" />`,
      );
      const layout = layoutText(provider, {
        text: `#${panel.order}`,
        style: badgeStyle,
      });
      badgeParts.push(renderTextSvg(layout, { x: cx, y: cy }, 0, badgeStyle));
    }

    // Small amber reading-order badges on balloons (preview.png only) for instant RTL QA
    const balloonBadgeStyle: TextStyle = {
      fontId: "default",
      size: 0.016,
      direction: "horizontal",
      color: "#ffffff",
      align: "center",
    };
    for (let i = 0; i < spec.balloons.length; i += 1) {
      const b = spec.balloons[i]!;
      const bx = Math.min(0.97, Math.max(0.03, b.center[0] + b.size[0] * 0.42));
      const by = Math.min(
        spec.page.height - 0.03,
        Math.max(0.03, b.center[1] - b.size[1] * 0.42),
      );
      badgeParts.push(
        `<circle cx="${bx.toFixed(4)}" cy="${by.toFixed(4)}" r="0.014" fill="#d97706" fill-opacity="0.92" />`,
      );
      const bLayout = layoutText(provider, {
        text: `${b.order}`,
        style: balloonBadgeStyle,
      });
      badgeParts.push(
        renderTextSvg(bLayout, { x: bx, y: by }, 0, balloonBadgeStyle),
      );
    }
    pieces.push(`<g transform="scale(${widthPx})">${badgeParts.join("")}</g>`);
  }

  pieces.push("</svg>");
  return pieces.join("\n");
}

export type ExportablePanelShape = SpecPanelV04;
