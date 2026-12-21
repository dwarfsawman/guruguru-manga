/**
 * ADR-001 / ADR-005 / ADR-007 プロバイダ抽象契約（`Round`・SQLite 非依存）。
 *
 * 1. `ImageGenerationProvider`:
 *    ComfyUI の分岐なし固定 4 グラフ（`flux3_bbox_gen`, `flux3_inpaint`, `sam3_detect`, `birefnet_cutout`）に 1 対 1 対応する契約。
 * 2. `DecisionProvider`:
 *    `gemini-decision-2` / `jev-1.16.0` を `noul` / `choice` / `score` バッチ質問で統一呼び出し・`--compare` 並列比較するための契約。
 */
import type { CompiledReferenceEntry } from "../../shared/domain";
import type {
  ProjectedCanvasPawn,
  SnappedCanvasSize,
} from "../../shared/specV04";

// --- ComfyUI 固定 4 グラフ契約 (ADR-005) ---

export const FIXED_COMFY_GRAPHS = [
  "flux3_bbox_gen",
  "flux3_inpaint",
  "sam3_detect",
  "birefnet_cutout",
] as const;
export type FixedComfyGraphId = (typeof FIXED_COMFY_GRAPHS)[number];

export interface ImageProviderCapabilities {
  providerId: string;
  displayName: string;
  supportedGraphs: readonly FixedComfyGraphId[];
  maxReferenceImages: number;
  checkedAt: string;
}

export interface Flux3BBoxGenRequest {
  slotId: string;
  prompt: string;
  negativePrompt?: string;
  canvas: SnappedCanvasSize;
  /** ADR-006: 最大 10 枚にコンパイル済みの参照画像列。 */
  references: readonly CompiledReferenceEntry[];
  /** ADR-005: 生成キャンバス座標へ再投影済みの 2D ステージポーン列。 */
  pawns: readonly ProjectedCanvasPawn[];
  seed: number;
  steps?: number;
}

export interface Flux3InpaintRequest {
  slotId: string;
  sourceImagePath: string;
  maskImagePath: string;
  prompt: string;
  denoise?: number;
  seed: number;
  steps?: number;
}

export interface Sam3DetectRequest {
  slotId: string;
  sourceImagePath: string;
  /** 検出ターゲット名詞（例: "hand", "face", "text", "person"）。 */
  targetNoun: string;
  /** 対象ポーンのキャンバス内制限ピクセル BBox [x1, y1, x2, y2]（省略時はキャンバス全体）。 */
  restrictPixelBBox?: readonly [number, number, number, number];
}

export interface BiRefNetCutoutRequest {
  slotId: string;
  sourceImagePath: string;
}

export interface GeneratedImageArtifact {
  pngBytes: Uint8Array;
  filename: string;
  seed: number;
  graphId: FixedComfyGraphId;
}

export interface Sam3DetectResult {
  maskPngBytes: Uint8Array;
  /** 検出領域のキャンバス正規化 BBox [x1, y1, x2, y2]（未検出時は null）。 */
  detectedNormalizedBBox: [number, number, number, number] | null;
  /** コマキャンバス全体に対するマスク面積比 (0..1)。ADR-007 の妥当面積ゲート（例: 1%〜45%）に使う。 */
  maskAreaRatio: number;
}

export interface BiRefNetCutoutResult {
  foregroundRgbaPngBytes: Uint8Array;
  alphaMaskPngBytes: Uint8Array;
}

export interface ImageGenerationProvider {
  readonly id: string;
  getCapabilities(): Promise<ImageProviderCapabilities>;
  generatePanelBBox(req: Flux3BBoxGenRequest): Promise<GeneratedImageArtifact>;
  inpaintRegion(req: Flux3InpaintRequest): Promise<GeneratedImageArtifact>;
  detectSam3(req: Sam3DetectRequest): Promise<Sam3DetectResult>;
  cutoutBiRefNet(req: BiRefNetCutoutRequest): Promise<BiRefNetCutoutResult>;
  interruptAll?(): Promise<void>;
}

/**
 * ADR-007: `sam3_detect` の返却マスク面積比が局所 Inpaint に妥当な範囲（既定: 1%〜45%）に収まるか判定する。
 */
export function isSam3MaskAreaAcceptable(
  maskAreaRatio: number,
  bounds: { minRatio?: number; maxRatio?: number } = {},
): boolean {
  const minRatio = bounds.minRatio ?? 0.01;
  const maxRatio = bounds.maxRatio ?? 0.45;
  return (
    Number.isFinite(maskAreaRatio) &&
    maskAreaRatio >= minRatio &&
    maskAreaRatio <= maxRatio
  );
}

// --- プラガブル DecisionProvider 契約 (ADR-007) ---

export const DECISION_MODEL_IDS = ["gemini-decision-2", "jev-1.16.0"] as const;
export type DecisionModelId =
  (typeof DECISION_MODEL_IDS)[number] | (string & {});

export interface DecisionNoulQuestion {
  type: "noul";
  instructions: string;
  /** 低確率だった場合に `sam3_detect` へ直接渡す修復ターゲット名詞（例: "hand", "face", "text"）。 */
  repairTargetNoun?: string;
}

export interface DecisionChoiceQuestion {
  type: "choice";
  instructions: string;
  options: Record<string, string>;
}

export interface DecisionScoreQuestion {
  type: "score";
  instructions: string;
  /** 順序付きルーブリック段階（低→高）。 */
  rubricLevels: readonly string[];
  repairTargetNoun?: string;
}

export type DecisionQuestion =
  DecisionNoulQuestion | DecisionChoiceQuestion | DecisionScoreQuestion;

export interface DecisionImageInput {
  label: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  bytes: Uint8Array;
}

export interface DecisionBatchRequest {
  model?: DecisionModelId;
  textContext: string;
  images?: readonly DecisionImageInput[];
  questions: Record<string, DecisionQuestion>;
}

export interface DecisionNoulAnswer {
  type: "noul";
  /** Yes の較正済み確率 [0, 1]。 */
  yesProbability: number;
  confidence: number;
}

export interface DecisionChoiceAnswer {
  type: "choice";
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
}

export interface DecisionScoreAnswer {
  type: "score";
  /** [0, 1] に正規化された期待スコア。 */
  normalizedScore: number;
  confidence: number;
  levelProbabilities: number[];
}

export type DecisionAnswer =
  DecisionNoulAnswer | DecisionChoiceAnswer | DecisionScoreAnswer;

export interface DecisionBatchResponse {
  providerId: string;
  model: DecisionModelId;
  latencyMs: number;
  answers: Record<string, DecisionAnswer>;
}

/** モデルごとの確率分布差を吸収するための採否しきい値プロファイル（ADR-007）。 */
export interface DecisionThresholdProfile {
  model: DecisionModelId;
  minNoulPassProbability: number;
  minOverallAuditScore: number;
}

export const DEFAULT_DECISION_THRESHOLDS: Record<
  string,
  DecisionThresholdProfile
> = {
  "gemini-decision-2": {
    model: "gemini-decision-2",
    minNoulPassProbability: 0.72,
    minOverallAuditScore: 0.75,
  },
  "jev-1.16.0": {
    model: "jev-1.16.0",
    minNoulPassProbability: 0.64,
    minOverallAuditScore: 0.68,
  },
};

export interface DecisionProvider {
  readonly id: string;
  readonly defaultModel: DecisionModelId;
  evaluate(req: DecisionBatchRequest): Promise<DecisionBatchResponse>;
}

export interface DecisionComparisonRecord {
  questionId: string;
  primary: DecisionAnswer | undefined;
  secondary: DecisionAnswer | undefined;
  /** noul または score の場合の確率/スコア絶対差。 */
  numericDelta: number | null;
}

export interface DecisionCompareResult {
  primary: DecisionBatchResponse;
  secondary: DecisionBatchResponse;
  comparisons: DecisionComparisonRecord[];
}
