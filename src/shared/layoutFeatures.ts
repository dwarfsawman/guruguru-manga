/**
 * レイアウトの幾何特徴量(ネームスタジオV5 D3)。rankLayouts のランキング入力で、
 * カタログ側で事前計算できる純データ。座標系は width 相対・y∈[0, page.height]。
 */
import { orderPanelsByReadingDirection } from "./dialogueAutoLayout";
import { type PageLayout, panelBounds } from "./pageLayout";
import {
  emphasizedSlotForLayout,
  pageLayoutAreaProfile,
} from "./layoutPresets";

export type SlotAspectClass = "wide" | "tall" | "square";
export type SlotPositionBand = "top" | "middle" | "bottom";

export interface LayoutSlotFeatures {
  /** ページ内コマ総面積に対する割合(pageLayoutAreaProfile と同単位。合計1)。 */
  areaFraction: number;
  /** 外接矩形の幅(page-width 相対)。縦書き吹き出しの列数見積もりに使う。 */
  width: number;
  /** 外接矩形の高さ(page-width 相対。y は [0, page.height] と同単位)。 */
  height: number;
  /** 外接矩形の縦横比 `width / height`（小数3桁丸め）。 */
  aspectRatio: number;
  /** 外接矩形 [x1, y1, x2, y2]（page-width 相対）。 */
  bounds: [number, number, number, number];
  /** 各辺からページ外縁までの余白（ぶち抜き protrusion 適性判定用）。 */
  edgeClearances: {
    top: number;
    right: number;
    bottom: number;
    left: number;
  };
  aspectClass: SlotAspectClass;
  positionBand: SlotPositionBand;
  /** ページ矩形([0,1]×[0,page.height])からはみ出す = 裁ち切りスロット。 */
  bleed: boolean;
  role: "normal" | "figure";
}

export interface LayoutFeatures {
  layoutId: string;
  panelCount: number;
  /** reading-order 順(plan panels と同順)。 */
  slots: LayoutSlotFeatures[];
  /** 強調スロットの reading-order index(面積最大が2位の1.15倍以上、または emphasisPanelIds)。 */
  emphasizedSlotIndex: number | null;
  hasBleed: boolean;
  /** 斜め辺（非軸平行ガター）を持つ多角形コマが含まれるか。 */
  hasDiagonal: boolean;
  /** コマ面積割合の分散（緩急の強さの指標）。 */
  areaVariance: number;
  figureSlotIndex: number | null;
}

const BLEED_EPSILON = 1e-6;

function aspectClassOf(width: number, height: number): SlotAspectClass {
  if (height <= 0) return "square";
  const ratio = width / height;
  if (ratio >= 1.3) return "wide";
  if (ratio <= 0.75) return "tall";
  return "square";
}

function positionBandOf(centerY: number, pageHeight: number): SlotPositionBand {
  const relative = pageHeight > 0 ? centerY / pageHeight : 0.5;
  if (relative < 1 / 3) return "top";
  if (relative > 2 / 3) return "bottom";
  return "middle";
}

function hasNonAxisAlignedEdge(panel: PageLayout["panels"][number]): boolean {
  if (panel.shape.type !== "polygon") return false;
  const pts = panel.shape.points;
  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    const dx = Math.abs(b[0] - a[0]);
    const dy = Math.abs(b[1] - a[1]);
    if (dx > 1e-3 && dy > 1e-3) return true;
  }
  return false;
}

/** レイアウト1件の特徴量を決定的に抽出する。 */
export function extractLayoutFeatures(
  layoutId: string,
  layout: PageLayout,
): LayoutFeatures {
  const ordered = orderPanelsByReadingDirection(
    layout.panels,
    layout.readingDirection,
  );
  const areas = pageLayoutAreaProfile(layout);
  const meanArea =
    areas.length > 0 ? areas.reduce((sum, a) => sum + a, 0) / areas.length : 0;
  const areaVariance =
    areas.length > 0
      ? areas.reduce((sum, a) => sum + (a - meanArea) ** 2, 0) / areas.length
      : 0;
  const hasDiagonal = ordered.some((panel) => hasNonAxisAlignedEdge(panel));
  const slots: LayoutSlotFeatures[] = ordered.map((panel, index) => {
    const [x1, y1, x2, y2] = panelBounds(panel.shape);
    const bleed =
      x1 < -BLEED_EPSILON ||
      y1 < -BLEED_EPSILON ||
      x2 > 1 + BLEED_EPSILON ||
      y2 > layout.page.height + BLEED_EPSILON;
    const w = Math.max(0, x2 - x1);
    const h = Math.max(0, y2 - y1);
    return {
      areaFraction: areas[index] ?? 0,
      width: w,
      height: h,
      aspectRatio: Number((w / Math.max(1e-6, h)).toFixed(3)),
      bounds: [x1, y1, x2, y2],
      edgeClearances: {
        top: Math.max(0, y1),
        right: Math.max(0, 1 - x2),
        bottom: Math.max(0, layout.page.height - y2),
        left: Math.max(0, x1),
      },
      aspectClass: aspectClassOf(w, h),
      positionBand: positionBandOf((y1 + y2) / 2, layout.page.height),
      bleed,
      role: panel.role === "figure" ? "figure" : "normal",
    };
  });
  const figureSlotIndex = slots.findIndex((slot) => slot.role === "figure");
  return {
    layoutId,
    panelCount: ordered.length,
    slots,
    emphasizedSlotIndex: emphasizedSlotForLayout(layoutId, layout),
    hasBleed: slots.some((slot) => slot.bleed),
    hasDiagonal,
    areaVariance,
    figureSlotIndex: figureSlotIndex >= 0 ? figureSlotIndex : null,
  };
}
