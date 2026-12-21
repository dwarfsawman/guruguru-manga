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
