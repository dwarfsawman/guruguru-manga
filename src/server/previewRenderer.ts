/**
 * ADR-002 / ADR-004 空間プレビュー生成器（`render-preview`）および `Bun.Image` サムネイルユーティリティ。
 *
 * - Phase 3 でビルドされる `native/manga-compositor`（Rust CLI）のパスが明示注入されている場合は
 *   JSON マニフェスト＋一時ファイル経由でサブプロセス呼び出しする。
 * - Rust バイナリ未ビルド時（Phase 2 / ヘッドレス CI）は、同一 SPEC v0.4 入力から
 *   多角形コマ・読み順・2D ステージポーン（BBox + 8方向ダイヤル）・部分ぶち抜き枠・吹き出し・指示ピンを描画した
 *   SVG および `Bun.Image` ネイティブエンコードによる軽量ワイヤーフレーム PNG を決定論的に返す。
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BodyFacing8 } from "../shared/domain";
import { escapeHtml } from "../shared/htmlEscape";
import { panelBounds } from "../shared/pageLayout";
import { panelShapeToPolygon } from "../shared/panelShapeEdit";
import { panelGenerationBounds, type SpecPageV04 } from "../shared/specV04";

export interface PreviewProtrusionMaskEntry {
  birefnetMaskPath?: string | null;
  sam3PawnMaskPath?: string | null;
  frameKnockoutHaloPx?: number;
}

export interface CompositorPreviewManifest {
  version: "0.4.0";
  widthPx: number;
  heightPx: number;
  spec: SpecPageV04;
  slotImages: Record<string, string>;
  protrusionMasks?: Record<string, PreviewProtrusionMaskEntry>;
  overlaySvg?: string;
  drawWireframe?: boolean;
}

export interface RenderPreviewOptions {
  widthPx?: number;
  /** Phase 3 `native/manga-compositor` 実行ファイルパス（バイナリ外から明示注入）。 */
  compositorBinPath?: string | null;
  /** `panel.slotId` -> アクティブ `Revision.imagePath` の解決マップ。 */
  slotImages?: Record<string, string>;
  /** `panel.id` -> キャッシュ済みぶち抜きマスクパス（プレビューでのぶち抜き再現用）。 */
  protrusionMasks?: Record<string, PreviewProtrusionMaskEntry>;
  /** 吹き出し＋fontkit文字パス＋ドラフト擬音＋パネル番号の合成オーバーレイ SVG。 */
  overlaySvg?: string;
  /** ポーン枠・ピン・ぶち抜き点線などの空間ワイヤーフレームを描画するか（既定 true）。 */
  drawWireframe?: boolean;
}

function facingUnitVector(facing: BodyFacing8): [number, number] {
  const d = Math.SQRT1_2;
  switch (facing) {
    case "N":
      return [0, -1];
    case "NE":
      return [d, -d];
    case "E":
      return [1, 0];
    case "SE":
      return [d, d];
    case "S":
      return [0, 1];
    case "SW":
      return [-d, d];
    case "W":
      return [-1, 0];
    case "NW":
      return [-d, -d];
  }
}

/**
 * SPEC v0.4 ページの空間レイアウト確認用 SVG を決定論的に描画する。
 */
export function renderSpecPagePreviewSvg(
  spec: SpecPageV04,
  widthPx = 720,
): string {
  const heightPx = Math.max(64, Math.round(widthPx * spec.page.height));
  const scale = widthPx;
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${widthPx} ${heightPx}" width="${widthPx}" height="${heightPx}">`,
    `<rect x="0" y="0" width="${widthPx}" height="${heightPx}" fill="#ffffff" />`,
  ];

  for (const panel of spec.panels) {
    if (panel.protrusion) {
      const [gx1, gy1, gx2, gy2] = panelGenerationBounds(panel);
      parts.push(
        `<rect x="${(gx1 * scale).toFixed(2)}" y="${(gy1 * scale).toFixed(2)}" width="${((gx2 - gx1) * scale).toFixed(2)}" height="${((gy2 - gy1) * scale).toFixed(2)}" fill="none" stroke="#f97316" stroke-width="1.5" stroke-dasharray="6 4" />`,
      );
    }

    const poly = panelShapeToPolygon(panel.shape);
    const stroke = panel.role === "figure" ? "#9333ea" : "#111827";
    const dash = panel.role === "figure" ? ' stroke-dasharray="8 4"' : "";
    if (poly && poly.length >= 3) {
      const pts = poly
        .map(([x, y]) => `${(x * scale).toFixed(2)},${(y * scale).toFixed(2)}`)
        .join(" ");
      parts.push(
        `<polygon points="${pts}" fill="${panel.role === "figure" ? "none" : "#f8fafc"}" stroke="${stroke}" stroke-width="${Math.max(1.5, (panel.frame?.strokeWidth ?? 0.006) * scale)}"${dash} />`,
      );
    }

    const [bx1, by1] = panelBounds(panel.shape);
    parts.push(
      `<text x="${(Math.max(0.01, bx1) * scale + 8).toFixed(2)}" y="${(Math.max(0.01, by1) * scale + 20).toFixed(2)}" font-family="sans-serif" font-size="14" font-weight="bold" fill="#1d4ed8">#${panel.order} ${escapeHtml(panel.id)}</text>`,
    );

    for (const pawn of panel.subjects) {
      const [x1, y1, x2, y2] = pawn.bbox;
      const cx = ((x1 + x2) / 2) * scale;
      const cy = ((y1 + y2) / 2) * scale;
      const [vx, vy] = facingUnitVector(pawn.facing);
      const radius = Math.min((x2 - x1) * scale, (y2 - y1) * scale) * 0.25;
      parts.push(
        `<rect x="${(x1 * scale).toFixed(2)}" y="${(y1 * scale).toFixed(2)}" width="${((x2 - x1) * scale).toFixed(2)}" height="${((y2 - y1) * scale).toFixed(2)}" fill="rgba(37,99,235,0.10)" stroke="#2563eb" stroke-width="2" />`,
        `<line x1="${cx.toFixed(2)}" y1="${cy.toFixed(2)}" x2="${(cx + vx * radius).toFixed(2)}" y2="${(cy + vy * radius).toFixed(2)}" stroke="#2563eb" stroke-width="2.5" />`,
        `<text x="${(x1 * scale + 4).toFixed(2)}" y="${(y1 * scale + 15).toFixed(2)}" font-family="sans-serif" font-size="12" fill="#1e40af">${escapeHtml(pawn.castId)} (${pawn.facing})</text>`,
      );
    }

    for (const pin of panel.feedbackPins) {
      if (pin.resolved) continue;
      const px = pin.position[0] * scale;
      const py = pin.position[1] * scale;
      parts.push(
        `<circle cx="${px.toFixed(2)}" cy="${py.toFixed(2)}" r="6" fill="#dc2626" />`,
      );
    }
  }

  for (const balloon of spec.balloons) {
    const [cx, cy] = balloon.center;
    const [bw, bh] = balloon.size;
    parts.push(
      `<ellipse cx="${(cx * scale).toFixed(2)}" cy="${(cy * scale).toFixed(2)}" rx="${((bw / 2) * scale).toFixed(2)}" ry="${((bh / 2) * scale).toFixed(2)}" fill="#ffffff" stroke="#111827" stroke-width="2" />`,
    );
  }

  parts.push("</svg>");
  return parts.join("\n");
}

/**
 * 24-bit 非圧縮 BMP (top-down DIB) キャンバスを構築し、Bresenham 線分で空間ワイヤーフレームを描画する。
 * エンコードとリサイズは `Bun.Image` のネイティブ SIMD パイプラインに委譲する。
 */
function buildWireframeBmp(spec: SpecPageV04, widthPx: number): Uint8Array {
  const heightPx = Math.max(64, Math.round(widthPx * spec.page.height));
  const rowStride = Math.ceil((widthPx * 3) / 4) * 4;
  const pixelBytes = rowStride * heightPx;
  const headerSize = 54;
  const buf = new Uint8Array(headerSize + pixelBytes);
  const view = new DataView(buf.buffer);

  // BITMAPFILEHEADER (14 bytes)
  buf[0] = 0x42; // 'B'
  buf[1] = 0x4d; // 'M'
  view.setUint32(2, headerSize + pixelBytes, true);
  view.setUint32(10, headerSize, true);

  // BITMAPINFOHEADER (40 bytes, negative height = top-down scanlines)
  view.setUint32(14, 40, true);
  view.setInt32(18, widthPx, true);
  view.setInt32(22, -heightPx, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 24, true);
  view.setUint32(30, 0, true);
  view.setUint32(34, pixelBytes, true);
  view.setInt32(38, 2835, true);
  view.setInt32(42, 2835, true);

  // 白紙背景 (#ffffff)
  buf.fill(0xff, headerSize);

  const setPixel = (x: number, y: number, r: number, g: number, b: number) => {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= widthPx || iy < 0 || iy >= heightPx) return;
    const offset = headerSize + iy * rowStride + ix * 3;
    buf[offset] = b;
    buf[offset + 1] = g;
    buf[offset + 2] = r;
  };

  const drawLine = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    rgb: readonly [number, number, number],
    thickness = 1,
  ) => {
    let cx = Math.round(x0);
    let cy = Math.round(y0);
    const tx = Math.round(x1);
    const ty = Math.round(y1);
    const dx = Math.abs(tx - cx);
    const sx = cx < tx ? 1 : -1;
    const dy = -Math.abs(ty - cy);
    const sy = cy < ty ? 1 : -1;
    let err = dx + dy;

    for (let guard = 0; guard <= widthPx + heightPx + 4; guard += 1) {
      for (let ox = -thickness + 1; ox < thickness; ox += 1) {
        for (let oy = -thickness + 1; oy < thickness; oy += 1) {
          setPixel(cx + ox, cy + oy, rgb[0], rgb[1], rgb[2]);
        }
      }
      if (cx === tx && cy === ty) break;
      const e2 = 2 * err;
      if (e2 >= dy) {
        err += dy;
        cx += sx;
      }
      if (e2 <= dx) {
        err += dx;
        cy += sy;
      }
    }
  };

  const drawRect = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    rgb: readonly [number, number, number],
    thickness = 1,
  ) => {
    drawLine(x1, y1, x2, y1, rgb, thickness);
    drawLine(x2, y1, x2, y2, rgb, thickness);
    drawLine(x2, y2, x1, y2, rgb, thickness);
    drawLine(x1, y2, x1, y1, rgb, thickness);
  };

  const scale = widthPx;
  for (const panel of spec.panels) {
    if (panel.protrusion) {
      const [gx1, gy1, gx2, gy2] = panelGenerationBounds(panel);
      drawRect(
        gx1 * scale,
        gy1 * scale,
        gx2 * scale,
        gy2 * scale,
        [249, 115, 22],
        1,
      );
    }

    const poly = panelShapeToPolygon(panel.shape);
    const frameColor: [number, number, number] =
      panel.role === "figure" ? [147, 51, 234] : [17, 24, 39];
    if (poly && poly.length >= 3) {
      for (let i = 0; i < poly.length; i += 1) {
        const a = poly[i]!;
        const b = poly[(i + 1) % poly.length]!;
        drawLine(
          a[0] * scale,
          a[1] * scale,
          b[0] * scale,
          b[1] * scale,
          frameColor,
          2,
        );
      }
    }

    for (const pawn of panel.subjects) {
      const [x1, y1, x2, y2] = pawn.bbox;
      drawRect(
        x1 * scale,
        y1 * scale,
        x2 * scale,
        y2 * scale,
        [37, 99, 235],
        2,
      );
      const cx = ((x1 + x2) / 2) * scale;
      const cy = ((y1 + y2) / 2) * scale;
      const [vx, vy] = facingUnitVector(pawn.facing);
      const len = Math.max(
        8,
        Math.min((x2 - x1) * scale, (y2 - y1) * scale) * 0.25,
      );
      drawLine(cx, cy, cx + vx * len, cy + vy * len, [29, 78, 216], 2);
    }

    for (const pin of panel.feedbackPins) {
      if (pin.resolved) continue;
      const px = pin.position[0] * scale;
      const py = pin.position[1] * scale;
      drawLine(px - 5, py - 5, px + 5, py + 5, [220, 38, 38], 2);
      drawLine(px + 5, py - 5, px - 5, py + 5, [220, 38, 38], 2);
    }
  }

  for (const balloon of spec.balloons) {
    const [cx, cy] = balloon.center;
    const [bw, bh] = balloon.size;
    drawRect(
      (cx - bw / 2) * scale,
      (cy - bh / 2) * scale,
      (cx + bw / 2) * scale,
      (cy + bh / 2) * scale,
      [5, 150, 105],
      2,
    );
  }

  return buf;
}

/**
 * ADR-004 `render-preview`:
 * `native/manga-compositor` が利用可能ならサブプロセス実行し、未ビルド環境では
 * ワイヤーフレーム描画を `Bun.Image` で PNG エンコードして返す。
 */
export async function renderSpecPagePreviewPng(
  spec: SpecPageV04,
  options: RenderPreviewOptions = {},
): Promise<Uint8Array> {
  const widthPx = Math.min(
    2048,
    Math.max(128, Math.round(options.widthPx ?? 640)),
  );
  const heightPx = Math.max(128, Math.round(widthPx * spec.page.height));
  const compositorBin =
    options.compositorBinPath ?? process.env.GURUGURU_COMPOSITOR_BIN ?? null;

  if (compositorBin && existsSync(compositorBin)) {
    const scratch = mkdtempSync(join(tmpdir(), "guruguru-preview-"));
    try {
      const manifestPath = join(scratch, "manifest.json");
      const outPath = join(scratch, "preview.png");
      const manifest: CompositorPreviewManifest = {
        version: "0.4.0",
        widthPx,
        heightPx,
        spec,
        slotImages: options.slotImages ?? {},
        ...(options.protrusionMasks &&
        Object.keys(options.protrusionMasks).length > 0
          ? { protrusionMasks: options.protrusionMasks }
          : {}),
        ...(options.overlaySvg ? { overlaySvg: options.overlaySvg } : {}),
        ...(options.drawWireframe !== undefined
          ? { drawWireframe: options.drawWireframe }
          : {}),
      };
      await Bun.write(manifestPath, JSON.stringify(manifest));
      const proc = Bun.spawn(
        [
          compositorBin,
          "preview",
          "--manifest",
          manifestPath,
          "--out",
          outPath,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const exitCode = await proc.exited;
      if (exitCode !== 0) {
        const errText = await new Response(proc.stderr).text();
        throw new Error(
          `manga-compositor exited with code ${exitCode}: ${errText.trim()}`,
        );
      }
      return await Bun.file(outPath).bytes();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  const bmp = buildWireframeBmp(spec, widthPx);
  return await new Bun.Image(bmp).png({ compressionLevel: 6 }).bytes();
}

/**
 * ADR-002 `Bun.Image` による監査・サムネイル用の縮小 PNG 生成（`sharp` 非依存）。
 */
export async function createThumbnailPng(
  sourceBytesOrPath: string | Uint8Array,
  maxDimensionPx = 512,
): Promise<Uint8Array> {
  return await new Bun.Image(sourceBytesOrPath)
    .resize(maxDimensionPx, maxDimensionPx, {
      fit: "inside",
      withoutEnlargement: true,
    })
    .png({ compressionLevel: 6 })
    .bytes();
}
