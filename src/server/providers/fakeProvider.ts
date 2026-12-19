/**
 * GPU・外部 API なしの CI / ローカル単体テスト用モックプロバイダ（ADR-005 / ADR-007）。
 *
 * - `fakeImageProvider`: デコード可能な最小 PNG バイト列を返し、SAM3 検出結果やエラーもプログラム可能。
 * - `fakeDecisionProvider`: `gemini-decision-2` / `jev-1.16.0` の較正済み確率応答を決定論的に模擬。
 */
import {
  FIXED_COMFY_GRAPHS,
  type BiRefNetCutoutRequest,
  type BiRefNetCutoutResult,
  type DecisionAnswer,
  type DecisionBatchRequest,
  type DecisionBatchResponse,
  type DecisionModelId,
  type DecisionProvider,
  type Flux3BBoxGenRequest,
  type Flux3InpaintRequest,
  type GeneratedImageArtifact,
  type ImageGenerationProvider,
  type ImageProviderCapabilities,
  type Sam3DetectRequest,
  type Sam3DetectResult,
} from "./types";

/** デコード可能な 1x1 透過/白 PNG バイト列。 */
export const MINIMAL_VALID_PNG_BYTES = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==",
    "base64",
  ),
);

export interface FakeProviderState {
  sam3Overrides: Map<string, Sam3DetectResult>;
  decisionOverrides: Map<string, Record<string, DecisionAnswer>>;
  callLog: Array<{
    kind: string;
    slotId?: string;
    model?: string;
    targetNoun?: string;
  }>;
}

const state: FakeProviderState = {
  sam3Overrides: new Map(),
  decisionOverrides: new Map(),
  callLog: [],
};

export function resetFakeProviders(): void {
  state.sam3Overrides.clear();
  state.decisionOverrides.clear();
  state.callLog.length = 0;
}

export function programFakeSam3Result(
  targetNoun: string,
  result: Sam3DetectResult,
): void {
  state.sam3Overrides.set(targetNoun, result);
}

export function programFakeDecisionAnswers(
  model: DecisionModelId,
  answers: Record<string, DecisionAnswer>,
): void {
  state.decisionOverrides.set(model, answers);
}

export function getFakeProviderCallLog(): ReadonlyArray<{
  kind: string;
  slotId?: string;
  model?: string;
  targetNoun?: string;
}> {
  return state.callLog;
}

export const fakeImageProvider: ImageGenerationProvider = {
  id: "fake",

  async getCapabilities(): Promise<ImageProviderCapabilities> {
    return {
      providerId: "fake",
      displayName: "Fake ComfyUI 4-Graph Provider",
      supportedGraphs: FIXED_COMFY_GRAPHS,
      maxReferenceImages: 10,
      checkedAt: "2026-12-19T00:00:00.000Z",
    };
  },

  async generatePanelBBox(
    req: Flux3BBoxGenRequest,
  ): Promise<GeneratedImageArtifact> {
    state.callLog.push({ kind: "flux3_bbox_gen", slotId: req.slotId });
    return {
      pngBytes: MINIMAL_VALID_PNG_BYTES,
      filename: `${req.slotId}_txt2img_${req.seed}.png`,
      seed: req.seed,
      graphId: "flux3_bbox_gen",
    };
  },

  async inpaintRegion(
    req: Flux3InpaintRequest,
  ): Promise<GeneratedImageArtifact> {
    state.callLog.push({ kind: "flux3_inpaint", slotId: req.slotId });
    return {
      pngBytes: MINIMAL_VALID_PNG_BYTES,
      filename: `${req.slotId}_inpaint_${req.seed}.png`,
      seed: req.seed,
      graphId: "flux3_inpaint",
    };
  },

  async detectSam3(req: Sam3DetectRequest): Promise<Sam3DetectResult> {
    state.callLog.push({
      kind: "sam3_detect",
      slotId: req.slotId,
      targetNoun: req.targetNoun,
    });
    const override = state.sam3Overrides.get(req.targetNoun);
    if (override) return override;
    return {
      maskPngBytes: MINIMAL_VALID_PNG_BYTES,
      detectedNormalizedBBox: [0.25, 0.15, 0.55, 0.45],
      maskAreaRatio: 0.09,
    };
  },

  async cutoutBiRefNet(
    req: BiRefNetCutoutRequest,
  ): Promise<BiRefNetCutoutResult> {
    state.callLog.push({ kind: "birefnet_cutout", slotId: req.slotId });
    return {
      foregroundRgbaPngBytes: MINIMAL_VALID_PNG_BYTES,
      alphaMaskPngBytes: MINIMAL_VALID_PNG_BYTES,
    };
  },
};

export function createFakeDecisionProvider(
  defaultModel: DecisionModelId = "gemini-decision-2",
): DecisionProvider {
  return {
    id: `fake-decision:${defaultModel}`,
    defaultModel,

    async evaluate(req: DecisionBatchRequest): Promise<DecisionBatchResponse> {
      const model = req.model ?? defaultModel;
      state.callLog.push({ kind: "decision_evaluate", model });
      const programmed = state.decisionOverrides.get(model) ?? {};
      const answers: Record<string, DecisionAnswer> = {};

      for (const [questionId, question] of Object.entries(req.questions)) {
        if (programmed[questionId]) {
          answers[questionId] = programmed[questionId]!;
          continue;
        }
        if (question.type === "noul") {
          answers[questionId] = {
            type: "noul",
            yesProbability: 0.9,
            confidence: 0.9,
          };
        } else if (question.type === "choice") {
          const keys = Object.keys(question.options);
          const first = keys[0] ?? "default";
          const probabilities: Record<string, number> = {};
          keys.forEach((key, idx) => {
            probabilities[key] = idx === 0 ? 1 : 0;
          });
          answers[questionId] = {
            type: "choice",
            choice: first,
            confidence: 1,
            probabilities,
          };
        } else {
          const count = Math.max(1, question.rubricLevels.length);
          const levelProbabilities = question.rubricLevels.map((_, idx) =>
            idx === count - 1 ? 1 : 0,
          );
          answers[questionId] = {
            type: "score",
            normalizedScore: 1,
            confidence: 1,
            levelProbabilities,
          };
        }
      }

      return {
        providerId: `fake-decision:${model}`,
        model,
        latencyMs: 1,
        answers,
      };
    },
  };
}
