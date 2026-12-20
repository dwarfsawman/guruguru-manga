/**
 * プロバイダレジストリおよび ADR-007 `--compare` 並列判定ヘルパ。
 */
import { ComfyImageProvider } from "./comfyProvider";
import {
  GeminiDecisionProvider,
  JevDecisionProvider,
} from "./decisionProviders";
import { createFakeDecisionProvider, fakeImageProvider } from "./fakeProvider";
import type {
  DecisionAnswer,
  DecisionBatchRequest,
  DecisionCompareResult,
  DecisionComparisonRecord,
  DecisionModelId,
  DecisionProvider,
  ImageGenerationProvider,
} from "./types";

const imageProviders = new Map<string, ImageGenerationProvider>([
  [fakeImageProvider.id, fakeImageProvider],
  ["comfy", new ComfyImageProvider()],
]);

const decisionProviders = new Map<string, DecisionProvider>([
  ["fake:gemini-decision-2", createFakeDecisionProvider("gemini-decision-2")],
  ["fake:jev-1.16.0", createFakeDecisionProvider("jev-1.16.0")],
  ["gemini-decision-2", new GeminiDecisionProvider()],
  ["jev-1.16.0", new JevDecisionProvider()],
]);

export function registerImageProvider(provider: ImageGenerationProvider): void {
  imageProviders.set(provider.id, provider);
}

export function getImageProvider(id: string): ImageGenerationProvider {
  const provider = imageProviders.get(id);
  if (!provider) {
    throw new Error(`Unknown ImageGenerationProvider "${id}"`);
  }
  return provider;
}

export function registerDecisionProvider(
  key: string,
  provider: DecisionProvider,
): void {
  decisionProviders.set(key, provider);
}

export function getDecisionProvider(key: string): DecisionProvider {
  const provider = decisionProviders.get(key);
  if (!provider) {
    throw new Error(`Unknown DecisionProvider "${key}"`);
  }
  return provider;
}

/**
 * モデル ID (`gemini-decision-2` / `jev-1.16.0`) に対し、
 * API キー設定状況または明示 `useFake` フラグに従って適切なプロバイダを解決する。
 */
export function resolveDecisionProvider(
  model: DecisionModelId = "gemini-decision-2",
  useFake = false,
): DecisionProvider {
  if (useFake) {
    const fakeKey = `fake:${model}`;
    return decisionProviders.get(fakeKey) ?? createFakeDecisionProvider(model);
  }
  const exact = decisionProviders.get(model);
  if (exact) return exact;
  return (
    decisionProviders.get(`fake:${model}`) ?? createFakeDecisionProvider(model)
  );
}

function scalarValueOf(answer: DecisionAnswer | undefined): number | null {
  if (!answer) return null;
  if (answer.type === "noul") return answer.yesProbability;
  if (answer.type === "score") return answer.normalizedScore;
  return null;
}

/**
 * ADR-007 `--compare` モード:
 * 同一入力に対して 2 つの Decision モデル（例: `gemini-decision-2` と `jev-1.16.0`）を並列評価し、
 * 各質問の確率・スコア差分を並べて返す。
 */
export async function compareDecisionProviders(
  req: Omit<DecisionBatchRequest, "model">,
  primary: { provider: DecisionProvider; model: DecisionModelId },
  secondary: { provider: DecisionProvider; model: DecisionModelId },
): Promise<DecisionCompareResult> {
  const [primaryRes, secondaryRes] = await Promise.all([
    primary.provider.evaluate({ ...req, model: primary.model }),
    secondary.provider.evaluate({ ...req, model: secondary.model }),
  ]);

  const comparisons: DecisionComparisonRecord[] = Object.keys(
    req.questions,
  ).map((questionId) => {
    const a = primaryRes.answers[questionId];
    const b = secondaryRes.answers[questionId];
    const sa = scalarValueOf(a);
    const sb = scalarValueOf(b);
    return {
      questionId,
      primary: a,
      secondary: b,
      numericDelta: sa !== null && sb !== null ? Math.abs(sa - sb) : null,
    };
  });

  return {
    primary: primaryRes,
    secondary: secondaryRes,
    comparisons,
  };
}
