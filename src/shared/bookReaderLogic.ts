/**
 * Book Reader（漫画閲覧ビューワー）の見開きペアリングとページ送り純ロジック。
 * `guruguru/src/client/bookReader.ts` の仕様をそのまま引き継ぐ。
 *
 * - 論理ページ順 = `pages` の配列順（0-based index）。
 * - ナビゲーションは「右キー / 次へ = 論理ページ前進、左キー / 前へ = 論理ページ後退」。
 * - `direction: "rtl"` では見開き時に先のページを右、後のページを左に配置する（日本漫画の見開き順）。
 */

export type BookReaderDirection = "rtl" | "ltr";
export type BookReaderLayout = "single" | "spread";
export type BookReaderFitMode = "fit-screen" | "fit-width" | "fit-height";
export type BookReaderBackground = "black" | "gray" | "white";

export interface BookReaderSettings {
  direction: BookReaderDirection;
  layout: BookReaderLayout;
  /** 見開きを開始する 1-based ページ番号（例: 2 にすると P1 は表紙単ページ、P2-P3 から見開き）。 */
  spreadStartIndex: number;
  showPageNumber: boolean;
  fitMode: BookReaderFitMode;
  background: BookReaderBackground;
}

export const DEFAULT_BOOK_READER_SETTINGS: BookReaderSettings = {
  direction: "rtl",
  layout: "single",
  spreadStartIndex: 2,
  showPageNumber: true,
  fitMode: "fit-screen",
  background: "black",
};

export interface VisibleReaderPage<T> {
  page: T;
  index: number;
  pageNumber: number;
}

function clampIndex(index: number, pagesLength: number): number {
  if (!Number.isFinite(index) || index < 0) return 0;
  return Math.min(Math.max(0, pagesLength - 1), Math.floor(index));
}

function spreadStartZeroBased(settings: BookReaderSettings): number {
  return Math.max(0, Math.floor(settings.spreadStartIndex) - 1);
}

export function canonicalReaderIndex(
  index: number,
  pagesLength: number,
  settings: BookReaderSettings,
): number {
  if (pagesLength <= 0) return 0;
  const clamped = clampIndex(index, pagesLength);
  if (settings.layout === "single") return clamped;
  const start = spreadStartZeroBased(settings);
  if (clamped < start) return clamped;
  const offset = clamped - start;
  return start + Math.floor(offset / 2) * 2;
}

export function firstReaderIndex(
  pagesLength: number,
  settings: BookReaderSettings,
): number {
  return canonicalReaderIndex(0, pagesLength, settings);
}

export function lastReaderIndex(
  pagesLength: number,
  settings: BookReaderSettings,
): number {
  return canonicalReaderIndex(
    Math.max(0, pagesLength - 1),
    pagesLength,
    settings,
  );
}

export function getVisibleReaderPages<T>(
  pages: readonly T[],
  index: number,
  settings: BookReaderSettings,
): VisibleReaderPage<T>[] {
  if (pages.length === 0) return [];
  const head = canonicalReaderIndex(index, pages.length, settings);
  const first: VisibleReaderPage<T> = {
    page: pages[head]!,
    index: head,
    pageNumber: head + 1,
  };
  if (settings.layout === "single") return [first];

  const start = spreadStartZeroBased(settings);
  if (head < start || head + 1 >= pages.length) {
    return [first];
  }
  const second: VisibleReaderPage<T> = {
    page: pages[head + 1]!,
    index: head + 1,
    pageNumber: head + 2,
  };
  // RTL では「後のページが左・先のページが右」に並ぶため [second, first] の順で DOM に並べる。
  return settings.direction === "rtl" ? [second, first] : [first, second];
}

export function goNextReaderIndex(
  index: number,
  pagesLength: number,
  settings: BookReaderSettings,
): number {
  if (pagesLength <= 0) return 0;
  const head = canonicalReaderIndex(index, pagesLength, settings);
  if (settings.layout === "single") {
    return Math.min(pagesLength - 1, head + 1);
  }
  const start = spreadStartZeroBased(settings);
  const step = head < start ? 1 : 2;
  return canonicalReaderIndex(
    Math.min(pagesLength - 1, head + step),
    pagesLength,
    settings,
  );
}

export function goPrevReaderIndex(
  index: number,
  pagesLength: number,
  settings: BookReaderSettings,
): number {
  if (pagesLength <= 0) return 0;
  const head = canonicalReaderIndex(index, pagesLength, settings);
  if (head <= 0) return 0;
  if (settings.layout === "single") {
    return head - 1;
  }
  const start = spreadStartZeroBased(settings);
  if (head <= start) return head - 1;
  return canonicalReaderIndex(Math.max(0, head - 2), pagesLength, settings);
}

export function readerPageLabel<T>(
  visible: readonly VisibleReaderPage<T>[],
  totalPages: number,
): string {
  if (visible.length === 0 || totalPages === 0) return "0 / 0";
  const nums = visible.map((v) => v.pageNumber).sort((a, b) => a - b);
  const range = nums.length === 2 ? `P${nums[0]}–P${nums[1]}` : `P${nums[0]}`;
  return `${range} / ${totalPages}`;
}
