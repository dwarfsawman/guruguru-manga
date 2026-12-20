/**
 * ADR-008: 閲覧・共有用マルチページ PDF 書き出し（ゼロ依存 `%PDF-1.4` + `DCTDecode` JPEG 埋め込み）。
 * 各ページ PNG は `Bun.Image` で JPEG エンコードしてストリームへ格納する。
 */

const PDF_DPI = 150;
const POINTS_PER_INCH = 72;

export function readJpegDimensions(buffer: Uint8Array): {
  width: number;
  height: number;
} {
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    throw new Error("Invalid JPEG header");
  }
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1]!;
    if (
      marker === 0xd8 ||
      marker === 0x01 ||
      (marker >= 0xd0 && marker <= 0xd7)
    ) {
      offset += 2;
      continue;
    }
    const length = (buffer[offset + 2]! << 8) | buffer[offset + 3]!;
    const isFrame =
      (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc9 && marker <= 0xcb);
    if (isFrame) {
      const height = (buffer[offset + 5]! << 8) | buffer[offset + 6]!;
      const width = (buffer[offset + 7]! << 8) | buffer[offset + 8]!;
      if (width > 0 && height > 0) return { width, height };
    }
    if (marker === 0xda) break;
    offset += 2 + length;
  }
  throw new Error("JPEG SOF frame header not found");
}

export function buildPdfFromJpegs(
  jpegPages: ReadonlyArray<Uint8Array>,
): Uint8Array {
  if (jpegPages.length === 0) {
    throw new Error("PDF export requires at least one page");
  }
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsetByNumber = new Map<number, number>();
  let position = 0;

  const push = (data: Uint8Array | string): void => {
    const bytes = typeof data === "string" ? encoder.encode(data) : data;
    chunks.push(bytes);
    position += bytes.byteLength;
  };
  const startObject = (num: number): void => {
    offsetByNumber.set(num, position);
    push(`${num} 0 obj\n`);
  };

  const pageNumbers = jpegPages.map((_, idx) => 3 + idx * 3);
  const totalObjects = 2 + jpegPages.length * 3;

  push("%PDF-1.4\n");
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  startObject(1);
  push("<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

  startObject(2);
  push(
    `<< /Type /Pages /Count ${pageNumbers.length} /Kids [${pageNumbers.map((n) => `${n} 0 R`).join(" ")}] >>\nendobj\n`,
  );

  jpegPages.forEach((jpeg, idx) => {
    const { width, height } = readJpegDimensions(jpeg);
    const widthPt = (width / PDF_DPI) * POINTS_PER_INCH;
    const heightPt = (height / PDF_DPI) * POINTS_PER_INCH;
    const pageNum = pageNumbers[idx]!;
    const contentsNum = pageNum + 1;
    const imageNum = pageNum + 2;

    startObject(pageNum);
    push(
      `<< /Type /Page /Parent 2 0 R ` +
        `/MediaBox [0 0 ${widthPt.toFixed(2)} ${heightPt.toFixed(2)}] ` +
        `/Resources << /XObject << /Im0 ${imageNum} 0 R >> >> ` +
        `/Contents ${contentsNum} 0 R >>\nendobj\n`,
    );

    const content = encoder.encode(
      `q\n${widthPt.toFixed(2)} 0 0 ${heightPt.toFixed(2)} 0 0 cm\n/Im0 Do\nQ\n`,
    );
    startObject(contentsNum);
    push(`<< /Length ${content.byteLength} >>\nstream\n`);
    push(content);
    push("\nendstream\nendobj\n");

    startObject(imageNum);
    push(
      `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode ` +
        `/Length ${jpeg.byteLength} >>\nstream\n`,
    );
    push(jpeg);
    push("\nendstream\nendobj\n");
  });

  const xrefPos = position;
  push(`xref\n0 ${totalObjects + 1}\n`);
  push("0000000000 65535 f \n");
  for (let n = 1; n <= totalObjects; n += 1) {
    const off = offsetByNumber.get(n);
    if (off === undefined) throw new Error(`Missing PDF object ${n}`);
    push(`${String(off).padStart(10, "0")} 00000 n \n`);
  }
  push(
    `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R /Info << /Producer (guruguru-manga) >> >>\n` +
      `startxref\n${xrefPos}\n%%EOF\n`,
  );

  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
  let cursor = 0;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return out;
}

export async function buildPdfFromPngPages(
  pngPages: ReadonlyArray<Uint8Array>,
  jpegQuality = 92,
): Promise<Uint8Array> {
  const jpegs = await Promise.all(
    pngPages.map((png) =>
      new Bun.Image(png).jpeg({ quality: jpegQuality }).bytes(),
    ),
  );
  return buildPdfFromJpegs(jpegs);
}
