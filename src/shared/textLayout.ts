/**
 * テキストレイアウト純ロジック(Docs/Feature-CGCollectionSuite.md P2 + ADR-008 ルビ・縦中横対応)。
 * フォントパーサ(fontkit)には依存しない — `FontMetricsProvider` インターフェース経由でグリフの
 * アウトライン/送り幅を受け取る(実装は `src/server/fonts.ts` の fontkit ラッパ)。こうすることで、
 * このモジュールは実フォント無しの偽 provider(等幅メトリクス決め打ち)でゴールデンテストできる
 * (`textLayout.test.ts` 参照)。
 *
 * 座標系:「テキストブロックの中心 = 原点」の page 単位(width-relative, `pageObjects.ts` と同じスケール)。
 * `renderTextSvg`(`textSvg.ts`)が object の position/rotation 分だけ平行移動+回転して初めてページ座標になる。
 *
 * ルビ記法（ADR-008）:
 * - 明示区切り: `｜親文字《ルビ》` / `|親文字《ルビ》`
 * - 暗黙漢字区切り: `漢字《かんじ》`（直前の連続した漢字列に付与。直前に漢字や｜が無い単独の `《...》` は通常括弧として維持）
 */
import type {
  TextAlign,
  TextContent,
  TextDirection,
  TextStyle,
} from "./pageObjects";

/** 1文字分のグリフ形状+送り幅(フォント内部単位)。 */
export interface GlyphMetrics {
  /** グリフのアウトライン(フォント内部座標系、y は上向き正、原点はベースライン左端のペン位置)。 */
  pathD: string;
  /** 横書きの送り幅(フォント単位)。 */
  advanceWidth: number;
  /**
   * 縦書き代替グリフ(GSUB `vert`/`vrt2`)のアウトライン。フォントが持たない場合は undefined
   * (横書きグリフ+フォールバック回転/オフセットテーブルで代用する)。
   */
  vertPathD?: string;
  /** 縦書き代替グリフの送り幅(フォント単位)。`vertPathD` が無ければ無視。省略時は unitsPerEm(全角相当)。 */
  vertAdvance?: number;
}

/**
 * レイアウトが必要とする最小限のフォントメトリクス。実装は `src/server/fonts.ts`(fontkit)。
 * テストは実フォント無しの偽 provider(このインターフェースを満たす決め打ちオブジェクト)を使う。
 */
export interface FontMetricsProvider {
  /** フォント内部座標系の1em(通常 1000 or 2048)。 */
  unitsPerEm: number;
  /** アセンダ(フォント単位、ベースラインから上向き正)。 */
  ascent: number;
  /** ディセンダ(フォント単位、ベースラインから下向き負)。 */
  descent: number;
  getGlyph(char: string): GlyphMetrics;
}

/** 配置済み1グリフ。`textSvg.ts` がこれを `<path>` に変換する。 */
export interface PositionedGlyph {
  char: string;
  /** フォント内部座標系のパス(そのまま、変形は transform 側で行う)。 */
  pathD: string;
  /** ページ座標系でのグリフ原点(ブロック中心を原点とする)。 */
  x: number;
  y: number;
  /** ページ単位への倍率(= style.size / unitsPerEm)。ルビの場合は親文字の 0.5 倍。 */
  emScale: number;
  /** 縦中横など、横方向だけ追加で縮小する倍率。省略時は1。 */
  scaleX?: number;
  /** フォールバック回転(度)。約物の90°回転のみ非0。回転軸はフォント内部座標の (centerX, centerY)。 */
  rotationDeg: number;
  /** 回転軸(フォント内部座標系)。advanceWidth/2, (ascent+descent)/2。 */
  centerX: number;
  centerY: number;
  /** ルビ文字として配置されたグリフの場合 true。 */
  isRuby?: boolean;
}

export interface TextLayoutBBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface TextLayoutResult {
  glyphs: PositionedGlyph[];
  bbox: TextLayoutBBox;
  /** 横書き=行数、縦書き=列数。 */
  lineCount: number;
}

export interface TextLayoutOptions {
  /** 折り返し幅(page 単位)。横書き=行の最大幅、縦書き=列の最大高さ。未指定/0以下は折り返し無し。 */
  maxWidth?: number;
}

export interface RubySegment {
  base: string;
  ruby?: string;
}

interface RubySpan {
  /** 親文字列内の文字インデックス（inclusive）。 */
  start: number;
  /** 親文字列内の文字インデックス（exclusive）。 */
  end: number;
  ruby: string;
}

/** 縦書きフォールバック: vert 代替が無い時に 90° 回転して代用する記号類。 */
const ROTATE_90_CHARS = new Set([
  "ー",
  "〜",
  "…",
  "‥",
  "「",
  "」",
  "『",
  "』",
  "（",
  "）",
  "〈",
  "〉",
  "《",
  "》",
  "【",
  "】",
  "[",
  "]",
  "(",
  ")",
  "-",
]);

/** 縦書きフォールバック: 右上寄せオフセットする句読点。 */
const PUNCT_OFFSET_CHARS = new Set(["。", "、"]);

/** 縦書きフォールバック: 右上へ小オフセットする拗促音。 */
const SMALL_KANA_CHARS = new Set([
  "ぁ",
  "ぃ",
  "ぅ",
  "ぇ",
  "ぉ",
  "っ",
  "ゃ",
  "ゅ",
  "ょ",
  "ァ",
  "ィ",
  "ゥ",
  "ェ",
  "ォ",
  "ッ",
  "ャ",
  "ュ",
  "ョ",
]);

/** 行頭禁則(行頭に来てはいけない文字。前の行末へ追い込む)。 */
const LEADING_PROHIBITED = new Set([
  "。",
  "、",
  "）",
  "」",
  "』",
  "》",
  "〉",
  "】",
  "〕",
  "］",
  "・",
  "―",
  "—",
  "…",
  "‥",
  "〜",
  "，",
  "．",
  "ゃ",
  "ゅ",
  "ょ",
  "っ",
  "ー",
  "ァ",
  "ィ",
  "ゥ",
  "ェ",
  "ォ",
  "ッ",
  "ャ",
  "ュ",
  "ョ",
  ")",
  "]",
  "!",
  "?",
  "！",
  "？",
]);

/** 行末禁則(行末に来てはいけない文字。次行へ送る)。 */
const TRAILING_PROHIBITED = new Set([
  "（",
  "「",
  "『",
  "〈",
  "《",
  "【",
  "(",
  "[",
]);

/** 禁則処理の総調整ステップ数の上限(無限ループガード)。 */
const KINSOKU_MAX_STEPS = 40;

const PUNCT_OFFSET_EM = 0.6;
const SMALL_KANA_OFFSET_EM = 0.1;
const RUBY_SCALE = 0.5;

const RUBY_TOKEN_RE =
  /(?:[｜|]([^｜|《》\n]+)《([^》\n]+)》)|([\p{Script=Han}々〆ヶ]+)《([^》\n]+)》/gu;

/**
 * テキスト中の日本語ルビ記法をパースして親文字とルビのセグメント列を返す。
 * `｜親文字《ルビ》` / `|親文字《ルビ》` / `漢字《ルビ》` に対応し、
 * 直前にパイプも漢字も無い単独の `《タイトル》` は通常括弧テキストとして保持する。
 */
export function parseRubySegments(text: string): RubySegment[] {
  if (!text.includes("《")) {
    return text ? [{ base: text }] : [];
  }
  const segments: RubySegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(RUBY_TOKEN_RE)) {
    const index = match.index ?? 0;
    if (index > cursor) {
      segments.push({ base: text.slice(cursor, index) });
    }
    const base = match[1] ?? match[3] ?? "";
    const ruby = match[2] ?? match[4] ?? "";
    if (base && ruby) {
      segments.push({ base, ruby });
    } else {
      segments.push({ base: match[0] });
    }
    cursor = index + match[0].length;
  }
  if (cursor < text.length) {
    segments.push({ base: text.slice(cursor) });
  }
  return segments;
}

/**
 * セリフ一覧（`.txt` / `.json`）出力向けにルビ記法を取り除いたプレーンテキストを生成する。
 */
export function stripRubyAnnotations(text: string): string {
  if (!text.includes("《")) return text;
  return parseRubySegments(text)
    .map((seg) => seg.base)
    .join("");
}

function extractParagraphRubySpans(paragraph: string): {
  plainText: string;
  spans: RubySpan[];
} {
  if (!paragraph.includes("《")) {
    return { plainText: paragraph, spans: [] };
  }
  const segments = parseRubySegments(paragraph);
  let plainText = "";
  let charCursor = 0;
  const spans: RubySpan[] = [];
  for (const seg of segments) {
    const len = Array.from(seg.base).length;
    plainText += seg.base;
    if (seg.ruby && len > 0) {
      spans.push({
        start: charCursor,
        end: charCursor + len,
        ruby: seg.ruby,
      });
    }
    charCursor += len;
  }
  return { plainText, spans };
}

/** unknown な文字列を Array.from で分解する(サロゲートペアは1文字として扱う。結合文字列は非対応)。 */
function toChars(text: string): string[] {
  return Array.from(text);
}

const JAPANESE_PARTICLES = [
  "から",
  "まで",
  "より",
  "って",
  "では",
  "には",
  "へは",
  "とは",
  "ので",
  "のに",
  "ても",
  "でも",
  "だけ",
  "しか",
  "ほど",
  "くらい",
  "ぐらい",
  "こそ",
  "さえ",
  "ばかり",
  "ながら",
  "たり",
  "だり",
  "を",
  "が",
  "に",
  "へ",
  "と",
  "で",
  "の",
  "は",
  "も",
  "や",
  "ね",
  "よ",
  "ぞ",
  "さ",
];
const PHRASE_PUNCTUATION = new Set([
  "、",
  "。",
  "，",
  "．",
  "！",
  "？",
  "!",
  "?",
  "…",
  "‥",
]);

/** 日本語の文節を壊しにくい折返し候補。辞書を使わず、句読点・助詞末尾・語種境界だけを採用する。 */
function phraseBreaks(chars: string[]): Set<number> {
  const result = new Set<number>();
  for (let index = 1; index < chars.length; index += 1) {
    const before = chars[index - 1]!;
    const after = chars[index]!;
    const prefix = chars.slice(0, index).join("");
    if (
      PHRASE_PUNCTUATION.has(before) ||
      JAPANESE_PARTICLES.some((particle) => prefix.endsWith(particle))
    ) {
      result.add(index);
      continue;
    }
    const beforeJapanese =
      /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(before);
    const afterJapanese =
      /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(after);
    if (beforeJapanese !== afterJapanese) result.add(index);
  }
  return result;
}

interface LayoutCell {
  text: string;
  paragraphIndex: number;
  charStart: number;
  charEnd: number;
}

/**
 * 貪欲法での折り返し + 簡易禁則処理。`measureAdvance` は「この文字を追加する時の送り幅(page 単位)」。
 * `maxExtent` が undefined/0以下なら折り返さない(禁則処理も適用対象が無いので実質no-op)。
 */
function wrapCells(
  cells: LayoutCell[],
  measureAdvance: (cell: LayoutCell) => number,
  maxExtent: number | undefined,
): LayoutCell[][] {
  if (cells.length === 0) {
    return [[]];
  }
  const lines: LayoutCell[][] = [];
  let current: LayoutCell[] = [];
  let currentExtent = 0;
  const breaks = phraseBreaks(cells.map((c) => c.text));
  let sourceIndex = 0;
  for (const cell of cells) {
    const advance = measureAdvance(cell);
    if (
      maxExtent !== undefined &&
      maxExtent > 0 &&
      current.length > 0 &&
      currentExtent + advance > maxExtent
    ) {
      let breakAt = -1;
      const lineStart = sourceIndex - current.length;
      for (let candidate = sourceIndex; candidate > lineStart; candidate -= 1) {
        if (breaks.has(candidate)) {
          breakAt = candidate - lineStart;
          break;
        }
      }
      // 文節まで戻して行が半分未満になる場合は、過度な空きを避けて従来の文字折返しにする。
      if (breakAt > 0 && breakAt >= Math.ceil(current.length / 2)) {
        const carry = current.splice(breakAt);
        lines.push(current);
        current = carry;
        currentExtent = current.reduce(
          (sum, item) => sum + measureAdvance(item),
          0,
        );
      } else {
        lines.push(current);
        current = [];
        currentExtent = 0;
      }
    }
    current.push(cell);
    currentExtent += advance;
    sourceIndex += 1;
  }
  lines.push(current);
  return applyKinsoku(lines);
}

/**
 * 禁則処理: 行頭禁則文字は前の行末へ追い込み(ぶら下げ、width超過を許容)、行末禁則文字は次行へ送る。
 * ステップ数に全体上限を掛けて無限ループを防ぐ(病的な入力 -- 禁則文字の連続等 -- でも必ず停止する)。
 */
function applyKinsoku(lines: LayoutCell[][]): LayoutCell[][] {
  if (lines.length <= 1) {
    return lines;
  }
  let steps = 0;
  let i = 0;
  while (i < lines.length - 1 && steps < KINSOKU_MAX_STEPS) {
    const cur = lines[i]!;
    const next = lines[i + 1]!;
    while (
      next.length > 0 &&
      LEADING_PROHIBITED.has(next[0]!.text) &&
      steps < KINSOKU_MAX_STEPS
    ) {
      cur.push(next.shift()!);
      steps += 1;
    }
    while (
      cur.length > 1 &&
      TRAILING_PROHIBITED.has(cur[cur.length - 1]!.text) &&
      steps < KINSOKU_MAX_STEPS
    ) {
      next.unshift(cur.pop()!);
      steps += 1;
    }
    if (next.length === 0) {
      lines.splice(i + 1, 1);
      if (lines.length <= 1) {
        break;
      }
      continue;
    }
    i += 1;
  }
  return lines;
}

interface LayoutContext {
  emScale: number;
  lineSpacing: number;
  letterSpacing: number;
  align: TextAlign;
  maxWidth: number | undefined;
  getGlyph: (char: string) => GlyphMetrics;
}

function buildContext(
  provider: FontMetricsProvider,
  style: TextStyle,
  options: TextLayoutOptions,
): LayoutContext {
  const cache = new Map<string, GlyphMetrics>();
  return {
    emScale: style.size / provider.unitsPerEm,
    lineSpacing: style.lineSpacing ?? 1.6,
    letterSpacing: style.letterSpacing ?? 1.0,
    align: style.align ?? "start",
    maxWidth:
      options.maxWidth && options.maxWidth > 0 ? options.maxWidth : undefined,
    getGlyph: (char: string) => {
      let glyph = cache.get(char);
      if (!glyph) {
        glyph = provider.getGlyph(char);
        cache.set(char, glyph);
      }
      return glyph;
    },
  };
}

function alignShift(
  align: TextAlign,
  extent: number,
  blockExtent: number,
): number {
  if (align === "center") {
    return (blockExtent - extent) / 2;
  }
  if (align === "end") {
    return blockExtent - extent;
  }
  return 0;
}

function layoutHorizontal(
  provider: FontMetricsProvider,
  text: string,
  style: TextStyle,
  ctx: LayoutContext,
): TextLayoutResult {
  const lineHeight = style.size * ctx.lineSpacing;
  const paragraphs = text.split("\n");
  const allLines: LayoutCell[][] = [];
  const paragraphSpans: RubySpan[][] = [];

  paragraphs.forEach((paragraph, paragraphIndex) => {
    const extracted = extractParagraphRubySpans(paragraph);
    paragraphSpans.push(extracted.spans);
    const chars = toChars(extracted.plainText);
    const cells: LayoutCell[] = chars.map((ch, idx) => ({
      text: ch,
      paragraphIndex,
      charStart: idx,
      charEnd: idx + 1,
    }));
    const measureAdvance = (cell: LayoutCell) =>
      ctx.getGlyph(cell.text).advanceWidth * ctx.emScale * ctx.letterSpacing;
    allLines.push(...wrapCells(cells, measureAdvance, ctx.maxWidth));
  });

  const lineWidths: number[] = [];
  const rawGlyphsByLine: PositionedGlyph[][] = [];
  const placedCellRangesByLine: Array<
    Array<{
      cell: LayoutCell;
      startX: number;
      endX: number;
      baselineY: number;
    }>
  > = [];

  allLines.forEach((line, lineIndex) => {
    let cursorX = 0;
    const baselineY = lineIndex * lineHeight;
    const lineGlyphs: PositionedGlyph[] = [];
    const placedCells: Array<{
      cell: LayoutCell;
      startX: number;
      endX: number;
      baselineY: number;
    }> = [];
    for (const cell of line) {
      const ch = cell.text;
      const glyph = ctx.getGlyph(ch);
      const advancePage = glyph.advanceWidth * ctx.emScale * ctx.letterSpacing;
      lineGlyphs.push({
        char: ch,
        pathD: glyph.pathD,
        x: cursorX,
        y: baselineY,
        emScale: ctx.emScale,
        rotationDeg: 0,
        centerX: glyph.advanceWidth / 2,
        centerY: (provider.ascent + provider.descent) / 2,
      });
      placedCells.push({
        cell,
        startX: cursorX,
        endX: cursorX + advancePage,
        baselineY,
      });
      cursorX += advancePage;
    }
    lineWidths.push(cursorX);
    rawGlyphsByLine.push(lineGlyphs);
    placedCellRangesByLine.push(placedCells);
  });

  const blockWidth = lineWidths.length ? Math.max(0, ...lineWidths) : 0;
  const glyphs: PositionedGlyph[] = [];
  const ascentPage = provider.ascent * ctx.emScale;
  const descentPage = provider.descent * ctx.emScale; // 通常は負
  const rubyEmScale = ctx.emScale * RUBY_SCALE;
  const rubySize = style.size * RUBY_SCALE;
  let rubyMinX = Number.POSITIVE_INFINITY;
  let rubyMaxX = Number.NEGATIVE_INFINITY;
  let rubyMinY = Number.POSITIVE_INFINITY;
  let rubyMaxY = Number.NEGATIVE_INFINITY;
  let hasRuby = false;

  rawGlyphsByLine.forEach((lineGlyphs, lineIndex) => {
    const shiftX = alignShift(ctx.align, lineWidths[lineIndex]!, blockWidth);
    for (const glyph of lineGlyphs) {
      glyphs.push({ ...glyph, x: glyph.x + shiftX });
    }

    const placedCells = placedCellRangesByLine[lineIndex] ?? [];
    const spansSeenOnLine = new Set<string>();
    for (const entry of placedCells) {
      const spans = paragraphSpans[entry.cell.paragraphIndex];
      if (!spans || spans.length === 0) continue;
      for (let spanIdx = 0; spanIdx < spans.length; spanIdx += 1) {
        const span = spans[spanIdx]!;
        if (
          entry.cell.charStart < span.end &&
          entry.cell.charEnd > span.start
        ) {
          const spanKey = `${entry.cell.paragraphIndex}:${spanIdx}`;
          if (spansSeenOnLine.has(spanKey)) continue;
          spansSeenOnLine.add(spanKey);

          const matching = placedCells.filter(
            (c) =>
              c.cell.paragraphIndex === entry.cell.paragraphIndex &&
              c.cell.charStart < span.end &&
              c.cell.charEnd > span.start,
          );
          if (matching.length === 0) continue;
          const baseStartX = matching[0]!.startX + shiftX;
          const baseEndX = matching[matching.length - 1]!.endX + shiftX;
          const baseCenterX = (baseStartX + baseEndX) / 2;
          const rubyChars = toChars(span.ruby);
          const rubyMetrics = rubyChars.map((rc) => ctx.getGlyph(rc));
          const rubyTotalW = rubyMetrics.reduce(
            (sum, m) => sum + m.advanceWidth * rubyEmScale,
            0,
          );
          let rx = baseCenterX - rubyTotalW / 2;
          const rubyBaselineY =
            matching[0]!.baselineY - ascentPage - style.size * 0.35;

          rubyChars.forEach((rc, rIdx) => {
            const rm = rubyMetrics[rIdx]!;
            glyphs.push({
              char: rc,
              pathD: rm.pathD,
              x: rx,
              y: rubyBaselineY,
              emScale: rubyEmScale,
              rotationDeg: 0,
              centerX: rm.advanceWidth / 2,
              centerY: (provider.ascent + provider.descent) / 2,
              isRuby: true,
            });
            rx += rm.advanceWidth * rubyEmScale;
          });

          hasRuby = true;
          rubyMinX = Math.min(rubyMinX, baseCenterX - rubyTotalW / 2);
          rubyMaxX = Math.max(rubyMaxX, baseCenterX + rubyTotalW / 2);
          rubyMinY = Math.min(rubyMinY, rubyBaselineY - rubySize);
          rubyMaxY = Math.max(rubyMaxY, rubyBaselineY);
        }
      }
    }
  });

  const blockTop = -ascentPage;
  const blockBottom = (allLines.length - 1) * lineHeight - descentPage;
  const centerX = blockWidth / 2;
  const centerY = (blockTop + blockBottom) / 2;
  const centeredGlyphs = glyphs.map((glyph) => ({
    ...glyph,
    x: glyph.x - centerX,
    y: glyph.y - centerY,
  }));

  const bboxMinX = hasRuby ? Math.min(0, rubyMinX) : 0;
  const bboxMaxX = hasRuby ? Math.max(blockWidth, rubyMaxX) : blockWidth;
  const bboxMinY = hasRuby ? Math.min(blockTop, rubyMinY) : blockTop;
  const bboxMaxY = hasRuby ? Math.max(blockBottom, rubyMaxY) : blockBottom;

  return {
    glyphs: centeredGlyphs,
    bbox: {
      minX: bboxMinX - centerX,
      minY: bboxMinY - centerY,
      maxX: bboxMaxX - centerX,
      maxY: bboxMaxY - centerY,
    },
    lineCount: allLines.length,
  };
}

function layoutVertical(
  provider: FontMetricsProvider,
  text: string,
  style: TextStyle,
  ctx: LayoutContext,
): TextLayoutResult {
  const columnPitch = style.size * ctx.lineSpacing;
  const paragraphs = text.split("\n");
  const allColumns: LayoutCell[][] = [];
  const paragraphSpans: RubySpan[][] = [];

  paragraphs.forEach((paragraph, paragraphIndex) => {
    const extracted = extractParagraphRubySpans(paragraph);
    paragraphSpans.push(extracted.spans);
    const chars = toChars(extracted.plainText);
    const cells: LayoutCell[] = [];
    for (let index = 0; index < chars.length;) {
      const tail = chars.slice(index).join("");
      const asciiRun = tail.match(/^[0-9A-Za-z%.!?]+/)?.[0];
      if (asciiRun && Array.from(asciiRun).length > 3) {
        const runChars = Array.from(asciiRun);
        runChars.forEach((rc, offset) => {
          cells.push({
            text: rc,
            paragraphIndex,
            charStart: index + offset,
            charEnd: index + offset + 1,
          });
        });
        index += runChars.length;
        continue;
      }
      if (asciiRun && Array.from(asciiRun).length <= 3) {
        const runLen = Array.from(asciiRun).length;
        cells.push({
          text: asciiRun,
          paragraphIndex,
          charStart: index,
          charEnd: index + runLen,
        });
        index += runLen;
      } else if (
        (chars[index] === "！" || chars[index] === "？") &&
        (chars[index + 1] === "！" || chars[index + 1] === "？")
      ) {
        cells.push({
          text: chars[index]! + chars[index + 1]!,
          paragraphIndex,
          charStart: index,
          charEnd: index + 2,
        });
        index += 2;
      } else {
        cells.push({
          text: chars[index]!,
          paragraphIndex,
          charStart: index,
          charEnd: index + 1,
        });
        index += 1;
      }
    }
    const measureAdvance = (cell: LayoutCell) => {
      if (Array.from(cell.text).length > 1)
        return provider.unitsPerEm * ctx.emScale * ctx.letterSpacing;
      const glyph = ctx.getGlyph(cell.text);
      const base = glyph.vertPathD
        ? glyph.vertAdvance || provider.unitsPerEm
        : provider.unitsPerEm;
      return base * ctx.emScale * ctx.letterSpacing;
    };
    allColumns.push(...wrapCells(cells, measureAdvance, ctx.maxWidth));
  });

  const colHeights: number[] = [];
  const rawGlyphsByCol: PositionedGlyph[][] = [];
  const placedCellRangesByCol: Array<
    Array<{
      cell: LayoutCell;
      topY: number;
      bottomY: number;
      colCenterX: number;
    }>
  > = [];

  allColumns.forEach((col, colIndex) => {
    let cursorY = 0;
    // 列は右→左に進む(第0列が最も右)。
    const colCenterX = -colIndex * columnPitch;
    const colGlyphs: PositionedGlyph[] = [];
    const placedCells: Array<{
      cell: LayoutCell;
      topY: number;
      bottomY: number;
      colCenterX: number;
    }> = [];

    for (const cell of col) {
      const ch = cell.text;
      const run = Array.from(ch);
      if (run.length > 1) {
        const metrics = run.map((char) => ctx.getGlyph(char));
        const totalAdvance = metrics.reduce(
          (sum, glyph) => sum + glyph.advanceWidth,
          0,
        );
        const scaleX = Math.min(
          1,
          provider.unitsPerEm / Math.max(1, totalAdvance),
        );
        let localX = (-totalAdvance * scaleX * ctx.emScale) / 2;
        const cellAdvance =
          provider.unitsPerEm * ctx.emScale * ctx.letterSpacing;
        const cellCenterY = cursorY + style.size / 2;
        metrics.forEach((glyph, index) => {
          colGlyphs.push({
            char: run[index]!,
            pathD: glyph.pathD,
            x: colCenterX + localX,
            y:
              cellCenterY +
              ((provider.ascent + provider.descent) / 2) * ctx.emScale,
            emScale: ctx.emScale,
            scaleX,
            rotationDeg: 0,
            centerX: glyph.advanceWidth / 2,
            centerY: (provider.ascent + provider.descent) / 2,
          });
          localX += glyph.advanceWidth * scaleX * ctx.emScale;
        });
        placedCells.push({
          cell,
          topY: cursorY,
          bottomY: cursorY + cellAdvance,
          colCenterX,
        });
        cursorY += cellAdvance;
        continue;
      }
      const glyph = ctx.getGlyph(ch);
      const useVert = Boolean(glyph.vertPathD);
      const baseAdvance = useVert
        ? glyph.vertAdvance || provider.unitsPerEm
        : provider.unitsPerEm;
      const advancePage = baseAdvance * ctx.emScale * ctx.letterSpacing;
      const centerX = glyph.advanceWidth / 2;
      const centerY = (provider.ascent + provider.descent) / 2;
      let originX = colCenterX - centerX * ctx.emScale;
      let originY = cursorY + advancePage / 2 + centerY * ctx.emScale;
      let rotationDeg = 0;
      let pathD = glyph.pathD;
      if (useVert) {
        pathD = glyph.vertPathD!;
      } else if (ROTATE_90_CHARS.has(ch)) {
        rotationDeg = 90;
      } else if (PUNCT_OFFSET_CHARS.has(ch)) {
        originX += PUNCT_OFFSET_EM * style.size;
        originY -= PUNCT_OFFSET_EM * style.size;
      } else if (SMALL_KANA_CHARS.has(ch)) {
        originX += SMALL_KANA_OFFSET_EM * style.size;
        originY -= SMALL_KANA_OFFSET_EM * style.size;
      }
      colGlyphs.push({
        char: ch,
        pathD,
        x: originX,
        y: originY,
        emScale: ctx.emScale,
        rotationDeg,
        centerX,
        centerY,
      });
      placedCells.push({
        cell,
        topY: cursorY,
        bottomY: cursorY + advancePage,
        colCenterX,
      });
      cursorY += advancePage;
    }
    colHeights.push(cursorY);
    rawGlyphsByCol.push(colGlyphs);
    placedCellRangesByCol.push(placedCells);
  });

  const blockHeight = colHeights.length ? Math.max(0, ...colHeights) : 0;
  const glyphs: PositionedGlyph[] = [];
  const rubyEmScale = ctx.emScale * RUBY_SCALE;
  const rubySize = style.size * RUBY_SCALE;
  let rubyMinX = Number.POSITIVE_INFINITY;
  let rubyMaxX = Number.NEGATIVE_INFINITY;
  let rubyMinY = Number.POSITIVE_INFINITY;
  let rubyMaxY = Number.NEGATIVE_INFINITY;
  let hasRuby = false;

  rawGlyphsByCol.forEach((colGlyphs, colIndex) => {
    const shiftY = alignShift(ctx.align, colHeights[colIndex]!, blockHeight);
    for (const glyph of colGlyphs) {
      glyphs.push({ ...glyph, y: glyph.y + shiftY });
    }

    const placedCells = placedCellRangesByCol[colIndex] ?? [];
    const spansSeenInCol = new Set<string>();
    for (const entry of placedCells) {
      const spans = paragraphSpans[entry.cell.paragraphIndex];
      if (!spans || spans.length === 0) continue;
      for (let spanIdx = 0; spanIdx < spans.length; spanIdx += 1) {
        const span = spans[spanIdx]!;
        if (
          entry.cell.charStart < span.end &&
          entry.cell.charEnd > span.start
        ) {
          const spanKey = `${entry.cell.paragraphIndex}:${spanIdx}`;
          if (spansSeenInCol.has(spanKey)) continue;
          spansSeenInCol.add(spanKey);

          const matching = placedCells.filter(
            (c) =>
              c.cell.paragraphIndex === entry.cell.paragraphIndex &&
              c.cell.charStart < span.end &&
              c.cell.charEnd > span.start,
          );
          if (matching.length === 0) continue;
          const baseTopY = matching[0]!.topY + shiftY;
          const baseBottomY = matching[matching.length - 1]!.bottomY + shiftY;
          const baseCenterY = (baseTopY + baseBottomY) / 2;
          const rubyColCenterX = matching[0]!.colCenterX + style.size * 0.75;
          const rubyChars = toChars(span.ruby);
          const rubyStep = provider.unitsPerEm * rubyEmScale;
          const rubyTotalH = rubyChars.length * rubyStep;
          let ry = baseCenterY - rubyTotalH / 2;

          for (const rc of rubyChars) {
            const rm = ctx.getGlyph(rc);
            const useVert = Boolean(rm.vertPathD);
            const rCenterX = rm.advanceWidth / 2;
            const rCenterY = (provider.ascent + provider.descent) / 2;
            let rRotation = 0;
            let rPathD = rm.pathD;
            if (useVert) {
              rPathD = rm.vertPathD!;
            } else if (ROTATE_90_CHARS.has(rc)) {
              rRotation = 90;
            }
            glyphs.push({
              char: rc,
              pathD: rPathD,
              x: rubyColCenterX - rCenterX * rubyEmScale,
              y: ry + rubyStep / 2 + rCenterY * rubyEmScale,
              emScale: rubyEmScale,
              rotationDeg: rRotation,
              centerX: rCenterX,
              centerY: rCenterY,
              isRuby: true,
            });
            ry += rubyStep;
          }

          hasRuby = true;
          rubyMinX = Math.min(rubyMinX, rubyColCenterX - rubySize / 2);
          rubyMaxX = Math.max(rubyMaxX, rubyColCenterX + rubySize / 2);
          rubyMinY = Math.min(rubyMinY, baseCenterY - rubyTotalH / 2);
          rubyMaxY = Math.max(rubyMaxY, baseCenterY + rubyTotalH / 2);
        }
      }
    }
  });

  const numCols = allColumns.length;
  const minX = -(numCols - 1) * columnPitch - style.size / 2;
  const maxX = style.size / 2;
  const minY = 0;
  const maxY = blockHeight;
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  const centeredGlyphs = glyphs.map((glyph) => ({
    ...glyph,
    x: glyph.x - centerX,
    y: glyph.y - centerY,
  }));

  const bboxMinX = hasRuby ? Math.min(minX, rubyMinX) : minX;
  const bboxMaxX = hasRuby ? Math.max(maxX, rubyMaxX) : maxX;
  const bboxMinY = hasRuby ? Math.min(minY, rubyMinY) : minY;
  const bboxMaxY = hasRuby ? Math.max(maxY, rubyMaxY) : maxY;

  return {
    glyphs: centeredGlyphs,
    bbox: {
      minX: bboxMinX - centerX,
      minY: bboxMinY - centerY,
      maxX: bboxMaxX - centerX,
      maxY: bboxMaxY - centerY,
    },
    lineCount: numCols,
  };
}

/**
 * テキストをレイアウトする(横書き/縦書き・折り返し・禁則・約物回転/オフセット・ルビ・縦中横を含む)。
 * `provider` は実フォント(`src/server/fonts.ts`)またはテスト用の偽 provider。
 */
export function layoutText(
  provider: FontMetricsProvider,
  content: TextContent,
  options: TextLayoutOptions = {},
): TextLayoutResult {
  const ctx = buildContext(provider, content.style, options);
  const direction: TextDirection = content.style.direction;
  return direction === "vertical"
    ? layoutVertical(provider, content.text, content.style, ctx)
    : layoutHorizontal(provider, content.text, content.style, ctx);
}
