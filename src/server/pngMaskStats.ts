/**
 * 純粋 TypeScript + `Bun.inflateSync` による 8-bit PNG マスク統計計算（`maskAreaRatio`, `detectedNormalizedBBox`）。
 * Bun 1.5 の `Bun.Image` には `.raw()` がないため、SAM3 出力マスク PNG の面積比・BBox を
 * サブプロセスなしで高速かつ決定論的に算出する。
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

export function computePngMaskStats(
  pngBytes: Uint8Array,
  threshold = 128,
): PngMaskStats {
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
      `Unsupported PNG mask format (${width}x${height}, bitDepth=${bitDepth}, colorType=${colorType})`,
    );
  }

  const channels =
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

  let fgCount = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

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

    for (let x = 0; x < width; x += 1) {
      const base = x * channels;
      const intensity =
        channels === 1
          ? curRow[base]!
          : channels === 2
            ? Math.min(curRow[base]!, curRow[base + 1]!)
            : channels === 3
              ? Math.round(
                  0.299 * curRow[base]! +
                    0.587 * curRow[base + 1]! +
                    0.114 * curRow[base + 2]!,
                )
              : curRow[base + 3]! === 0
                ? 0
                : Math.round(
                    0.299 * curRow[base]! +
                      0.587 * curRow[base + 1]! +
                      0.114 * curRow[base + 2]!,
                  );
      if (intensity >= threshold) {
        fgCount += 1;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
    prevRow.set(curRow);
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
