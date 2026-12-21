/**
 * 内蔵のコマ割りテンプレート(プリセット)。Book のページ一覧の「テンプレから追加」で選べる、
 * よく使う漫画レイアウト。DB には持たず(取り込み分だけ DB)、コード側で管理する。
 *
 * 座標系は `PageLayout` と同じ width-relative-top-left。B5 相当(aspectRatio [182,257])で、
 * 余白/コマ間(GUTTER)を取った rect コマで構成する。読み順は右→左(rtl)。
 *
 * 通常コマのほかに、次の「自由な構図」プリセットを持つ(Docs/Reference-MangaCompositions.md):
 * - 裁ち切り(bleed): 紙端に接する辺を BLEED だけページ外へはみ出させる。枠線はページ外に
 *   落ちるため描かれず、絵が紙端まで届く(断ち切りコマ)。preflight は
 *   `PANEL_BLEED_OVERSHOOT` までのはみ出しを許容する。
 * - 斜めゴマ: polygon shape によるガター傾斜。
 * - ぶち抜き立ち絵スロット: `role: "figure"` + 枠なし。自動漫画ではこのスロットの選択候補が
 *   背景除去+白フチの切り抜き(ImageObject)としてコマ枠の前面へ重ねられる。
 */
import {
  DEFAULT_PANEL_FRAME,
  panelBounds,
  type LayoutPanel,
  type PageLayout,
  type PanelShape,
} from "./pageLayout";
import { orderPanelsByReadingDirection } from "./dialogueAutoLayout";
import { splitPanelByLine } from "./panelShapeEdit";
import { polygonArea } from "./polygon";

/** 内蔵テンプレの1件。id は `builtin:<slug>` で衝突を避ける。 */
export interface BuiltinLayoutTemplate {
  id: string;
  name: string;
  layout: PageLayout;
}

/** B5 仕上がり比(商業漫画原稿もほぼ同比)。 */
const PAGE_ASPECT: [number, number] = [182, 257];
const PAGE_HEIGHT = 257 / 182; // ≈ 1.4120879
/** ページ外周の余白(page-width 単位)。 */
const MARGIN = 0.04;
/** コマ間(ガター)。 */
const GUTTER = 0.02;
/**
 * 裁ち切りコマのはみ出し量。既定枠線幅 0.006(中心線描画で半分の 0.003 が外側)より大きく取り、
 * 枠線が紙面外へ完全に落ちる=紙端に線が出ないようにする。`PANEL_BLEED_OVERSHOOT`(0.02)以内。
 */
const BLEED = 0.015;

/** ネームスタジオのコマ割り編集(nameLayoutEdit.ts)と共有する規約値。 */
export const LAYOUT_PAGE_MARGIN = MARGIN;
export const LAYOUT_PANEL_GUTTER = GUTTER;
export const LAYOUT_PANEL_BLEED = BLEED;

/** 座標を扱いやすい精度へ丸める。 */
function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function rectPanel(
  id: string,
  order: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): LayoutPanel {
  return {
    id,
    order,
    shape: {
      type: "rect",
      bounds: [round(x1), round(y1), round(x2), round(y2)],
    },
    frame: { ...DEFAULT_PANEL_FRAME },
  };
}

/**
 * rows×cols の均等グリッドを rect コマで作る。読み順は各段で右→左、段は上→下(rtl の漫画)。
 */
function gridPanels(rows: number, cols: number): LayoutPanel[] {
  const contentW = 1 - MARGIN * 2;
  const contentH = PAGE_HEIGHT - MARGIN * 2;
  const cellW = (contentW - GUTTER * (cols - 1)) / cols;
  const cellH = (contentH - GUTTER * (rows - 1)) / rows;

  const panels: LayoutPanel[] = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const x1 = MARGIN + c * (cellW + GUTTER);
      const y1 = MARGIN + r * (cellH + GUTTER);
      // rtl: 右端(c = cols-1)を段内の先頭にする。
      const order = r * cols + (cols - 1 - c) + 1;
      panels.push(
        rectPanel(`r${r + 1}c${c + 1}`, order, x1, y1, x1 + cellW, y1 + cellH),
      );
    }
  }
  panels.sort((a, b) => a.order - b.order);
  return panels;
}

function preset(
  id: string,
  name: string,
  panels: LayoutPanel[],
): BuiltinLayoutTemplate {
  return {
    id: `builtin:${id}`,
    name,
    layout: {
      version: 1,
      page: { aspectRatio: PAGE_ASPECT, height: PAGE_HEIGHT },
      readingDirection: "rtl",
      panels,
    },
  };
}

/** 表紙: 上に細いタイトル帯 + 下に大きな絵のコマ。 */
function coverPanels(): LayoutPanel[] {
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  const titleBottom = MARGIN + 0.24;
  return [
    rectPanel("title", 1, MARGIN, MARGIN, right, titleBottom),
    rectPanel("art", 2, MARGIN, titleBottom + GUTTER, right, bottom),
  ];
}

/** 会話の導入→反応→決めを作る、上段大ゴマ+下段2コマ。 */
function threeHeroTopPanels(): LayoutPanel[] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  const heroBottom = MARGIN + 0.72;
  const half = (right - left - GUTTER) / 2;
  return [
    rectPanel("hero", 1, left, MARGIN, right, heroBottom),
    rectPanel(
      "reaction-right",
      2,
      left + half + GUTTER,
      heroBottom + GUTTER,
      right,
      bottom,
    ),
    rectPanel(
      "reaction-left",
      3,
      left,
      heroBottom + GUTTER,
      left + half,
      bottom,
    ),
  ];
}

/** 右の縦大ゴマを先に読み、左上→左下へ落とす。人物対決や移動の方向感に向く。 */
function threeSideHeroPanels(): LayoutPanel[] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  const heroLeft = 0.49;
  const splitY = MARGIN + (bottom - MARGIN - GUTTER) * 0.47;
  return [
    rectPanel("hero-right", 1, heroLeft, MARGIN, right, bottom),
    rectPanel("left-top", 2, left, MARGIN, heroLeft - GUTTER, splitY),
    rectPanel(
      "left-bottom",
      3,
      left,
      splitY + GUTTER,
      heroLeft - GUTTER,
      bottom,
    ),
  ];
}

/** 上段の短い2コマで溜め、下段の横長大ゴマで決める。 */
function threeHeroBottomPanels(): LayoutPanel[] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  const topBottom = MARGIN + 0.43;
  const half = (right - left - GUTTER) / 2;
  return [
    rectPanel("setup-right", 1, left + half + GUTTER, MARGIN, right, topBottom),
    rectPanel("setup-left", 2, left, MARGIN, left + half, topBottom),
    rectPanel("payoff", 3, left, topBottom + GUTTER, right, bottom),
  ];
}

/** 小さな導入3コマから下段の大ゴマへ落とす、アクション/発見向け。 */
function fourHeroBottomPanels(): LayoutPanel[] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  const topBottom = MARGIN + 0.3;
  const middleBottom = topBottom + GUTTER + 0.22;
  const half = (right - left - GUTTER) / 2;
  return [
    rectPanel("setup-right", 1, left + half + GUTTER, MARGIN, right, topBottom),
    rectPanel("setup-left", 2, left, MARGIN, left + half, topBottom),
    rectPanel("bridge", 3, left, topBottom + GUTTER, right, middleBottom),
    rectPanel("payoff", 4, left, middleBottom + GUTTER, right, bottom),
  ];
}

/** 右の縦長主役コマから左の3段へ流す、追跡/対決向け。 */
function fourVerticalHeroPanels(): LayoutPanel[] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  const heroLeft = 0.55;
  const smallHeight = (bottom - MARGIN - GUTTER * 2) / 3;
  return [
    rectPanel("hero-right", 1, heroLeft, MARGIN, right, bottom),
    rectPanel(
      "left-top",
      2,
      left,
      MARGIN,
      heroLeft - GUTTER,
      MARGIN + smallHeight,
    ),
    rectPanel(
      "left-middle",
      3,
      left,
      MARGIN + smallHeight + GUTTER,
      heroLeft - GUTTER,
      MARGIN + smallHeight * 2 + GUTTER,
    ),
    rectPanel(
      "left-bottom",
      4,
      left,
      MARGIN + (smallHeight + GUTTER) * 2,
      heroLeft - GUTTER,
      bottom,
    ),
  ];
}

/** 上段・中段を2コマずつ進め、下段の横長コマで締める5コマ構成。 */
function fivePanelPanels(): LayoutPanel[] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  const half = (right - left - GUTTER) / 2;
  const rowHeight = (bottom - MARGIN - GUTTER * 2) / 3;
  const middleTop = MARGIN + rowHeight + GUTTER;
  const bottomTop = middleTop + rowHeight + GUTTER;
  return [
    rectPanel(
      "top-right",
      1,
      left + half + GUTTER,
      MARGIN,
      right,
      MARGIN + rowHeight,
    ),
    rectPanel("top-left", 2, left, MARGIN, left + half, MARGIN + rowHeight),
    rectPanel(
      "middle-right",
      3,
      left + half + GUTTER,
      middleTop,
      right,
      middleTop + rowHeight,
    ),
    rectPanel(
      "middle-left",
      4,
      left,
      middleTop,
      left + half,
      middleTop + rowHeight,
    ),
    rectPanel("payoff", 5, left, bottomTop, right, bottom),
  ];
}

/** ぶち抜き立ち絵スロット(枠なし+role:"figure")。 */
function figurePanel(
  id: string,
  order: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): LayoutPanel {
  return {
    id,
    order,
    shape: {
      type: "rect",
      bounds: [round(x1), round(y1), round(x2), round(y2)],
    },
    frame: { ...DEFAULT_PANEL_FRAME, visible: false },
    role: "figure",
  };
}

/** 全面裁ち切りの1コマ(扉絵・クライマックスの見開き級の見せ場)。 */
function splashBleedPanels(): LayoutPanel[] {
  return [
    rectPanel("bleed", 1, -BLEED, -BLEED, 1 + BLEED, PAGE_HEIGHT + BLEED),
  ];
}

/** 天と左右へ裁ち切る上段大ゴマ+通常余白の締めコマ。 */
function twoBleedHeroTopPanels(): LayoutPanel[] {
  const heroBottom = 0.92;
  return [
    rectPanel("hero-bleed", 1, -BLEED, -BLEED, 1 + BLEED, heroBottom),
    rectPanel(
      "closer",
      2,
      MARGIN,
      heroBottom + GUTTER,
      1 - MARGIN,
      PAGE_HEIGHT - MARGIN,
    ),
  ];
}

/** 天と左右へ裁ち切る上段大ゴマ+下段2コマ。 */
function threeBleedHeroTopPanels(): LayoutPanel[] {
  const heroBottom = 0.86;
  const half = (1 - MARGIN * 2 - GUTTER) / 2;
  return [
    rectPanel("hero-bleed", 1, -BLEED, -BLEED, 1 + BLEED, heroBottom),
    rectPanel(
      "reaction-right",
      2,
      MARGIN + half + GUTTER,
      heroBottom + GUTTER,
      1 - MARGIN,
      PAGE_HEIGHT - MARGIN,
    ),
    rectPanel(
      "reaction-left",
      3,
      MARGIN,
      heroBottom + GUTTER,
      MARGIN + half,
      PAGE_HEIGHT - MARGIN,
    ),
  ];
}

/** 縦3列すべて天地へ裁ち切るスラット構成(モンタージュ・時間経過・列挙)。 */
function threeBleedVerticalPanels(): LayoutPanel[] {
  const width = (1 - GUTTER * 2) / 3;
  const x1 = width;
  const x2 = width * 2 + GUTTER;
  return [
    rectPanel(
      "slat-right",
      1,
      x2 + GUTTER,
      -BLEED,
      1 + BLEED,
      PAGE_HEIGHT + BLEED,
    ),
    rectPanel("slat-center", 2, x1 + GUTTER, -BLEED, x2, PAGE_HEIGHT + BLEED),
    rectPanel("slat-left", 3, -BLEED, -BLEED, x1, PAGE_HEIGHT + BLEED),
  ];
}

/** ガターを斜めに切った3段(緊張・スピード・感情の乱れ)。 */
function threeDiagonalPanels(): LayoutPanel[] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const slant = 0.05;
  const bottom = PAGE_HEIGHT - MARGIN;
  const polygon = (
    id: string,
    order: number,
    points: [number, number][],
  ): LayoutPanel => ({
    id,
    order,
    shape: {
      type: "polygon",
      points: points.map(([x, y]) => [round(x), round(y)]),
    },
    frame: { ...DEFAULT_PANEL_FRAME },
  });
  return [
    polygon("d1", 1, [
      [left, MARGIN],
      [right, MARGIN],
      [right, 0.42 - slant],
      [left, 0.42 + slant],
    ]),
    polygon("d2", 2, [
      [left, 0.42 + slant + GUTTER],
      [right, 0.42 - slant + GUTTER],
      [right, 0.9 + slant],
      [left, 0.9 - slant],
    ]),
    polygon("d3", 3, [
      [left, 0.9 - slant + GUTTER],
      [right, 0.9 + slant + GUTTER],
      [right, bottom],
      [left, bottom],
    ]),
  ];
}

/** 右2段+左ぶち抜き立ち絵スロット(読み順: 右上→右下→立ち絵)。 */
function threeFigureLeftPanels(): LayoutPanel[] {
  const figureRight = 0.4;
  return [
    rectPanel(
      "story-1",
      1,
      figureRight + GUTTER,
      MARGIN,
      1 - MARGIN,
      MARGIN + 0.62,
    ),
    rectPanel(
      "story-2",
      2,
      figureRight + GUTTER,
      MARGIN + 0.62 + GUTTER,
      1 - MARGIN,
      PAGE_HEIGHT - MARGIN,
    ),
    figurePanel("figure", 3, MARGIN, MARGIN, figureRight, PAGE_HEIGHT - MARGIN),
  ];
}

/** 上段全幅の大ゴマ+2×2の5コマ構成(hero×最大スロット整合用、ネームv4 D1)。 */
function fiveHeroTopPanels(): LayoutPanel[] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  const heroBottom = MARGIN + 0.56;
  const half = (right - left - GUTTER) / 2;
  const rowHeight = (bottom - heroBottom - GUTTER * 2) / 2;
  const middleTop = heroBottom + GUTTER;
  const bottomTop = middleTop + rowHeight + GUTTER;
  return [
    rectPanel("hero", 1, left, MARGIN, right, heroBottom),
    rectPanel(
      "middle-right",
      2,
      left + half + GUTTER,
      middleTop,
      right,
      middleTop + rowHeight,
    ),
    rectPanel(
      "middle-left",
      3,
      left,
      middleTop,
      left + half,
      middleTop + rowHeight,
    ),
    rectPanel(
      "bottom-right",
      4,
      left + half + GUTTER,
      bottomTop,
      right,
      bottom,
    ),
    rectPanel("bottom-left", 5, left, bottomTop, left + half, bottom),
  ];
}

/** 上段2コマ→中段右の大ゴマ→下段2コマの6コマ構成(会話の溜め→見せ場→残響、ネームv4 D1)。 */
function sixHeroRightPanels(): LayoutPanel[] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  const half = (right - left - GUTTER) / 2;
  const topBottom = MARGIN + 0.34;
  const middleTop = topBottom + GUTTER;
  const middleBottom = middleTop + 0.6;
  const bottomTop = middleBottom + GUTTER;
  const heroLeft = 0.34;
  return [
    rectPanel("top-right", 1, left + half + GUTTER, MARGIN, right, topBottom),
    rectPanel("top-left", 2, left, MARGIN, left + half, topBottom),
    rectPanel("hero", 3, heroLeft, middleTop, right, middleBottom),
    rectPanel(
      "middle-left",
      4,
      left,
      middleTop,
      heroLeft - GUTTER,
      middleBottom,
    ),
    rectPanel(
      "bottom-right",
      5,
      left + half + GUTTER,
      bottomTop,
      right,
      bottom,
    ),
    rectPanel("bottom-left", 6, left, bottomTop, left + half, bottom),
  ];
}

/** 右3段+左ぶち抜き立ち絵スロット。 */
function fourFigureLeftPanels(): LayoutPanel[] {
  const figureRight = 0.38;
  const columnLeft = figureRight + GUTTER;
  const rowHeight = (PAGE_HEIGHT - MARGIN * 2 - GUTTER * 2) / 3;
  return [
    rectPanel("story-1", 1, columnLeft, MARGIN, 1 - MARGIN, MARGIN + rowHeight),
    rectPanel(
      "story-2",
      2,
      columnLeft,
      MARGIN + rowHeight + GUTTER,
      1 - MARGIN,
      MARGIN + rowHeight * 2 + GUTTER,
    ),
    rectPanel(
      "story-3",
      3,
      columnLeft,
      MARGIN + (rowHeight + GUTTER) * 2,
      1 - MARGIN,
      PAGE_HEIGHT - MARGIN,
    ),
    figurePanel("figure", 4, MARGIN, MARGIN, figureRight, PAGE_HEIGHT - MARGIN),
  ];
}

// --- V5 P3a: 4〜6コマの薄い行を埋める手書きプリセット(決定ゲートの第一手) ---

/** 上段全幅の大ゴマ→中段2コマ→下段全幅の締め(開幕の見せ場から会話へ落とす)。 */
function fourHeroTopPanels(): LayoutPanel[] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  const heroBottom = MARGIN + 0.52;
  const half = (right - left - GUTTER) / 2;
  const midBottom = heroBottom + GUTTER + 0.36;
  return [
    rectPanel("hero", 1, left, MARGIN, right, heroBottom),
    rectPanel(
      "mid-right",
      2,
      left + half + GUTTER,
      heroBottom + GUTTER,
      right,
      midBottom,
    ),
    rectPanel("mid-left", 3, left, heroBottom + GUTTER, left + half, midBottom),
    rectPanel("closer", 4, left, midBottom + GUTTER, right, bottom),
  ];
}

/** 右3段で進めて左の縦大ゴマで締める(読み順の最後が見せ場)。 */
function fourVerticalHeroLeftPanels(): LayoutPanel[] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  const heroRight = 0.45;
  const columnLeft = heroRight + GUTTER;
  const rowHeight = (bottom - MARGIN - GUTTER * 2) / 3;
  return [
    rectPanel("right-top", 1, columnLeft, MARGIN, right, MARGIN + rowHeight),
    rectPanel(
      "right-middle",
      2,
      columnLeft,
      MARGIN + rowHeight + GUTTER,
      right,
      MARGIN + rowHeight * 2 + GUTTER,
    ),
    rectPanel(
      "right-bottom",
      3,
      columnLeft,
      MARGIN + (rowHeight + GUTTER) * 2,
      right,
      bottom,
    ),
    rectPanel("hero-left", 4, left, MARGIN, heroRight, bottom),
  ];
}

/** 天と左右へ裁ち切る大ゴマ+下段3コマ(クライマックス→残響の列挙)。 */
function fourBleedHeroTopPanels(): LayoutPanel[] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  const heroBottom = 0.78;
  const columnWidth = (right - left - GUTTER * 2) / 3;
  const rowTop = heroBottom + GUTTER;
  return [
    rectPanel("hero-bleed", 1, -BLEED, -BLEED, 1 + BLEED, heroBottom),
    rectPanel("after-right", 2, right - columnWidth, rowTop, right, bottom),
    rectPanel(
      "after-center",
      3,
      left + columnWidth + GUTTER,
      rowTop,
      right - columnWidth - GUTTER,
      bottom,
    ),
    rectPanel("after-left", 4, left, rowTop, left + columnWidth, bottom),
  ];
}

/** 上段2コマ→中段全幅の大ゴマ→下段2コマ(ページ中腹の見せ場)。 */
function fiveHeroMiddlePanels(): LayoutPanel[] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  const half = (right - left - GUTTER) / 2;
  const topBottom = MARGIN + 0.32;
  const heroTop = topBottom + GUTTER;
  const heroBottom = heroTop + 0.56;
  const tailTop = heroBottom + GUTTER;
  return [
    rectPanel("top-right", 1, left + half + GUTTER, MARGIN, right, topBottom),
    rectPanel("top-left", 2, left, MARGIN, left + half, topBottom),
    rectPanel("hero", 3, left, heroTop, right, heroBottom),
    rectPanel("bottom-right", 4, left + half + GUTTER, tailTop, right, bottom),
    rectPanel("bottom-left", 5, left, tailTop, left + half, bottom),
  ];
}

/** 右の縦大ゴマ(全高)を先に読み、左4段へ流す(対決・移動の方向感を強く出す5コマ)。 */
function fiveSideHeroRightPanels(): LayoutPanel[] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  const heroLeft = 0.5;
  const columnRight = heroLeft - GUTTER;
  const rowHeight = (bottom - MARGIN - GUTTER * 3) / 4;
  return [
    rectPanel("hero-right", 1, heroLeft, MARGIN, right, bottom),
    rectPanel("left-1", 2, left, MARGIN, columnRight, MARGIN + rowHeight),
    rectPanel(
      "left-2",
      3,
      left,
      MARGIN + (rowHeight + GUTTER),
      columnRight,
      MARGIN + rowHeight * 2 + GUTTER,
    ),
    rectPanel(
      "left-3",
      4,
      left,
      MARGIN + (rowHeight + GUTTER) * 2,
      columnRight,
      MARGIN + rowHeight * 3 + GUTTER * 2,
    ),
    rectPanel(
      "left-4",
      5,
      left,
      MARGIN + (rowHeight + GUTTER) * 3,
      columnRight,
      bottom,
    ),
  ];
}

/** 上段3列+下段2コマ(会話の刻みから受けの2コマへ。強調なしのバランス型)。 */
function fiveDenseTopPanels(): LayoutPanel[] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  const columnWidth = (right - left - GUTTER * 2) / 3;
  const topBottom = MARGIN + 0.6;
  const bottomTop = topBottom + GUTTER;
  const half = (right - left - GUTTER) / 2;
  return [
    rectPanel("top-right", 1, right - columnWidth, MARGIN, right, topBottom),
    rectPanel(
      "top-center",
      2,
      left + columnWidth + GUTTER,
      MARGIN,
      right - columnWidth - GUTTER,
      topBottom,
    ),
    rectPanel("top-left", 3, left, MARGIN, left + columnWidth, topBottom),
    rectPanel(
      "bottom-right",
      4,
      left + half + GUTTER,
      bottomTop,
      right,
      bottom,
    ),
    rectPanel("bottom-left", 5, left, bottomTop, left + half, bottom),
  ];
}

/** 天と左右へ裁ち切る大ゴマ+2段×2コマ(見せ場から会話へ戻す5コマ)。 */
function fiveBleedHeroTopPanels(): LayoutPanel[] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  const heroBottom = 0.7;
  const half = (right - left - GUTTER) / 2;
  const row1Top = heroBottom + GUTTER;
  const rowHeight = (bottom - row1Top - GUTTER) / 2;
  const row2Top = row1Top + rowHeight + GUTTER;
  return [
    rectPanel("hero-bleed", 1, -BLEED, -BLEED, 1 + BLEED, heroBottom),
    rectPanel(
      "row1-right",
      2,
      left + half + GUTTER,
      row1Top,
      right,
      row1Top + rowHeight,
    ),
    rectPanel("row1-left", 3, left, row1Top, left + half, row1Top + rowHeight),
    rectPanel("row2-right", 4, left + half + GUTTER, row2Top, right, bottom),
    rectPanel("row2-left", 5, left, row2Top, left + half, bottom),
  ];
}

/** 上段全幅の大ゴマ→中段2コマ→下段3コマ(開幕の見せ場から密度を上げる6コマ)。 */
function sixHeroTopPanels(): LayoutPanel[] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  const heroBottom = MARGIN + 0.56;
  const half = (right - left - GUTTER) / 2;
  const midTop = heroBottom + GUTTER;
  const midBottom = midTop + 0.36;
  const lastTop = midBottom + GUTTER;
  const columnWidth = (right - left - GUTTER * 2) / 3;
  return [
    rectPanel("hero", 1, left, MARGIN, right, heroBottom),
    rectPanel("mid-right", 2, left + half + GUTTER, midTop, right, midBottom),
    rectPanel("mid-left", 3, left, midTop, left + half, midBottom),
    rectPanel("last-right", 4, right - columnWidth, lastTop, right, bottom),
    rectPanel(
      "last-center",
      5,
      left + columnWidth + GUTTER,
      lastTop,
      right - columnWidth - GUTTER,
      bottom,
    ),
    rectPanel("last-left", 6, left, lastTop, left + columnWidth, bottom),
  ];
}

/** 上段2コマ→中段3コマ→下段全幅の大ゴマ(溜めてから決める6コマ)。 */
function sixHeroBottomPanels(): LayoutPanel[] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  const half = (right - left - GUTTER) / 2;
  const topBottom = MARGIN + 0.36;
  const midTop = topBottom + GUTTER;
  const midBottom = midTop + 0.38;
  const heroTop = midBottom + GUTTER;
  const columnWidth = (right - left - GUTTER * 2) / 3;
  return [
    rectPanel("top-right", 1, left + half + GUTTER, MARGIN, right, topBottom),
    rectPanel("top-left", 2, left, MARGIN, left + half, topBottom),
    rectPanel("mid-right", 3, right - columnWidth, midTop, right, midBottom),
    rectPanel(
      "mid-center",
      4,
      left + columnWidth + GUTTER,
      midTop,
      right - columnWidth - GUTTER,
      midBottom,
    ),
    rectPanel("mid-left", 5, left, midTop, left + columnWidth, midBottom),
    rectPanel("hero", 6, left, heroTop, right, bottom),
  ];
}

/** 右の縦大ゴマ(全高)+左5段(圧の強い相手と刻む反応の6コマ)。 */
function sixVerticalHeroRightPanels(): LayoutPanel[] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  const heroLeft = 0.52;
  const columnRight = heroLeft - GUTTER;
  const rowHeight = (bottom - MARGIN - GUTTER * 4) / 5;
  return [
    rectPanel("hero-right", 1, heroLeft, MARGIN, right, bottom),
    ...Array.from({ length: 5 }, (_, index) =>
      rectPanel(
        `left-${index + 1}`,
        index + 2,
        left,
        MARGIN + (rowHeight + GUTTER) * index,
        columnRight,
        index === 4
          ? bottom
          : MARGIN + (rowHeight + GUTTER) * index + rowHeight,
      ),
    ),
  ];
}

// --- 斜め・非対称・インサート自由コマ割りプリセット群（2〜6コマ） ---

function polyPanel(
  id: string,
  order: number,
  points: readonly [number, number][],
): LayoutPanel {
  return {
    id,
    order,
    shape: {
      type: "polygon",
      points: points.map(([x, y]) => [round(x), round(y)]),
    },
    frame: { ...DEFAULT_PANEL_FRAME },
  };
}

function mustSplitPoly(
  points: readonly [number, number][],
  p1: readonly [number, number],
  p2: readonly [number, number],
  gutter = GUTTER,
): { a: [number, number][]; b: [number, number][] } {
  const res = splitPanelByLine(points, p1, p2, gutter);
  if (!res) {
    throw new Error("Builtin diagonal preset split failed");
  }
  return res;
}

function framedCanvasPoly(): [number, number][] {
  const left = MARGIN;
  const right = 1 - MARGIN;
  const bottom = PAGE_HEIGHT - MARGIN;
  return [
    [left, MARGIN],
    [right, MARGIN],
    [right, bottom],
    [left, bottom],
  ];
}

function topBleedCanvasPoly(): [number, number][] {
  return [
    [-BLEED, -BLEED],
    [1 + BLEED, -BLEED],
    [1 + BLEED, PAGE_HEIGHT - MARGIN],
    [-BLEED, PAGE_HEIGHT - MARGIN],
  ];
}

/** 2コマ(斜め激突分割): 対立・急展開用のダイナミックな斜め2分割。 */
function twoDiagonalClashPanels(): LayoutPanel[] {
  const { a: upper, b: lower } = mustSplitPoly(
    framedCanvasPoly(),
    [0, 0.76],
    [1, 0.62],
  );
  // splitPanelByLine の法線向きに依存せず、重心 y が小さい方を上段(#1)とする
  const avgY = (pts: [number, number][]) =>
    pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const [topPts, botPts] =
    avgY(upper) <= avgY(lower) ? [upper, lower] : [lower, upper];
  return [
    polyPanel("clash-top", 1, topPts),
    polyPanel("clash-bottom", 2, botPts),
  ];
}

/** 3コマ(上段裁ち切り斜め大ゴマ+下段斜め2コマ): クライマックス＋切り返し反応。 */
function threeBleedDiagonalHeroPanels(): LayoutPanel[] {
  const avgY = (pts: [number, number][]) =>
    pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const avgX = (pts: [number, number][]) =>
    pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const splitHero = mustSplitPoly(topBleedCanvasPoly(), [0, 0.88], [1, 0.77]);
  const heroPts =
    avgY(splitHero.a) <= avgY(splitHero.b) ? splitHero.a : splitHero.b;

  // 下段は通常外周マージン内に収めて斜め2分割
  const framedLowerSplit = mustSplitPoly(
    framedCanvasPoly(),
    [0, 0.88],
    [1, 0.77],
  );
  const lowerStrip =
    avgY(framedLowerSplit.a) > avgY(framedLowerSplit.b)
      ? framedLowerSplit.a
      : framedLowerSplit.b;
  const lowerSplit = mustSplitPoly(
    lowerStrip,
    [0.54, 0.74],
    [0.44, PAGE_HEIGHT],
  );
  const [rightPts, leftPts] =
    avgX(lowerSplit.a) >= avgX(lowerSplit.b)
      ? [lowerSplit.a, lowerSplit.b]
      : [lowerSplit.b, lowerSplit.a];

  return [
    polyPanel("hero-bleed-diag", 1, heroPts),
    polyPanel("react-right", 2, rightPts),
    polyPanel("react-left", 3, leftPts),
  ];
}

/** 3コマ(斜めスリット・インサート挟み): 上段導入＋目元/手元アップ用の鋭角細帯＋下段大ゴマ。 */
function threeSlitInsertPanels(): LayoutPanel[] {
  const avgY = (pts: [number, number][]) =>
    pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const s1 = mustSplitPoly(framedCanvasPoly(), [0, 0.43], [1, 0.37]);
  const [topPts, rest1] =
    avgY(s1.a) <= avgY(s1.b) ? [s1.a, s1.b] : [s1.b, s1.a];
  const s2 = mustSplitPoly(rest1, [0, 0.67], [1, 0.75]);
  const [slitPts, payoffPts] =
    avgY(s2.a) <= avgY(s2.b) ? [s2.a, s2.b] : [s2.b, s2.a];
  return [
    polyPanel("setup", 1, topPts),
    polyPanel("slit-insert", 2, slitPts),
    polyPanel("payoff", 3, payoffPts),
  ];
}

/** 4コマ(斜めガター連続アクション): 上段斜め2分割＋中段鋭角カット＋下段ワイド決めゴマ。 */
function fourDiagonalActionPanels(): LayoutPanel[] {
  const avgY = (pts: [number, number][]) =>
    pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const avgX = (pts: [number, number][]) =>
    pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const s1 = mustSplitPoly(framedCanvasPoly(), [0, 0.44], [1, 0.38]);
  const [topBand, rest1] =
    avgY(s1.a) <= avgY(s1.b) ? [s1.a, s1.b] : [s1.b, s1.a];
  const topCol = mustSplitPoly(topBand, [0.56, 0], [0.46, 0.5]);
  const [topRight, topLeft] =
    avgX(topCol.a) >= avgX(topCol.b)
      ? [topCol.a, topCol.b]
      : [topCol.b, topCol.a];
  const s2 = mustSplitPoly(rest1, [0, 0.78], [1, 0.85]);
  const [midPts, botPts] =
    avgY(s2.a) <= avgY(s2.b) ? [s2.a, s2.b] : [s2.b, s2.a];
  return [
    polyPanel("clash-right", 1, topRight),
    polyPanel("clash-left", 2, topLeft),
    polyPanel("slash-mid", 3, midPts),
    polyPanel("payoff", 4, botPts),
  ];
}

/** 4コマ(上段裁ち切り斜め大ゴマ+下段非対称3コマ): 戦闘ピークからの連続反応。 */
function fourBleedDiagonalClimaxPanels(): LayoutPanel[] {
  const avgY = (pts: [number, number][]) =>
    pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const avgX = (pts: [number, number][]) =>
    pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const sHero = mustSplitPoly(topBleedCanvasPoly(), [0, 0.72], [1, 0.64]);
  const heroPts = avgY(sHero.a) <= avgY(sHero.b) ? sHero.a : sHero.b;

  const sLower = mustSplitPoly(framedCanvasPoly(), [0, 0.72], [1, 0.64]);
  const lowerArea = avgY(sLower.a) > avgY(sLower.b) ? sLower.a : sLower.b;
  const sMidBot = mustSplitPoly(lowerArea, [0, 1.04], [1, 1.09]);
  const [midBand, botPts] =
    avgY(sMidBot.a) <= avgY(sMidBot.b)
      ? [sMidBot.a, sMidBot.b]
      : [sMidBot.b, sMidBot.a];
  const midCols = mustSplitPoly(midBand, [0.48, 0.6], [0.56, 1.15]);
  const [midRight, midLeft] =
    avgX(midCols.a) >= avgX(midCols.b)
      ? [midCols.a, midCols.b]
      : [midCols.b, midCols.a];
  return [
    polyPanel("hero-bleed-diag", 1, heroPts),
    polyPanel("mid-right", 2, midRight),
    polyPanel("mid-left", 3, midLeft),
    polyPanel("closer", 4, botPts),
  ];
}

/** 4コマ(目元・手元インサート小ゴマ+下段大ゴマ): 引き・パーツアップ・間・決めの緩急4コマ。 */
function fourInsertFocusPanels(): LayoutPanel[] {
  const avgY = (pts: [number, number][]) =>
    pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const avgX = (pts: [number, number][]) =>
    pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const s1 = mustSplitPoly(framedCanvasPoly(), [0, 0.45], [1, 0.42]);
  const [topBand, rest1] =
    avgY(s1.a) <= avgY(s1.b) ? [s1.a, s1.b] : [s1.b, s1.a];
  // 上段を右広め・左スリム(目元/手元インサート)に斜め分割
  const topCols = mustSplitPoly(topBand, [0.39, 0], [0.34, 0.5]);
  const [topRight, topInsert] =
    avgX(topCols.a) >= avgX(topCols.b)
      ? [topCols.a, topCols.b]
      : [topCols.b, topCols.a];
  const s2 = mustSplitPoly(rest1, [0, 0.72], [1, 0.78]);
  const [bridgePts, payoffPts] =
    avgY(s2.a) <= avgY(s2.b) ? [s2.a, s2.b] : [s2.b, s2.a];
  return [
    polyPanel("setup-right", 1, topRight),
    polyPanel("focus-insert", 2, topInsert),
    polyPanel("bridge", 3, bridgePts),
    polyPanel("payoff", 4, payoffPts),
  ];
}

/** 5コマ(斜めスピード連撃+下段決め): 4連の斜め応酬から下段ワイド決着へ繋ぐ5コマ。 */
function fiveDiagonalRushPanels(): LayoutPanel[] {
  const avgY = (pts: [number, number][]) =>
    pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const avgX = (pts: [number, number][]) =>
    pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const s1 = mustSplitPoly(framedCanvasPoly(), [0, 0.43], [1, 0.37]);
  const [row1, rest1] = avgY(s1.a) <= avgY(s1.b) ? [s1.a, s1.b] : [s1.b, s1.a];
  const r1Cols = mustSplitPoly(row1, [0.54, 0], [0.46, 0.5]);
  const [r1Right, r1Left] =
    avgX(r1Cols.a) >= avgX(r1Cols.b)
      ? [r1Cols.a, r1Cols.b]
      : [r1Cols.b, r1Cols.a];

  const s2 = mustSplitPoly(rest1, [0, 0.81], [1, 0.87]);
  const [row2, payoffPts] =
    avgY(s2.a) <= avgY(s2.b) ? [s2.a, s2.b] : [s2.b, s2.a];
  const r2Cols = mustSplitPoly(row2, [0.44, 0.35], [0.54, 0.9]);
  const [r2Right, r2Left] =
    avgX(r2Cols.a) >= avgX(r2Cols.b)
      ? [r2Cols.a, r2Cols.b]
      : [r2Cols.b, r2Cols.a];

  return [
    polyPanel("rush-1", 1, r1Right),
    polyPanel("rush-2", 2, r1Left),
    polyPanel("rush-3", 3, r2Right),
    polyPanel("rush-4", 4, r2Left),
    polyPanel("payoff", 5, payoffPts),
  ];
}

/** 5コマ(非対称斜め大ゴマ+インサート緩急): 上段斜め大ゴマ＋中段スリット＋下段2コマ。 */
function fiveAsymmetricInsertPanels(): LayoutPanel[] {
  const avgY = (pts: [number, number][]) =>
    pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const avgX = (pts: [number, number][]) =>
    pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const s1 = mustSplitPoly(framedCanvasPoly(), [0, 0.56], [1, 0.49]);
  const [heroPts, rest1] =
    avgY(s1.a) <= avgY(s1.b) ? [s1.a, s1.b] : [s1.b, s1.a];
  const s2 = mustSplitPoly(rest1, [0, 0.88], [1, 0.94]);
  const [midBand, botBand] =
    avgY(s2.a) <= avgY(s2.b) ? [s2.a, s2.b] : [s2.b, s2.a];
  const midCols = mustSplitPoly(midBand, [0.38, 0.48], [0.33, 0.96]);
  const [midRight, midInsert] =
    avgX(midCols.a) >= avgX(midCols.b)
      ? [midCols.a, midCols.b]
      : [midCols.b, midCols.a];
  const botCols = mustSplitPoly(botBand, [0.58, 0.85], [0.5, PAGE_HEIGHT]);
  const [botRight, botLeft] =
    avgX(botCols.a) >= avgX(botCols.b)
      ? [botCols.a, botCols.b]
      : [botCols.b, botCols.a];

  return [
    polyPanel("hero-top-diag", 1, heroPts),
    polyPanel("mid-right", 2, midRight),
    polyPanel("mid-insert", 3, midInsert),
    polyPanel("bot-right", 4, botRight),
    polyPanel("bot-left", 5, botLeft),
  ];
}

/** 6コマ(斜め交差連撃): 緩急ある斜め3段×非対称2列のアクション6コマ。 */
function sixDiagonalBarragePanels(): LayoutPanel[] {
  const avgY = (pts: [number, number][]) =>
    pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const avgX = (pts: [number, number][]) =>
    pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const s1 = mustSplitPoly(framedCanvasPoly(), [0, 0.44], [1, 0.38]);
  const [row1, rest1] = avgY(s1.a) <= avgY(s1.b) ? [s1.a, s1.b] : [s1.b, s1.a];
  const s2 = mustSplitPoly(rest1, [0, 0.84], [1, 0.9]);
  const [row2, row3] = avgY(s2.a) <= avgY(s2.b) ? [s2.a, s2.b] : [s2.b, s2.a];

  const splitRow = (
    row: [number, number][],
    topX: number,
    botX: number,
  ): [[number, number][], [number, number][]] => {
    const res = mustSplitPoly(row, [topX, 0], [botX, PAGE_HEIGHT]);
    return avgX(res.a) >= avgX(res.b) ? [res.a, res.b] : [res.b, res.a];
  };

  const [r1R, r1L] = splitRow(row1, 0.56, 0.5);
  const [r2R, r2L] = splitRow(row2, 0.42, 0.48);
  const [r3R, r3L] = splitRow(row3, 0.6, 0.54);

  return [
    polyPanel("barrage-1", 1, r1R),
    polyPanel("barrage-2", 2, r1L),
    polyPanel("barrage-3", 3, r2R),
    polyPanel("barrage-4", 4, r2L),
    polyPanel("barrage-5", 5, r3R),
    polyPanel("barrage-6", 6, r3L),
  ];
}

/** 内蔵テンプレ一覧(表示順)。 */
export const LAYOUT_PRESETS: BuiltinLayoutTemplate[] = [
  preset("cover", "表紙(タイトル+大ゴマ)", coverPanels()),
  preset("splash", "1コマ(大ゴマ)", gridPanels(1, 1)),
  preset("splash-bleed", "1コマ(全面裁ち切り)", splashBleedPanels()),
  preset("two-horizontal", "2コマ(上下)", gridPanels(2, 1)),
  preset("two-vertical", "2コマ(左右)", gridPanels(1, 2)),
  preset(
    "two-bleed-hero-top",
    "2コマ(上段裁ち切り大ゴマ)",
    twoBleedHeroTopPanels(),
  ),
  preset("three-horizontal", "3コマ(3段)", gridPanels(3, 1)),
  preset("three-hero-top", "3コマ(上段大ゴマ)", threeHeroTopPanels()),
  preset("three-side-hero", "3コマ(右縦大ゴマ)", threeSideHeroPanels()),
  preset("three-hero-bottom", "3コマ(下段大ゴマ)", threeHeroBottomPanels()),
  preset(
    "three-bleed-hero-top",
    "3コマ(上段裁ち切り大ゴマ)",
    threeBleedHeroTopPanels(),
  ),
  preset(
    "three-bleed-vertical",
    "3コマ(縦3列裁ち切り)",
    threeBleedVerticalPanels(),
  ),
  preset("three-diagonal", "3コマ(斜めゴマ)", threeDiagonalPanels()),
  preset(
    "three-figure-left",
    "3コマ(右2段+左ぶち抜き立ち絵)",
    threeFigureLeftPanels(),
  ),
  preset("four-grid", "4コマ(2×2)", gridPanels(2, 2)),
  preset("four-hero-bottom", "4コマ(下段大ゴマ)", fourHeroBottomPanels()),
  preset("four-vertical-hero", "4コマ(右縦大ゴマ)", fourVerticalHeroPanels()),
  preset(
    "four-figure-left",
    "4コマ(右3段+左ぶち抜き立ち絵)",
    fourFigureLeftPanels(),
  ),
  preset("five-panel", "5コマ(2列+下段大ゴマ)", fivePanelPanels()),
  preset("five-hero-top", "5コマ(上段大ゴマ)", fiveHeroTopPanels()),
  preset("six-panel", "6コマ(3段×2)", gridPanels(3, 2)),
  preset("six-hero-right", "6コマ(中段右大ゴマ)", sixHeroRightPanels()),
  preset("yonkoma", "4コマ(縦4段)", gridPanels(4, 1)),
  // V5 P3a: 4〜6コマの多様性追加(決定ゲート第一手の手書きプリセット)。
  preset("four-hero-top", "4コマ(上段大ゴマ)", fourHeroTopPanels()),
  preset(
    "four-vertical-hero-left",
    "4コマ(左縦大ゴマで締め)",
    fourVerticalHeroLeftPanels(),
  ),
  preset(
    "four-bleed-hero-top",
    "4コマ(上段裁ち切り大ゴマ)",
    fourBleedHeroTopPanels(),
  ),
  preset("five-hero-middle", "5コマ(中段大ゴマ)", fiveHeroMiddlePanels()),
  preset(
    "five-side-hero-right",
    "5コマ(右縦大ゴマ)",
    fiveSideHeroRightPanels(),
  ),
  preset("five-dense-top", "5コマ(上段3列)", fiveDenseTopPanels()),
  preset(
    "five-bleed-hero-top",
    "5コマ(上段裁ち切り大ゴマ)",
    fiveBleedHeroTopPanels(),
  ),
  preset("six-hero-top", "6コマ(上段大ゴマ)", sixHeroTopPanels()),
  preset("six-hero-bottom", "6コマ(下段大ゴマ)", sixHeroBottomPanels()),
  preset(
    "six-vertical-hero-right",
    "6コマ(右縦大ゴマ)",
    sixVerticalHeroRightPanels(),
  ),
  // 斜め・非対称・インサート自由コマ割りプリセット群（2〜6コマ）
  preset("two-diagonal-clash", "2コマ(斜め激突分割)", twoDiagonalClashPanels()),
  preset(
    "three-bleed-diagonal-hero",
    "3コマ(上段裁ち切り斜め大ゴマ)",
    threeBleedDiagonalHeroPanels(),
  ),
  preset(
    "three-slit-insert",
    "3コマ(斜めスリット・インサート)",
    threeSlitInsertPanels(),
  ),
  preset(
    "four-diagonal-action",
    "4コマ(斜めガター連続アクション)",
    fourDiagonalActionPanels(),
  ),
  preset(
    "four-bleed-diagonal-climax",
    "4コマ(上段裁ち切り斜め大ゴマ+3コマ)",
    fourBleedDiagonalClimaxPanels(),
  ),
  preset(
    "four-insert-focus",
    "4コマ(インサート小ゴマ+下段大ゴマ)",
    fourInsertFocusPanels(),
  ),
  preset(
    "five-diagonal-rush",
    "5コマ(斜めスピード連撃+下段決め)",
    fiveDiagonalRushPanels(),
  ),
  preset(
    "five-asymmetric-insert",
    "5コマ(非対称斜め大ゴマ+インサート)",
    fiveAsymmetricInsertPanels(),
  ),
  preset(
    "six-diagonal-barrage",
    "6コマ(斜め交差連撃)",
    sixDiagonalBarragePanels(),
  ),
];

/**
 * 自動漫画がコマ数ごとに選べる候補。**各配列の先頭は決定的プランナー/N1 フォールバックの既定**
 * なので、新プリセットは必ず末尾へ追加する(既定を変えると全 run の既定構図が変わってしまう)。
 * bleed/figure 系は LLM 監督(または provided plan)が意図を持って選ぶ想定の候補。
 */
const SCRIPT_MANGA_LAYOUTS_BY_PANEL_COUNT: Readonly<
  Record<number, readonly string[]>
> = {
  1: ["builtin:splash", "builtin:splash-bleed"],
  2: [
    "builtin:two-horizontal",
    "builtin:two-vertical",
    "builtin:two-bleed-hero-top",
    "builtin:two-diagonal-clash",
  ],
  3: [
    "builtin:three-horizontal",
    "builtin:three-hero-top",
    "builtin:three-side-hero",
    "builtin:three-hero-bottom",
    "builtin:three-bleed-hero-top",
    "builtin:three-bleed-vertical",
    "builtin:three-diagonal",
    "builtin:three-figure-left",
    "builtin:three-bleed-diagonal-hero",
    "builtin:three-slit-insert",
  ],
  4: [
    "builtin:four-grid",
    "builtin:four-hero-bottom",
    "builtin:four-vertical-hero",
    "builtin:four-figure-left",
    "builtin:four-hero-top",
    "builtin:four-vertical-hero-left",
    "builtin:four-bleed-hero-top",
    "builtin:four-diagonal-action",
    "builtin:four-bleed-diagonal-climax",
    "builtin:four-insert-focus",
  ],
  5: [
    "builtin:five-panel",
    "builtin:five-hero-top",
    "builtin:five-hero-middle",
    "builtin:five-side-hero-right",
    "builtin:five-dense-top",
    "builtin:five-bleed-hero-top",
    "builtin:five-diagonal-rush",
    "builtin:five-asymmetric-insert",
  ],
  6: [
    "builtin:six-panel",
    "builtin:six-hero-right",
    "builtin:six-hero-top",
    "builtin:six-hero-bottom",
    "builtin:six-vertical-hero-right",
    "builtin:six-diagonal-barrage",
  ],
};

/**
 * 取り込みテンプレの候補プール参加(ネームv4 D6 / SPEC v0.3 §23.1)。`autoManga.candidate:true` の
 * 取り込みテンプレをサーバが登録し、内蔵候補の**末尾**へ加わる(既定=先頭の互換維持)。
 * 参加要件: コマ数1〜6 / 全コマ rect または polygon / bleedOvershoot 検証(取り込み時に済)。
 */
export interface ScriptMangaExternalLayout {
  id: string;
  name: string;
  layout: PageLayout;
  /** LLM向け英語説明。省略時は面積プロファイルから自動生成する。 */
  description?: string;
  /** hero スロット上書き(SPEC autoManga.emphasisPanelIds)。省略時は面積最大。 */
  emphasisPanelIds?: string[];
}

let externalScriptMangaLayouts: ScriptMangaExternalLayout[] = [];

/** 参加要件(§23.1)を満たすか。 */
export function isEligibleScriptMangaExternalLayout(
  layout: PageLayout,
): boolean {
  if (layout.panels.length < 1 || layout.panels.length > 6) return false;
  return layout.panels.every(
    (panel) => panel.shape.type === "rect" || panel.shape.type === "polygon",
  );
}

/** サーバが取り込みテンプレ一覧の更新時に呼ぶ。要件を満たさないものは黙って除外する。 */
export function setExternalScriptMangaLayouts(
  entries: readonly ScriptMangaExternalLayout[],
): void {
  externalScriptMangaLayouts = entries.filter((entry) =>
    isEligibleScriptMangaExternalLayout(entry.layout),
  );
}

export function listExternalScriptMangaLayouts(): readonly ScriptMangaExternalLayout[] {
  return externalScriptMangaLayouts;
}

function findExternalScriptMangaLayout(
  id: string,
): ScriptMangaExternalLayout | null {
  return externalScriptMangaLayouts.find((entry) => entry.id === id) ?? null;
}

/** 自動漫画で選択可能なレイアウト(内蔵+候補参加の取り込みテンプレ)を、正確なコマ数ごとに返す。 */
export function scriptMangaLayoutCandidates(panelCount: number): string[] {
  if (!Number.isInteger(panelCount) || panelCount < 1 || panelCount > 6)
    return [];
  return [
    ...(SCRIPT_MANGA_LAYOUTS_BY_PANEL_COUNT[panelCount] ?? []),
    ...externalScriptMangaLayouts
      .filter((entry) => entry.layout.panels.length === panelCount)
      .map((entry) => entry.id),
  ];
}

/** id で内蔵テンプレを引く(見つからなければ null)。 */
export function findLayoutPreset(id: string): BuiltinLayoutTemplate | null {
  return LAYOUT_PRESETS.find((template) => template.id === id) ?? null;
}

/** 内蔵テンプレートのコマ数を返す。外部テンプレート解決器の既定実装としても使える。 */
export function builtinLayoutPanelCount(id: string): number | null {
  return findLayoutPreset(id)?.layout.panels.length ?? null;
}

/** LLM 監督・provided plan 作者へ渡すレイアウト候補の説明(英語)。 */
const SCRIPT_MANGA_LAYOUT_DESCRIPTIONS: Readonly<Record<string, string>> = {
  "builtin:splash": "single framed panel with page margins",
  "builtin:splash-bleed":
    "single borderless splash; the art bleeds off every page edge (cinematic full-page beat)",
  "builtin:two-horizontal": "two stacked panels",
  "builtin:two-vertical": "two side-by-side panels",
  "builtin:two-bleed-hero-top":
    "top hero panel bleeds off the top and side page edges (borderless); framed closer panel below",
  "builtin:three-horizontal": "three stacked strips",
  "builtin:three-hero-top":
    "large hero panel on top, two reaction panels below",
  "builtin:three-side-hero":
    "tall hero panel on the right, two stacked panels on the left",
  "builtin:three-hero-bottom":
    "two setup panels on top, wide payoff panel below",
  "builtin:three-bleed-hero-top":
    "top hero panel bleeds off the page edges (borderless); two framed reaction panels below",
  "builtin:three-bleed-vertical":
    "three vertical slats bleeding off the top and bottom edges (montage, passage of time, enumeration)",
  "builtin:three-diagonal":
    "three stacked panels with slanted gutters (tension, speed, emotional turbulence)",
  "builtin:three-figure-left":
    "two story panels stacked on the right plus a punch-out figure slot on the left: that panel renders its single character as a borderless full-body cut-out standing over the page frames; give it the character-defining beat and keep its dialogue minimal",
  "builtin:four-grid": "2x2 grid",
  "builtin:four-hero-bottom":
    "two setup panels, a bridge strip, and a wide payoff panel",
  "builtin:four-vertical-hero":
    "tall hero panel on the right, three stacked panels on the left",
  "builtin:four-figure-left":
    "three story panels stacked on the right plus a punch-out figure slot on the left: that panel renders its single character as a borderless full-body cut-out standing over the page frames; give it the character-defining beat and keep its dialogue minimal",
  "builtin:five-panel": "two rows of two panels plus a wide bottom payoff",
  "builtin:five-hero-top":
    "wide hero panel on top, then a 2x2 grid of follow-up panels",
  "builtin:six-panel": "3x2 grid",
  "builtin:six-hero-right":
    "two setup panels on top, a large hero panel on the middle right with a narrow side panel, two closing panels below",
  "builtin:yonkoma": "four vertical strips (4-koma)",
  "builtin:cover": "title band plus large art panel",
  "builtin:four-hero-top":
    "wide hero panel on top, two middle panels, wide closer strip below",
  "builtin:four-vertical-hero-left":
    "three stacked panels on the right and a tall hero panel on the left",
  "builtin:four-bleed-hero-top":
    "top hero panel bleeds off the page edges (borderless); three framed aftermath panels below",
  "builtin:five-hero-middle":
    "two setup panels on top, a wide hero panel across the middle, two closing panels below",
  "builtin:five-side-hero-right":
    "full-height hero panel on the right, four stacked reaction panels on the left",
  "builtin:five-dense-top":
    "three narrow panels on top for rapid exchange, two wider panels below (balanced, no single peak)",
  "builtin:five-bleed-hero-top":
    "top hero panel bleeds off the page edges (borderless); a 2x2 grid of framed follow-ups below",
  "builtin:six-hero-top":
    "wide hero panel on top, two middle panels, three narrow closing panels below",
  "builtin:six-hero-bottom":
    "two setup panels, three quick middle panels, then a wide payoff panel across the bottom",
  "builtin:six-vertical-hero-right":
    "full-height hero panel on the right, five stacked reaction slats on the left",
  "builtin:two-diagonal-clash":
    "two dramatic panels split by a steep slanted gutter (clash, sudden turn, tension)",
  "builtin:three-bleed-diagonal-hero":
    "top borderless bleed hero sliced diagonally at the bottom, over two slanted reaction panels",
  "builtin:three-slit-insert":
    "setup panel, sharp narrow diagonal middle slit for eye/hand closeup insert, and wide payoff below",
  "builtin:four-diagonal-action":
    "two slanted upper clash panels, angled middle slash strip, and a wide dynamic payoff panel below",
  "builtin:four-bleed-diagonal-climax":
    "top borderless diagonal bleed climax over two asymmetric angled middle panels and a slanted closer",
  "builtin:four-insert-focus":
    "wide top-right setup paired with a narrow detail-insert closeup slot, angled bridge, and wide payoff",
  "builtin:five-diagonal-rush":
    "four opposing slanted high-speed exchange panels building into a wide diagonal bottom payoff",
  "builtin:five-asymmetric-insert":
    "slanted top hero panel, asymmetric middle pair with a narrow detail insert slot, and two slanted closers",
  "builtin:six-diagonal-barrage":
    "six dynamic non-orthogonal panels across three slanted action tiers with varied widths",
};

// --- 面積プロファイルとレイアウト事前選択(ネームv4 D1) ---

/**
 * shape の符号なし面積(page-width² 単位)。polygon は靴紐公式、ellipse は πab、
 * path は外接矩形による近似(内蔵/取り込み候補の参加要件は rect/polygon のみ)。
 */
export function panelShapeArea(shape: PanelShape): number {
  if (shape.type === "polygon") {
    return polygonArea(shape.points);
  }
  if (shape.type === "ellipse") {
    return Math.PI * Math.abs(shape.radius[0] * shape.radius[1]);
  }
  const [x1, y1, x2, y2] = panelBounds(shape);
  return Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
}

/**
 * レイアウトの reading-order 面積プロファイル(合計1の面積比)。並びは実行時の
 * plan panels[index] ↔ layout スロット対応と同じ `orderPanelsByReadingDirection`。
 */
export function pageLayoutAreaProfile(layout: PageLayout): number[] {
  const ordered = orderPanelsByReadingDirection(
    layout.panels,
    layout.readingDirection,
  );
  const areas = ordered.map((panel) => panelShapeArea(panel.shape));
  const total = areas.reduce((sum, area) => sum + area, 0);
  if (!(total > 0)) return areas.map(() => 1 / Math.max(1, areas.length));
  return areas.map((area) => area / total);
}

/** レイアウト id の面積プロファイル(内蔵+候補参加の取り込みテンプレ。未知の id は null)。 */
export function layoutAreaProfile(id: string): number[] | null {
  const layout =
    findLayoutPreset(id)?.layout ??
    findExternalScriptMangaLayout(id)?.layout ??
    null;
  return layout ? pageLayoutAreaProfile(layout) : null;
}

/** 「強調スロットあり」とみなす、最大面積スロットの対2位面積比の下限。均等グリッドを除外する。 */
const LAYOUT_EMPHASIS_RATIO = 1.15;

/**
 * 面積プロファイルの強調スロット(reading-order index)。最大面積が2位の
 * `LAYOUT_EMPHASIS_RATIO` 倍以上のときだけ「強調あり」。均等グリッドや単コマは null。
 */
export function emphasizedSlotIndex(areas: readonly number[]): number | null {
  if (areas.length < 2) return null;
  let maxIndex = 0;
  for (let index = 1; index < areas.length; index += 1) {
    if (areas[index]! > areas[maxIndex]!) maxIndex = index;
  }
  const second = Math.max(...areas.filter((_, index) => index !== maxIndex));
  return areas[maxIndex]! >= second * LAYOUT_EMPHASIS_RATIO ? maxIndex : null;
}

export type ScriptMangaLayoutResolver = (id: string) => PageLayout | null;

/** 自動漫画で利用可能な内蔵・取り込みレイアウトを id から解決する。 */
export const resolveScriptMangaLayout: ScriptMangaLayoutResolver = (id) =>
  findLayoutPreset(id)?.layout ??
  findExternalScriptMangaLayout(id)?.layout ??
  null;

/**
 * レイアウトの強調スロット(reading-order index)。取り込みテンプレの
 * `autoManga.emphasisPanelIds` があれば面積最大より優先する(SPEC v0.3 §23.1)。
 */
export function emphasizedSlotForLayout(
  id: string,
  layout: PageLayout,
): number | null {
  const external = findExternalScriptMangaLayout(id);
  if (external?.emphasisPanelIds?.length) {
    const ordered = orderPanelsByReadingDirection(
      layout.panels,
      layout.readingDirection,
    );
    const index = ordered.findIndex((panel) =>
      external.emphasisPanelIds!.includes(panel.id),
    );
    if (index >= 0) return index;
  }
  return emphasizedSlotIndex(pageLayoutAreaProfile(layout));
}

// V5 P2: 旧 selectScriptMangaLayoutId(単一選択)は src/shared/layoutMatcher.ts の
// rankLayouts / feasibleLayouts(top-k・実現可能性ゲート付き)へ置換された。
export interface ScriptMangaLayoutDescriptor {
  id: string;
  panelCount: number;
  description: string;
  /** ぶち抜き立ち絵スロットの読み順位置(1始まり)。figure スロットが無ければ省略。 */
  figureSlot?: number;
}

/**
 * 面積プロファイルからの英語説明の自動生成(ネームv4 D6: `autoManga.description` 省略時)。
 * LLM監督が候補として扱える最低限の情報(コマ数・強調スロット位置・裁ち切り)を持たせる。
 */
export function describeLayoutFromAreaProfile(layout: PageLayout): string {
  const areas = pageLayoutAreaProfile(layout);
  const slot = emphasizedSlotIndex(areas);
  const height = layout.page.height;
  const bleeds = layout.panels.some((panel) => {
    const [x1, y1, x2, y2] = panelBounds(panel.shape);
    return x1 < 0 || y1 < 0 || x2 > 1 || y2 > height;
  });
  const base = `imported ${areas.length}-panel layout`;
  const emphasis =
    slot !== null
      ? `, large hero slot at reading position ${slot + 1} (${Math.round((areas[slot] ?? 0) * 100)}% of the page)`
      : ", evenly sized panels";
  return `${base}${emphasis}${bleeds ? ", with art bleeding off the page edge" : ""}`;
}

/**
 * レイアウト id 群を LLM 監督/provided plan 作者向けの記述子へ変換する。`figureSlot` は
 * 実行時と同じ `orderPanelsByReadingDirection` で計算するため、plan の panels[index] ↔
 * layout スロットの対応(reading-order zip)と常に一致する。取り込み候補(autoManga)は
 * `description` があればそれを、無ければ面積プロファイルから自動生成した説明を使う。
 */
export function describeScriptMangaLayouts(
  ids: readonly string[],
): ScriptMangaLayoutDescriptor[] {
  return ids.flatMap((id) => {
    const template = findLayoutPreset(id);
    const external = template ? null : findExternalScriptMangaLayout(id);
    const layout = template?.layout ?? external?.layout;
    if (!layout) return [];
    const ordered = orderPanelsByReadingDirection(
      layout.panels,
      layout.readingDirection,
    );
    const figureIndex = ordered.findIndex((panel) => panel.role === "figure");
    const descriptor: ScriptMangaLayoutDescriptor = {
      id,
      panelCount: layout.panels.length,
      description: template
        ? (SCRIPT_MANGA_LAYOUT_DESCRIPTIONS[id] ?? template.name)
        : (external!.description ?? describeLayoutFromAreaProfile(layout)),
    };
    if (figureIndex >= 0) descriptor.figureSlot = figureIndex + 1;
    return [descriptor];
  });
}
