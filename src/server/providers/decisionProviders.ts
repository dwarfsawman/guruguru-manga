/**
 * ADR-007: プラガブル `DecisionProvider` 実 API 実装:
 * - `GeminiDecisionProvider`: Google Gemini Decisions API (`POST /v1beta/decisions`, `gemini-decision-2`)
 * - `JevDecisionProvider`: TypeSafe AI LTSafe Decision API (`POST /v1/decisions`, `jev-1.16.0`)
 *
 * いずれも `fetchFn` 注入可能な設計により、実 API キーがあればライブ評価でき、
 * 単体テストではネットワークなしで HTTP リクエスト／レスポンスの較正変換を厳密検証できる。
 */
import type {
  DecisionAnswer,
  DecisionBatchRequest,
  DecisionBatchResponse,
  DecisionModelId,
  DecisionProvider,
  DecisionQuestion,
} from "./types";

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function serializeQuestions(
  questions: Record<string, DecisionQuestion>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [id, q] of Object.entries(questions)) {
    if (q.type === "noul") {
      out[id] = {
        type: "noul",
        instructions: q.instructions,
      };
    } else if (q.type === "choice") {
      out[id] = {
        type: "choice",
        instructions: q.instructions,
        criteria: q.options,
      };
    } else {
      out[id] = {
        type: "score",
        instructions: q.instructions,
        criteria: [...q.rubricLevels],
      };
    }
  }
  return out;
}

function parseDecisionAnswers(
  rawAnswers: Record<string, Record<string, unknown>>,
  questions: Record<string, DecisionQuestion>,
): Record<string, DecisionAnswer> {
  const answers: Record<string, DecisionAnswer> = {};
  for (const [id, q] of Object.entries(questions)) {
    const raw = rawAnswers[id];
    if (!raw) continue;
    if (q.type === "noul") {
      const prob = Number(
        raw.noul ?? raw.yesProbability ?? raw.probability ?? 0,
      );
      const confidence = Number(raw.confidence ?? Math.max(prob, 1 - prob));
      answers[id] = {
        type: "noul",
        yesProbability: Math.max(0, Math.min(1, prob)),
        confidence: Math.max(0, Math.min(1, confidence)),
      };
    } else if (q.type === "choice") {
      const probsRaw = (raw.probabilities ?? {}) as Record<string, number>;
      const probabilities: Record<string, number> = {};
      for (const [k, v] of Object.entries(probsRaw)) {
        probabilities[k] = Number(v);
      }
      const choice =
        typeof raw.choice === "string"
          ? raw.choice
          : (Object.keys(probabilities)[0] ?? Object.keys(q.options)[0] ?? "");
      const confidence = Number(raw.confidence ?? probabilities[choice] ?? 0);
      answers[id] = {
        type: "choice",
        choice,
        confidence: Math.max(0, Math.min(1, confidence)),
        probabilities,
      };
    } else {
      const levelCount = Math.max(2, q.rubricLevels.length);
      const rawScore = Number(raw.score ?? raw.normalizedScore ?? 0);
      // Gemini/TypeSafe score returns expected index in [0, levelCount - 1]; normalize to [0, 1]
      const normalizedScore =
        raw.normalizedScore !== undefined
          ? Math.max(0, Math.min(1, Number(raw.normalizedScore)))
          : Math.max(0, Math.min(1, rawScore / (levelCount - 1)));
      const probsObj = raw.probabilities as
        Record<string, number> | number[] | undefined;
      const levelProbabilities: number[] = Array.isArray(probsObj)
        ? probsObj.map(Number)
        : q.rubricLevels.map((_, idx) =>
            Number(
              (probsObj as Record<string, number> | undefined)?.[String(idx)] ??
                0,
            ),
          );
      const confidence = Number(raw.confidence ?? 0.5);
      answers[id] = {
        type: "score",
        normalizedScore,
        confidence: Math.max(0, Math.min(1, confidence)),
        levelProbabilities,
      };
    }
  }
  return answers;
}

export interface GeminiDecisionProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  defaultModel?: DecisionModelId;
  imageResolution?: "low" | "medium" | "high" | "ultra_high";
  fetchFn?: typeof fetch;
}

export class GeminiDecisionProvider implements DecisionProvider {
  readonly id = "gemini-decision";
  readonly defaultModel: DecisionModelId;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly imageResolution: "low" | "medium" | "high" | "ultra_high";
  private readonly fetchFn: typeof fetch;

  constructor(options: GeminiDecisionProviderOptions = {}) {
    this.defaultModel = options.defaultModel ?? "gemini-decision-2";
    this.apiKey = options.apiKey ?? process.env.GEMINI_API_KEY ?? "";
    this.baseUrl = (
      options.baseUrl ??
      process.env.GEMINI_API_BASE_URL ??
      "https://generativelanguage.googleapis.com"
    ).replace(/\/+$/, "");
    this.imageResolution = options.imageResolution ?? "high";
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async evaluate(req: DecisionBatchRequest): Promise<DecisionBatchResponse> {
    if (!this.apiKey) {
      throw new Error(
        "GEMINI_API_KEY is not configured for GeminiDecisionProvider",
      );
    }
    const model = req.model ?? this.defaultModel;
    const inputBlocks: Array<Record<string, unknown>> = [
      { type: "text", text: req.textContext },
    ];
    for (const img of req.images ?? []) {
      inputBlocks.push({
        type: "text",
        text: `[Image: ${img.label}]`,
      });
      inputBlocks.push({
        type: "image",
        data: toBase64(img.bytes),
        mime_type: img.mimeType,
        resolution: this.imageResolution,
      });
    }

    const started = performance.now();
    const res = await this.fetchFn(`${this.baseUrl}/v1beta/decisions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": this.apiKey,
      },
      body: JSON.stringify({
        model,
        input: inputBlocks,
        questions: serializeQuestions(req.questions),
      }),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(
        `Gemini Decisions API failed (${res.status}): ${text.slice(0, 500)}`,
      );
    }
    const parsed = JSON.parse(text) as {
      answers?: Record<string, Record<string, unknown>>;
    };
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    return {
      providerId: this.id,
      model,
      latencyMs,
      answers: parseDecisionAnswers(parsed.answers ?? {}, req.questions),
    };
  }
}

export interface JevDecisionProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  defaultModel?: DecisionModelId;
  /** ADR-007: `jev-1.16.0` の画像入力（試験的 Danger-Zone）を送信するか。 */
  allowExperimentalVision?: boolean;
  fetchFn?: typeof fetch;
}

export class JevDecisionProvider implements DecisionProvider {
  readonly id = "jev-decision";
  readonly defaultModel: DecisionModelId;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly allowExperimentalVision: boolean;
  private readonly fetchFn: typeof fetch;

  constructor(options: JevDecisionProviderOptions = {}) {
    this.defaultModel = options.defaultModel ?? "jev-1.16.0";
    this.apiKey =
      options.apiKey ??
      process.env.JEV_API_KEY ??
      process.env.TYPESAFE_API_KEY ??
      "";
    this.baseUrl = (
      options.baseUrl ??
      process.env.JEV_API_BASE_URL ??
      "https://api.typesafe.ai"
    ).replace(/\/+$/, "");
    this.allowExperimentalVision = options.allowExperimentalVision ?? true;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async evaluate(req: DecisionBatchRequest): Promise<DecisionBatchResponse> {
    if (!this.apiKey) {
      throw new Error(
        "JEV_API_KEY (or TYPESAFE_API_KEY) is not configured for JevDecisionProvider",
      );
    }
    const model = req.model ?? this.defaultModel;
    const wireModel = model === "jev-1.16.0" ? "typesafe/jev-1.16.0" : model;

    const inputBlocks: Array<Record<string, unknown>> = [
      { type: "text", text: req.textContext },
    ];
    if (this.allowExperimentalVision) {
      for (const img of req.images ?? []) {
        inputBlocks.push({
          type: "image",
          label: img.label,
          mime_type: img.mimeType,
          data: toBase64(img.bytes),
        });
      }
    }

    const started = performance.now();
    const res = await this.fetchFn(`${this.baseUrl}/v1/decisions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: wireModel,
        input: inputBlocks,
        questions: serializeQuestions(req.questions),
      }),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(
        `JEV Decisions API failed (${res.status}): ${text.slice(0, 500)}`,
      );
    }
    const parsed = JSON.parse(text) as {
      answers?: Record<string, Record<string, unknown>>;
    };
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    return {
      providerId: this.id,
      model,
      latencyMs,
      answers: parseDecisionAnswers(parsed.answers ?? {}, req.questions),
    };
  }
}
