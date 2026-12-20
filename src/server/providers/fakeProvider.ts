/**
 * GPU・外部 API なしの CI / ローカル制作・単体テスト用モックプロバイダ（ADR-005 / ADR-007）。
 *
 * - `fakeImageProvider`: 24bit BMP → `Bun.Image` により高速かつ決定論的なストーリーボード下絵 PNG
 *   （宇宙/コックピット/都市/格納庫/効果線背景＋ポーン位置の人物・機体シルエット＋ぶち抜きマスク）を生成。
 * - `fakeDecisionProvider`: `gemini-decision-2` / `jev-1.16.0` の較正済み確率応答を決定論的に模擬。
 */
import { existsSync } from "node:fs";
import type { BodyFacing8 } from "../../shared/domain";
import { createBinaryRectMaskPng } from "../pngMaskStats";
import {
  FIXED_COMFY_GRAPHS,
  type BiRefNetCutoutRequest,
  type BiRefNetCutoutResult,
  type DecisionAnswer,
  type DecisionBatchRequest,
  type DecisionBatchResponse,
  type DecisionModelId,
  type DecisionProvider,
  type Flux3BBoxGenRequest,
  type Flux3InpaintRequest,
  type GeneratedImageArtifact,
  type ImageGenerationProvider,
  type ImageProviderCapabilities,
  type Sam3DetectRequest,
  type Sam3DetectResult,
} from "./types";

/** デコード可能な 1x1 透過/白 PNG バイト列。 */
export const MINIMAL_VALID_PNG_BYTES = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==",
    "base64",
  ),
);

export interface FakeProviderState {
  sam3Overrides: Map<string, Sam3DetectResult>;
  decisionOverrides: Map<string, Record<string, DecisionAnswer>>;
  slotLayouts: Map<
    string,
    {
      canvas: { widthPx: number; heightPx: number };
      pawns: Flux3BBoxGenRequest["pawns"];
    }
  >;
  callLog: Array<{
    kind: string;
    slotId?: string;
    model?: string;
    targetNoun?: string;
  }>;
}

const state: FakeProviderState = {
  sam3Overrides: new Map(),
  decisionOverrides: new Map(),
  slotLayouts: new Map(),
  callLog: [],
};

export function resetFakeProviders(): void {
  state.sam3Overrides.clear();
  state.decisionOverrides.clear();
  state.slotLayouts.clear();
  state.callLog.length = 0;
}

export function programFakeSam3Result(
  targetNoun: string,
  result: Sam3DetectResult,
): void {
  state.sam3Overrides.set(targetNoun, result);
}

export function programFakeDecisionAnswers(
  model: DecisionModelId,
  answers: Record<string, DecisionAnswer>,
): void {
  state.decisionOverrides.set(model, answers);
}

export function getFakeProviderCallLog(): ReadonlyArray<{
  kind: string;
  slotId?: string;
  model?: string;
  targetNoun?: string;
}> {
  return state.callLog;
}

// --- Deterministic visual manga storyboard plate renderer (pure TS BMP -> Bun.Image PNG) ---

type Rgb = readonly [number, number, number];

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function facingDelta(facing: BodyFacing8): [number, number] {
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

function castPalette(castId: string): { body: Rgb; accent: Rgb; head: Rgb } {
  const id = castId.toLowerCase();
  if (id.includes("alice")) {
    return {
      body: [56, 66, 88],
      accent: [200, 214, 232],
      head: [232, 236, 244],
    };
  }
  if (id.includes("mira")) {
    return {
      body: [86, 174, 238],
      accent: [176, 230, 255],
      head: [224, 246, 255],
    };
  }
  if (id.includes("white_rabbit") || id.includes("mecha")) {
    return {
      body: [235, 240, 248],
      accent: [56, 148, 232],
      head: [248, 250, 255],
    };
  }
  if (id.includes("kain")) {
    return { body: [36, 38, 48], accent: [216, 48, 62], head: [218, 212, 214] };
  }
  if (id.includes("red_queen")) {
    return {
      body: [132, 34, 52],
      accent: [234, 62, 86],
      head: [242, 224, 228],
    };
  }
  if (id.includes("beast") || id.includes("tower") || id.includes("drone")) {
    return { body: [42, 46, 56], accent: [220, 52, 52], head: [76, 82, 96] };
  }
  if (id.includes("shido")) {
    return {
      body: [226, 228, 232],
      accent: [110, 122, 138],
      head: [224, 216, 210],
    };
  }
  const h = hashString(id);
  return {
    body: [70 + (h % 70), 80 + ((h >> 4) % 70), 95 + ((h >> 8) % 70)],
    accent: [180, 195, 215],
    head: [228, 226, 224],
  };
}

async function renderSyntheticStoryboardPng(
  req: Flux3BBoxGenRequest,
): Promise<Uint8Array> {
  const aspect =
    Math.max(64, req.canvas.widthPx) / Math.max(64, req.canvas.heightPx);
  const maxLong = 320;
  const width =
    aspect >= 1 ? maxLong : Math.max(96, Math.round(maxLong * aspect));
  const height =
    aspect >= 1 ? Math.max(96, Math.round(maxLong / aspect)) : maxLong;

  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowStride * height;
  const headerSize = 54;
  const buf = new Uint8Array(headerSize + pixelBytes);
  const view = new DataView(buf.buffer);

  buf[0] = 0x42;
  buf[1] = 0x4d;
  view.setUint32(2, headerSize + pixelBytes, true);
  view.setUint32(10, headerSize, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, -height, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 24, true);
  view.setUint32(30, 0, true);
  view.setUint32(34, pixelBytes, true);
  view.setInt32(38, 2835, true);
  view.setInt32(42, 2835, true);

  const setPx = (x: number, y: number, rgb: Rgb) => {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= width || iy < 0 || iy >= height) return;
    const off = headerSize + iy * rowStride + ix * 3;
    buf[off] = rgb[2];
    buf[off + 1] = rgb[1];
    buf[off + 2] = rgb[0];
  };

  const drawLine = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    rgb: Rgb,
    thick = 1,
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
    const maxSteps = width + height + 8;
    for (let s = 0; s <= maxSteps; s += 1) {
      for (let ox = -thick + 1; ox < thick; ox += 1) {
        for (let oy = -thick + 1; oy < thick; oy += 1) {
          setPx(cx + ox, cy + oy, rgb);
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

  const fillCircle = (cx: number, cy: number, r: number, rgb: Rgb) => {
    const r2 = r * r;
    const x0 = Math.max(0, Math.floor(cx - r));
    const x1 = Math.min(width - 1, Math.ceil(cx + r));
    const y0 = Math.max(0, Math.floor(cy - r));
    const y1 = Math.min(height - 1, Math.ceil(cy + r));
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const dx = x - cx;
        const dy = y - cy;
        if (dx * dx + dy * dy <= r2) {
          setPx(x, y, rgb);
        }
      }
    }
  };

  const fillEllipse = (
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    rgb: Rgb,
  ) => {
    const safeRx = Math.max(1, rx);
    const safeRy = Math.max(1, ry);
    const x0 = Math.max(0, Math.floor(cx - safeRx));
    const x1 = Math.min(width - 1, Math.ceil(cx + safeRx));
    const y0 = Math.max(0, Math.floor(cy - safeRy));
    const y1 = Math.min(height - 1, Math.ceil(cy + safeRy));
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const nx = (x - cx) / safeRx;
        const ny = (y - cy) / safeRy;
        if (nx * nx + ny * ny <= 1) {
          setPx(x, y, rgb);
        }
      }
    }
  };

  const pLower = req.prompt.toLowerCase();
  const isEffect =
    pLower.includes("speedline") || pLower.includes("effect background");
  const isBlank = pLower.includes("minimal white background");
  const isSpace =
    pLower.includes("space") ||
    pLower.includes("lunar") ||
    pLower.includes("orbit") ||
    pLower.includes("moon");
  const isCockpit = pLower.includes("cockpit") || pLower.includes("alert");
  const isSunset = pLower.includes("sunset") || pLower.includes("evening");
  const isCouncil =
    pLower.includes("council") ||
    pLower.includes("night") ||
    pLower.includes("hangar") ||
    pLower.includes("dark");

  let topBg: Rgb = [228, 234, 244];
  let botBg: Rgb = [196, 206, 222];
  if (isBlank) {
    topBg = [248, 249, 252];
    botBg = [238, 242, 248];
  } else if (isEffect) {
    topBg = [242, 245, 250];
    botBg = [214, 222, 236];
  } else if (isSpace) {
    topBg = [24, 30, 48];
    botBg = [46, 58, 86];
  } else if (isCockpit) {
    topBg = [58, 28, 36];
    botBg = [30, 26, 38];
  } else if (isSunset) {
    topBg = [214, 154, 126];
    botBg = [118, 96, 122];
  } else if (isCouncil) {
    topBg = [46, 54, 72];
    botBg = [84, 94, 114];
  }

  for (let y = 0; y < height; y += 1) {
    const t = y / Math.max(1, height - 1);
    const r = Math.round(topBg[0] + (botBg[0] - topBg[0]) * t);
    const g = Math.round(topBg[1] + (botBg[1] - topBg[1]) * t);
    const b = Math.round(topBg[2] + (botBg[2] - topBg[2]) * t);
    for (let x = 0; x < width; x += 1) {
      setPx(x, y, [r, g, b]);
    }
  }

  // Scene mood lineart cues
  const seedHash = hashString(`${req.slotId}:${req.seed}:${req.prompt}`);
  if (isEffect) {
    const cx = width * 0.5;
    const cy = height * 0.48;
    const rays = 28;
    for (let i = 0; i < rays; i += 1) {
      const ang = (i / rays) * Math.PI * 2 + (seedHash % 10) * 0.03;
      const rIn = Math.min(width, height) * (0.24 + (i % 3) * 0.06);
      const rOut = Math.max(width, height) * 0.8;
      drawLine(
        cx + Math.cos(ang) * rIn,
        cy + Math.sin(ang) * rIn,
        cx + Math.cos(ang) * rOut,
        cy + Math.sin(ang) * rOut,
        [82, 92, 112],
        1,
      );
    }
  } else if (isSpace) {
    // Pale moon disc + stars
    fillCircle(
      width * 0.24,
      height * 0.28,
      Math.min(width, height) * 0.16,
      [188, 206, 236],
    );
    for (let i = 0; i < 42; i += 1) {
      const sx = ((seedHash + i * 73) % (width - 4)) + 2;
      const sy = ((seedHash * 3 + i * 131) % (height - 4)) + 2;
      setPx(sx, sy, [238, 244, 255]);
      if (i % 5 === 0) setPx(sx + 1, sy, [196, 214, 248]);
    }
  } else if (isCockpit) {
    // Cockpit canopy diagonal ribs & crimson HUD frame
    drawLine(0, height * 0.18, width * 0.22, 0, [168, 54, 66], 2);
    drawLine(width, height * 0.18, width * 0.78, 0, [168, 54, 66], 2);
    drawLine(0, height * 0.82, width, height * 0.82, [130, 44, 56], 2);
    for (let x = 24; x < width - 24; x += 28) {
      drawLine(x, height * 0.86, x + 16, height * 0.86, [224, 72, 82], 1);
    }
  } else if (!isBlank) {
    // Perspective ground / architectural grid lines
    const horizonY = Math.round(height * 0.62);
    drawLine(0, horizonY, width, horizonY, [136, 146, 166], 1);
    for (let i = -3; i <= 3; i += 1) {
      drawLine(
        width * 0.5 + i * width * 0.08,
        horizonY,
        width * 0.5 + i * width * 0.34,
        height,
        [152, 162, 180],
        1,
      );
    }
  }

  // Render stylized manga subject silhouettes at each projected 2D stage pawn BBox
  for (const pawn of req.pawns) {
    const [nx1, ny1, nx2, ny2] = pawn.normalizedBBox;
    const x1 = nx1 * width;
    const y1 = ny1 * height;
    const x2 = nx2 * width;
    const y2 = ny2 * height;
    const pw = Math.max(12, x2 - x1);
    const ph = Math.max(16, y2 - y1);
    const cx = (x1 + x2) * 0.5;
    const pal = castPalette(pawn.castId);
    const isMecha =
      pawn.castId.toLowerCase().includes("rabbit") ||
      pawn.castId.toLowerCase().includes("mecha") ||
      pawn.castId.toLowerCase().includes("beast") ||
      pawn.castId.toLowerCase().includes("tower");

    // Torso / armor silhouette
    fillEllipse(cx, y1 + ph * 0.62, pw * 0.34, ph * 0.36, pal.body);
    // Shoulder / accent rim
    fillEllipse(cx, y1 + ph * 0.46, pw * 0.38, ph * 0.14, pal.accent);
    // Head silhouette (reach slightly higher when top-breakout pawn touches ny1 <= 0.02)
    const headCy = y1 + ph * (ny1 <= 0.02 ? 0.16 : 0.24);
    const headR = Math.max(6, Math.min(pw * 0.24, ph * 0.18));
    fillCircle(cx, headCy, headR, pal.head);

    if (isMecha && pawn.castId.toLowerCase().includes("rabbit")) {
      // Signature twin rabbit-ear sensor fins on WHITE RABBIT
      drawLine(
        cx - headR * 0.45,
        headCy - headR * 0.7,
        cx - headR * 0.9,
        Math.max(2, y1 + ph * 0.02),
        pal.accent,
        2,
      );
      drawLine(
        cx + headR * 0.45,
        headCy - headR * 0.7,
        cx + headR * 0.9,
        Math.max(2, y1 + ph * 0.02),
        pal.accent,
        2,
      );
    }

    // Subtle ink rim / facing cue on face
    const [fx, fy] = facingDelta(pawn.facing);
    if (pawn.facing !== "N") {
      fillCircle(
        cx + fx * headR * 0.32,
        headCy + fy * headR * 0.15,
        Math.max(1.5, headR * 0.14),
        [34, 40, 56],
      );
    }
    drawLine(
      cx,
      y1 + ph * 0.54,
      cx + fx * Math.min(pw, ph) * 0.24,
      y1 + ph * 0.54 + fy * Math.min(pw, ph) * 0.18,
      [255, 255, 255],
      1,
    );
  }

  return await new Bun.Image(buf).png({ compressionLevel: 4 }).bytes();
}

export const fakeImageProvider: ImageGenerationProvider = {
  id: "fake",

  async getCapabilities(): Promise<ImageProviderCapabilities> {
    return {
      providerId: "fake",
      displayName:
        "Fake ComfyUI 4-Graph Provider (Deterministic Storyboard Plates)",
      supportedGraphs: FIXED_COMFY_GRAPHS,
      maxReferenceImages: 10,
      checkedAt: "2026-12-19T00:00:00.000Z",
    };
  },

  async generatePanelBBox(
    req: Flux3BBoxGenRequest,
  ): Promise<GeneratedImageArtifact> {
    state.callLog.push({ kind: "flux3_bbox_gen", slotId: req.slotId });
    state.slotLayouts.set(req.slotId, {
      canvas: { widthPx: req.canvas.widthPx, heightPx: req.canvas.heightPx },
      pawns: req.pawns.map((p) => ({ ...p })),
    });
    const pngBytes = await renderSyntheticStoryboardPng(req);
    return {
      pngBytes,
      filename: `${req.slotId}_txt2img_${req.seed}.png`,
      seed: req.seed,
      graphId: "flux3_bbox_gen",
    };
  },

  async inpaintRegion(
    req: Flux3InpaintRequest,
  ): Promise<GeneratedImageArtifact> {
    state.callLog.push({ kind: "flux3_inpaint", slotId: req.slotId });
    let pngBytes: Uint8Array = MINIMAL_VALID_PNG_BYTES;
    if (existsSync(req.sourceImagePath)) {
      const existing = await Bun.file(req.sourceImagePath).bytes();
      if (existing.byteLength > 100) {
        pngBytes = existing;
      }
    }
    return {
      pngBytes,
      filename: `${req.slotId}_inpaint_${req.seed}.png`,
      seed: req.seed,
      graphId: "flux3_inpaint",
    };
  },

  async detectSam3(req: Sam3DetectRequest): Promise<Sam3DetectResult> {
    state.callLog.push({
      kind: "sam3_detect",
      slotId: req.slotId,
      targetNoun: req.targetNoun,
    });
    const override = state.sam3Overrides.get(req.targetNoun);
    if (override) return override;

    if (req.restrictPixelBBox && existsSync(req.sourceImagePath)) {
      try {
        const recorded = state.slotLayouts.get(req.slotId);
        const meta = recorded
          ? { width: recorded.canvas.widthPx, height: recorded.canvas.heightPx }
          : await new Bun.Image(req.sourceImagePath).metadata();
        const imgW = Math.max(1, meta.width || 1024);
        const imgH = Math.max(1, meta.height || 1024);
        const scaleW = Math.max(imgW, req.restrictPixelBBox[2]);
        const scaleH = Math.max(imgH, req.restrictPixelBBox[3]);
        const nx1 = Math.min(
          0.95,
          Math.max(0, req.restrictPixelBBox[0] / scaleW),
        );
        const ny1 = Math.min(
          0.95,
          Math.max(0, req.restrictPixelBBox[1] / scaleH),
        );
        const nx2 = Math.min(
          1,
          Math.max(nx1 + 0.05, req.restrictPixelBBox[2] / scaleW),
        );
        const ny2 = Math.min(
          1,
          Math.max(ny1 + 0.05, req.restrictPixelBBox[3] / scaleH),
        );
        const pw = nx2 - nx1;
        const ph = ny2 - ny1;
        const isFaceOnly = req.targetNoun.toLowerCase().includes("face");
        const fx1 = isFaceOnly ? nx1 + pw * 0.25 : nx1;
        const fy1 = isFaceOnly ? ny1 + ph * 0.08 : ny1;
        const fx2 = isFaceOnly ? nx1 + pw * 0.75 : nx2;
        const fy2 = isFaceOnly ? ny1 + ph * 0.42 : ny2;
        const area = Math.max(0.02, Math.min(0.45, (fx2 - fx1) * (fy2 - fy1)));
        return {
          maskPngBytes: await createBinaryRectMaskPng(256, 256, [
            Math.round(fx1 * 256),
            Math.round(fy1 * 256),
            Math.max(Math.round(fx1 * 256) + 4, Math.round(fx2 * 256)),
            Math.max(Math.round(fy1 * 256) + 4, Math.round(fy2 * 256)),
          ]),
          detectedNormalizedBBox: [fx1, fy1, fx2, fy2],
          maskAreaRatio: area,
        };
      } catch {
        // Fallback below
      }
    }

    return {
      maskPngBytes: MINIMAL_VALID_PNG_BYTES,
      detectedNormalizedBBox: [0.25, 0.15, 0.55, 0.45],
      maskAreaRatio: 0.09,
    };
  },

  async cutoutBiRefNet(
    req: BiRefNetCutoutRequest,
  ): Promise<BiRefNetCutoutResult> {
    state.callLog.push({ kind: "birefnet_cutout", slotId: req.slotId });
    const recorded = state.slotLayouts.get(req.slotId);
    let alphaMaskPngBytes: Uint8Array;
    if (recorded && recorded.pawns.length > 0) {
      // Build a pixel-accurate silhouette mask matching all drawn pawn silhouettes on this panel plate
      const mw = 256;
      const mh = 256;
      const rowStride = Math.ceil((mw * 3) / 4) * 4;
      const pixelBytes = rowStride * mh;
      const headerSize = 54;
      const bmp = new Uint8Array(headerSize + pixelBytes);
      const view = new DataView(bmp.buffer);
      bmp[0] = 0x42;
      bmp[1] = 0x4d;
      view.setUint32(2, headerSize + pixelBytes, true);
      view.setUint32(10, headerSize, true);
      view.setUint32(14, 40, true);
      view.setInt32(18, mw, true);
      view.setInt32(22, -mh, true);
      view.setUint16(26, 1, true);
      view.setUint16(28, 24, true);
      view.setUint32(34, pixelBytes, true);

      const paintWhite = (x: number, y: number) => {
        const ix = Math.round(x);
        const iy = Math.round(y);
        if (ix < 0 || ix >= mw || iy < 0 || iy >= mh) return;
        const off = headerSize + iy * rowStride + ix * 3;
        bmp[off] = 255;
        bmp[off + 1] = 255;
        bmp[off + 2] = 255;
      };
      const fillMaskEllipse = (
        cx: number,
        cy: number,
        rx: number,
        ry: number,
      ) => {
        const srx = Math.max(1, rx);
        const sry = Math.max(1, ry);
        for (
          let y = Math.max(0, Math.floor(cy - sry));
          y <= Math.min(mh - 1, Math.ceil(cy + sry));
          y += 1
        ) {
          for (
            let x = Math.max(0, Math.floor(cx - srx));
            x <= Math.min(mw - 1, Math.ceil(cx + srx));
            x += 1
          ) {
            const nx = (x - cx) / srx;
            const ny = (y - cy) / sry;
            if (nx * nx + ny * ny <= 1) paintWhite(x, y);
          }
        }
      };

      for (const pawn of recorded.pawns) {
        const [nx1, ny1, nx2, ny2] = pawn.normalizedBBox;
        const x1 = nx1 * mw;
        const y1 = ny1 * mh;
        const x2 = nx2 * mw;
        const y2 = ny2 * mh;
        const pw = Math.max(10, x2 - x1);
        const ph = Math.max(12, y2 - y1);
        const cx = (x1 + x2) * 0.5;
        const headCy = y1 + ph * (ny1 <= 0.02 ? 0.16 : 0.24);
        const headR = Math.max(5, Math.min(pw * 0.24, ph * 0.18));
        fillMaskEllipse(cx, y1 + ph * 0.62, pw * 0.36, ph * 0.37);
        fillMaskEllipse(cx, y1 + ph * 0.46, pw * 0.4, ph * 0.16);
        fillMaskEllipse(cx, headCy, headR + 1, headR + 1);
        if (pawn.castId.toLowerCase().includes("rabbit")) {
          // Include twin rabbit-ear antennae up to y1
          for (const side of [-1, 1]) {
            const sx = cx + side * headR * 0.45;
            const sy = headCy - headR * 0.7;
            const ex = cx + side * headR * 0.9;
            const ey = Math.max(1, y1 + ph * 0.01);
            for (let t = 0; t <= 40; t += 1) {
              const u = t / 40;
              fillMaskEllipse(sx + (ex - sx) * u, sy + (ey - sy) * u, 3, 3);
            }
          }
        }
      }
      alphaMaskPngBytes = await new Bun.Image(bmp)
        .png({ compressionLevel: 4 })
        .bytes();
    } else {
      alphaMaskPngBytes = await createBinaryRectMaskPng(
        160,
        160,
        [42, 6, 118, 146],
      );
    }
    const foregroundRgbaPngBytes = existsSync(req.sourceImagePath)
      ? await Bun.file(req.sourceImagePath).bytes()
      : MINIMAL_VALID_PNG_BYTES;
    return {
      foregroundRgbaPngBytes,
      alphaMaskPngBytes,
    };
  },
};

export function createFakeDecisionProvider(
  defaultModel: DecisionModelId = "gemini-decision-2",
): DecisionProvider {
  return {
    id: `fake-decision:${defaultModel}`,
    defaultModel,

    async evaluate(req: DecisionBatchRequest): Promise<DecisionBatchResponse> {
      const model = req.model ?? defaultModel;
      state.callLog.push({ kind: "decision_evaluate", model });
      const programmed = state.decisionOverrides.get(model) ?? {};
      const answers: Record<string, DecisionAnswer> = {};

      for (const [questionId, question] of Object.entries(req.questions)) {
        if (programmed[questionId]) {
          answers[questionId] = programmed[questionId]!;
          continue;
        }
        if (question.type === "noul") {
          answers[questionId] = {
            type: "noul",
            yesProbability: 0.9,
            confidence: 0.9,
          };
        } else if (question.type === "choice") {
          const keys = Object.keys(question.options);
          const first = keys[0] ?? "default";
          const probabilities: Record<string, number> = {};
          keys.forEach((key, idx) => {
            probabilities[key] = idx === 0 ? 1 : 0;
          });
          answers[questionId] = {
            type: "choice",
            choice: first,
            confidence: 1,
            probabilities,
          };
        } else {
          const count = Math.max(1, question.rubricLevels.length);
          const levelProbabilities = question.rubricLevels.map((_, idx) =>
            idx === count - 1 ? 1 : 0,
          );
          answers[questionId] = {
            type: "score",
            normalizedScore: 1,
            confidence: 1,
            levelProbabilities,
          };
        }
      }

      return {
        providerId: `fake-decision:${model}`,
        model,
        latencyMs: 1,
        answers,
      };
    },
  };
}
