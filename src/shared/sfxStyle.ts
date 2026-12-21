/**
 * 汎用的な日本語擬音（SFX）音響スタイル分類と SVG パス動的変形（純ロジック）。
 *
 * 特定作品に依存せず、音の物理的性質（爆発・衝撃 / 斬撃・閃光 / 電子音・システム / 重低音 / 静寂・微細音）
 * に応じて書体ロール・縦横方向・シアー角・文字サイズ勾配・揺らぎ・フチ比率・清書デノイズ強度を決定論的に解決する。
 */
import { escapeHtml as escapeAttr } from "./htmlEscape";
import {
  layoutText,
  type FontMetricsProvider,
  type PositionedGlyph,
} from "./textLayout";

export const SFX_STYLES = [
  "auto",
  "impact",
  "sharp",
  "electronic",
  "rumble",
  "subtle",
] as const;
export type SfxStyle = (typeof SFX_STYLES)[number];
export type ResolvedSfxStyle = Exclude<SfxStyle, "auto">;

export const SFX_ORIENTATIONS = ["auto", "horizontal", "vertical"] as const;
export type SfxOrientation = (typeof SFX_ORIENTATIONS)[number];

export const SFX_HALO_STYLES = [
  "auto",
  "solid",
  "thin_invert",
  "soft_glow",
  "none",
] as const;
export type SfxHaloStyle = (typeof SFX_HALO_STYLES)[number];

export type SfxFontRole =
  "sfx:impact" | "sfx:sharp" | "sfx:electronic" | "sfx:rumble" | "sfx:subtle";

export interface ResolvedSfxAcousticProfile {
  style: ResolvedSfxStyle;
  fontRole: SfxFontRole;
  orientation: "horizontal" | "vertical";
  haloStyle: SfxHaloStyle;
  /** X 方向シアー角（度、負値で右傾きスピード感）。 */
  shearDeg: number;
  /** 語頭→語尾の文字サイズ漸増率（例: 0.24 なら末尾文字が強調拡大）。 */
  crescendo: number;
  /** 縦方向の伸縮係数（鋭い斬撃音は細長く、衝撃音はどっしり）。 */
  scaleY: number;
  /** 文字ごとの交互縦揺れ幅（em 比、重低音ゴゴゴ等の震え）。 */
  tremorEm: number;
  /** アーク曲線持ち上げ幅（em 比、爆発音の勢い）。 */
  arcEm: number;
  /** 字送り倍率（1.0 未満で詰めて一体感を出す）。 */
  letterSpacing: number;
  /** 既定 `haloWidth` に対する倍率（電子音・微細音は薄フチ、衝撃音も過度な白塊を抑える）。 */
  haloScale: number;
  /** FLUX 3 clean ステージのデノイズ強度。 */
  cleanDenoise: number;
  /** FLUX 3 clean ステージの音種別カリグラフィ指示。 */
  cleanPromptStyle: string;
}

const ELECTRONIC_RE =
  /^(?:ピ+|ビ+プ|ウィ+|ブゥ+ン|ジジ|ザザ|キュイ|トゥル|ピー|ビビ|ピコ|ピピ)/u;
const SUBTLE_RE =
  /^(?:ポタ|コト|ドク|トク|すっ|ふっ|ヒュ[…‥]?$|チッ|カチ|コッ|ツツ|スッ|サッ)/u;
const SHARP_RE =
  /^(?:カッ|ザン|スパ|ズバ|ギィ|ガキ|バチ|パチ|ビシ|ピシ|ヒュン|シュッ|キィ|ザッ|シャッ|ビッ|パッ|バシ)/u;
const RUMBLE_RE = /^(?:ゴゴ|ズズ|ドド|ググ|ブル|ヴヴ|ゴォ|ズゥ|グォ|ブォ)/u;

export function classifySfxTextStyle(text: string): ResolvedSfxStyle {
  const trimmed = text.trim();
  if (!trimmed) return "impact";
  if (ELECTRONIC_RE.test(trimmed)) return "electronic";
  if (SHARP_RE.test(trimmed)) return "sharp";
  if (RUMBLE_RE.test(trimmed)) return "rumble";
  if (SUBTLE_RE.test(trimmed)) return "subtle";

  const chars = Array.from(trimmed);
  const endsSoft = /[…‥・]+$/.test(trimmed);
  const hasExplosive = /[ドズバボガダザォァ！!]/.test(trimmed);
  if (endsSoft && chars.length <= 5 && !hasExplosive) {
    return "subtle";
  }
  return "impact";
}

export function resolveSfxAcousticProfile(sfx: {
  text: string;
  sfxStyle?: SfxStyle;
  sfxOrientation?: SfxOrientation;
  haloStyle?: SfxHaloStyle;
  size: readonly [number, number];
}): ResolvedSfxAcousticProfile {
  const style: ResolvedSfxStyle =
    !sfx.sfxStyle || sfx.sfxStyle === "auto"
      ? classifySfxTextStyle(sfx.text)
      : sfx.sfxStyle;

  const boxW = Math.max(1e-4, sfx.size[0]);
  const boxH = Math.max(1e-4, sfx.size[1]);
  const orientation: "horizontal" | "vertical" =
    sfx.sfxOrientation === "vertical"
      ? "vertical"
      : sfx.sfxOrientation === "horizontal"
        ? "horizontal"
        : boxH > boxW * 1.15
          ? "vertical"
          : "horizontal";

  const requestedHalo: SfxHaloStyle = sfx.haloStyle ?? "auto";

  switch (style) {
    case "electronic":
      return {
        style,
        fontRole: "sfx:electronic",
        orientation,
        haloStyle: requestedHalo === "auto" ? "soft_glow" : requestedHalo,
        shearDeg: -4,
        crescendo: 0,
        scaleY: 0.96,
        tremorEm: 0,
        arcEm: 0,
        letterSpacing: 0.96,
        haloScale: 0.65,
        cleanDenoise: 0.34,
        cleanPromptStyle:
          "sleek futuristic sci-fi digital HUD sound effect typography, crisp sharp geometric strokes, high contrast",
      };
    case "subtle":
      return {
        style,
        fontRole: "sfx:subtle",
        orientation,
        haloStyle: requestedHalo,
        shearDeg: -3,
        crescendo: -0.06,
        scaleY: 1.0,
        tremorEm: 0,
        arcEm: 0,
        letterSpacing: 1.08,
        haloScale: 0.62,
        cleanDenoise: 0.35,
        cleanPromptStyle:
          "delicate thin Japanese manga ink sound lettering, quiet understated fine calligraphic strokes",
      };
    case "sharp":
      return {
        style,
        fontRole: "sfx:sharp",
        orientation,
        haloStyle: requestedHalo,
        shearDeg: -17,
        crescendo: 0.16,
        scaleY: 1.16,
        tremorEm: 0,
        arcEm: 0.03,
        letterSpacing: 0.9,
        haloScale: 0.68,
        cleanDenoise: 0.46,
        cleanPromptStyle:
          "razor-sharp angular Japanese manga slash and flash hand-drawn brush lettering, tapered speed-edge ink tips",
      };
    case "rumble":
      return {
        style,
        fontRole: "sfx:rumble",
        orientation,
        haloStyle: requestedHalo,
        shearDeg: -8,
        crescendo: 0.1,
        scaleY: 1.04,
        tremorEm: 0.055,
        arcEm: 0,
        letterSpacing: 0.9,
        haloScale: 0.74,
        cleanDenoise: 0.48,
        cleanPromptStyle:
          "heavy menacing Japanese manga brush calligraphy with rough dry-brush rumble texture and jagged ink weight",
      };
    case "impact":
      return {
        style,
        fontRole: "sfx:impact",
        orientation,
        haloStyle: requestedHalo,
        shearDeg: -13,
        crescendo: 0.24,
        scaleY: 1.06,
        tremorEm: 0.025,
        arcEm: 0.05,
        letterSpacing: 0.87,
        haloScale: 0.8,
        cleanDenoise: 0.5,
        cleanPromptStyle:
          "explosive bold Japanese manga hand-lettered sumi brush calligraphy, dramatic variable stroke weight and dynamic impact energy",
      };
  }
}

function fmt(value: number): string {
  return Number.isFinite(value) ? Number(value.toPrecision(8)).toString() : "0";
}

function fitStylizedSfxFontSize(
  provider: FontMetricsProvider,
  text: string,
  fontId: string,
  profile: ResolvedSfxAcousticProfile,
  availW: number,
  availH: number,
  maxSize: number,
): number {
  const unitLayout = layoutText(provider, {
    text,
    style: {
      fontId,
      size: 1,
      direction: profile.orientation,
      color: "#000000",
      align: "center",
      letterSpacing: profile.letterSpacing,
    },
  });
  const growthHeadroom = 1 + Math.max(0, profile.crescendo) * 0.65;
  const shearHeadroom =
    1 + Math.abs(Math.tan((profile.shearDeg * Math.PI) / 180)) * 0.32;
  const rawW =
    Math.max(0.5, unitLayout.bbox.maxX - unitLayout.bbox.minX) *
    growthHeadroom *
    shearHeadroom;
  const rawH =
    Math.max(0.5, unitLayout.bbox.maxY - unitLayout.bbox.minY) *
    profile.scaleY *
    growthHeadroom;
  return Math.max(0.01, Math.min(maxSize, availW / rawW, availH / rawH));
}

const SFX_SMALL_KANA = new Set(
  Array.from("ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ"),
);

function renderDynamicSfxGlyph(
  glyph: PositionedGlyph,
  index: number,
  total: number,
  mainIndex: number,
  mainTotal: number,
  fontSize: number,
  profile: ResolvedSfxAcousticProfile,
  color: string,
  outlineColor?: string,
  outlineWidth?: number,
): string {
  const isSmallKana = SFX_SMALL_KANA.has(glyph.char);
  const isEllipsis = glyph.char === "…" || glyph.char === "‥";
  const tAll = total <= 1 ? 0.5 : index / (total - 1);
  const tMain = mainTotal <= 1 ? 0.5 : Math.min(1, mainIndex / (mainTotal - 1));
  // 語頭→語尾へのサイズ勾配（小書き拗促音は正のクレッシェンドで肥大させず、確実に小さく保つ）
  let scaleFactor: number;
  if (isSmallKana) {
    const baseScale =
      profile.crescendo < 0
        ? Math.max(0.72, 1 + profile.crescendo * (tMain - 0.5) * 1.4)
        : 1.0;
    scaleFactor = baseScale * 0.68;
  } else {
    scaleFactor = Math.max(0.72, 1 + profile.crescendo * (tMain - 0.5) * 1.4);
    if (isEllipsis) {
      scaleFactor *= 1.22;
    }
  }
  const tremorOffset =
    profile.tremorEm > 0
      ? (index % 2 === 0 ? -1 : 1) * profile.tremorEm * fontSize
      : 0;
  const arcOffset =
    profile.arcEm > 0
      ? -Math.sin(tAll * Math.PI) * profile.arcEm * fontSize
      : 0;

  let gx = glyph.x + (profile.orientation === "vertical" ? tremorOffset : 0);
  let gy =
    glyph.y +
    (profile.orientation === "horizontal" ? tremorOffset + arcOffset : 0);
  if (isSmallKana) {
    if (profile.orientation === "horizontal") {
      gx -= 0.11 * fontSize;
      gy += 0.07 * fontSize;
    } else {
      gx += 0.1 * fontSize;
      gy -= 0.1 * fontSize;
    }
  }

  const sx = glyph.emScale * (glyph.scaleX ?? 1) * scaleFactor;
  const sy = -glyph.emScale * scaleFactor * profile.scaleY;
  const transform = `translate(${fmt(gx)} ${fmt(gy)}) scale(${fmt(sx)} ${fmt(sy)})${
    glyph.rotationDeg
      ? ` rotate(${fmt(glyph.rotationDeg)} ${fmt(glyph.centerX)} ${fmt(glyph.centerY)})`
      : ""
  }`;

  let outline = "";
  if (outlineColor && outlineWidth && outlineWidth > 0) {
    const localStrokeWidth =
      (outlineWidth * fontSize) / Math.max(1e-9, glyph.emScale * scaleFactor);
    outline = `<path d="${escapeAttr(glyph.pathD)}" transform="${transform}" fill="none" stroke="${escapeAttr(outlineColor)}" stroke-width="${fmt(localStrokeWidth)}" stroke-linejoin="round" stroke-linecap="round" />`;
  }
  const fill = `<path d="${escapeAttr(glyph.pathD)}" transform="${transform}" fill="${escapeAttr(color)}" />`;
  return `${outline}${fill}`;
}

/**
 * 音響プロファイル（書体方向・シアー角・文字サイズ漸増・揺らぎ・アーク）を反映した
 * SFX グリフ SVG フラグメントを生成する。
 */
export function renderStylizedSfxSvgFragment(input: {
  provider: FontMetricsProvider;
  text: string;
  fontId: string;
  profile: ResolvedSfxAcousticProfile;
  availW: number;
  availH: number;
  maxFontSize: number;
  anchor: { x: number; y: number };
  rotationRad: number;
  color: string;
  outlineColor?: string;
  outlineWidth?: number;
}): { fragment: string; fontSize: number } {
  const fontSize = fitStylizedSfxFontSize(
    input.provider,
    input.text,
    input.fontId,
    input.profile,
    input.availW,
    input.availH,
    input.maxFontSize,
  );
  const layout = layoutText(input.provider, {
    text: input.text,
    style: {
      fontId: input.fontId,
      size: fontSize,
      direction: input.profile.orientation,
      color: input.color,
      align: "center",
      letterSpacing: input.profile.letterSpacing,
    },
  });

  const mainTotal = layout.glyphs.filter(
    (glyph) => !SFX_SMALL_KANA.has(glyph.char),
  ).length;
  let mainCursor = 0;
  const glyphsSvg = layout.glyphs
    .map((glyph, idx) => {
      const isSmall = SFX_SMALL_KANA.has(glyph.char);
      const currentMainIdx = isSmall ? Math.max(0, mainCursor - 1) : mainCursor;
      if (!isSmall) mainCursor += 1;
      return renderDynamicSfxGlyph(
        glyph,
        idx,
        layout.glyphs.length,
        currentMainIdx,
        mainTotal,
        fontSize,
        input.profile,
        input.color,
        input.outlineColor,
        input.outlineWidth,
      );
    })
    .join("");

  const rotDeg = (input.rotationRad * 180) / Math.PI;
  const shear =
    Math.abs(input.profile.shearDeg) > 0.1
      ? input.profile.orientation === "vertical"
        ? ` skewY(${fmt(input.profile.shearDeg * 0.6)})`
        : ` skewX(${fmt(input.profile.shearDeg)})`
      : "";
  const transform = `translate(${fmt(input.anchor.x)} ${fmt(input.anchor.y)})${rotDeg ? ` rotate(${fmt(rotDeg)})` : ""}${shear}`;
  return {
    fragment: `<g class="page-object-sfx-glyphs" data-sfx-style="${input.profile.style}" transform="${transform}">${glyphsSvg}</g>`,
    fontSize,
  };
}
