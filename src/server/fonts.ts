/**
 * フォント走査 + `fontkit` ラッパ（ADR-001 / ADR-008）。
 *
 * 旧 `guruguru` の `db.ts` (`dataRoot`, `getSetting`, `setSetting`) および `http.ts` (`HttpError`) への直接依存を排除し、
 * プラガブルな `FontScannerOptions`（デフォルトはインメモリキャッシュ + `GURUGURU_MANGA_DATA_DIR/fonts`）で単体動作するように分離。
 * Phase 2 の `bun:sqlite` 導入時は `cacheStore` を差し込むだけで永続キャッシュを有効化できる。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import {
  openSync,
  type FontkitCollection,
  type FontkitFont,
  type FontkitGlyph,
} from "fontkit";
import type { FontSummary } from "../shared/mangaTypes";
import type { FontMetricsProvider, GlyphMetrics } from "../shared/textLayout";

export class FontNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FontNotFoundError";
  }
}

export interface FontCacheEntry extends FontSummary {
  path: string;
  /** TTC/OTC 内のインデックス。単体フォントファイルは null。 */
  ttcIndex: number | null;
}

export interface FontCachePayload {
  signature: string;
  fonts: FontCacheEntry[];
}

export interface FontCacheStore {
  get(): FontCachePayload | null;
  set(payload: FontCachePayload): void;
}

export interface FontScannerConfig {
  dataDir?: string;
  includeSystemFonts?: boolean;
  cacheStore?: FontCacheStore;
}

const FONT_EXTENSIONS = new Set([".ttf", ".otf", ".ttc", ".otc"]);

/** 日本語環境で見つかることが多いフォント名の優先順（familyName の部分一致、小文字比較）。 */
export const DEFAULT_FONT_FAMILY_PRIORITY = [
  "noto sans jp",
  "noto sans cjk jp",
  "游ゴシック",
  "yu gothic",
  "yugothic",
  "メイリオ",
  "meiryo",
] as const;

/** 漫画の台詞・キャプションに適用する優先順。源暎アンチックを最優先し、無ければ一般日本語フォントへフォールバック。 */
export const MANGA_FONT_FAMILY_PRIORITY = [
  "源暎アンチック",
  "gen'ei antique",
  "genei antique",
  ...DEFAULT_FONT_FAMILY_PRIORITY,
] as const;

/** SFX 音響カテゴリ別のフォント優先候補（OS インストール済みフォントから非依存で最適ウェイト・書体を選定）。 */
const SFX_FONT_ROLE_PRIORITIES: Readonly<Record<string, readonly string[]>> = {
  "sfx:impact": [
    "毛筆",
    "筆",
    "行書",
    "創英角ポップ",
    "dela gothic",
    "rocknroll",
    "noto serif jp black",
    "noto sans jp black",
    "noto serif jp extrabold",
    "noto sans jp extrabold",
    "noto sans jp",
    "游ゴシック",
  ],
  "sfx:rumble": [
    "noto serif jp black",
    "noto serif jp extrabold",
    "ヒラギノ明朝 pro w6",
    "游明朝 demibold",
    "noto sans jp black",
    "noto serif jp",
    "游明朝",
  ],
  "sfx:sharp": [
    "noto serif jp extrabold",
    "ヒラギノ明朝 pro w6",
    "游明朝 demibold",
    "biz ud明朝",
    "noto serif jp bold",
    "noto serif jp",
    "游明朝",
  ],
  "sfx:electronic": [
    "biz udゴシック",
    "biz udpゴシック",
    "noto sans jp medium",
    "yu gothic ui semibold",
    "noto sans jp",
    "游ゴシック",
  ],
  "sfx:subtle": [
    "游明朝 light",
    "noto serif jp light",
    "ヒラギノ明朝 pro w3",
    "noto serif jp",
    "游明朝",
    "源暎アンチック",
  ],
};

interface ScannedFile {
  path: string;
  source: "system" | "user";
  mtimeMs: number;
}

let memoryCachePayload: FontCachePayload | null = null;
const defaultMemoryStore: FontCacheStore = {
  get: () => memoryCachePayload,
  set: (payload) => {
    memoryCachePayload = payload;
  },
};

let activeConfig: Required<FontScannerConfig> = {
  dataDir: resolve(process.env.GURUGURU_MANGA_DATA_DIR || "./data"),
  includeSystemFonts: true,
  cacheStore: defaultMemoryStore,
};

export function configureFontScanner(config: FontScannerConfig): void {
  activeConfig = {
    dataDir: config.dataDir
      ? resolve(config.dataDir)
      : resolve(process.env.GURUGURU_MANGA_DATA_DIR || "./data"),
    includeSystemFonts: config.includeSystemFonts ?? true,
    cacheStore: config.cacheStore ?? defaultMemoryStore,
  };
  filesMemo = null;
}

function isCollection(
  font: FontkitFont | FontkitCollection,
): font is FontkitCollection {
  return "fonts" in font;
}

export function userFontsDir(dataDir: string = activeConfig.dataDir): string {
  const dir = join(dataDir, "fonts");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function candidateDirs(): Array<{ dir: string; source: "system" | "user" }> {
  const dirs: Array<{ dir: string; source: "system" | "user" }> = [];
  if (activeConfig.includeSystemFonts && process.platform === "win32") {
    const windowsDir =
      process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    dirs.push({ dir: join(windowsDir, "Fonts"), source: "system" });
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      dirs.push({
        dir: join(localAppData, "Microsoft", "Windows", "Fonts"),
        source: "system",
      });
    }
  }
  dirs.push({ dir: userFontsDir(), source: "user" });
  return dirs;
}

function listFontFiles(): ScannedFile[] {
  const files: ScannedFile[] = [];
  for (const { dir, source } of candidateDirs()) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!FONT_EXTENSIONS.has(extname(name).toLowerCase())) {
        continue;
      }
      const fullPath = join(dir, name);
      try {
        const stat = statSync(fullPath);
        if (!stat.isFile()) {
          continue;
        }
        files.push({ path: fullPath, source, mtimeMs: stat.mtimeMs });
      } catch {
        // 読めないファイルはスキップ（権限等）。
      }
    }
  }
  return files;
}

const FILES_MEMO_TTL_MS = 3000;
let filesMemo: { files: ScannedFile[]; expiresAt: number } | null = null;

function listFontFilesMemoized(): ScannedFile[] {
  const now = Date.now();
  if (filesMemo && filesMemo.expiresAt > now) {
    return filesMemo.files;
  }
  const files = listFontFiles();
  filesMemo = { files, expiresAt: now + FILES_MEMO_TTL_MS };
  return files;
}

function computeSignature(files: ScannedFile[]): string {
  const maxMtime = files.reduce((max, file) => Math.max(max, file.mtimeMs), 0);
  return `${files.length}:${Math.round(maxMtime)}`;
}

function fontIdFor(path: string, ttcIndex: number | null): string {
  return createHash("sha1")
    .update(`${path}::${ttcIndex ?? ""}`)
    .digest("hex")
    .slice(0, 20);
}

function toDisplayString(
  value: string | Uint8Array | null | undefined,
  fallback: string,
): string {
  return typeof value === "string" && value ? value : fallback;
}

function preferredName(
  font: FontkitFont,
  key: string,
  fallback: string,
): string {
  return toDisplayString(font.getName(key, "ja"), fallback);
}

function toFontCacheEntry(
  file: ScannedFile,
  font: FontkitFont,
  ttcIndex: number | null,
): FontCacheEntry {
  const familyName = preferredName(
    font,
    "fontFamily",
    toDisplayString(font.familyName, "Unknown"),
  );
  const subfamilyName = preferredName(
    font,
    "fontSubfamily",
    toDisplayString(font.subfamilyName, ""),
  );
  return {
    id: fontIdFor(file.path, ttcIndex),
    familyName,
    subfamilyName,
    source: file.source,
    path: file.path,
    ttcIndex,
  };
}

function scanFontFile(file: ScannedFile): FontCacheEntry[] {
  try {
    const opened = openSync(file.path);
    if (isCollection(opened)) {
      return opened.fonts.map((font, index) =>
        toFontCacheEntry(file, font, index),
      );
    }
    return [toFontCacheEntry(file, opened, null)];
  } catch {
    return [];
  }
}

function loadFontCache(): FontCachePayload {
  const files = listFontFilesMemoized();
  const signature = computeSignature(files);
  const cached = activeConfig.cacheStore.get();
  if (cached && cached.signature === signature) {
    return cached;
  }
  const fonts = files.flatMap((file) => scanFontFile(file));
  const payload: FontCachePayload = { signature, fonts };
  activeConfig.cacheStore.set(payload);
  return payload;
}

export function listFonts(): FontSummary[] {
  return loadFontCache().fonts.map(
    ({ id, familyName, subfamilyName, source }) => ({
      id,
      familyName,
      subfamilyName,
      source,
    }),
  );
}

function pickPreferredFont<T extends FontSummary>(
  fonts: readonly T[],
  priority: readonly string[],
): T | null {
  for (const needle of priority) {
    const matches = fonts.filter((font) =>
      font.familyName.toLowerCase().includes(needle),
    );
    if (matches.length === 0) continue;
    const exactFamily = matches.filter(
      (font) => font.familyName.toLowerCase() === needle,
    );
    const candidates = exactFamily.length > 0 ? exactFamily : matches;
    return (
      candidates.find((font) => font.subfamilyName.toLowerCase() === "bold") ??
      candidates.find((font) =>
        font.subfamilyName.toLowerCase().includes("semibold"),
      ) ??
      candidates.find((font) =>
        font.subfamilyName.toLowerCase().includes("medium"),
      ) ??
      candidates.find(
        (font) => font.subfamilyName.toLowerCase() === "regular",
      ) ??
      candidates[0]!
    );
  }
  return fonts[0] ?? null;
}

export function pickDefaultFont<T extends FontSummary>(
  fonts: readonly T[],
): T | null {
  return pickPreferredFont(fonts, DEFAULT_FONT_FAMILY_PRIORITY);
}

export function pickMangaFont<T extends FontSummary>(
  fonts: readonly T[],
): T | null {
  return pickPreferredFont(fonts, MANGA_FONT_FAMILY_PRIORITY);
}

const OPEN_FONT_CACHE_LIMIT = 8;
const openFontCache = new Map<string, FontkitFont>();

function openFontByEntry(entry: FontCacheEntry): FontkitFont {
  const cacheKey = `${entry.path}::${entry.ttcIndex ?? ""}`;
  const cached = openFontCache.get(cacheKey);
  if (cached) {
    openFontCache.delete(cacheKey);
    openFontCache.set(cacheKey, cached);
    return cached;
  }
  const opened = openSync(entry.path);
  const font =
    entry.ttcIndex !== null && isCollection(opened)
      ? opened.fonts[entry.ttcIndex]!
      : (opened as FontkitFont);
  openFontCache.set(cacheKey, font);
  if (openFontCache.size > OPEN_FONT_CACHE_LIMIT) {
    const oldestKey = openFontCache.keys().next().value;
    if (oldestKey !== undefined) {
      openFontCache.delete(oldestKey);
    }
  }
  return font;
}

function safeToSvgPath(glyph: FontkitGlyph | null | undefined): string {
  if (!glyph) {
    return "";
  }
  try {
    return glyph.path.toSVG() || "";
  } catch {
    return "";
  }
}

export function createFontMetricsProvider(
  font: FontkitFont,
): FontMetricsProvider {
  const cache = new Map<string, GlyphMetrics>();
  return {
    unitsPerEm: font.unitsPerEm,
    ascent: font.ascent,
    descent: font.descent,
    getGlyph(char: string): GlyphMetrics {
      const cached = cache.get(char);
      if (cached) {
        return cached;
      }
      const codePoint = char.codePointAt(0) ?? 0;
      const glyph = font.glyphForCodePoint(codePoint);
      const metrics: GlyphMetrics = {
        pathD: safeToSvgPath(glyph),
        advanceWidth: glyph.advanceWidth || font.unitsPerEm / 2,
      };
      try {
        const run = font.layout(char, ["vert"]);
        const vertGlyph = run.glyphs[0];
        if (vertGlyph && vertGlyph.id !== glyph.id) {
          metrics.vertPathD = safeToSvgPath(vertGlyph);
          const yAdvance = run.positions[0]?.yAdvance;
          if (yAdvance) {
            metrics.vertAdvance = yAdvance;
          }
        }
      } catch {
        // vert 非対応フォント/文字は無視し、textLayout.ts 側の回転・オフセットテーブルへ委ねる。
      }
      cache.set(char, metrics);
      return metrics;
    },
  };
}

export interface ResolvedFontProvider {
  provider: FontMetricsProvider;
  resolvedFontId: string;
}

export function pickSfxFont<T extends FontSummary>(
  fonts: readonly T[],
  role: string,
): T | null {
  const priority = SFX_FONT_ROLE_PRIORITIES[role];
  if (!priority) return pickMangaFont(fonts);
  const preferLight = role === "sfx:subtle";
  const preferHeavy = role === "sfx:impact" || role === "sfx:rumble";
  for (const needle of priority) {
    const matches = fonts.filter((font) =>
      font.familyName.toLowerCase().includes(needle),
    );
    if (matches.length === 0) continue;
    const exactFamily = matches.filter(
      (font) => font.familyName.toLowerCase() === needle,
    );
    const candidates = exactFamily.length > 0 ? exactFamily : matches;
    if (preferLight) {
      return (
        candidates.find((f) =>
          f.subfamilyName.toLowerCase().includes("light"),
        ) ??
        candidates.find((f) => f.subfamilyName.toLowerCase() === "regular") ??
        candidates[0]!
      );
    }
    if (preferHeavy) {
      return (
        candidates.find((f) =>
          f.subfamilyName.toLowerCase().includes("black"),
        ) ??
        candidates.find((f) =>
          f.subfamilyName.toLowerCase().includes("heavy"),
        ) ??
        candidates.find((f) =>
          f.subfamilyName.toLowerCase().includes("extrabold"),
        ) ??
        candidates.find((f) => f.subfamilyName.toLowerCase() === "bold") ??
        candidates[0]!
      );
    }
    return (
      candidates.find((f) => f.subfamilyName.toLowerCase() === "bold") ??
      candidates.find((f) =>
        f.subfamilyName.toLowerCase().includes("semibold"),
      ) ??
      candidates.find((f) =>
        f.subfamilyName.toLowerCase().includes("medium"),
      ) ??
      candidates.find((f) => f.subfamilyName.toLowerCase() === "regular") ??
      candidates[0]!
    );
  }
  return pickMangaFont(fonts);
}

export function resolveFontProvider(fontId: string): ResolvedFontProvider {
  const cache = loadFontCache();
  let entry: FontCacheEntry | null = null;
  if (fontId && fontId.startsWith("sfx:")) {
    entry = pickSfxFont(cache.fonts, fontId);
  } else if (fontId && fontId !== "default") {
    entry = cache.fonts.find((font) => font.id === fontId) ?? null;
  }
  entry = entry ?? pickMangaFont(cache.fonts);
  if (!entry) {
    throw new FontNotFoundError(
      "利用可能なフォントが見つかりません。data/fonts にフォントを配置するか、システムの標準フォントを確認してください。",
    );
  }
  const font = openFontByEntry(entry);
  return {
    provider: createFontMetricsProvider(font),
    resolvedFontId: entry.id,
  };
}

export function resolveDefaultFontId(): string {
  const cache = loadFontCache();
  return pickDefaultFont(cache.fonts)?.id ?? "default";
}

export function resolveMangaFontId(): string {
  const cache = loadFontCache();
  return pickMangaFont(cache.fonts)?.id ?? "default";
}
