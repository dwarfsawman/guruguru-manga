import { beforeEach, describe, expect, test } from "bun:test";
import { JevDecisionProvider } from "./decisionProviders";
import {
  createFakeDecisionProvider,
  getFakeProviderCallLog,
  programFakeDecisionAnswers,
  programFakeSam3Result,
  resetFakeProviders,
} from "./fakeProvider";
import {
  compareDecisionProviders,
  getDecisionProvider,
  getImageProvider,
} from "./registry";
import { FIXED_COMFY_GRAPHS, isSam3MaskAreaAcceptable } from "./types";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

describe("ADR-005 / ADR-007 provider contracts & fakeProvider", () => {
  beforeEach(() => {
    resetFakeProviders();
  });

  test("fakeImageProvider supports all 4 fixed ComfyUI graphs and emits valid PNG bytes", async () => {
    const provider = getImageProvider("fake");
    const caps = await provider.getCapabilities();
    expect(caps.supportedGraphs).toEqual(FIXED_COMFY_GRAPHS);
    expect(caps.maxReferenceImages).toBe(10);

    const gen = await provider.generatePanelBBox({
      slotId: "slot_p1",
      prompt: "monochrome manga panel, pilot girl in cockpit",
      canvas: { widthPx: 1024, heightPx: 1024 },
      references: [],
      pawns: [],
      seed: 42,
    });
    expect(Array.from(gen.pngBytes.slice(0, 8))).toEqual(PNG_SIGNATURE);

    programFakeSam3Result("hand", {
      maskPngBytes: gen.pngBytes,
      detectedNormalizedBBox: [0.3, 0.4, 0.5, 0.6],
      maskAreaRatio: 0.04,
    });
    const sam = await provider.detectSam3({
      slotId: "slot_p1",
      sourceImagePath: "/tmp/source.png",
      targetNoun: "hand",
    });
    expect(isSam3MaskAreaAcceptable(sam.maskAreaRatio)).toBe(true);
    expect(isSam3MaskAreaAcceptable(0.002)).toBe(false);
    expect(isSam3MaskAreaAcceptable(0.65)).toBe(false);

    const inpaint = await provider.inpaintRegion({
      slotId: "slot_p1",
      sourceImagePath: "/tmp/source.png",
      maskImagePath: "/tmp/mask.png",
      prompt: "clean five-fingered hand gripping control stick",
      seed: 43,
    });
    expect(inpaint.graphId).toBe("flux3_inpaint");

    const cutout = await provider.cutoutBiRefNet({
      slotId: "slot_fig",
      sourceImagePath: "/tmp/figure.png",
    });
    expect(Array.from(cutout.foregroundRgbaPngBytes.slice(0, 8))).toEqual(
      PNG_SIGNATURE,
    );
    expect(getFakeProviderCallLog()).toHaveLength(4);
  });

  test("compareDecisionProviders runs gemini-decision-2 and jev-1.16.0 side-by-side", async () => {
    programFakeDecisionAnswers("gemini-decision-2", {
      hands_ok: { type: "noul", yesProbability: 0.32, confidence: 0.88 },
      outfit_match: { type: "noul", yesProbability: 0.94, confidence: 0.95 },
    });
    programFakeDecisionAnswers("jev-1.16.0", {
      hands_ok: { type: "noul", yesProbability: 0.28, confidence: 0.85 },
      outfit_match: { type: "noul", yesProbability: 0.91, confidence: 0.9 },
    });

    const gemini = getDecisionProvider("fake:gemini-decision-2");
    const jev = createFakeDecisionProvider("jev-1.16.0");

    const comparison = await compareDecisionProviders(
      {
        textContext: "Audit panel p1 against Alice pilot reference",
        questions: {
          hands_ok: {
            type: "noul",
            instructions: "Are the character's hands anatomically normal?",
            repairTargetNoun: "hand",
          },
          outfit_match: {
            type: "noul",
            instructions: "Does the pilot suit match the reference?",
            repairTargetNoun: "clothing",
          },
        },
      },
      { provider: gemini, model: "gemini-decision-2" },
      { provider: jev, model: "jev-1.16.0" },
    );

    expect(comparison.primary.model).toBe("gemini-decision-2");
    expect(comparison.secondary.model).toBe("jev-1.16.0");
    const handsDiff = comparison.comparisons.find(
      (c) => c.questionId === "hands_ok",
    );
    expect(handsDiff?.numericDelta).toBeCloseTo(0.04, 6);
  });

  test("JevDecisionProvider supports OpenRouter /api/v1/decisions with typesafe/jev-1.16 wire model and multimodal state", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};
    const mockFetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return Response.json({
        model: "typesafe/jev-1.16-20261216",
        answers: {
          q_noul: { type: "noul", noul: 0.92 },
          q_choice: {
            type: "choice",
            choice: "scifi",
            probabilities: { scifi: 0.99, romance: 0.01 },
            confidence: 0.99,
          },
          q_score: {
            type: "score",
            score: 1.8,
            probabilities: { "0": 0.05, "1": 0.1, "2": 0.85 },
            confidence: 0.9,
          },
        },
      });
    }) as typeof fetch;

    const jev = new JevDecisionProvider({
      apiKey: "test-openrouter-key",
      useOpenRouter: true,
      fetchFn: mockFetch,
    });
    const res = await jev.evaluate({
      model: "jev-1.16.0",
      textContext: "Audit manga panel",
      images: [
        {
          label: "candidate_p1",
          mimeType: "image/png",
          bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        },
      ],
      questions: {
        q_noul: { type: "noul", instructions: "Clean?" },
        q_choice: {
          type: "choice",
          instructions: "Genre?",
          options: { scifi: "Sci-Fi", romance: "Romance" },
        },
        q_score: {
          type: "score",
          instructions: "Quality?",
          rubricLevels: ["low", "medium", "high"],
        },
      },
    });

    expect(capturedUrl).toBe("https://openrouter.ai/api/v1/decisions");
    expect(capturedBody.model).toBe("typesafe/jev-1.16");
    expect(Array.isArray(capturedBody.state)).toBe(true);
    expect(
      res.answers.q_noul?.type === "noul" && res.answers.q_noul.yesProbability,
    ).toBeCloseTo(0.92, 5);
    expect(
      res.answers.q_choice?.type === "choice" && res.answers.q_choice.choice,
    ).toBe("scifi");
    expect(
      res.answers.q_score?.type === "score" &&
        res.answers.q_score.normalizedScore,
    ).toBeCloseTo(0.9, 5);
  });

  test("JevDecisionProvider updates data URI MIME type to image/png when resizing a JPEG image", async () => {
    let capturedImageUrl = "";
    const mockFetch = (async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        state?: Array<{ type?: string; image_url?: { url?: string } }>;
      };
      capturedImageUrl =
        body.state?.find((b) => b.type === "image_url")?.image_url?.url ?? "";
      return Response.json({
        model: "typesafe/jev-1.16-20261216",
        answers: {
          ok: { type: "noul", noul: 0.95 },
        },
      });
    }) as typeof fetch;

    // Create a small 120x120 JPEG (< minSidePx 512) so normalizeImageDimsForJev resizes it to PNG
    const w = 120;
    const h = 120;
    const rowStride = w * 3;
    const bmp = new Uint8Array(54 + rowStride * h);
    const dv = new DataView(bmp.buffer);
    bmp[0] = 0x42;
    bmp[1] = 0x4d;
    dv.setUint32(2, bmp.byteLength, true);
    dv.setUint32(10, 54, true);
    dv.setUint32(14, 40, true);
    dv.setInt32(18, w, true);
    dv.setInt32(22, -h, true);
    dv.setUint16(26, 1, true);
    dv.setUint16(28, 24, true);
    dv.setUint32(34, rowStride * h, true);
    const jpegBytes = await new Bun.Image(bmp).jpeg().bytes();

    const jev = new JevDecisionProvider({
      apiKey: "test-openrouter-key",
      useOpenRouter: true,
      fetchFn: mockFetch,
    });
    await jev.evaluate({
      textContext: "Check resized JPEG MIME",
      images: [
        { label: "small_jpg", mimeType: "image/jpeg", bytes: jpegBytes },
      ],
      questions: { ok: { type: "noul", instructions: "OK?" } },
    });

    expect(capturedImageUrl.startsWith("data:image/png;base64,")).toBe(true);
  });
});
