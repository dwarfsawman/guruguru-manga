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
  /** OpenRouter `/api/v1/decisions` モードを明示指定（省略時は `OPENROUTER_API_KEY` / URL から自動判定）。 */
  useOpenRouter?: boolean;
  /** ADR-007: `jev-1.16.0` の画像入力（試験的 Danger-Zone）を送信するか。 */
  allowExperimentalVision?: boolean;
  fetchFn?: typeof fetch;
}

async function normalizeImageDimsForJev(
  bytes: Uint8Array,
  mimeType: "image/png" | "image/jpeg" | "image/webp",
  minSidePx = 512,
  maxSidePx = 1280,
  maxAspect = 2.2,
): Promise<{
  bytes: Uint8Array;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  dims: string;
}> {
  try {
    const meta = await new Bun.Image(bytes).metadata();
    const w = meta.width ?? 0;
    const h = meta.height ?? 0;
    if (w > 4 && h > 4) {
      let tw = w;
      let th = h;
      if (Math.max(tw, th) > maxSidePx) {
        const s = maxSidePx / Math.max(tw, th);
        tw = Math.round(tw * s);
        th = Math.round(th * s);
      }
      if (tw > th && tw / Math.max(1, th) > maxAspect) {
        th = Math.ceil(tw / maxAspect);
      } else if (th > tw && th / Math.max(1, tw) > maxAspect) {
        tw = Math.ceil(th / maxAspect);
      }
      if (Math.min(tw, th) < minSidePx) {
        const s = minSidePx / Math.min(tw, th);
        tw = Math.min(maxSidePx, Math.round(tw * s));
        th = Math.min(maxSidePx, Math.round(th * s));
      }
      if (tw !== w || th !== h) {
        const resized = await new Bun.Image(bytes)
          .resize(tw, th, { fit: "fill" })
          .png()
          .bytes();
        return {
          bytes: resized,
          mimeType: "image/png",
          dims: `${w}x${h}->${tw}x${th}`,
        };
      }
      return { bytes, mimeType, dims: `${w}x${h}` };
    }
  } catch {
    // Keep raw bytes for synthetic mock buffers
  }
  return { bytes, mimeType, dims: "raw" };
}

export class JevDecisionProvider implements DecisionProvider {
  readonly id = "jev-decision";
  readonly defaultModel: DecisionModelId;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly useOpenRouter: boolean;
  private readonly allowExperimentalVision: boolean;
  private readonly fetchFn: typeof fetch;

  constructor(options: JevDecisionProviderOptions = {}) {
    this.defaultModel = options.defaultModel ?? "jev-1.16.0";
    const explicitDirectKey =
      process.env.JEV_API_KEY ?? process.env.TYPESAFE_API_KEY;
    const openRouterKey = process.env.OPENROUTER_API_KEY;
    this.apiKey = options.apiKey ?? explicitDirectKey ?? openRouterKey ?? "";

    const rawBaseUrl = options.baseUrl ?? process.env.JEV_API_BASE_URL;
    this.useOpenRouter = Boolean(
      options.useOpenRouter ??
      (rawBaseUrl
        ? rawBaseUrl.includes("openrouter.ai")
        : !explicitDirectKey && Boolean(openRouterKey)),
    );
    this.baseUrl = (
      rawBaseUrl ??
      (this.useOpenRouter
        ? "https://openrouter.ai/api"
        : "https://api.typesafe.ai")
    ).replace(/\/+$/, "");
    this.allowExperimentalVision = options.allowExperimentalVision ?? true;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async evaluate(req: DecisionBatchRequest): Promise<DecisionBatchResponse> {
    if (!this.apiKey) {
      throw new Error(
        "OPENROUTER_API_KEY, JEV_API_KEY, or TYPESAFE_API_KEY is not configured for JevDecisionProvider",
      );
    }
    const model = req.model ?? this.defaultModel;
    const started = performance.now();

    let payload: Record<string, unknown>;
    const sentImageDims: string[] = [];
    if (this.useOpenRouter) {
      const wireModel = model === "jev-1.16.0" ? "typesafe/jev-1.16" : model;
      const images = this.allowExperimentalVision ? (req.images ?? []) : [];
      let state: string | Array<Record<string, unknown>>;
      if (images.length > 0) {
        const blocks: Array<Record<string, unknown>> = [
          { type: "text", text: req.textContext },
        ];
        for (const img of images) {
          const normalized = await normalizeImageDimsForJev(
            img.bytes,
            img.mimeType,
          );
          sentImageDims.push(normalized.dims);
          blocks.push({
            type: "image_url",
            image_url: {
              url: `data:${normalized.mimeType};base64,${toBase64(normalized.bytes)}`,
            },
          });
        }
        state = blocks;
      } else {
        state = req.textContext;
      }
      payload = {
        model: wireModel,
        state,
        questions: serializeQuestions(req.questions),
      };
    } else {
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
      payload = {
        model: wireModel,
        input: inputBlocks,
        questions: serializeQuestions(req.questions),
      };
    }

    const res = await this.fetchFn(`${this.baseUrl}/v1/decisions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    if (!res.ok) {
      const dimsNote =
        sentImageDims.length > 0
          ? ` [imageDims=${sentImageDims.join(",")}]`
          : "";
      throw new Error(
        `JEV Decisions API failed (${res.status})${dimsNote}: ${text.slice(0, 500)}`,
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
