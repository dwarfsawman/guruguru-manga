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
 * - 明示区切り: `｜親文字《ルビ》` / `|親文字《ルビ》`（カタカナ・英字ルビ含む任意表記）
 * - 暗黙漢字区切り: `漢字《ひらがな》`（直前の連続した漢字列＋ひらがなルビのみ。カタカナ・英字の併記 `機械知性群《ナイトメア》` / `企業連合《AEGIS》` や単独の `《...》` は通常括弧として維持）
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
  ":",
  "：",
  "—",
  "―",
  "─",
  "ｰ",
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
  "%",
  "％",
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

// 明示区切り `｜親文字《ルビ》` は任意文字列（カタカナ・英字含む）を許容。
// 暗黙漢字区切り `漢字《ひらがな》` はひらがな表記のみに限定し、`機械知性群《ナイトメア》` や
// `企業連合《AEGIS》` のようなコードネーム・異称併記を誤ってルビ化（および dialogue.txt から消失）しない。
const RUBY_TOKEN_RE =
  /(?:[｜|]([^｜|《》\n]+)《([^》\n]+)》)|([\p{Script=Han}々〆ヶ]+)《([\p{Script=Hiragana}ーゝゞ\s]+)》/gu;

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

const JAPANESE_WORD_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("ja", { granularity: "word" })
    : null;

const BOUND_MORPHEME_TOKENS = new Set([
  "が",
  "を",
  "に",
  "へ",
  "と",
  "で",
  "から",
  "まで",
  "より",
  "の",
  "は",
  "も",
  "や",
  "ね",
  "よ",
  "ぞ",
  "さ",
  "な",
  "か",
  "わ",
  "じゃ",
  "では",
  "には",
  "へは",
  "とは",
  "なら",
  "って",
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
  "により",
  "によって",
  "だ",
  "です",
  "でした",
  "ます",
  "ました",
  "ません",
  "しま",
  "した",
  "して",
  "しろ",
  "せよ",
  "する",
  "され",
  "れる",
  "られる",
  "せる",
  "させる",
  "ない",
  "なく",
  "なかっ",
  "ぬ",
  "ん",
  "たい",
  "たく",
  "た",
  "て",
  "てい",
  "ている",
  "ていい",
  "てる",
  "り",
  "く",
  "い",
  "う",
  "よう",
  "まい",
  "らし",
  "そう",
  "だろ",
  "でしょ",
  "ちゃ",
  "なきゃ",
  "ちゃう",
  "じゃう",
  "くれ",
  "くださ",
  "なさい",
  "し",
  "れば",
  "さい",
]);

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

export interface BunsetsuSpan {
  start: number;
  end: number;
  text: string;
}

/**
 * Bun 標準の `Intl.Segmenter("ja", { granularity: "word" })` を基盤に、
 * 付属語（助詞・助動詞・送り仮名・句読点）を自立語へ結合して日本語の文節スパン列を抽出する。
 * 外部辞書パッケージ不要で決定論的に動作する。
 */
export function segmentJapaneseBunsetsu(plainText: string): BunsetsuSpan[] {
  const chars = toChars(plainText);
  if (chars.length === 0) return [];

  const rawTokens: Array<{ start: number; end: number; text: string }> = [];
  if (JAPANESE_WORD_SEGMENTER) {
    let charPos = 0;
    for (const seg of JAPANESE_WORD_SEGMENTER.segment(plainText)) {
      const len = toChars(seg.segment).length;
      if (len > 0) {
        rawTokens.push({
          start: charPos,
          end: charPos + len,
          text: seg.segment,
        });
        charPos += len;
      }
    }
  } else {
    chars.forEach((ch, idx) => {
      rawTokens.push({ start: idx, end: idx + 1, text: ch });
    });
  }

  const spans: BunsetsuSpan[] = [];
  for (const tok of rawTokens) {
    if (spans.length === 0) {
      spans.push({ ...tok });
      continue;
    }
    const prev = spans[spans.length - 1]!;
    const prevChars = toChars(prev.text);
    const prevLastChar = prevChars[prevChars.length - 1] ?? "";
    const tokChars = toChars(tok.text);

    const isAllPunctOrLeadingProhibited = tokChars.every(
      (c) => PHRASE_PUNCTUATION.has(c) || LEADING_PROHIBITED.has(c),
    );
    const prevEndsWithOpenBracket = TRAILING_PROHIBITED.has(prevLastChar);
    const prevEndsWithKanji = /\p{Script=Han}/u.test(prevLastChar);
    const prevEndsWithHiragana = /\p{Script=Hiragana}/u.test(prevLastChar);
    const tokIsPureHiragana = /^[\p{Script=Hiragana}ー]+$/u.test(tok.text);
    const tokIsPureKanji = /^[\p{Script=Han}々〆ヶ]+$/u.test(tok.text);
    const prevIsAllKanji = /^[\p{Script=Han}々〆ヶ]+$/u.test(prev.text);
    const tokIsBound = BOUND_MORPHEME_TOKENS.has(tok.text);

    const shouldAttach =
      isAllPunctOrLeadingProhibited ||
      prevEndsWithOpenBracket ||
      tokIsBound ||
      (prevEndsWithKanji && tokIsPureHiragana) ||
      (prevIsAllKanji && tokIsPureKanji) ||
      (prevEndsWithHiragana &&
        (tok.text === "い" ||
          tok.text === "く" ||
          tok.text === "て" ||
          tok.text === "た" ||
          tok.text === "り"));

    if (shouldAttach) {
      prev.end = tok.end;
      prev.text += tok.text;
    } else {
      spans.push({ ...tok });
    }
  }

  return spans;
}

/**
 * テキスト中で自然に1行/1列へ収めたい最長文節・ルビ親文字長を見積もる（吹き出しサイズ決定用）。
 */
export function estimateLongestNaturalBunsetsuChars(text: string): number {
  const paragraphs = text.split(/\r?\n/);
  let longest = 0;
  for (const paragraph of paragraphs) {
    const { plainText, spans } = extractParagraphRubySpans(paragraph);
    for (const r of spans) {
      longest = Math.max(longest, r.end - r.start);
    }
    for (const b of segmentJapaneseBunsetsu(plainText)) {
      const trimmedLen = toChars(b.text.trim()).length;
      longest = Math.max(longest, trimmedLen);
    }
  }
  return longest;
}

function buildBreakPenalties(
  plainText: string,
  cells: readonly LayoutCell[],
  rubySpans: readonly RubySpan[],
): number[] {
  const n = cells.length;
  const penalties = new Array<number>(n + 1).fill(0);
  if (n <= 1) return penalties;

  const bunsetsuEnds = new Set<number>();
  const bunsetsuSpans = segmentJapaneseBunsetsu(plainText);
  for (const span of bunsetsuSpans) {
    bunsetsuEnds.add(span.end);
  }

  const rawWordEnds = new Set<number>();
  if (JAPANESE_WORD_SEGMENTER) {
    let pos = 0;
    for (const seg of JAPANESE_WORD_SEGMENTER.segment(plainText)) {
      pos += toChars(seg.segment).length;
      rawWordEnds.add(pos);
    }
  }

  const plainChars = toChars(plainText);
  for (let k = 1; k < n; k += 1) {
    const prevCell = cells[k - 1]!;
    const nextCell = cells[k]!;
    const charOffset = nextCell.charStart;
    const beforeChar = plainChars[charOffset - 1] ?? prevCell.text.slice(-1);
    const afterChar = plainChars[charOffset] ?? nextCell.text[0] ?? "";

    const splitsRuby = rubySpans.some(
      (s) => s.start < charOffset && charOffset < s.end,
    );
    const splitsAsciiWord =
      isAsciiWordCell(prevCell) && isAsciiWordCell(nextCell);

    if (splitsRuby || splitsAsciiWord) {
      penalties[k] = 6000;
      continue;
    }

    // HUD/英数複合トークン（SEC-09, 23:59, v1.2, 98.4% 等）の途中分断を強く抑止する（`//` 区切りは除外し ALICE//REBOOT は維持）
    const isAlnum = (ch: string): boolean => /^[0-9A-Za-z]$/.test(ch);
    const isHudGlue = (ch: string): boolean =>
      ch === "-" || ch === "." || ch === ":" || ch === "：";
    const prev2Char = plainChars[charOffset - 2] ?? "";
    const next2Char = plainChars[charOffset + 1] ?? "";
    if (
      (isHudGlue(afterChar) && isAlnum(beforeChar) && isAlnum(next2Char)) ||
      (isHudGlue(beforeChar) && isAlnum(prev2Char) && isAlnum(afterChar)) ||
      ((afterChar === "%" || afterChar === "％") && isAlnum(beforeChar))
    ) {
      penalties[k] = 4500;
      continue;
    }

    // 連続カタカナ語（中黒「・」除く）の途中分断を抑止し、助詞・空白・中黒での折り返しを優先する
    if (
      /^[\p{Script=Katakana}ーヽヾ]$/u.test(beforeChar) &&
      /^[\p{Script=Katakana}ーヽヾ]$/u.test(afterChar)
    ) {
      penalties[k] = 2200;
      continue;
    }

    if (
      bunsetsuEnds.has(charOffset) ||
      PHRASE_PUNCTUATION.has(beforeChar) ||
      /\s/.test(beforeChar) ||
      (beforeChar === "/" && afterChar !== "/") ||
      ((beforeChar === "-" ||
        beforeChar === "—" ||
        beforeChar === "―" ||
        beforeChar === "─") &&
        afterChar !== beforeChar)
    ) {
      penalties[k] = 0;
      continue;
    }

    if (
      rawWordEnds.has(charOffset) ||
      (beforeChar === "て" && /^[\p{Script=Hiragana}]/u.test(afterChar))
    ) {
      penalties[k] = 180;
      continue;
    }

    const beforeJapanese =
      /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(
        beforeChar,
      );
    const afterJapanese =
      /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(afterChar);
    if (beforeJapanese !== afterJapanese) {
      penalties[k] = 80;
      continue;
    }

    penalties[k] = 1200;
  }

  return penalties;
}

function isAsciiWordCell(cell: LayoutCell): boolean {
  return /^[0-9A-Za-z]+$/.test(cell.text);
}

interface LayoutCell {
  text: string;
  paragraphIndex: number;
  charStart: number;
  charEnd: number;
}

/**
 * 文節境界・ルビ親文字保護・行長バランスを考慮した動的計画法(DP)折り返し + 禁則処理。
 * `measureAdvance` は「この文字を追加する時の送り幅(page 単位)」。
 * `maxExtent` が undefined/0以下なら折り返さない(禁則処理も適用対象が無いので実質no-op)。
 */
function wrapCells(
  cells: LayoutCell[],
  measureAdvance: (cell: LayoutCell) => number,
  maxExtent: number | undefined,
  plainText = "",
  rubySpans: readonly RubySpan[] = [],
): LayoutCell[][] {
  if (cells.length === 0) {
    return [[]];
  }
  if (maxExtent === undefined || maxExtent <= 0) {
    return [cells];
  }

  const m = cells.length;
  const advances = cells.map((cell) => measureAdvance(cell));
  const prefix = new Array<number>(m + 1).fill(0);
  for (let i = 0; i < m; i += 1) {
    prefix[i + 1] = prefix[i]! + advances[i]!;
  }

  if (prefix[m]! <= maxExtent + 1e-9) {
    return [cells];
  }

  const breakPenalties = buildBreakPenalties(plainText, cells, rubySpans);
  const dp = new Array<number>(m + 1).fill(Number.POSITIVE_INFINITY);
  const nextBreak = new Array<number>(m + 1).fill(m);
  dp[m] = 0;

  for (let i = m - 1; i >= 0; i -= 1) {
    // 2行目以降の行頭スペースはスキップして幅を見積もる
    let startIdx = i;
    if (i > 0) {
      while (startIdx < m && /^\s+$/.test(cells[startIdx]!.text)) {
        startIdx += 1;
      }
      if (startIdx >= m) {
        dp[i] = 0;
        nextBreak[i] = m;
        continue;
      }
    }

    for (let j = startIdx + 1; j <= m; j += 1) {
      let endIdx = j;
      while (endIdx > startIdx + 1 && /^\s+$/.test(cells[endIdx - 1]!.text)) {
        endIdx -= 1;
      }
      const lineExtent = prefix[endIdx]! - prefix[startIdx]!;
      if (lineExtent > maxExtent + 1e-9 && j > startIdx + 1) {
        break;
      }

      const slackRatio = Math.max(
        0,
        1 - lineExtent / Math.max(1e-9, maxExtent),
      );
      let lineCost: number;
      if (j === m) {
        const tailLen = endIdx - startIdx;
        const tailIsOrphanKana =
          m >= 6 &&
          tailLen <= 2 &&
          cells
            .slice(startIdx, endIdx)
            .every(
              (c) =>
                /^[\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(c.text) ||
                PHRASE_PUNCTUATION.has(c.text) ||
                LEADING_PROHIBITED.has(c.text),
            );
        lineCost = (tailIsOrphanKana ? 40 : 0) + slackRatio * 2;
      } else {
        // 次行先頭が行頭禁則文字（。、等）なら、直後の applyKinsoku でぶら下げ追い込みされるため
        // 実質的な区切り位置は禁則文字の後ろ（j+1）としてペナルティを評価する。
        let semanticBreakIdx = j;
        while (
          semanticBreakIdx < m &&
          LEADING_PROHIBITED.has(cells[semanticBreakIdx]!.text)
        ) {
          semanticBreakIdx += 1;
        }
        const effectivePenalty =
          semanticBreakIdx >= m ? 0 : breakPenalties[semanticBreakIdx]!;
        lineCost = slackRatio * slackRatio * 18 + effectivePenalty + 4;
      }

      const total = lineCost + dp[j]!;
      if (total < dp[i]!) {
        dp[i] = total;
        nextBreak[i] = j;
      }
    }
  }

  const lines: LayoutCell[][] = [];
  let cursor = 0;
  while (cursor < m) {
    let j = nextBreak[cursor]!;
    if (j <= cursor) j = cursor + 1;
    let sliceStart = cursor;
    if (lines.length > 0) {
      while (sliceStart < j && /^\s+$/.test(cells[sliceStart]!.text)) {
        sliceStart += 1;
      }
    }
    let sliceEnd = j;
    while (
      sliceEnd > sliceStart + 1 &&
      /^\s+$/.test(cells[sliceEnd - 1]!.text)
    ) {
      sliceEnd -= 1;
    }
    if (sliceStart < sliceEnd) {
      lines.push(cells.slice(sliceStart, sliceEnd));
    }
    cursor = j;
  }

  if (lines.length === 0) {
    lines.push([]);
  }
  return balanceJapaneseOrphanTail(applyKinsoku(lines));
}

/**
 * 末尾行が「す。」「だ。」のような 1 文字＋句読点の孤立状態になった場合、
 * 直前行末が句点・感嘆符・英単語途中・行末禁則でないときに限り 1 文字だけ引き下げて読みやすく揃える。
 */
function balanceJapaneseOrphanTail(lines: LayoutCell[][]): LayoutCell[][] {
  if (lines.length < 2) return lines;
  const prev = lines[lines.length - 2]!;
  const last = lines[lines.length - 1]!;
  if (prev.length < 4 || last.length === 0 || last.length > 2) return lines;
  const lastIsOrphan =
    (last.length === 1 &&
      /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(last[0]!.text)) ||
    (last.length === 2 &&
      /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(last[0]!.text) &&
      (PHRASE_PUNCTUATION.has(last[1]!.text) ||
        LEADING_PROHIBITED.has(last[1]!.text)));
  if (!lastIsOrphan) return lines;
  const prevTail = prev[prev.length - 1]!;
  if (
    PHRASE_PUNCTUATION.has(prevTail.text) ||
    TRAILING_PROHIBITED.has(prevTail.text) ||
    isAsciiWordCell(prevTail) ||
    !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(
      prevTail.text,
    )
  ) {
    return lines;
  }
  last.unshift(prev.pop()!);
  return lines;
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
    allLines.push(
      ...wrapCells(
        cells,
        measureAdvance,
        ctx.maxWidth,
        extracted.plainText,
        extracted.spans,
      ),
    );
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
          const allRubyChars = toChars(span.ruby);
          const overlapStart = Math.max(
            span.start,
            matching[0]!.cell.charStart,
          );
          const overlapEnd = Math.min(
            span.end,
            matching[matching.length - 1]!.cell.charEnd,
          );
          const spanLen = Math.max(1, span.end - span.start);
          const rStart =
            overlapStart <= span.start
              ? 0
              : Math.round(
                  ((overlapStart - span.start) / spanLen) * allRubyChars.length,
                );
          const rEnd =
            overlapEnd >= span.end
              ? allRubyChars.length
              : Math.max(
                  rStart,
                  Math.round(
                    ((overlapEnd - span.start) / spanLen) * allRubyChars.length,
                  ),
                );
          const rubyChars = allRubyChars.slice(rStart, rEnd);
          if (rubyChars.length === 0) continue;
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
      const head = chars.slice(0, index).join("");
      const tail = chars.slice(index).join("");
      const asciiRun = tail.match(/^[0-9A-Za-z%.!?]+/)?.[0];
      const isPartOfMultiWordLatin =
        Boolean(asciiRun) &&
        /^[A-Za-z]{2,3}$/.test(asciiRun!) &&
        (/^[A-Za-z]{2,3}(?:\s+|\/\/|-)[A-Za-z]/.test(tail) ||
          /[A-Za-z](?:\s+|\/\/|-)$/.test(head));
      if (
        asciiRun &&
        (Array.from(asciiRun).length > 3 || isPartOfMultiWordLatin)
      ) {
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
    allColumns.push(
      ...wrapCells(
        cells,
        measureAdvance,
        ctx.maxWidth,
        extracted.plainText,
        extracted.spans,
      ),
    );
  });

  // ルビ付き列が右隣列の本文へ衝突しないよう、2列目以降でルビを持つ列のみ列間ギャップを拡張する。
  const colHasRuby = allColumns.map((col) =>
    col.some((cell) => {
      const spans = paragraphSpans[cell.paragraphIndex];
      return Boolean(
        spans?.some(
          (span) => cell.charStart < span.end && cell.charEnd > span.start,
        ),
      );
    }),
  );
  const colCenterXByCol: number[] = [];
  for (let colIndex = 0; colIndex < allColumns.length; colIndex += 1) {
    if (colIndex === 0) {
      colCenterXByCol.push(0);
    } else {
      const extraRubyGap = colHasRuby[colIndex] ? style.size * 0.48 : 0;
      colCenterXByCol.push(
        colCenterXByCol[colIndex - 1]! - columnPitch - extraRubyGap,
      );
    }
  }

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
    const colCenterX = colCenterXByCol[colIndex] ?? -colIndex * columnPitch;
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
          const allRubyChars = toChars(span.ruby);
          const overlapStart = Math.max(
            span.start,
            matching[0]!.cell.charStart,
          );
          const overlapEnd = Math.min(
            span.end,
            matching[matching.length - 1]!.cell.charEnd,
          );
          const spanLen = Math.max(1, span.end - span.start);
          const rStart =
            overlapStart <= span.start
              ? 0
              : Math.round(
                  ((overlapStart - span.start) / spanLen) * allRubyChars.length,
                );
          const rEnd =
            overlapEnd >= span.end
              ? allRubyChars.length
              : Math.max(
                  rStart,
                  Math.round(
                    ((overlapEnd - span.start) / spanLen) * allRubyChars.length,
                  ),
                );
          const rubyChars = allRubyChars.slice(rStart, rEnd);
          if (rubyChars.length === 0) continue;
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
  const leftmostColX =
    colCenterXByCol[numCols - 1] ?? -(numCols - 1) * columnPitch;
  const minX = leftmostColX - style.size / 2;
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
