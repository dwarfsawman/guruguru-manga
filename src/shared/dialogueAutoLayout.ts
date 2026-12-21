/**
 * Chronicle Page Flow(S5、Docs/Done/Feature-ChroniclePageFlow.md §2.5・§4 フェーズIII)。
 * 吹き出し一括配置の配置ソルバー(純ロジック、DOM・db 非依存)。サイズ計算(`computeTextLayoutForContent`
 * の呼び出し)はサーバー側(`dialogueAutoLayoutApi.ts`)の役目 -- ここは「必要サイズ・semanticKind・
 * order_index が渡されれば決定的に配置を組む」ことだけをやる。
 *
 * 手順(§2.5): コマを reading direction 順に並べ、発話を order 順に文字量比で各コマへ配分 →
 * 各コマ内で候補座標を生成(コマ上部優先、RTL は右寄り/LTR は左寄りから)→ ハード制約チェック →
 * ソフト制約スコアリング → 最良候補選択(同点近傍は seed で選ぶ)。
 *
 * 乱数は `Math.random` を使わず、自前の mulberry32 PRNG(seed 付き決定的)のみを使う。
 */
import type { DialogueBalloonStyle, DialogueSemanticKind } from "./mangaTypes";
import {
  panelBounds,
  panelBoundsSize,
  type LayoutPanel,
  type PageLayout,
  type PanelShape,
} from "./pageLayout";
import {
  DEFAULT_BALLOON_SIZE,
  DEFAULT_BOX_FILL,
  DEFAULT_BOX_STROKE_COLOR,
  DEFAULT_BOX_STROKE_WIDTH,
  DEFAULT_TEXT_STYLE,
  PAGE_OBJECTS_MAX_COUNT,
  PAGE_OBJECT_MAX_SIZE,
  PAGE_OBJECT_MIN_SIZE,
  defaultBalloonTail,
  type BalloonObject,
  type BoxObject,
  type PageObject,
  type PageVec,
  type TextObject,
} from "./pageObjects";

/** ページに対する、コマに対するアイテムの最大サイズ比率(これを超えたら配置不能として扱う、§2.5)。 */
export const AUTO_LAYOUT_MAX_PANEL_SIZE_RATIO = 0.8;

/** sfx オブジェクトのフォントサイズ倍率(DEFAULT_TEXT_STYLE.size に対して)。 */
export const AUTO_LAYOUT_SFX_FONT_SCALE = 2;

export interface DialogueAutoLayoutItem {
  placementId: string;
  lineId: string;
  text: string;
  semanticKind: DialogueSemanticKind;
  balloonStyle?: DialogueBalloonStyle;
  speakerLabel: string;
  /** dialogue_lines.order_index。コマ順との単調性判定・文字量比配分のソートキー。 */
  orderIndex: number;
  /** 既に割当済みなら、そのコマを自動分配より優先する。 */
  preferredPanelId?: string | null;
  /** 人間ゲート(ネームスタジオ)でドラッグ指定した吹き出し中心のヒント(page 座標)。
   * 指定時は候補生成でこの位置自体を候補に加え、近傍を強く優先する(ハード制約は従来どおり)。
   */
  preferredCenter?: PageVec | null;
  /** 話者ポーンの頭部/中心位置(page 座標)。同コマ複数話者時に話者側へ寄せるソフトヒント。 */
  speakerAnchor?: PageVec | null;
  /** 話者キャスト ID（同コマ複数話者のステップ配置・クロス話者判定に使用）。 */
  speakerCastId?: string | null;
  /** 同コマ内の他キャラクター（非話者）ポーンの頭部/中心座標。誤話者側への近接を抑止する。 */
  otherSpeakerAnchors?: PageVec[];
  /** 自動漫画など密度が高いページ向けの文字倍率。通常UIは1。 */
  fontScale?: number;
  /**
   * サイズ候補(page 単位、既にパディング込み)。サーバー側で `computeTextLayoutForContent` から複数の
   * 折返し高さで算出し、縦長(タワー型)優先の順で並べる。ソルバーは先頭から順に「入る候補」を試し、
   * 最初に配置できたものを採用する(全滅時のみ unplaced)。空配列は不可(呼び出し側で最低1件保証)。
   */
  sizeVariants: PageVec[];
}

/** 障害物(既存オブジェクト・ロック済み placement に対応する PageObject)。座標系は page 座標。 */
export interface DialogueAutoLayoutObstacle {
  position: PageVec;
  size: PageVec;
  rotation: number;
}

/**
 * 吹き出しを被せたくない領域(page 座標の矩形)。自動漫画では plan の cast bbox から推定した
 * 顔領域(頭部)や、コマぶち抜き立ち絵の全身領域を渡す。障害物(existingObjects)との違いは
 * 「まず避けて探し、どうしても置けない時だけ警告付きで緩和する」二段制約であること --
 * ハード障害物にすると preserve 台詞の長文がコマへ全く入らなくなるため。
 */
export interface DialogueAvoidZone {
  x: number;
  y: number;
  width: number;
  height: number;
  /** 警告文言などの表示用(例: "顔", "立ち絵", "SFX")。 */
  label?: string;
  /** 緩和パスでの回避重み(既定 1。SFX 等の強い回避領域は 2 を指定可能)。 */
  weight?: number;
  /** true の場合、relax パスでも重なりを禁止し、最終非常時パスでのみ許可する（SFX・顔コア等）。 */
  hard?: boolean;
}

export interface DialogueAutoLayoutInput {
  layout: PageLayout;
  /** 既存 PageObject(障害物として扱う。ロック済み balloon もここに含まれる想定)。 */
  existingObjects: readonly PageObject[];
  items: DialogueAutoLayoutItem[];
  seed: number;
  /** 吹き出しを被せたくない領域(顔・立ち絵など)。未指定なら従来と完全に同じ挙動。 */
  avoidZones?: readonly DialogueAvoidZone[];
  /**
   * コマ外接矩形の面積に対する「そのコマに置く吹き出し等の合計面積」の上限(0..1)。
   * 超える配置はまず避け、後続コマへのフォールバックでも収まらない場合のみ警告付きで緩和する。
   * 未指定なら無制限(従来挙動)。
   */
  maxPanelCoverageRatio?: number;
  /** 候補探索グリッド解像度（未指定時は従来通り 6×6）。 */
  candidateGrid?: number;
  /**
   * ページ外周余白に接するコマで、外周側マージンへ最大 0.026 まで吹き出しを少し乗せることを許可する
   * （商業漫画の「コマ枠乗せ」により顔アップのコマでも顔を隠さず配置できる。未指定時は従来通り false）。
   */
  allowPageMarginOverhang?: boolean;
}

export interface DialogueAutoLayoutAssignment {
  placementId: string;
  panelId: string | null;
  objectId: string;
}

export interface DialogueAutoLayoutResult {
  objects: PageObject[];
  assignments: DialogueAutoLayoutAssignment[];
  warnings: string[];
  unplacedPlacementIds: string[];
}

// --- 決定的 PRNG(mulberry32) ---

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- 幾何ヘルパ ---

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function boxFromCenterSize(
  center: PageVec,
  size: PageVec,
  rotation: number,
): Box {
  const hw = size.x / 2;
  const hh = size.y / 2;
  if (!rotation) {
    return {
      x0: center.x - hw,
      y0: center.y - hh,
      x1: center.x + hw,
      y1: center.y + hh,
    };
  }
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  const corners: [number, number][] = [
    [-hw, -hh],
    [hw, -hh],
    [hw, hh],
    [-hw, hh],
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [lx, ly] of corners) {
    const x = center.x + lx * cos - ly * sin;
    const y = center.y + lx * sin + ly * cos;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  return { x0: minX, y0: minY, x1: maxX, y1: maxY };
}

function inflate(box: Box, margin: number): Box {
  return {
    x0: box.x0 - margin,
    y0: box.y0 - margin,
    x1: box.x1 + margin,
    y1: box.y1 + margin,
  };
}

function boxesOverlap(a: Box, b: Box): boolean {
  return !(a.x1 <= b.x0 || b.x1 <= a.x0 || a.y1 <= b.y0 || b.y1 <= a.y0);
}

/** ray casting によるポリゴン内外判定。 */
export function pointInPolygon(
  point: [number, number],
  points: [number, number][],
): boolean {
  const [px, py] = point;
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const [xi, yi] = points[i]!;
    const [xj, yj] = points[j]!;
    const intersects =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersects) {
      inside = !inside;
    }
  }
  return inside;
}

/** panel shape の中心点内外判定(polygon/ellipse は形状に沿った判定、rect/path は外接矩形で近似)。 */
function pointInPanelShape(
  point: [number, number],
  shape: PanelShape,
): boolean {
  if (shape.type === "polygon") {
    return pointInPolygon(point, shape.points);
  }
  if (shape.type === "ellipse") {
    const [cx, cy] = shape.center;
    const [rx, ry] = shape.radius;
    if (rx <= 0 || ry <= 0) {
      return false;
    }
    const dx = (point[0] - cx) / rx;
    const dy = (point[1] - cy) / ry;
    return dx * dx + dy * dy <= 1;
  }
  // rect/path: 外接矩形での近似(§2.5 は polygon のみ内部判定を明示)。
  return true;
}

// --- コマ順(reading direction)ソート ---

interface PanelWithCenter {
  panel: LayoutPanel;
  bounds: [number, number, number, number];
  centerX: number;
  centerY: number;
  height: number;
}

/**
 * コマを reading direction 順に並べる（再帰 XY カット＋斜めコマ向け行クラスタリングフォールバック）。
 *
 * 1. 全コマを上群・下群へ綺麗に二分できる水平ガターがあれば最上段の水平カットで分割して上→下へ再帰。
 * 2. 水平カットが無い場合（右または左に縦通し大ゴマがある等）、垂直ガターで左右分割して
 *    RTL は右群→左群、LTR は左群→右群の順で再帰する。
 * 3. 斜め・重なりコマ等で軸平行カットが無い場合のみ、上端 y (`bounds[1]`) の行クラスタリングへフォールバックする。
 */
export function orderPanelsByReadingDirection(
  panels: readonly LayoutPanel[],
  direction: "rtl" | "ltr",
): LayoutPanel[] {
  const withCenters: PanelWithCenter[] = panels.map((panel) => {
    const bounds = panelBounds(panel.shape);
    const [width, height] = panelBoundsSize(bounds);
    return {
      panel,
      bounds,
      centerX: (bounds[0] + bounds[2]) / 2,
      centerY: (bounds[1] + bounds[3]) / 2,
      height: height || width,
    };
  });

  const CUT_EPS = 1e-4;

  const orderRecursive = (group: PanelWithCenter[]): PanelWithCenter[] => {
    if (group.length <= 1) return group;

    // 1. Horizontal gutter cut (top-to-bottom)
    const yCandidates = Array.from(
      new Set(group.map((g) => Number(g.bounds[3].toFixed(5)))),
    ).sort((a, b) => a - b);
    for (const cutY of yCandidates) {
      const top: PanelWithCenter[] = [];
      const bottom: PanelWithCenter[] = [];
      let valid = true;
      for (const item of group) {
        if (item.bounds[3] <= cutY + CUT_EPS) {
          top.push(item);
        } else if (item.bounds[1] >= cutY - CUT_EPS) {
          bottom.push(item);
        } else {
          valid = false;
          break;
        }
      }
      if (valid && top.length > 0 && bottom.length > 0) {
        return [...orderRecursive(top), ...orderRecursive(bottom)];
      }
    }

    // 2. Vertical gutter cut (RTL: right-to-left, LTR: left-to-right)
    const xCandidates = Array.from(
      new Set(group.map((g) => Number(g.bounds[2].toFixed(5)))),
    ).sort((a, b) => (direction === "rtl" ? b - a : a - b));
    for (const cutX of xCandidates) {
      const left: PanelWithCenter[] = [];
      const right: PanelWithCenter[] = [];
      let valid = true;
      for (const item of group) {
        if (item.bounds[2] <= cutX + CUT_EPS) {
          left.push(item);
        } else if (item.bounds[0] >= cutX - CUT_EPS) {
          right.push(item);
        } else {
          valid = false;
          break;
        }
      }
      if (valid && left.length > 0 && right.length > 0) {
        return direction === "rtl"
          ? [...orderRecursive(right), ...orderRecursive(left)]
          : [...orderRecursive(left), ...orderRecursive(right)];
      }
    }

    // 3. Fallback for slanted / overlapping polygon panels: top-edge row clustering
    const sorted = [...group].sort((a, b) => a.bounds[1] - b.bounds[1]);
    const rows: PanelWithCenter[][] = [];
    for (const item of sorted) {
      const lastRow = rows[rows.length - 1];
      if (lastRow) {
        const avgTop =
          lastRow.reduce((sum, entry) => sum + entry.bounds[1], 0) /
          lastRow.length;
        const avgHeight =
          lastRow.reduce((sum, entry) => sum + entry.height, 0) /
          lastRow.length;
        if (
          Math.abs(item.bounds[1] - avgTop) < Math.max(avgHeight * 0.45, 1e-6)
        ) {
          lastRow.push(item);
          continue;
        }
      }
      rows.push([item]);
    }
    const ordered: PanelWithCenter[] = [];
    for (const row of rows) {
      row.sort((a, b) =>
        direction === "rtl" ? b.centerX - a.centerX : a.centerX - b.centerX,
      );
      ordered.push(...row);
    }
    return ordered;
  };

  return orderRecursive(withCenters).map((entry) => entry.panel);
}

// --- 発話の文字量比配分(order 順、コマ順との単調性を保つ) ---

interface DistributedItem {
  item: DialogueAutoLayoutItem;
  panelIndex: number | null; // null = ページ全体候補(narration)
}

/**
 * 発話を order 順に文字量比で各コマへ配分する(§2.5)。narration はコマ非依存(panelIndex=null)。
 * dialogue/monologue/sfx はコマが1つも無ければ全て unplaced 扱いにする(呼び出し側で panelIndex===null
 * かつ panel が必要な kind を弾く)。
 */
function distributeItemsToPanels(
  items: DialogueAutoLayoutItem[],
  panelCount: number,
): DistributedItem[] {
  const sorted = [...items].sort((a, b) => a.orderIndex - b.orderIndex);
  if (panelCount <= 0) {
    return sorted.map((item) => ({
      item,
      panelIndex: item.semanticKind === "narration" ? null : 0,
    }));
  }
  const weightOf = (item: DialogueAutoLayoutItem) =>
    Math.max(1, item.text.length);
  const panelNeeding = sorted.filter(
    (item) => item.semanticKind !== "narration",
  );
  const totalWeight =
    panelNeeding.reduce((sum, item) => sum + weightOf(item), 0) || 1;
  const targetPerPanel = totalWeight / panelCount;

  let cumulative = 0;
  let panelIndex = 0;
  const result: DistributedItem[] = [];
  for (const item of sorted) {
    if (item.semanticKind === "narration") {
      result.push({ item, panelIndex: null });
      continue;
    }
    // バケット境界判定は「その行を足した後の累積」ではなく「その行の中点」で行う。足した後の累積で
    // 判定すると、平均よりわずかに重いだけの1行目が最初のバケット境界を自分の重みだけで越えてしまい、
    // 先頭コマが1件も割り当てられないまま丸ごと飛ばされる偏り(既知の不具合)が起きる。中点判定なら
    // 各行はその行が実際に占める区間の中心がどのバケットに属するかで決まり、より均等に配分される。
    const start = cumulative;
    cumulative += weightOf(item);
    const mid = (start + cumulative) / 2;
    while (
      panelIndex < panelCount - 1 &&
      mid > (panelIndex + 1) * targetPerPanel
    ) {
      panelIndex += 1;
    }
    result.push({ item, panelIndex });
  }
  return result;
}

// --- 候補生成・スコアリング ---

const CANDIDATE_GRID: number = 6;
/**
 * 「同点」の判定幅。厳密な浮動小数一致ではなく「同点近傍」(§2.5)を拾うため、隣接グリッドセル程度の
 * スコア差(走査方向の重み 0.3 のグリッド刻み)は同点扱いにして seed で選ばせる -- そうしないと
 * スコアが単調すぎて常に同じ候補が選ばれ、「再配置(seed 変更)」が実質無意味になってしまう。
 */
const SCORE_EPSILON = 0.09;

interface Candidate {
  position: PageVec;
  score: number;
}

interface WeightedAvoidBox {
  box: Box;
  weight: number;
  hard: boolean;
}

type AvoidPassMode = "strict" | "relaxed" | "emergency";

interface PlacedPanelBalloon {
  position: PageVec;
  size: PageVec;
  speakerCastId?: string | null;
  speakerAnchor?: PageVec | null;
}

interface CandidateSearchArgs {
  bounds: [number, number, number, number]; // x0,y0,x1,y1(候補を探す領域)
  size: PageVec;
  direction: "rtl" | "ltr";
  obstacles: Box[];
  pageBounds: [number, number, number, number];
  insidePanelCheck?: (point: [number, number]) => boolean;
  avoidPanelBoxes?: [number, number, number, number][]; // narration: コマの上に極力置かない
  anchorHint?: PageVec | null; // 同一話者近接ボーナスの基準点
  /** 話者ポーンの頭部/中心座標(同コマ内で話者側へ寄せるソフトヒント)。 */
  speakerAnchor?: PageVec | null;
  /** 話者キャスト ID（クロス話者ステップ配置判定用）。 */
  speakerCastId?: string | null;
  /** 同コマ内の他キャラクター（非話者）ポーンの頭部/中心座標。 */
  otherSpeakerAnchors?: PageVec[];
  /** 人間指定の中心ヒント。グリッドに加え位置そのものも候補化し、近傍へ強いボーナスを与える。 */
  preferredCenter?: PageVec | null;
  /** 顔・立ち絵・SFXなどの回避領域。strict は全回避、relaxed は hard 指定のみ禁止、emergency は全ソフト減点。 */
  avoidZones?: WeightedAvoidBox[];
  avoidHard?: boolean;
  passMode?: AvoidPassMode;
  candidateGrid?: number;
  /** 同一コマ内に先に配置された吹き出し列（読み順の単調性を保つ制約に使用）。 */
  priorPanelItems?: PlacedPanelBalloon[];
  /** 同一コマ内に後続の吹き出しが残っているか（RTL で最初の吹き出しが左端を先に占有するのを防ぐ）。 */
  hasRemainingInPanel?: boolean;
  /** 後続に逆側配置の別話者が控えている場合、上段 35% 以内に限り出口側配置を許容する。 */
  allowSteppedCrossSpeakerExit?: boolean;
  random: () => number;
}

/** 矩形同士の重なり面積(重ならなければ 0)。 */
function overlapArea(a: Box, b: Box): number {
  return (
    Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) *
    Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0))
  );
}

/** preferredCenter 指定時の近傍ボーナス。0.3page 幅以内で線形、最大 8(上部優先の振れ幅 2 を支配する)。 */
function preferredCenterBonus(position: PageVec, preferred: PageVec): number {
  const dist = Math.hypot(position.x - preferred.x, position.y - preferred.y);
  return 8 * Math.max(0, 1 - dist / 0.3);
}

/**
 * 候補1点のハード制約チェック+ソフト制約スコアリング(グリッド候補・preferredCenter 候補で共通)。
 * ハード制約(ページ外・コマ外・障害物・avoidHard な回避領域)に触れたら null。
 * `ty`/`effectiveTx` は探索範囲内の相対位置(0..1)で、呼び出し側の導出方法をそのまま受け取る
 * (グリッドは行列カウンタから、preferredCenter はクランプ後座標から -- 浮動小数の演算順序を
 * 変えないため、ここでは再計算しない)。
 */
function evaluatePanelReadingOrder(
  position: PageVec,
  size: PageVec,
  priors: readonly PlacedPanelBalloon[],
  direction: "rtl" | "ltr",
  panelBoundsBox: readonly [number, number, number, number],
  currentSpeakerCastId?: string | null,
  currentSpeakerAnchor?: PageVec | null,
): { hardViolation: boolean; verticalInversionPenalty: number } {
  const panelWidth = Math.max(1e-4, panelBoundsBox[2] - panelBoundsBox[0]);
  const panelHeight = Math.max(1e-4, panelBoundsBox[3] - panelBoundsBox[1]);
  const panelTop = panelBoundsBox[1];
  const sameColSpan = Math.max(0.06, size.x * 0.55);
  const zRowDropThreshold = Math.max(0.12, panelHeight * 0.25);
  const crossSpeakerDropThreshold = Math.max(0.12, panelHeight * 0.28);

  const last = priors.length - 1;
  const lastPrior = priors[last]!;
  const prevStepDy =
    priors.length >= 2
      ? lastPrior.position.y - priors[last - 1]!.position.y
      : 0;
  const prevStepDx =
    priors.length >= 2
      ? lastPrior.position.x - priors[last - 1]!.position.x
      : 0;
  const maxPriorY = Math.max(...priors.map((p) => p.position.y));
  const precededByVerticalColumn =
    priors.length >= 2 && prevStepDy > panelHeight * 0.18;

  // (a) 正当な 2 段 Z 字改行: 先行 2 件が同一行を進行方向に進み、今回が全先行より明確に下段へ降りる場合のみ許容
  const isTrueZRowWrap =
    priors.length >= 2 &&
    (direction === "rtl" ? prevStepDx < -0.03 : prevStepDx > 0.03) &&
    Math.abs(prevStepDy) <= panelHeight * 0.18 &&
    position.y - maxPriorY >= zRowDropThreshold;

  // (b) 異話者ステップ改行: 出口側話者（上段 45% 以内）→ 入口側話者（下段へ明確降下）の掛け合いのみ許容
  const isSteppedCrossSpeakerWrap =
    !precededByVerticalColumn &&
    Boolean(
      lastPrior.speakerCastId &&
      currentSpeakerCastId &&
      lastPrior.speakerCastId !== currentSpeakerCastId &&
      lastPrior.speakerAnchor &&
      currentSpeakerAnchor,
    ) &&
    (direction === "rtl"
      ? currentSpeakerAnchor!.x - lastPrior.speakerAnchor!.x >=
        panelWidth * 0.12
      : lastPrior.speakerAnchor!.x - currentSpeakerAnchor!.x >=
        panelWidth * 0.12) &&
    lastPrior.position.y - panelTop <= panelHeight * 0.45 &&
    position.y - lastPrior.position.y >= crossSpeakerDropThreshold;

  const allowHorizontalRowReset = isTrueZRowWrap || isSteppedCrossSpeakerWrap;

  let verticalInversionPenalty = 0;
  for (let i = 0; i < priors.length; i += 1) {
    const prev = priors[i]!.position;
    const dx = position.x - prev.x;
    const dy = position.y - prev.y;
    const isRowDropBelowThisPrior =
      allowHorizontalRowReset && dy >= zRowDropThreshold;
    if (direction === "rtl") {
      // 後続吹き出しが先行より右に戻る（正当な Z 字 2 段改行・異話者ステップ改行を除く）、または同列で上へ逆走するのは厳禁
      if (dx > 0.015 && !isRowDropBelowThisPrior)
        return { hardViolation: true, verticalInversionPenalty: 0 };
      if (dx > -sameColSpan && dy < -0.015) {
        return { hardViolation: true, verticalInversionPenalty: 0 };
      }
    } else {
      if (dx < -0.015 && !isRowDropBelowThisPrior)
        return { hardViolation: true, verticalInversionPenalty: 0 };
      if (dx < sameColSpan && dy < -0.015) {
        return { hardViolation: true, verticalInversionPenalty: 0 };
      }
    }
    // 異列でも後続が先行より大きく上（例: 先行が右下・後続が左上）だと上下読み順が逆転する
    if (dy < -0.06) {
      verticalInversionPenalty = Math.max(
        verticalInversionPenalty,
        18 * Math.min(2, -dy / 0.12),
      );
    }
  }
  return { hardViolation: false, verticalInversionPenalty };
}

function evaluateCandidate(
  position: PageVec,
  ty: number,
  scanTx: number,
  args: CandidateSearchArgs,
): Candidate | null {
  const {
    size,
    direction,
    obstacles,
    pageBounds,
    insidePanelCheck,
    avoidPanelBoxes,
    anchorHint,
    speakerAnchor,
    speakerCastId,
    otherSpeakerAnchors,
    preferredCenter,
    avoidZones,
    avoidHard,
    priorPanelItems,
    hasRemainingInPanel,
    allowSteppedCrossSpeakerExit,
  } = args;
  if (
    position.x - size.x / 2 < pageBounds[0] ||
    position.x + size.x / 2 > pageBounds[2]
  ) {
    return null;
  }
  if (
    position.y - size.y / 2 < pageBounds[1] ||
    position.y + size.y / 2 > pageBounds[3]
  ) {
    return null;
  }
  if (insidePanelCheck && !insidePanelCheck([position.x, position.y])) {
    return null;
  }
  const candidateBox = boxFromCenterSize(position, size, 0);
  if (obstacles.some((obstacle) => boxesOverlap(candidateBox, obstacle))) {
    return null;
  }
  const orderEval =
    priorPanelItems && priorPanelItems.length > 0
      ? evaluatePanelReadingOrder(
          position,
          size,
          priorPanelItems,
          direction,
          args.bounds,
          speakerCastId,
          speakerAnchor,
        )
      : { hardViolation: false, verticalInversionPenalty: 0 };
  const orderViolated = orderEval.hardViolation;
  // Early balloons in a multi-balloon panel must not greedily occupy the exit side (left half in RTL / right half in LTR),
  // otherwise subsequent balloons have no room on the exit side and get pushed back to the entry side (inverting order).
  // Exception: when Speaker 1 is staged on the exit side and Speaker 2 on the entry side, allow Speaker 1 in the top 35%.
  const panelSpanX = Math.max(1e-6, args.bounds[2] - args.bounds[0]);
  const inExitHalf =
    direction === "rtl"
      ? position.x < args.bounds[0] + panelSpanX * 0.45
      : position.x > args.bounds[2] - panelSpanX * 0.45;
  const exitSideBlocked =
    Boolean(hasRemainingInPanel) &&
    inExitHalf &&
    !(Boolean(allowSteppedCrossSpeakerExit) && ty <= 0.35);
  // 回避領域(顔・立ち絵・SFX): strict パスでは全回避領域を除外。relaxed パスでは
  // `zone.hard`（SFX・顔コア）のみハード除外しつつ読み順逆流禁止も維持する。emergency パスのみ全ソフト減点。
  const effectivePassMode: AvoidPassMode =
    args.passMode ?? (avoidHard ? "strict" : "relaxed");
  if (
    effectivePassMode === "strict" &&
    (orderViolated ||
      exitSideBlocked ||
      orderEval.verticalInversionPenalty >= 18)
  ) {
    return null;
  }
  if (
    effectivePassMode === "relaxed" &&
    (orderViolated || orderEval.verticalInversionPenalty >= 18)
  ) {
    return null;
  }
  let avoidPenalty = 0;
  if (avoidZones && avoidZones.length > 0) {
    const candidateArea = Math.max(1e-9, size.x * size.y);
    let weightedOverlap = 0;
    for (const zone of avoidZones) {
      const area = overlapArea(candidateBox, zone.box);
      if (area > 0) {
        if (
          effectivePassMode === "strict" ||
          (effectivePassMode === "relaxed" && zone.hard)
        ) {
          return null;
        }
        weightedOverlap +=
          (area / candidateArea) * zone.weight * (zone.hard ? 2.5 : 1);
      }
    }
    if (weightedOverlap > 0) {
      avoidPenalty = Math.min(48, 18 * weightedOverlap);
    }
  }

  // ソフト制約スコア: 読み順逆転禁止(-64)・上下読み順逆転(-18..-36)・顔/SFX回避(-16..-48)・
  // 出口側占有抑止(-14)・コマ上部優先(-2*ty)・走査方向(-0.3*scanTx)・話者側近接ボーナス(+1.8)。
  let score = 0;
  score -= avoidPenalty;
  if (orderViolated) {
    score -= 64;
  }
  score -= orderEval.verticalInversionPenalty;
  if (exitSideBlocked) {
    score -= 14;
  }
  score -= ty * 2; // 上部優先(row=0 が最上段)
  score -= scanTx * 0.3; // 走査方向(0=読み始め側→1=読み終わり側)をスコアに反映
  if (avoidPanelBoxes) {
    for (const panelBox of avoidPanelBoxes) {
      if (
        position.x >= panelBox[0] &&
        position.x <= panelBox[2] &&
        position.y >= panelBox[1] &&
        position.y <= panelBox[3]
      ) {
        score -= 3;
        break;
      }
    }
  }
  if (
    anchorHint &&
    anchorHint.x >= args.bounds[0] &&
    anchorHint.x <= args.bounds[2] &&
    anchorHint.y >= args.bounds[1] &&
    anchorHint.y <= args.bounds[3]
  ) {
    const dist = Math.hypot(
      position.x - anchorHint.x,
      position.y - anchorHint.y,
    );
    score += Math.max(0, 0.25 - dist * 0.5);
  }
  if (
    speakerAnchor &&
    speakerAnchor.x >= args.bounds[0] - 0.05 &&
    speakerAnchor.x <= args.bounds[2] + 0.05 &&
    speakerAnchor.y >= args.bounds[1] - 0.05 &&
    speakerAnchor.y <= args.bounds[3] + 0.05
  ) {
    const dist = Math.hypot(
      position.x - speakerAnchor.x,
      position.y - speakerAnchor.y,
    );
    score += Math.max(0, 3.2 - dist * 4.0);
    if (otherSpeakerAnchors && otherSpeakerAnchors.length > 0) {
      const distToSpeakerX = Math.abs(position.x - speakerAnchor.x);
      const minDistToOtherX = Math.min(
        ...otherSpeakerAnchors.map((other) => Math.abs(position.x - other.x)),
      );
      if (minDistToOtherX + 0.025 < distToSpeakerX) {
        score -= 9.5;
      }
    }
  }
  if (preferredCenter) {
    score += preferredCenterBonus(position, preferredCenter);
  }
  score -= size.x * size.y * 0.1;
  return { position, score };
}

function searchBestCandidate(args: CandidateSearchArgs): PageVec | null {
  const { bounds, size, direction, preferredCenter, random } = args;
  const margin = Math.max(
    0.006,
    Math.min(bounds[2] - bounds[0], bounds[3] - bounds[1]) * 0.04,
  );
  const minX = bounds[0] + margin + size.x / 2;
  const maxX = bounds[2] - margin - size.x / 2;
  const minY = bounds[1] + margin + size.y / 2;
  const maxY = bounds[3] - margin - size.y / 2;
  if (minX > maxX || minY > maxY) {
    return null;
  }

  const grid = Math.max(2, Math.round(args.candidateGrid ?? CANDIDATE_GRID));
  const candidates: Candidate[] = [];
  for (let row = 0; row < grid; row += 1) {
    const ty = grid === 1 ? 0 : row / (grid - 1);
    const y = minY + ty * (maxY - minY);
    for (let col = 0; col < grid; col += 1) {
      const tx = grid === 1 ? 0 : col / (grid - 1);
      // RTL は右寄り(x が大きい方)から、LTR は左寄りから優先して走査する。
      // tx=0 が常に「読み始め側」(RTL=右端, LTR=左端)なので evaluateCandidate へは tx を渡す。
      const effectiveTx = direction === "rtl" ? 1 - tx : tx;
      const x = minX + effectiveTx * (maxX - minX);
      const candidate = evaluateCandidate({ x, y }, ty, tx, args);
      if (candidate) {
        candidates.push(candidate);
      }
    }
  }

  // 人間指定の中心はグリッドとは別に「その位置そのもの」も候補にする(ハード制約は同一)。
  if (preferredCenter) {
    const position: PageVec = {
      x: Math.min(maxX, Math.max(minX, preferredCenter.x)),
      y: Math.min(maxY, Math.max(minY, preferredCenter.y)),
    };
    const spanX = Math.max(1e-9, maxX - minX);
    const spanY = Math.max(1e-9, maxY - minY);
    const scanTx =
      direction === "rtl"
        ? (maxX - position.x) / spanX
        : (position.x - minX) / spanX;
    const candidate = evaluateCandidate(
      position,
      (position.y - minY) / spanY,
      scanTx,
      args,
    );
    if (candidate) {
      candidates.push(candidate);
    }
  }

  if (candidates.length === 0) {
    return null;
  }
  candidates.sort((a, b) => b.score - a.score);
  const bestScore = candidates[0]!.score;
  const tied = candidates.filter(
    (candidate) => Math.abs(candidate.score - bestScore) < SCORE_EPSILON,
  );
  const pickIndex = tied.length > 1 ? Math.floor(random() * tied.length) : 0;
  return tied[Math.min(pickIndex, tied.length - 1)]!.position;
}

interface PageWideSearchArgs {
  variants: PageVec[];
  direction: "rtl" | "ltr";
  obstacles: Box[];
  pageBounds: [number, number, number, number];
  avoidPanelBoxes?: [number, number, number, number][];
  anchorHint: PageVec | null;
  preferredCenter: PageVec | null;
  avoidZones: WeightedAvoidBox[];
  passMode: AvoidPassMode;
  candidateGrid?: number;
  random: () => number;
}

/**
 * ページ全体(コマ非依存)を variants 順で探すループ(narration / sfx フォールバック共通)。
 * 最初に見つかった候補を返す(打ち切り条件・PRNG 消費順は従来の逐次ループと同一)。
 */
function searchPageWideVariants(
  args: PageWideSearchArgs,
): { position: PageVec; size: PageVec } | null {
  for (const variant of args.variants) {
    const found = searchBestCandidate({
      bounds: args.pageBounds,
      size: variant,
      direction: args.direction,
      obstacles: args.obstacles,
      pageBounds: args.pageBounds,
      avoidPanelBoxes: args.avoidPanelBoxes,
      anchorHint: args.anchorHint,
      preferredCenter: args.preferredCenter,
      avoidZones: args.avoidZones,
      avoidHard: args.passMode === "strict",
      passMode: args.passMode,
      candidateGrid: args.candidateGrid,
      random: args.random,
    });
    if (found) {
      return { position: found, size: variant };
    }
  }
  return null;
}

// --- PageObject 生成 ---

/**
 * `autolayout_${seed}_${localIndex}` の決定的 id(乱数不使用)。同 seed・同入力なら同じ id 列になる
 * (§7「同 seed 再現性」テストの対象)。呼び出しをまたいだグローバルカウンタは持たない。
 */
function nextObjectId(seed: number, localIndex: number): string {
  return `autolayout_${seed}_${localIndex}`;
}

function buildBalloonObject(
  id: string,
  item: DialogueAutoLayoutItem,
  position: PageVec,
  size: PageVec,
): BalloonObject {
  const isThought = item.semanticKind === "monologue";
  const style = item.balloonStyle ?? (isThought ? "thought" : "normal");
  const object: BalloonObject = {
    id,
    kind: "balloon",
    position,
    rotation: 0,
    shape:
      style === "telecom"
        ? "spike"
        : style === "shout"
          ? "jagged"
          : style === "vo"
            ? "cloud"
            : style === "machine" || style === "monitor"
              ? "roundRect"
              : style === "caption"
                ? "caption"
                : isThought
                  ? "thought"
                  : item.text.replace(/\s+/g, "").length >= 34
                    ? "compound"
                    : "ellipse",
    size,
    fill: DEFAULT_BOX_FILL,
    strokeColor: DEFAULT_BOX_STROKE_COLOR,
    strokeWidth: DEFAULT_BOX_STROKE_WIDTH,
    tail: style === "normal" ? defaultBalloonTail(size) : null,
    content: {
      text: item.text,
      style: {
        ...DEFAULT_TEXT_STYLE,
        size: DEFAULT_TEXT_STYLE.size * (item.fontScale ?? 1),
      },
    },
    sourceDialogueLineId: item.lineId,
  };
  return object;
}

function buildNarrationObject(
  id: string,
  item: DialogueAutoLayoutItem,
  position: PageVec,
  size: PageVec,
): BoxObject {
  return {
    id,
    kind: "box",
    position,
    rotation: 0,
    size,
    cornerRadius: 0,
    fill: DEFAULT_BOX_FILL,
    strokeColor: DEFAULT_BOX_STROKE_COLOR,
    strokeWidth: DEFAULT_BOX_STROKE_WIDTH,
    content: {
      text: item.text,
      style: {
        ...DEFAULT_TEXT_STYLE,
        size: DEFAULT_TEXT_STYLE.size * (item.fontScale ?? 1),
      },
    },
    sourceDialogueLineId: item.lineId,
  };
}

function buildSfxObject(
  id: string,
  item: DialogueAutoLayoutItem,
  position: PageVec,
): TextObject {
  return {
    id,
    kind: "text",
    position,
    rotation: ((item.orderIndex % 9) - 4) * (Math.PI / 180),
    content: {
      text: item.text,
      style: {
        ...DEFAULT_TEXT_STYLE,
        direction: "horizontal",
        color: "#ffffff",
        outlineColor: "#000000",
        outlineWidth: 0.18,
        size:
          DEFAULT_TEXT_STYLE.size *
          AUTO_LAYOUT_SFX_FONT_SCALE *
          (item.fontScale ?? 1),
      },
    },
    sourceDialogueLineId: item.lineId,
  };
}

function clampItemSize(size: PageVec): PageVec {
  return {
    x: Math.min(
      PAGE_OBJECT_MAX_SIZE,
      Math.max(PAGE_OBJECT_MIN_SIZE, size.x || DEFAULT_BALLOON_SIZE.x),
    ),
    y: Math.min(
      PAGE_OBJECT_MAX_SIZE,
      Math.max(PAGE_OBJECT_MIN_SIZE, size.y || DEFAULT_BALLOON_SIZE.y),
    ),
  };
}

/**
 * 吹き出し一括配置ソルバーの本体(§2.5・§4)。同 seed → 同結果(決定的)。
 * `existingObjects` はロック済み balloon も含めた障害物一覧として扱う(呼び出し側で用意する)。
 */
export function runDialogueAutoLayout(
  input: DialogueAutoLayoutInput,
): DialogueAutoLayoutResult {
  const { layout, existingObjects, items, seed } = input;
  const random = mulberry32(seed);
  const pageBounds: [number, number, number, number] = [
    0,
    0,
    1,
    layout.page.height,
  ];
  const orderedPanels = orderPanelsByReadingDirection(
    layout.panels,
    layout.readingDirection,
  );
  const panelBoundsList = orderedPanels.map((panel) =>
    panelBounds(panel.shape),
  );

  const obstacles: Box[] = existingObjects
    .filter((object) => !object.id.startsWith("effect:"))
    .map((object) => {
      const size =
        object.kind === "text" ? estimateTextObjectSize(object) : object.size;
      return inflate(
        boxFromCenterSize(object.position, size, object.rotation),
        0.006,
      );
    });

  // 顔・立ち絵などの回避領域とコマ専有率上限。どちらも未指定なら従来と完全に同じ経路を通る
  // (passes が [false] の1周だけになり、avoidZones も空なので PRNG の消費列も変わらない)。
  const avoidZoneBoxes: WeightedAvoidBox[] = (input.avoidZones ?? [])
    .filter(
      (zone) =>
        [zone.x, zone.y, zone.width, zone.height].every((value) =>
          Number.isFinite(value),
        ) &&
        zone.width > 0 &&
        zone.height > 0,
    )
    .map((zone) => ({
      box: {
        x0: zone.x,
        y0: zone.y,
        x1: zone.x + zone.width,
        y1: zone.y + zone.height,
      },
      weight:
        typeof zone.weight === "number" &&
        Number.isFinite(zone.weight) &&
        zone.weight > 0
          ? zone.weight
          : 1,
      hard: Boolean(zone.hard),
    }));
  const coverageLimit =
    typeof input.maxPanelCoverageRatio === "number" &&
    Number.isFinite(input.maxPanelCoverageRatio)
      ? Math.min(1, Math.max(0.05, input.maxPanelCoverageRatio))
      : null;
  const candidateGrid = input.candidateGrid;
  const allowMarginOverhang = Boolean(input.allowPageMarginOverhang);
  const hasHardAvoidZone = avoidZoneBoxes.some((z) => z.hard);
  const constraintsActive = avoidZoneBoxes.length > 0 || coverageLimit !== null;
  const passes: AvoidPassMode[] = constraintsActive
    ? hasHardAvoidZone
      ? ["strict", "relaxed", "emergency"]
      : ["strict", "relaxed"]
    : ["strict"];
  const panelAreas = panelBoundsList.map(([x0, y0, x1, y1]) =>
    Math.max(1e-9, (x1 - x0) * (y1 - y0)),
  );
  // 既存の吹き出し/キャプション(ロック済み等)もコマ専有率へ算入する(中心点の属するコマで近似)。
  const coveredAreaByPanel = panelBoundsList.map(() => 0);
  if (coverageLimit !== null) {
    for (const object of existingObjects) {
      if (object.kind !== "balloon" && object.kind !== "box") continue;
      const index = panelBoundsList.findIndex(
        ([x0, y0, x1, y1]) =>
          object.position.x >= x0 &&
          object.position.x <= x1 &&
          object.position.y >= y0 &&
          object.position.y <= y1,
      );
      if (index >= 0)
        coveredAreaByPanel[index]! += Math.max(
          0,
          object.size.x * object.size.y,
        );
    }
  }
  const coverageAllows = (panelIdx: number, variant: PageVec): boolean =>
    coverageLimit === null ||
    coveredAreaByPanel[panelIdx]! + variant.x * variant.y <=
      coverageLimit * panelAreas[panelIdx]!;

  const distributed = distributeItemsToPanels(items, orderedPanels.length);

  const objects: PageObject[] = [];
  const assignments: DialogueAutoLayoutAssignment[] = [];
  const warnings: string[] = [];
  const unplacedPlacementIds: string[] = [];
  let placedCount = existingObjects.length;
  let localIndex = 0;
  /**
   * 既に使われている id 集合(既存オブジェクト+今回生成済み分)。`nextObjectId` は `seed` を
   * またいだグローバルカウンタを持たないため、reflow のように「同じ seed を使い回す」呼び出しで
   * 既存(ロック済みなど)オブジェクトの id と衝突しうる。衝突すると `normalizePageObjects` が
   * 新オブジェクト側へ元の id を渡し既存オブジェクトを `_dup` へ追いやってしまい、ロック済み
   * placement の balloon_object_id 参照が浮く重大なバグになるため、ここで事前に空き id まで
   * localIndex を進めて回避する。
   */
  const usedObjectIds = new Set<string>(
    existingObjects.map((object) => object.id),
  );
  const lastPositionBySpeaker = new Map<string, PageVec>();
  const placedItemsByPanel = new Map<number, PlacedPanelBalloon[]>();

  // Precompute planned item sequences per resolved panel index so early balloons leave room on the exit side
  const plannedItemsByPanel = new Map<number, DialogueAutoLayoutItem[]>();
  for (const entry of distributed) {
    const prefIdx = entry.item.preferredPanelId
      ? orderedPanels.findIndex((p) => p.id === entry.item.preferredPanelId)
      : -1;
    const resolvedIdx = entry.item.preferredPanelId
      ? prefIdx >= 0
        ? prefIdx
        : null
      : entry.panelIndex;
    if (
      resolvedIdx !== null &&
      (entry.item.semanticKind !== "narration" ||
        Boolean(entry.item.preferredPanelId))
    ) {
      const list = plannedItemsByPanel.get(resolvedIdx) ?? [];
      list.push(entry.item);
      plannedItemsByPanel.set(resolvedIdx, list);
    }
  }
  /**
   * 直近で panel ベースに配置できたアイテムの実際のコマ index(-1 = まだ無し)。担当コマへのフォール
   * バック探索(下記)の起点として使い、発話順とコマ順の単調性(order_index 昇順で panelId のコマ順が
   * 逆転しない)を壊さないようにする。
   */
  let lastAssignedPanelIndex = -1;

  for (const { item, panelIndex: distributedPanelIndex } of distributed) {
    const preferredPanelIndex = item.preferredPanelId
      ? orderedPanels.findIndex((panel) => panel.id === item.preferredPanelId)
      : -1;
    const panelIndex = item.preferredPanelId
      ? preferredPanelIndex >= 0
        ? preferredPanelIndex
        : null
      : distributedPanelIndex;
    const hasPreferredPanel = Boolean(item.preferredPanelId);
    if (placedCount >= PAGE_OBJECTS_MAX_COUNT) {
      unplacedPlacementIds.push(item.placementId);
      warnings.push(
        `「${truncate(item.text)}」: ページオブジェクトの上限(${PAGE_OBJECTS_MAX_COUNT})に達しているため配置できませんでした。`,
      );
      continue;
    }

    const variants = (
      item.sizeVariants.length > 0 ? item.sizeVariants : [DEFAULT_BALLOON_SIZE]
    ).map(clampItemSize);
    const anchorHint = lastPositionBySpeaker.get(item.speakerLabel) ?? null;
    // narration/sfx はページ全体候補も許可(§2.5)。sfx はまず担当コマ内で試し、コマ比率超過/空き無しの
    // 場合のみページ全体へフォールバックする(担当コマ近傍を優先するスコアリング付き)。
    const allowsPageWideFallback = item.semanticKind === "sfx";

    let position: PageVec | null = null;
    let size: PageVec | null = null;
    let targetPanel: LayoutPanel | null = null;
    let anyVariantFitsPanelRatio = false;
    let relaxedUsed = false;

    if (item.semanticKind === "narration" && !hasPreferredPanel) {
      // ページ全体候補(コマ非依存)。コマの上に極力被らないようスコアで回避する。
      for (const passMode of passes) {
        const found = searchPageWideVariants({
          variants,
          direction: layout.readingDirection,
          obstacles,
          pageBounds,
          avoidPanelBoxes: panelBoundsList,
          anchorHint,
          preferredCenter: item.preferredCenter ?? null,
          avoidZones: avoidZoneBoxes,
          passMode,
          candidateGrid,
          random,
        });
        if (found) {
          position = found.position;
          size = found.size;
          relaxedUsed = passMode !== "strict";
          break;
        }
      }
    } else if (panelIndex === null || orderedPanels.length === 0) {
      // dialogue/monologue はコマが無ければ配置不能。sfx はページ全体候補へフォールバックする。
      if (allowsPageWideFallback) {
        for (const passMode of passes) {
          const found = searchPageWideVariants({
            variants,
            direction: layout.readingDirection,
            obstacles,
            pageBounds,
            avoidPanelBoxes: panelBoundsList,
            anchorHint,
            preferredCenter: item.preferredCenter ?? null,
            avoidZones: avoidZoneBoxes,
            passMode,
            candidateGrid,
            random,
          });
          if (found) {
            position = found.position;
            size = found.size;
            relaxedUsed = passMode !== "strict";
            break;
          }
        }
      }
      if (!position) {
        unplacedPlacementIds.push(item.placementId);
        // preferredPanelId が現在のレイアウトに無い(コマ削除後など)場合は文言を変える
        // (「コマが無い」だと誤誘導になる)。
        warnings.push(
          hasPreferredPanel && orderedPanels.length > 0
            ? `「${truncate(item.text)}」: 割り当て先のコマが現在のコマ割りに存在しないため配置できませんでした。`
            : `「${truncate(item.text)}」: このページにコマが無いため配置できませんでした。`,
        );
        continue;
      }
    } else {
      const index = panelIndex;
      targetPanel = orderedPanels[index] ?? null;
      const bounds = panelBoundsList[index];
      if (!targetPanel || !bounds) {
        unplacedPlacementIds.push(item.placementId);
        warnings.push(
          `「${truncate(item.text)}」: 対象コマが見つかりませんでした。`,
        );
        continue;
      }
      const [bx0, by0, bx1, by1] = bounds;
      const panelWidth = Math.max(1e-6, bx1 - bx0);
      const panelHeight = Math.max(1e-6, by1 - by0);
      // ページ外周余白に面した辺のみ最大 0.026 まで「コマ枠乗せ」探索を許可（隣接コマ側ガターへは越境しない）
      const OVERHANG = 0.026;
      const overhangLeft = allowMarginOverhang && bx0 <= 0.055;
      const overhangRight = allowMarginOverhang && bx1 >= 0.945;
      const overhangTop = allowMarginOverhang && by0 <= 0.055;
      const overhangBottom =
        allowMarginOverhang && by1 >= layout.page.height - 0.055;
      const searchBounds: [number, number, number, number] = allowMarginOverhang
        ? [
            overhangLeft ? Math.max(0.006, bx0 - OVERHANG) : bx0,
            overhangTop ? Math.max(0.006, by0 - OVERHANG) : by0,
            overhangRight ? Math.min(0.994, bx1 + OVERHANG) : bx1,
            overhangBottom
              ? Math.min(layout.page.height - 0.006, by1 + OVERHANG)
              : by1,
          ]
        : bounds;
      const insidePanelCheck = allowMarginOverhang
        ? (point: [number, number]) => {
            const clampedX = Math.min(
              overhangRight ? bx1 - 0.002 : Number.POSITIVE_INFINITY,
              Math.max(
                overhangLeft ? bx0 + 0.002 : Number.NEGATIVE_INFINITY,
                point[0],
              ),
            );
            const clampedY = Math.min(
              overhangBottom ? by1 - 0.002 : Number.POSITIVE_INFINITY,
              Math.max(
                overhangTop ? by0 + 0.002 : Number.NEGATIVE_INFINITY,
                point[1],
              ),
            );
            return pointInPanelShape([clampedX, clampedY], targetPanel!.shape);
          }
        : (point: [number, number]) =>
            pointInPanelShape(point, targetPanel!.shape);
      let placedPanelIndex = index;

      // strict(全回避=ハード・専有率上限あり) → relaxed(hard回避のみ維持) → emergency(全減点のみ)
      for (const passMode of passes) {
        const relaxed = passMode !== "strict";
        for (const variant of variants) {
          if (
            variant.x > panelWidth * AUTO_LAYOUT_MAX_PANEL_SIZE_RATIO ||
            variant.y > panelHeight * AUTO_LAYOUT_MAX_PANEL_SIZE_RATIO
          ) {
            continue;
          }
          anyVariantFitsPanelRatio = true;
          if (!relaxed && !coverageAllows(index, variant)) {
            continue;
          }
          const priorInPanel = placedItemsByPanel.get(index) ?? [];
          const plannedInPanel = plannedItemsByPanel.get(index) ?? [];
          const hasRemainingInPanel =
            priorInPanel.length + 1 < Math.max(1, plannedInPanel.length);
          const allowSteppedCrossSpeakerExit =
            hasRemainingInPanel &&
            Boolean(item.speakerCastId && item.speakerAnchor) &&
            plannedInPanel
              .slice(priorInPanel.length + 1)
              .some(
                (nextItem) =>
                  Boolean(nextItem.speakerCastId && nextItem.speakerAnchor) &&
                  nextItem.speakerCastId !== item.speakerCastId &&
                  (layout.readingDirection === "rtl"
                    ? nextItem.speakerAnchor!.x - item.speakerAnchor!.x >=
                      panelWidth * 0.12
                    : item.speakerAnchor!.x - nextItem.speakerAnchor!.x >=
                      panelWidth * 0.12),
              );
          const found = searchBestCandidate({
            bounds: searchBounds,
            size: variant,
            direction: layout.readingDirection,
            obstacles,
            pageBounds,
            insidePanelCheck,
            anchorHint,
            speakerAnchor: item.speakerAnchor ?? null,
            speakerCastId: item.speakerCastId ?? null,
            otherSpeakerAnchors: item.otherSpeakerAnchors,
            preferredCenter: item.preferredCenter ?? null,
            avoidZones: avoidZoneBoxes,
            avoidHard: !relaxed,
            passMode,
            candidateGrid,
            priorPanelItems: priorInPanel,
            hasRemainingInPanel,
            allowSteppedCrossSpeakerExit,
            random,
          });
          if (found) {
            position = found;
            size = variant;
            relaxedUsed = relaxed;
            break;
          }
        }

        if (!position && !allowsPageWideFallback && !hasPreferredPanel) {
          const fallbackStart = Math.max(index + 1, lastAssignedPanelIndex + 1);
          const fallbackEnd = Math.min(orderedPanels.length - 1, index + 2);
          for (
            let fbIndex = fallbackStart;
            fbIndex <= fallbackEnd && !position;
            fbIndex += 1
          ) {
            const fbPanel = orderedPanels[fbIndex];
            const fbBounds = panelBoundsList[fbIndex];
            if (!fbPanel || !fbBounds) {
              continue;
            }
            const [fbx0, fby0, fbx1, fby1] = fbBounds;
            const fbWidth = Math.max(1e-6, fbx1 - fbx0);
            const fbHeight = Math.max(1e-6, fby1 - fby0);
            const fbInsidePanelCheck = (point: [number, number]) =>
              pointInPanelShape(point, fbPanel.shape);
            for (const variant of variants) {
              if (
                variant.x > fbWidth * AUTO_LAYOUT_MAX_PANEL_SIZE_RATIO ||
                variant.y > fbHeight * AUTO_LAYOUT_MAX_PANEL_SIZE_RATIO
              ) {
                continue;
              }
              anyVariantFitsPanelRatio = true;
              if (!relaxed && !coverageAllows(fbIndex, variant)) {
                continue;
              }
              const found = searchBestCandidate({
                bounds: fbBounds,
                size: variant,
                direction: layout.readingDirection,
                obstacles,
                pageBounds,
                insidePanelCheck: fbInsidePanelCheck,
                anchorHint,
                preferredCenter: item.preferredCenter ?? null,
                avoidZones: avoidZoneBoxes,
                avoidHard: !relaxed,
                passMode,
                candidateGrid,
                random,
              });
              if (found) {
                position = found;
                size = variant;
                targetPanel = fbPanel;
                placedPanelIndex = fbIndex;
                relaxedUsed = relaxed;
                break;
              }
            }
          }
        }

        if (!position && allowsPageWideFallback) {
          // コマ内に入らなかった sfx は、担当コマ近傍を優先しつつページ全体から探す。
          const panelCenter: PageVec = {
            x: (bx0 + bx1) / 2,
            y: (by0 + by1) / 2,
          };
          const found = searchPageWideVariants({
            variants,
            direction: layout.readingDirection,
            obstacles,
            pageBounds,
            anchorHint: panelCenter,
            preferredCenter: item.preferredCenter ?? null,
            avoidZones: avoidZoneBoxes,
            passMode,
            candidateGrid,
            random,
          });
          if (found) {
            position = found.position;
            size = found.size;
            targetPanel = null; // ページ全体配置扱い(コマ非依存)。
            relaxedUsed = relaxed;
          }
        }

        if (position) break;
      }

      if (position && size && targetPanel) {
        lastAssignedPanelIndex = placedPanelIndex;
        const list = placedItemsByPanel.get(placedPanelIndex) ?? [];
        list.push({
          position,
          size,
          speakerCastId: item.speakerCastId ?? null,
          speakerAnchor: item.speakerAnchor ?? null,
        });
        placedItemsByPanel.set(placedPanelIndex, list);
      }

      if (!position) {
        if (!anyVariantFitsPanelRatio && !allowsPageWideFallback) {
          unplacedPlacementIds.push(item.placementId);
          warnings.push(
            `「${truncate(item.text)}」: コマに対して文字量が多すぎるため配置できませんでした(分割/フォント縮小/手動配置をご検討ください)。`,
          );
          continue;
        }
        unplacedPlacementIds.push(item.placementId);
        warnings.push(
          `「${truncate(item.text)}」: 空きスペースが見つからず配置できませんでした。`,
        );
        continue;
      }
    }

    if (!position || !size) {
      unplacedPlacementIds.push(item.placementId);
      warnings.push(
        `「${truncate(item.text)}」: 空きスペースが見つからず配置できませんでした。`,
      );
      continue;
    }

    let objectId = nextObjectId(seed, localIndex);
    localIndex += 1;
    while (usedObjectIds.has(objectId)) {
      objectId = nextObjectId(seed, localIndex);
      localIndex += 1;
    }
    usedObjectIds.add(objectId);
    let object: PageObject;
    if (["caption", "monitor"].includes(item.balloonStyle ?? "")) {
      object = buildNarrationObject(objectId, item, position, size);
    } else if (
      item.balloonStyle === "vo" ||
      item.semanticKind === "dialogue" ||
      item.semanticKind === "monologue"
    ) {
      object = buildBalloonObject(objectId, item, position, size);
    } else if (item.semanticKind === "narration") {
      object = buildNarrationObject(objectId, item, position, size);
    } else {
      object = buildSfxObject(objectId, item, position);
    }

    objects.push(object);
    assignments.push({
      placementId: item.placementId,
      panelId: targetPanel?.id ?? null,
      objectId,
    });
    obstacles.push(inflate(boxFromCenterSize(position, size, 0), 0.006));
    if (coverageLimit !== null && targetPanel) {
      const coverageIndex = orderedPanels.indexOf(targetPanel);
      if (coverageIndex >= 0)
        coveredAreaByPanel[coverageIndex]! += size.x * size.y;
    }
    if (relaxedUsed) {
      warnings.push(
        `「${truncate(item.text)}」: 顔・立ち絵の回避/コマ専有率の制約を緩和して配置しました。`,
      );
    }
    placedCount += 1;
    if (item.speakerLabel) {
      lastPositionBySpeaker.set(item.speakerLabel, position);
    }
  }

  return { objects, assignments, warnings, unplacedPlacementIds };
}

function truncate(text: string, max = 16): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * TextObject は size を持たないため、文字数・スタイルから概算 bbox を出す(既存オブジェクト回避の近似)。
 * `maxWidth` の解釈は textLayout.ts の仕様に合わせる: 折り返し幅(横書き=行の最大幅、縦書き=列の最大高さ)。
 * 折り返しが起きる長さなら行(列)数ぶん直交方向へ伸びる。export はテスト用。
 */
export function estimateTextObjectSize(object: TextObject): PageVec {
  const style = object.content.style;
  const length = Math.max(1, object.content.text.length);
  const lineExtent = style.size * (style.lineSpacing ?? 1.6);
  const runExtent = Math.max(
    style.size,
    style.size * (style.letterSpacing ?? 1) * length * 0.6,
  );
  const wrapExtent =
    object.maxWidth && object.maxWidth > 0 ? object.maxWidth : null;
  const lineCount = wrapExtent
    ? Math.max(1, Math.ceil(runExtent / wrapExtent))
    : 1;
  const alongExtent = wrapExtent ? Math.min(wrapExtent, runExtent) : runExtent;
  if (style.direction === "vertical") {
    // 縦書き: maxWidth は列の最大高さ(y)。列数ぶん横(x)へ伸びる。
    return {
      x: Math.max(PAGE_OBJECT_MIN_SIZE, lineExtent * lineCount),
      y: Math.max(PAGE_OBJECT_MIN_SIZE, alongExtent),
    };
  }
  // 横書き: maxWidth は行の最大幅(x)。行数ぶん縦(y)へ伸びる。
  return {
    x: Math.max(PAGE_OBJECT_MIN_SIZE, alongExtent),
    y: Math.max(PAGE_OBJECT_MIN_SIZE, lineExtent * lineCount),
  };
}
