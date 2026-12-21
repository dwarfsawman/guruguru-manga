/**
 * 純粋 TypeScript + `node:zlib` (`inflateSync`) による 8-bit PNG デコード・マスク統計・矩形クロップ。
 * Bun 1.5 の `Bun.Image` には `.raw()` / `.crop()` がないため、SAM3 マスク統計算出および
 * Phase 7 のコマ単位クロップ（Before/After JEV 視覚写植監査用）を外部依存なしで決定論的に実行する。
 */

import { inflateSync } from "node:zlib";

export interface PngMaskStats {
  width: number;
  height: number;
  foregroundPixels: number;
  totalPixels: number;
  maskAreaRatio: number;
  detectedNormalizedBBox: [number, number, number, number] | null;
}

export interface DecodedPngImage {
  width: number;
  height: number;
  channels: 1 | 2 | 3 | 4;
  /** Row-major raw pixel bytes (`width * height * channels`). */
  data: Uint8Array;
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** 8-bit 非インターレース PNG を生ピクセルバッファへデコードする。 */
export function decodePngRaw(pngBytes: Uint8Array): DecodedPngImage {
  if (pngBytes.byteLength < 33) {
    throw new Error("PNG buffer too small");
  }
  for (let i = 0; i < PNG_SIG.length; i += 1) {
    if (pngBytes[i] !== PNG_SIG[i]) {
      throw new Error("Invalid PNG signature");
    }
  }

  const view = new DataView(
    pngBytes.buffer,
    pngBytes.byteOffset,
    pngBytes.byteLength,
  );
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks: Uint8Array[] = [];

  while (offset + 12 <= pngBytes.byteLength) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(
      pngBytes[offset + 4]!,
      pngBytes[offset + 5]!,
      pngBytes[offset + 6]!,
      pngBytes[offset + 7]!,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > pngBytes.byteLength) break;

    if (type === "IHDR" && length >= 13) {
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = pngBytes[dataStart + 8]!;
      colorType = pngBytes[dataStart + 9]!;
    } else if (type === "IDAT") {
      idatChunks.push(pngBytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width === 0 || height === 0 || bitDepth !== 8) {
    throw new Error(
      `Unsupported PNG format (${width}x${height}, bitDepth=${bitDepth}, colorType=${colorType})`,
    );
  }

  const channels: 1 | 2 | 3 | 4 =
    colorType === 0
      ? 1
      : colorType === 2
        ? 3
        : colorType === 4
          ? 2
          : colorType === 6
            ? 4
            : 1;

  const totalIdatLen = idatChunks.reduce((sum, c) => sum + c.byteLength, 0);
  const compressed = new Uint8Array(totalIdatLen);
  let pos = 0;
  for (const chunk of idatChunks) {
    compressed.set(chunk, pos);
    pos += chunk.byteLength;
  }
  const inflated = new Uint8Array(inflateSync(compressed));
  const stride = width * channels;
  const prevRow = new Uint8Array(stride);
  const curRow = new Uint8Array(stride);
  const out = new Uint8Array(width * height * channels);

  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * (stride + 1);
    const filter = inflated[rowOffset] ?? 0;
    for (let i = 0; i < stride; i += 1) {
      const raw = inflated[rowOffset + 1 + i] ?? 0;
      const a = i >= channels ? curRow[i - channels]! : 0;
      const b = prevRow[i]!;
      const c = i >= channels ? prevRow[i - channels]! : 0;
      let val = raw;
      if (filter === 1) val = (raw + a) & 0xff;
      else if (filter === 2) val = (raw + b) & 0xff;
      else if (filter === 3) val = (raw + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (raw + paethPredictor(a, b, c)) & 0xff;
      curRow[i] = val;
    }
    out.set(curRow, y * stride);
    prevRow.set(curRow);
  }

  return { width, height, channels, data: out };
}

export function computePngMaskStats(
  pngBytes: Uint8Array,
  threshold = 128,
): PngMaskStats {
  const { width, height, channels, data } = decodePngRaw(pngBytes);
  const stride = width * channels;

  let fgCount = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y += 1) {
    const rowBase = y * stride;
    for (let x = 0; x < width; x += 1) {
      const base = rowBase + x * channels;
      const intensity =
        channels === 1
          ? data[base]!
          : channels === 2
            ? Math.min(data[base]!, data[base + 1]!)
            : channels === 3
              ? Math.round(
                  0.299 * data[base]! +
                    0.587 * data[base + 1]! +
                    0.114 * data[base + 2]!,
                )
              : data[base + 3]! === 0
                ? 0
                : Math.round(
                    0.299 * data[base]! +
                      0.587 * data[base + 1]! +
                      0.114 * data[base + 2]!,
                  );
      if (intensity >= threshold) {
        fgCount += 1;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }

  const totalPixels = width * height;
  return {
    width,
    height,
    foregroundPixels: fgCount,
    totalPixels,
    maskAreaRatio: totalPixels > 0 ? fgCount / totalPixels : 0,
    detectedNormalizedBBox:
      fgCount > 0
        ? [minX / width, minY / height, (maxX + 1) / width, (maxY + 1) / height]
        : null,
  };
}

/**
 * PNG バイト列から指定矩形 `[x, y, width, height]` を切り出して PNG として返す。
 * 透明画素は白背景へ合成する（漫画コマ検品用途）。
 */
export async function cropPngRect(
  pngBytes: Uint8Array,
  rectPx: readonly [number, number, number, number],
): Promise<Uint8Array> {
  const decoded = decodePngRaw(pngBytes);
  const rx = Math.max(0, Math.min(decoded.width - 1, Math.floor(rectPx[0])));
  const ry = Math.max(0, Math.min(decoded.height - 1, Math.floor(rectPx[1])));
  const rw = Math.max(1, Math.min(decoded.width - rx, Math.ceil(rectPx[2])));
  const rh = Math.max(1, Math.min(decoded.height - ry, Math.ceil(rectPx[3])));

  // 24-bit top-down BMP (BGR) を構築して Bun.Image で PNG 化する
  const rowStride = Math.ceil((rw * 3) / 4) * 4;
  const pixelBytes = rowStride * rh;
  const headerSize = 54;
  const buf = new Uint8Array(headerSize + pixelBytes);
  const view = new DataView(buf.buffer);
  buf[0] = 0x42;
  buf[1] = 0x4d;
  view.setUint32(2, headerSize + pixelBytes, true);
  view.setUint32(10, headerSize, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, rw, true);
  view.setInt32(22, -rh, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 24, true);
  view.setUint32(34, pixelBytes, true);

  const srcStride = decoded.width * decoded.channels;
  const { data, channels } = decoded;

  for (let y = 0; y < rh; y += 1) {
    const srcRow = (ry + y) * srcStride;
    const dstRow = headerSize + y * rowStride;
    for (let x = 0; x < rw; x += 1) {
      const s = srcRow + (rx + x) * channels;
      let r: number;
      let g: number;
      let b: number;
      if (channels === 1) {
        r = g = b = data[s]!;
      } else if (channels === 2) {
        const gray = data[s]!;
        const a = data[s + 1]! / 255;
        r = g = b = Math.round(gray * a + 255 * (1 - a));
      } else if (channels === 3) {
        r = data[s]!;
        g = data[s + 1]!;
        b = data[s + 2]!;
      } else {
        const a = data[s + 3]! / 255;
        r = Math.round(data[s]! * a + 255 * (1 - a));
        g = Math.round(data[s + 1]! * a + 255 * (1 - a));
        b = Math.round(data[s + 2]! * a + 255 * (1 - a));
      }
      const d = dstRow + x * 3;
      buf[d] = b;
      buf[d + 1] = g;
      buf[d + 2] = r;
    }
  }

  return await new Bun.Image(buf).png({ compressionLevel: 6 }).bytes();
}

/** テストおよびダミー生成用の単一矩形バイナリマスク PNG（8-bit グレースケール）を生成する。 */
export async function createBinaryRectMaskPng(
  width: number,
  height: number,
  rectPx: readonly [number, number, number, number],
): Promise<Uint8Array> {
  // 24-bit top-down BMP を作成し Bun.Image で PNG 化する（外部依存ゼロ）。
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
  view.setUint32(34, pixelBytes, true);

  const [rx1, ry1, rx2, ry2] = rectPx;
  for (let y = 0; y < height; y += 1) {
    if (y < ry1 || y >= ry2) continue;
    for (let x = 0; x < width; x += 1) {
      if (x < rx1 || x >= rx2) continue;
      const idx = headerSize + y * rowStride + x * 3;
      buf[idx] = 255;
      buf[idx + 1] = 255;
      buf[idx + 2] = 255;
    }
  }
  return await new Bun.Image(buf).png({ compressionLevel: 6 }).bytes();
}

/** 0..255 のグレースケール配列から 8-bit PNG を生成する（外部依存ゼロ）。 */
export async function encodeGrayscaleMaskPng(
  width: number,
  height: number,
  mask: Uint8Array,
): Promise<Uint8Array> {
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
  view.setUint32(34, pixelBytes, true);

  for (let y = 0; y < height; y += 1) {
    const srcRow = y * width;
    const dstRow = headerSize + y * rowStride;
    for (let x = 0; x < width; x += 1) {
      const v = mask[srcRow + x] ?? 0;
      const off = dstRow + x * 3;
      buf[off] = v;
      buf[off + 1] = v;
      buf[off + 2] = v;
    }
  }
  return await new Bun.Image(buf).png({ compressionLevel: 6 }).bytes();
}

/** デコード済み PNG の指定座標の輝度（透明時は 0）を返す。 */
function decodedPixelIntensity(
  img: DecodedPngImage,
  x: number,
  y: number,
): number {
  const sx = Math.max(0, Math.min(img.width - 1, x));
  const sy = Math.max(0, Math.min(img.height - 1, y));
  const base = (sy * img.width + sx) * img.channels;
  if (img.channels === 1) return img.data[base]!;
  if (img.channels === 2) return Math.min(img.data[base]!, img.data[base + 1]!);
  if (img.channels === 3) {
    return Math.round(
      0.299 * img.data[base]! +
        0.587 * img.data[base + 1]! +
        0.114 * img.data[base + 2]!,
    );
  }
  if (img.data[base + 3]! === 0) return 0;
  return Math.round(
    0.299 * img.data[base]! +
      0.587 * img.data[base + 1]! +
      0.114 * img.data[base + 2]!,
  );
}

/**
 * 複数人コマのぶち抜きマスクを BiRefNet 前景・許可オーバースキャン帯・ポーン配置コリドーに対して検証し、
 * SAM3 が別キャラへ誤吸着したり突出頭部/武器を取りこぼした場合でも意図通りのぶち抜きマスクを構築する。
 */
export async function buildValidatedBreakoutMaskPng(input: {
  width: number;
  height: number;
  birefnetPngBytes: Uint8Array;
  sam3PngBytesList: readonly Uint8Array[];
  breakoutNormBBoxes: ReadonlyArray<readonly [number, number, number, number]>;
  nonBreakoutNormBBoxes: ReadonlyArray<
    readonly [number, number, number, number]
  >;
  allowedEdges: ReadonlyArray<"top" | "right" | "bottom" | "left">;
  panelInteriorNormBBox: readonly [number, number, number, number];
}): Promise<Uint8Array> {
  const { width, height } = input;
  const total = width * height;
  const edgeSet = new Set(input.allowedEdges);

  // 1. Build geometric spatial corridor for allowBreakout pawn(s), excluding disjoint non-breakout pawn cores
  const corridor = new Uint8Array(total);
  const padX = 0.12;
  const padY = 0.1;
  const expandedBreakouts = input.breakoutNormBBoxes.map(([x1, y1, x2, y2]) => {
    const ex1 = edgeSet.has("left") ? 0 : Math.max(0, x1 - padX);
    const ey1 = edgeSet.has("top") ? 0 : Math.max(0, y1 - padY);
    const ex2 = edgeSet.has("right") ? 1 : Math.min(1, x2 + padX);
    const ey2 = edgeSet.has("bottom") ? 1 : Math.min(1, y2 + padY);
    return [ex1, ey1, ex2, ey2] as const;
  });

  for (const [ex1, ey1, ex2, ey2] of expandedBreakouts) {
    const px1 = Math.max(0, Math.floor(ex1 * width));
    const py1 = Math.max(0, Math.floor(ey1 * height));
    const px2 = Math.min(width, Math.ceil(ex2 * width));
    const py2 = Math.min(height, Math.ceil(ey2 * height));
    for (let y = py1; y < py2; y += 1) {
      const row = y * width;
      for (let x = px1; x < px2; x += 1) {
        corridor[row + x] = 255;
      }
    }
  }

  // Carve out non-breakout pawns' core regions where they do NOT overlap any breakout pawn's own bbox
  for (const [ox1, oy1, ox2, oy2] of input.nonBreakoutNormBBoxes) {
    const ow = Math.max(1e-4, ox2 - ox1);
    const oh = Math.max(1e-4, oy2 - oy1);
    const cx1 = ox1 + ow * 0.12;
    const cy1 = oy1 + oh * 0.06;
    const cx2 = ox2 - ow * 0.12;
    const cy2 = oy2;
    const px1 = Math.max(0, Math.floor(cx1 * width));
    const py1 = Math.max(0, Math.floor(cy1 * height));
    const px2 = Math.min(width, Math.ceil(cx2 * width));
    const py2 = Math.min(height, Math.ceil(cy2 * height));
    for (let y = py1; y < py2; y += 1) {
      const ny = (y + 0.5) / height;
      const row = y * width;
      for (let x = px1; x < px2; x += 1) {
        const nx = (x + 0.5) / width;
        const insideOwnBreakout = input.breakoutNormBBoxes.some(
          ([bx1, by1, bx2, by2]) =>
            nx >= bx1 && nx <= bx2 && ny >= by1 && ny <= by2,
        );
        if (!insideOwnBreakout) {
          corridor[row + x] = 0;
        }
      }
    }
  }

  let birefDecoded: DecodedPngImage | null;
  try {
    birefDecoded = decodePngRaw(input.birefnetPngBytes);
  } catch {
    birefDecoded = null;
  }

  const sam3DecodedList: DecodedPngImage[] = [];
  for (const bytes of input.sam3PngBytesList) {
    try {
      sam3DecodedList.push(decodePngRaw(bytes));
    } catch {
      // Ignore synthetic/non-decodable mock masks
    }
  }

  if (!birefDecoded || sam3DecodedList.length === 0) {
    return await encodeGrayscaleMaskPng(width, height, corridor);
  }

  // 2. Evaluate SAM3 union constrained to breakout corridor against BiRefNet foreground
  const [ix1, iy1, ix2, iy2] = input.panelInteriorNormBBox;
  const sam3UnionInCorridor = new Uint8Array(total);
  let birefInCorridor = 0;
  let sam3HitBirefInCorridor = 0;
  let birefInOverscanCorridor = 0;
  let sam3HitOverscanCorridor = 0;

  for (let y = 0; y < height; y += 1) {
    const ny = (y + 0.5) / height;
    const by = Math.floor((y * birefDecoded.height) / height);
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const idx = row + x;
      if (corridor[idx] === 0) continue;
      const nx = (x + 0.5) / width;
      const bx = Math.floor((x * birefDecoded.width) / width);
      const isBirefFg = decodedPixelIntensity(birefDecoded, bx, by) >= 120;
      const inOverscan = nx < ix1 || nx > ix2 || ny < iy1 || ny > iy2;

      let sam3Val = 0;
      for (const sd of sam3DecodedList) {
        const sx = Math.floor((x * sd.width) / width);
        const sy = Math.floor((y * sd.height) / height);
        const v = decodedPixelIntensity(sd, sx, sy);
        if (v > sam3Val) sam3Val = v;
      }
      sam3UnionInCorridor[idx] = sam3Val;

      if (isBirefFg) {
        birefInCorridor += 1;
        if (sam3Val >= 120) sam3HitBirefInCorridor += 1;
        if (inOverscan) {
          birefInOverscanCorridor += 1;
          if (sam3Val >= 120) sam3HitOverscanCorridor += 1;
        }
      }
    }
  }

  const corridorCoverage =
    birefInCorridor > 0 ? sam3HitBirefInCorridor / birefInCorridor : 0;
  const overscanCoverage =
    birefInOverscanCorridor > 0
      ? sam3HitOverscanCorridor / birefInOverscanCorridor
      : 1;

  // If SAM3 missed the breakout pawn (e.g., latched onto a different non-breakout pawn)
  // or dropped the overscan head/weapon protrusion, fall back to the breakout spatial corridor
  // (or union the overscan corridor strip so raised limbs/weapons/heads are never amputated).
  if (corridorCoverage < 0.15) {
    return await encodeGrayscaleMaskPng(width, height, corridor);
  }
  if (birefInOverscanCorridor > 0 && overscanCoverage < 0.35) {
    const merged = new Uint8Array(sam3UnionInCorridor);
    for (let y = 0; y < height; y += 1) {
      const ny = (y + 0.5) / height;
      const row = y * width;
      for (let x = 0; x < width; x += 1) {
        const idx = row + x;
        if (corridor[idx] === 0) continue;
        const nx = (x + 0.5) / width;
        if (nx < ix1 || nx > ix2 || ny < iy1 || ny > iy2) {
          merged[idx] = 255;
        }
      }
    }
    return await encodeGrayscaleMaskPng(width, height, merged);
  }

  return await encodeGrayscaleMaskPng(width, height, sam3UnionInCorridor);
}

/**
 * ガイド白背景文字 PNG から暗インク領域を抽出し、`dilateRadiusPx` だけ膨張した
 * FLUX 3 局所スタイライズ用インペイントマスク PNG を生成する。
 * インク画素が見つからないモック画像では全面白マスクへフォールバックする。
 */
export async function createDilatedInkMaskFromGuidePng(
  guidePngBytes: Uint8Array,
  dilateRadiusPx: number,
): Promise<Uint8Array> {
  let decoded: DecodedPngImage;
  try {
    decoded = decodePngRaw(guidePngBytes);
  } catch {
    return guidePngBytes;
  }
  const { width, height } = decoded;
  const total = width * height;
  const ink = new Uint8Array(total);
  let inkCount = 0;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const lum = decodedPixelIntensity(decoded, x, y);
      if (lum < 220) {
        ink[row + x] = 1;
        inkCount += 1;
      }
    }
  }
  if (inkCount === 0) {
    return await createBinaryRectMaskPng(width, height, [0, 0, width, height]);
  }

  // Exact separable Manhattan/box + circular-ish 2-pass dilation in O(W*H)
  const r = Math.max(1, Math.round(dilateRadiusPx));
  const horizDist = new Int32Array(total);
  const INF = 1_000_000;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let d = INF;
    for (let x = 0; x < width; x += 1) {
      d = ink[row + x] ? 0 : d + 1;
      horizDist[row + x] = d;
    }
    d = INF;
    for (let x = width - 1; x >= 0; x -= 1) {
      d = ink[row + x] ? 0 : d + 1;
      if (d < horizDist[row + x]!) horizDist[row + x] = d;
    }
  }

  // Vertical pass tracking min squared distance within +-r rows
  const mask = new Uint8Array(total);
  const rSq = r * r;
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(height - 1, y + r);
    const dstRow = y * width;
    for (let x = 0; x < width; x += 1) {
      let inside = false;
      for (let ny = y0; ny <= y1; ny += 1) {
        const dx = horizDist[ny * width + x]!;
        if (dx <= r) {
          const dy = ny - y;
          if (dx * dx + dy * dy <= rSq) {
            inside = true;
            break;
          }
        }
      }
      if (inside) {
        mask[dstRow + x] = 255;
      }
    }
  }
  return await encodeGrayscaleMaskPng(width, height, mask);
}
