/**
 * ADR-004 / ADR-005 / ADR-006 / ADR-008: SPEC v0.4 ページ空間レイアウト単一正本スキーマ（Zod）。
 *
 * - 等方座標系 (`page-width = 1`, `x ∈ [0, 1]`, `y ∈ [0, page.height]`, 断ち切り許容 `PANEL_BLEED_OVERSHOOT`)。
 * - 内部保存・出力はすべて標準 JSON (`serializeSpecV04`)。外部テンプレート読込時のみ `Bun.JSON5.parse` を許容 (`parseExternalTemplateJson5`)。
 * - SPEC v0.3 の多角形コマ・断ち切り仕様を継承し、2D ステージポーン `subjects`、指示ピン `feedbackPins`、部分ぶち抜き `protrusion`、2 段階擬音 `sfx` を統合。
 */
import { z } from "zod";
import {
  BODY_FACING_8,
  type BodyFacing8,
  type PanelBackgroundMode,
} from "./domain";
import { isJsonObject } from "./json";
import {
  DEFAULT_PANEL_FRAME,
  PANEL_BLEED_OVERSHOOT,
  normalizeGuruguruLayout,
  panelBounds,
  type LayoutPanel,
  type PageLayout,
  type PanelFrame,
  type PanelShape,
} from "./pageLayout";
import { SFX_HALO_STYLES, SFX_ORIENTATIONS, SFX_STYLES } from "./sfxStyle";
import { polygonArea } from "./polygon";

export const SPEC_V04_SCHEMA_VERSION = "0.4.0" as const;

export const CAMERA_ELEVATIONS = [
  "worm",
  "low",
  "eye",
  "high",
  "bird",
] as const;
export type CameraElevation = (typeof CAMERA_ELEVATIONS)[number];

export const PROTRUSION_EDGES = ["top", "right", "bottom", "left"] as const;
export type ProtrusionEdge = (typeof PROTRUSION_EDGES)[number];

const FiniteNumber = z.number().finite();
const PointPairSchema = z.tuple([FiniteNumber, FiniteNumber]);
const BoundsTupleSchema = z
  .tuple([FiniteNumber, FiniteNumber, FiniteNumber, FiniteNumber])
  .refine(([x1, y1, x2, y2]) => x2 > x1 && y2 > y1, {
    message: "bounds must satisfy x2 > x1 and y2 > y1",
  });

export const PanelBezierNodeSchema = z.object({
  point: PointPairSchema,
  in: PointPairSchema,
  out: PointPairSchema,
});

export const PanelShapeSchema: z.ZodType<PanelShape> = z.discriminatedUnion(
  "type",
  [
    z.object({
      type: z.literal("polygon"),
      points: z.array(PointPairSchema).min(3),
    }),
    z.object({
      type: z.literal("rect"),
      bounds: BoundsTupleSchema,
      cornerRadius: FiniteNumber.min(0).optional(),
    }),
    z.object({
      type: z.literal("ellipse"),
      center: PointPairSchema,
      radius: z.tuple([FiniteNumber.positive(), FiniteNumber.positive()]),
    }),
    z.object({
      type: z.literal("path"),
      d: z.string().min(1),
      bezier: z
        .object({
          closed: z.literal(true),
          nodes: z.array(PanelBezierNodeSchema).min(3),
        })
        .optional(),
    }),
  ],
);

export const PanelFrameSchema: z.ZodType<PanelFrame> = z.object({
  visible: z.boolean(),
  style: z.string().min(1),
  strokeWidth: FiniteNumber.min(0).max(0.2),
  strokeColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
});

/**
 * ADR-004 2D ステージ・ポーン:
 * 正規化 BBox ＋ 8 方向の体の向きダイヤル ＋ 自然言語ポーズ/演技メモ ＋ 将来拡張用の予約カメラ仰角。
 */
export const StagePawnV04Schema = z.object({
  id: z.string().min(1),
  castId: z.string().min(1),
  variantId: z.string().min(1).default("base"),
  /** ページ座標系での正規化 BBox [x1, y1, x2, y2]。 */
  bbox: BoundsTupleSchema,
  facing: z.enum(BODY_FACING_8),
  poseNote: z.string().optional(),
  /** 将来の拡張用に予約された任意のカメラ仰角フィールド（ADR-004）。 */
  cameraElevation: z.enum(CAMERA_ELEVATIONS).optional(),
  /** ADR-008 部分ぶち抜き時に枠外拡張領域への突出を許可するか。 */
  allowBreakout: z.boolean().default(false),
  /** このポーンが所持・搭乗している小道具の ReferenceSlot.id または tag。 */
  heldPropId: z.string().min(1).optional(),
  /** コマ固有のダメージ・衣装状態メモ（例: "torn left sleeve, bruised shoulder"）。 */
  conditionNote: z.string().max(200).optional(),
  zOrder: z.number().int().default(0),
});
export type StagePawnV04 = z.infer<typeof StagePawnV04Schema>;

/**
 * ADR-004 / ADR-007 自然言語ダメ出しピン:
 * 位置固定のまま打たれた部位ピンは `targetNoun` ("hand", "face", "text" 等) を伴って `SAM3` 局所 `inpaint` へルーティングされる。
 */
export const FeedbackPinV04Schema = z.object({
  id: z.string().min(1),
  /** ページ座標系でのピン座標 [x, y]。 */
  position: PointPairSchema,
  /** 任意の注釈矩形領域 [x1, y1, x2, y2]（ページ座標系、ドラッグ範囲注釈用）。 */
  region: BoundsTupleSchema.optional(),
  pawnId: z.string().min(1).nullable().optional(),
  targetNoun: z.string().min(1).optional(),
  instruction: z.string().min(1),
  resolved: z.boolean().default(false),
});
export type FeedbackPinV04 = z.infer<typeof FeedbackPinV04Schema>;

/**
 * ADR-004 / ADR-008 部分ぶち抜き定義 (`protrusion`):
 * `allowedEdges` で許可された辺のみ `overscanMargin` の枠外拡張帯へ突出させ、
 * `frameKnockoutHalo` の膨張幅で `Panel_Frames` レイヤーマスクを非破壊に白フチ抜きする。
 */
export const ProtrusionSpecV04Schema = z.object({
  allowedEdges: z.array(z.enum(PROTRUSION_EDGES)).min(1),
  overscanMargin: FiniteNumber.min(0.005).max(0.5),
  frameKnockoutHalo: FiniteNumber.min(0).max(0.1).default(0.008),
});
export type ProtrusionSpecV04 = z.infer<typeof ProtrusionSpecV04Schema>;

export const PanelCropV04Schema = z.object({
  x: FiniteNumber.min(0).max(1),
  y: FiniteNumber.min(0).max(1),
  width: FiniteNumber.gt(0).max(1),
  height: FiniteNumber.gt(0).max(1),
});
export type PanelCropV04 = z.infer<typeof PanelCropV04Schema>;

export const SpecPanelV04Schema = z.object({
  id: z.string().min(1),
  /** 対応する `PanelSlot.id`（ネーム段階では未割当 = null 可）。 */
  slotId: z.string().min(1).nullable().optional(),
  /** 読み順（1 始まりの昇順）。 */
  order: z.number().int().min(1),
  shape: PanelShapeSchema,
  frame: PanelFrameSchema.optional(),
  role: z.enum(["figure"]).optional(),
  /** ADR-006: 'effect' | 'blank' の場合は StorySection の室内背景アンカー参照を自動除外する。 */
  backgroundMode: z.enum(["scene", "effect", "blank"]).default("scene"),
  /** ADR-006 視点タグ（"establishing" | "reverse" 等）およびクローズアップ判定用ヒント。 */
  viewTag: z.string().min(1).optional(),
  shotScale: z.enum(["closeup", "medium", "wide", "establishing"]).optional(),
  /** 生成済みフル原画に対する非破壊トリミング領域（ADR-004 / ADR-008）。 */
  crop: PanelCropV04Schema.optional(),
  /** このコマで実際に描画する小道具 ReferenceSlot.id または tag（空配列で小道具を明示除外）。 */
  activePropIds: z.array(z.string().min(1)).max(4).optional(),
  /** 無人エスタブリッシング／情景コマなどで視覚的主題を直接指定する任意の情景メモ。 */
  sceneNote: z.string().min(1).max(400).optional(),
  subjects: z.array(StagePawnV04Schema).default([]),
  feedbackPins: z.array(FeedbackPinV04Schema).default([]),
  protrusion: ProtrusionSpecV04Schema.nullable().optional(),
});
export type SpecPanelV04 = z.infer<typeof SpecPanelV04Schema>;

export const SpecBalloonV04Schema = z.object({
  id: z.string().min(1),
  panelId: z.string().min(1).nullable().default(null),
  order: z.number().int().min(1),
  shape: z
    .enum([
      "ellipse",
      "rounded",
      "cloud",
      "jagged",
      "thought",
      "compound",
      "spike",
      "roundRect",
      "caption",
    ])
    .default("ellipse"),
  /** 中心座標 [x, y]（page-width 単位）。 */
  center: PointPairSchema,
  /** 幅・高さ [w, h]（page-width 単位）。 */
  size: z.tuple([FiniteNumber.positive(), FiniteNumber.positive()]),
  rotation: FiniteNumber.default(0),
  tail: z
    .object({
      tip: PointPairSchema,
      width: FiniteNumber.min(0),
    })
    .nullable()
    .default(null),
  speakerCastId: z.string().min(1).nullable().optional(),
  speakerLabel: z.string().min(1).nullable().optional(),
  dialogueLineId: z.string().min(1).nullable().optional(),
  text: z.string(),
  writingMode: z.enum(["vertical-rl", "horizontal-tb"]).default("vertical-rl"),
  fontId: z.string().min(1).default("default"),
  fontSize: FiniteNumber.min(0.005).max(1).default(0.03),
  fill: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#ffffff"),
  strokeColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#000000"),
  strokeWidth: FiniteNumber.min(0).max(0.2).default(0.004),
});
export type SpecBalloonV04 = z.infer<typeof SpecBalloonV04Schema>;

/**
 * ADR-008 2 段階擬音 (`sfx`):
 * - `draft`: GPU を使わず `fontkit` 文字パス＋Rust 白フチ加工で即時配置
 * - `clean`: 清書指定時のみ `FLUX 3 Klein` 変形＋Rust アルファ抽出・白フチ付与で透過 RGBA 化
 */
export const SpecSfxV04Schema = z.object({
  id: z.string().min(1),
  panelId: z.string().min(1).nullable().default(null),
  text: z.string().min(1),
  center: PointPairSchema,
  size: z.tuple([FiniteNumber.positive(), FiniteNumber.positive()]),
  rotation: FiniteNumber.default(0),
  stage: z.enum(["draft", "clean"]).default("draft"),
  fontId: z.string().min(1).default("default"),
  sfxStyle: z.enum(SFX_STYLES).default("auto"),
  sfxOrientation: z.enum(SFX_ORIENTATIONS).default("auto"),
  haloStyle: z.enum(SFX_HALO_STYLES).default("auto"),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#000000"),
  haloColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#ffffff"),
  haloWidth: FiniteNumber.min(0).max(0.1).default(0.0055),
  renderedAssetPath: z.string().min(1).nullable().optional(),
});
export type SpecSfxV04 = z.infer<typeof SpecSfxV04Schema>;

export const SpecPageV04Schema = z
  .object({
    schemaVersion: z.literal(SPEC_V04_SCHEMA_VERSION),
    coordinateSystem: z
      .object({
        preset: z.literal("width-relative-top-left"),
        unit: z.literal("page-width"),
      })
      .default({
        preset: "width-relative-top-left",
        unit: "page-width",
      }),
    storySectionId: z.string().min(1).nullable().optional(),
    page: z.object({
      id: z.string().min(1).default("page_1"),
      aspectRatio: z.tuple([FiniteNumber.positive(), FiniteNumber.positive()]),
      height: FiniteNumber.positive(),
      readingDirection: z.enum(["rtl", "ltr"]).default("rtl"),
      bleedOvershoot: FiniteNumber.min(0)
        .max(0.1)
        .default(PANEL_BLEED_OVERSHOOT),
    }),
    panels: z.array(SpecPanelV04Schema).min(1),
    balloons: z.array(SpecBalloonV04Schema).default([]),
    sfx: z.array(SpecSfxV04Schema).default([]),
    metadata: z
      .object({
        title: z.string().optional(),
        generator: z.string().default("guruguru-manga"),
      })
      .optional(),
  })
  .superRefine((doc, ctx) => {
    const seenPanelIds = new Set<string>();
    for (let i = 0; i < doc.panels.length; i += 1) {
      const panel = doc.panels[i]!;
      if (seenPanelIds.has(panel.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["panels", i, "id"],
          message: `Duplicate panel id "${panel.id}"`,
        });
      }
      seenPanelIds.add(panel.id);

      const [x1, y1, x2, y2] = panelBounds(panel.shape);
      const limit = doc.page.bleedOvershoot;
      if (
        x1 < -limit - 1e-6 ||
        y1 < -limit - 1e-6 ||
        x2 > 1 + limit + 1e-6 ||
        y2 > doc.page.height + limit + 1e-6
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["panels", i, "shape"],
          message: `Panel "${panel.id}" bounds [${x1}, ${y1}, ${x2}, ${y2}] exceed bleed overshoot (${limit})`,
        });
      }
    }
  });

export type SpecPageV04 = z.infer<typeof SpecPageV04Schema>;

/** 標準 JSON オブジェクトを SPEC v0.4 として厳密検証・正規化する。 */
export function parseSpecV04(input: unknown): SpecPageV04 {
  return SpecPageV04Schema.parse(input);
}

/** SPEC v0.4 を標準 JSON 文字列へ直列化する（ADR-004: JSON5 出力は行わない）。 */
export function serializeSpecV04(spec: SpecPageV04): string {
  const validated = parseSpecV04(spec);
  return JSON.stringify(validated, null, 2);
}

/** `PageLayout`（旧純粋幾何モデル）から SPEC v0.4 標準構造へ昇格する。 */
export function pageLayoutToSpecV04(
  layout: PageLayout,
  options: {
    pageId?: string;
    storySectionId?: string | null;
    title?: string;
  } = {},
): SpecPageV04 {
  const panels: SpecPanelV04[] = [...layout.panels]
    .sort((a, b) => a.order - b.order)
    .map((panel, index) => ({
      id: panel.id,
      slotId: null,
      order: index + 1,
      shape: panel.shape,
      ...(panel.frame ? { frame: { ...panel.frame } } : {}),
      ...(panel.role ? { role: panel.role } : {}),
      backgroundMode: "scene" as PanelBackgroundMode,
      subjects: [],
      feedbackPins: [],
      protrusion: null,
    }));

  return parseSpecV04({
    schemaVersion: SPEC_V04_SCHEMA_VERSION,
    coordinateSystem: {
      preset: "width-relative-top-left",
      unit: "page-width",
    },
    ...(options.storySectionId !== undefined
      ? { storySectionId: options.storySectionId }
      : {}),
    page: {
      id: options.pageId ?? layout.source?.pageId ?? "page_1",
      aspectRatio: [...layout.page.aspectRatio],
      height: layout.page.height,
      readingDirection: layout.readingDirection,
      bleedOvershoot: PANEL_BLEED_OVERSHOOT,
    },
    panels,
    balloons: [],
    sfx: [],
    metadata: {
      ...((options.title ?? layout.source?.title)
        ? { title: options.title ?? layout.source?.title }
        : {}),
      generator: "guruguru-manga",
    },
  });
}

/** SPEC v0.4 から純粋幾何・組版ソルバー用の `PageLayout` を取り出す。 */
export function specV04ToPageLayout(spec: SpecPageV04): PageLayout {
  const panels: LayoutPanel[] = [...spec.panels]
    .sort((a, b) => a.order - b.order)
    .map((panel) => ({
      id: panel.id,
      order: panel.order,
      shape: panel.shape,
      frame: panel.frame ? { ...panel.frame } : { ...DEFAULT_PANEL_FRAME },
      ...(panel.role ? { role: panel.role } : {}),
    }));

  return {
    version: 1,
    page: {
      aspectRatio: [...spec.page.aspectRatio],
      height: spec.page.height,
    },
    readingDirection: spec.page.readingDirection,
    panels,
    source: {
      format: "guruguru-layout",
      schemaVersion: spec.schemaVersion,
      ...(spec.metadata?.title ? { title: spec.metadata.title } : {}),
      pageId: spec.page.id,
    },
  };
}

/**
 * ADR-004: 外部テンプレート文字列（`.guruguru-layout.json5` SPEC v0.2 / v0.3 または SPEC v0.4 JSON/JSON5）を
 * `Bun.JSON5.parse` で読み込み、正規化済みの SPEC v0.4 標準オブジェクトへ変換する。
 */
export function parseExternalTemplateJson5(sourceText: string): SpecPageV04 {
  const parsed = Bun.JSON5.parse(sourceText);
  if (
    isJsonObject(parsed) &&
    parsed.schemaVersion === SPEC_V04_SCHEMA_VERSION
  ) {
    return parseSpecV04(parsed);
  }
  const legacyLayout = normalizeGuruguruLayout(parsed);
  return pageLayoutToSpecV04(legacyLayout);
}

// --- ADR-004 ポーン編集ルーティング (txt2img vs SAM3 inpaint) ---

export function bboxIoU(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): number {
  const ix1 = Math.max(a[0], b[0]);
  const iy1 = Math.max(a[1], b[1]);
  const ix2 = Math.min(a[2], b[2]);
  const iy2 = Math.min(a[3], b[3]);
  const interW = Math.max(0, ix2 - ix1);
  const interH = Math.max(0, iy2 - iy1);
  const interArea = interW * interH;
  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const unionArea = areaA + areaB - interArea;
  return unionArea > 0 ? interArea / unionArea : 0;
}

/**
 * ADR-004: ポーンの大幅な位置・サイズ・向き変更は新規 `txt2img` 再生成へ、
 * 位置固定のまま打たれた未解決ダメ出しピンは `SAM3` 局所 `inpaint` へルーティングする。
 */
export function classifyPanelRegenerationRoute(input: {
  previousSubjects: readonly StagePawnV04[];
  nextSubjects: readonly StagePawnV04[];
  feedbackPins: readonly FeedbackPinV04[];
  minStableIoU?: number;
}): "txt2img" | "inpaint" | "noop" {
  const minStableIoU = input.minStableIoU ?? 0.65;
  if (input.previousSubjects.length !== input.nextSubjects.length) {
    return "txt2img";
  }
  const prevById = new Map<string, StagePawnV04>(
    input.previousSubjects.map((pawn) => [pawn.id, pawn]),
  );
  for (const next of input.nextSubjects) {
    const prev = prevById.get(next.id);
    if (!prev) return "txt2img";
    if (prev.castId !== next.castId || prev.variantId !== next.variantId)
      return "txt2img";
    if (prev.facing !== next.facing) return "txt2img";
    if (bboxIoU(prev.bbox, next.bbox) < minStableIoU) return "txt2img";
  }
  const hasActivePins = input.feedbackPins.some((pin) => !pin.resolved);
  return hasActivePins ? "inpaint" : "noop";
}

// --- ADR-005 / ADR-008 キャンバス正規化（約 1MP 予算・64px 倍数スナップ）とポーン BBox 再投影 ---

export interface SnappedCanvasSize {
  widthPx: number;
  heightPx: number;
}

export interface CanvasSnapOptions {
  /** 目標総画素数（既定: 1024 * 1024 = 1,048,576 px ≈ 1MP）。 */
  targetPixels?: number;
  /** 解像度スナップ単位（既定: 64px）。 */
  stepPx?: number;
  /** 短辺の最小ピクセル数（既定: 512px）。 */
  minSidePx?: number;
  /** 長辺の最大ピクセル数（既定: 2048px）。 */
  maxSidePx?: number;
}

function snapToStep(
  value: number,
  step: number,
  min: number,
  max: number,
): number {
  const rounded = Math.round(value / step) * step;
  return Math.min(max, Math.max(min, rounded));
}

/**
 * ADR-005: 極端な縦長・横長・オーバースキャンコマを、約 1MP 予算内・64px 倍数の安全なキャンバス寸法へスナップする。
 */
export function snapPanelCanvasDimensions(
  boxWidth: number,
  boxHeight: number,
  options: CanvasSnapOptions = {},
): SnappedCanvasSize {
  const targetPixels = options.targetPixels ?? 1024 * 1024;
  const stepPx = options.stepPx ?? 64;
  const minSidePx = options.minSidePx ?? 512;
  const maxSidePx = options.maxSidePx ?? 2048;

  const safeW = Math.max(1e-4, boxWidth);
  const safeH = Math.max(1e-4, boxHeight);
  const aspect = safeW / safeH;

  const rawWidth = Math.sqrt(targetPixels * aspect);
  const rawHeight = Math.sqrt(targetPixels / aspect);

  let widthPx = snapToStep(rawWidth, stepPx, minSidePx, maxSidePx);
  let heightPx = snapToStep(rawHeight, stepPx, minSidePx, maxSidePx);

  // 極端なアスペクト比で minSide クランプ後に 1MP 予算を大きく超えた場合、長辺側を予算内に引き戻す。
  const maxBudgetPixels = targetPixels * 1.15;
  if (widthPx * heightPx > maxBudgetPixels) {
    if (widthPx >= heightPx) {
      const adjustedW =
        Math.floor(maxBudgetPixels / heightPx / stepPx) * stepPx;
      widthPx = Math.max(minSidePx, Math.min(maxSidePx, adjustedW));
    } else {
      const adjustedH = Math.floor(maxBudgetPixels / widthPx / stepPx) * stepPx;
      heightPx = Math.max(minSidePx, Math.min(maxSidePx, adjustedH));
    }
  }

  return { widthPx, heightPx };
}

/**
 * ADR-008: `protrusion`（部分ぶち抜き）の `allowedEdges` と `overscanMargin` を反映した
 * コマ生成対象領域 `[x1, y1, x2, y2]`（ページ座標系）を返す。
 */
export function panelGenerationBounds(
  panel: Pick<SpecPanelV04, "shape" | "protrusion">,
): [number, number, number, number] {
  const [bx1, by1, bx2, by2] = panelBounds(panel.shape);
  const protrusion = panel.protrusion;
  if (!protrusion || protrusion.allowedEdges.length === 0) {
    return [bx1, by1, bx2, by2];
  }
  const margin = protrusion.overscanMargin;
  const edges = new Set(protrusion.allowedEdges);
  return [
    edges.has("left") ? bx1 - margin : bx1,
    edges.has("top") ? by1 - margin : by1,
    edges.has("right") ? bx2 + margin : bx2,
    edges.has("bottom") ? by2 + margin : by2,
  ];
}

export interface ProjectedCanvasPawn {
  pawnId: string;
  castId: string;
  facing: BodyFacing8;
  /** 生成キャンバス内での正規化 BBox [0..1, 0..1, 0..1, 0..1]。 */
  normalizedBBox: [number, number, number, number];
  /** 生成キャンバス内での整数ピクセル BBox [x1, y1, x2, y2]。 */
  pixelBBox: [number, number, number, number];
}

/**
 * ADR-005: ページ空間のポーン BBox を、スナップ済み生成キャンバス座標へ再投影する。
 * コマ領域と一切交差しないポーンは `null` を返す。
 */
export function projectPawnToCanvas(
  pawn: Pick<StagePawnV04, "id" | "castId" | "facing" | "bbox">,
  generationBounds: readonly [number, number, number, number],
  canvas: SnappedCanvasSize,
): ProjectedCanvasPawn | null {
  const [gx1, gy1, gx2, gy2] = generationBounds;
  const gw = gx2 - gx1;
  const gh = gy2 - gy1;
  if (!(gw > 0) || !(gh > 0)) return null;

  const nx1 = Math.min(1, Math.max(0, (pawn.bbox[0] - gx1) / gw));
  const ny1 = Math.min(1, Math.max(0, (pawn.bbox[1] - gy1) / gh));
  const nx2 = Math.min(1, Math.max(0, (pawn.bbox[2] - gx1) / gw));
  const ny2 = Math.min(1, Math.max(0, (pawn.bbox[3] - gy1) / gh));

  if (!(nx2 > nx1) || !(ny2 > ny1)) {
    return null;
  }

  const px1 = Math.min(
    canvas.widthPx - 1,
    Math.max(0, Math.floor(nx1 * canvas.widthPx)),
  );
  const py1 = Math.min(
    canvas.heightPx - 1,
    Math.max(0, Math.floor(ny1 * canvas.heightPx)),
  );
  const px2 = Math.min(
    canvas.widthPx,
    Math.max(px1 + 1, Math.ceil(nx2 * canvas.widthPx)),
  );
  const py2 = Math.min(
    canvas.heightPx,
    Math.max(py1 + 1, Math.ceil(ny2 * canvas.heightPx)),
  );

  return {
    pawnId: pawn.id,
    castId: pawn.castId,
    facing: pawn.facing,
    normalizedBBox: [nx1, ny1, nx2, ny2],
    pixelBBox: [px1, py1, px2, py2],
  };
}

// --- ADR-006 非対称プリフライト検証 (agent = ハード制約 / human = 非ブロッキング警告) ---

export interface SpecPreflightDiagnostic {
  code:
    | "degenerate-panel-area"
    | "closeup-crowding"
    | "balloon-unplaced"
    | "balloon-layout-warning"
    | "balloon-sfx-overlap"
    | "balloon-face-overlap"
    | "balloon-overlap"
    | "balloon-tail-speaker-mismatch"
    | "balloon-reading-order-reversal"
    | "rtl-speaker-order-inversion"
    | "panel-overcrowded"
    | "sfx-subject-nudged"
    | "sfx-overcrowding"
    | "mixed-system-writing-mode"
    | "protrusion-shallow-neighbor-overlap"
    | "protrusion-neighbor-subject-overlap"
    | "monotonous-page-staging"
    | "closeup-fullbody-mismatch";
  severity: "error" | "warning";
  panelId: string;
  balloonId?: string;
  message: string;
  hint?: string;
  details?: Record<string, unknown>;
}

const MIN_VALID_PANEL_AREA = 0.003;

/**
 * ADR-006 非対称プリフライト検証:
 * - 幾何退化（極小面積コマ）は常に `error`。
 * - 「クローズアップコマは原則 1 人のみ」等の過密防止ルールは、
 *   `actor === "agent"`（自動ネーム生成）時は `error`（ハード制約）、
 *   `actor === "human"`（GUI 編集）時は非ブロッキングの `warning` とする。
 */
export function validateSpecV04Preflight(
  spec: SpecPageV04,
  actor: "agent" | "human",
): { ok: boolean; diagnostics: SpecPreflightDiagnostic[] } {
  const diagnostics: SpecPreflightDiagnostic[] = [];

  for (const panel of spec.panels) {
    let area: number;
    if (panel.shape.type === "polygon") {
      area = polygonArea(panel.shape.points);
    } else if (panel.shape.type === "ellipse") {
      area = Math.PI * panel.shape.radius[0] * panel.shape.radius[1];
    } else {
      const [x1, y1, x2, y2] = panelBounds(panel.shape);
      area = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    }
    if (area < MIN_VALID_PANEL_AREA) {
      diagnostics.push({
        code: "degenerate-panel-area",
        severity: "error",
        panelId: panel.id,
        message: `Panel "${panel.id}" area (${area.toFixed(5)}) is below minimum (${MIN_VALID_PANEL_AREA})`,
        hint: `Panel "${panel.id}" is too small (area ${area.toFixed(5)} < ${MIN_VALID_PANEL_AREA}). Widen the panel, adjust split coordinates, or choose a standard preset via "bun run cli presets".`,
        details: { area, minArea: MIN_VALID_PANEL_AREA },
      });
    }

    if (panel.shotScale === "closeup" && panel.subjects.length > 1) {
      diagnostics.push({
        code: "closeup-crowding",
        severity: actor === "agent" ? "error" : "warning",
        panelId: panel.id,
        message: `Closeup panel "${panel.id}" contains ${panel.subjects.length} subjects (recommended: 1)`,
        hint: `shotScale="closeup" allows at most 1 StagePawn when actor="agent". Run 'bun run cli update-panel --project <projectId> --page <pageId> --panel ${panel.id} --shot-scale medium --expected-version <v>' (or 'wide'), or keep only 1 pawn in the panel.`,
        details: {
          shotScale: panel.shotScale,
          subjectCount: panel.subjects.length,
          maxSubjectsForAgent: 1,
        },
      });
    }

    // クローズアップ指定なのに全身細長ポーンがそのまま置かれ crop も無い構図ミスマッチ警告
    if (
      panel.shotScale === "closeup" &&
      !panel.crop &&
      panel.subjects.length === 1
    ) {
      const [, by1, , by2] = panelBounds(panel.shape);
      const panelH = Math.max(1e-4, by2 - by1);
      const pawn = panel.subjects[0]!;
      const pw = Math.max(1e-4, pawn.bbox[2] - pawn.bbox[0]);
      const ph = Math.max(1e-4, pawn.bbox[3] - pawn.bbox[1]);
      if (ph > panelH * 0.72 && pw / ph < 0.45) {
        diagnostics.push({
          code: "closeup-fullbody-mismatch",
          severity: "warning",
          panelId: panel.id,
          message: `Closeup panel "${panel.id}" has a tall full-body pawn aspect (${(pw / ph).toFixed(2)}) covering ${Math.round((ph / panelH) * 100)}% of panel height without crop`,
          hint: "Frame a head/eyes/hand closeup by widening the pawn bbox inside the panel or setting a non-destructive --crop via update-panel.",
          details: {
            pawnAspect: Number((pw / ph).toFixed(3)),
            heightRatio: Number((ph / panelH).toFixed(3)),
          },
        });
      }
    }

    // 部分ぶち抜きオーバースキャンが隣接コマへ中途半端に浅く侵入していないか検査
    if (panel.protrusion) {
      const [gx0, gy0, gx1, gy1] = panelGenerationBounds(panel);
      for (const other of spec.panels) {
        if (other.id === panel.id) continue;
        const [ox0, oy0, ox1, oy1] = panelBounds(other.shape);
        const ovW = Math.max(0, Math.min(gx1, ox1) - Math.max(gx0, ox0));
        const ovH = Math.max(0, Math.min(gy1, oy1) - Math.max(gy0, oy0));
        const depth = Math.min(ovW, ovH);
        if (depth > 0.002 && depth < 0.045) {
          diagnostics.push({
            code: "protrusion-shallow-neighbor-overlap",
            severity: "warning",
            panelId: panel.id,
            message: `Protrusion overscan of "${panel.id}" overlaps neighbor "${other.id}" by only ${depth.toFixed(3)} (shallow sliver risk)`,
            hint: "Keep overscan within the gutter (~0.015–0.025) or commit to a bold intentional overlap (>= 0.06). Rust export also auto-clips shallow neighbor micro-slivers.",
            details: {
              neighborPanelId: other.id,
              overlapDepth: Number(depth.toFixed(4)),
            },
          });
        }
        // Check if protrusion overscan directly overlaps a neighbor panel's staged subject core
        for (const neighborSubj of other.subjects) {
          const [sx0, sy0, sx1, sy1] = neighborSubj.bbox;
          const sArea = Math.max(1e-6, (sx1 - sx0) * (sy1 - sy0));
          const iW = Math.max(0, Math.min(gx1, sx1) - Math.max(gx0, sx0));
          const iH = Math.max(0, Math.min(gy1, sy1) - Math.max(gy0, sy0));
          const overlapRatio = (iW * iH) / sArea;
          if (overlapRatio > 0.1) {
            diagnostics.push({
              code: "protrusion-neighbor-subject-overlap",
              severity: "warning",
              panelId: panel.id,
              message: `Protrusion overscan of "${panel.id}" overlaps ${(overlapRatio * 100).toFixed(0)}% of neighbor "${other.id}" subject "${neighborSubj.castId}"`,
              hint: "Reduce overscanMargin, reposition the breakout pawn horizontally away from the neighbor subject, or move the neighbor subject aside.",
              details: {
                neighborPanelId: other.id,
                neighborCastId: neighborSubj.castId,
                overlapRatio: Number(overlapRatio.toFixed(3)),
              },
            });
          }
        }
      }
    }
  }

  // 擬音の過密配置警告（引き算の原則: 絵だけで音が伝わるコマの過剰な文字貼りを抑制）
  if (spec.panels.length >= 2) {
    const recommendedMaxSfx = Math.max(3, Math.ceil(spec.panels.length * 0.65));
    if (spec.sfx.length > recommendedMaxSfx) {
      diagnostics.push({
        code: "sfx-overcrowding",
        severity: "warning",
        panelId: "",
        message: `Page has ${spec.sfx.length} SFX across ${spec.panels.length} panels (recommended <= ${recommendedMaxSfx})`,
        hint: "Drop redundant SFX where explosions, gunfire, or eye glints already read visually; keep SFX for moments that truly add acoustic contrast.",
        details: {
          sfxCount: spec.sfx.length,
          panelCount: spec.panels.length,
          recommendedMaxSfx,
        },
      });
    }
  }

  // 同一コマ内の話者なしシステム/UI系ボックスの縦書き・横書き混在警告
  const systemModesByPanel = new Map<string, Set<string>>();
  for (const balloon of spec.balloons) {
    if (
      balloon.panelId &&
      !balloon.speakerCastId &&
      (balloon.shape === "roundRect" || balloon.shape === "caption")
    ) {
      const set = systemModesByPanel.get(balloon.panelId) ?? new Set<string>();
      set.add(balloon.writingMode);
      systemModesByPanel.set(balloon.panelId, set);
    }
  }
  for (const [panelId, modes] of systemModesByPanel.entries()) {
    if (modes.size >= 2) {
      diagnostics.push({
        code: "mixed-system-writing-mode",
        severity: "warning",
        panelId,
        message: `Panel "${panelId}" mixes vertical-rl and horizontal-tb system/caption boxes`,
        hint: "Unify writingMode across system/HUD/caption boxes within the same panel (typically horizontal-tb for HUD/system displays or vertical-rl for manga narration).",
      });
    }
  }

  // ページ全体のショット尺・カメラ角度の単調性警告
  if (spec.panels.length >= 4) {
    const definedScales = spec.panels
      .map((p) => p.shotScale)
      .filter((s): s is NonNullable<SpecPanelV04["shotScale"]> => Boolean(s));
    const allSameScale =
      definedScales.length === spec.panels.length &&
      new Set(definedScales).size === 1;
    const frontalEyePanels = spec.panels.filter(
      (p) =>
        p.subjects.length > 0 &&
        p.subjects.every(
          (s) =>
            (s.facing === "S" || s.facing === "SE" || s.facing === "SW") &&
            (s.cameraElevation === undefined || s.cameraElevation === "eye"),
        ),
    ).length;
    if (allSameScale || frontalEyePanels >= 4) {
      diagnostics.push({
        code: "monotonous-page-staging",
        severity: "warning",
        panelId: "",
        message: allSameScale
          ? `All ${spec.panels.length} panels share the same shotScale ("${definedScales[0]}")`
          : `${frontalEyePanels} of ${spec.panels.length} panels use eye-level frontal staging (S/SE/SW)`,
        hint: "Mix wide/establishing cuts with closeup eye/hand inserts and vary facing (E/W/N) or cameraElevation (low/high) for cinematic pacing.",
        details: {
          allSameScale,
          frontalEyePanels,
          panelCount: spec.panels.length,
        },
      });
    }
  }

  const hasErrors = diagnostics.some((d) => d.severity === "error");
  return { ok: !hasErrors, diagnostics };
}
