import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runAgentCli } from "../cli/agentCli";
import { PRINCIPAL_REQUIRED_REFERENCE_ROLES } from "../shared/domain";
import {
  classifyBeatAttributes,
  classifyFeedbackPinAction,
  runPanelGenerationAndRepairLoop,
} from "./auditRepairLoop";
import { saveProjectAssetBytes } from "./generationPipeline";
import { createBinaryRectMaskPng } from "./pngMaskStats";
import {
  GeminiDecisionProvider,
  JevDecisionProvider,
} from "./providers/decisionProviders";
import {
  createFakeDecisionProvider,
  fakeImageProvider,
  getFakeProviderCallLog,
  MINIMAL_VALID_PNG_BYTES,
  programFakeDecisionAnswers,
  programFakeSam3Result,
  resetFakeProviders,
} from "./providers/fakeProvider";
import type {
  DecisionAnswer,
  DecisionBatchRequest,
  DecisionBatchResponse,
  DecisionProvider,
} from "./providers/types";
import { startMangaServer, type RunningMangaServer } from "./server";

function locatePhotocraftCli(): string | null {
  const fromEnv = process.env.PHOTOCRAFT_CLI_BIN?.trim();
  if (fromEnv) {
    if (!existsSync(fromEnv)) {
      throw new Error(
        `PHOTOCRAFT_CLI_BIN was set to '${fromEnv}' but does not exist`,
      );
    }
    return fromEnv;
  }

  const defaultPath =
    "C:\\Program Files\\ArtCraft\\PhotoCraft\\photocraft-cli.exe";
  if (existsSync(defaultPath)) return defaultPath;

  const fromPath = Bun.which("photocraft-cli");
  if (fromPath) return fromPath;

  if (process.env.GURUGURU_REQUIRE_PHOTOCRAFT === "1") {
    throw new Error(
      "photocraft-cli not found (set PHOTOCRAFT_CLI_BIN or install PhotoCraft); GURUGURU_REQUIRE_PHOTOCRAFT=1 is enabled",
    );
  }
  return null;
}

describe("Phase 5 Pluggable DecisionProvider, SAM3 Auto-Repair, 2-Stage SFX, and PhotoCraft 5-Layer PSD/PDF E2E", () => {
  let tempDir: string;
  let running: RunningMangaServer;

  beforeEach(() => {
    resetFakeProviders();
    tempDir = mkdtempSync(join(tmpdir(), "guruguru-phase5-test-"));
    running = startMangaServer({
      port: 0,
      hostname: "127.0.0.1",
      dbPath: ":memory:",
      dataDir: tempDir,
      development: false,
      useFakeProviders: true,
    });
  });

  afterEach(async () => {
    await running.stop(true);
    rmSync(tempDir, { recursive: true, force: true });
    resetFakeProviders();
  });

  async function invokeCli(args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runAgentCli({
      argv: [...args, "--server", running.baseUrl],
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
    });
    return { code, stdout: out.join("\n"), stderr: err.join("\n") };
  }

  test("GeminiDecisionProvider (/v1beta/decisions) and JevDecisionProvider (/v1/decisions) serialize multimodal inputs & normalize calibrated outputs", async () => {
    let geminiReqBody: Record<string, unknown> | null = null;
    let geminiUrl = "";
    let geminiApiKey = "";
    const gemini = new GeminiDecisionProvider({
      apiKey: "test-gemini-key",
      baseUrl: "https://example.googleapis.com",
      fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
        geminiUrl = String(input);
        geminiApiKey =
          (init?.headers as Record<string, string>)["x-goog-api-key"] ?? "";
        geminiReqBody = JSON.parse(String(init?.body)) as Record<
          string,
          unknown
        >;
        return Response.json({
          answers: {
            hands_ok: { type: "noul", noul: 0.91, confidence: 0.93 },
            shot_scale: {
              type: "choice",
              choice: "closeup",
              confidence: 0.84,
              probabilities: { closeup: 0.84, wide: 0.16 },
            },
            composition_ok: {
              type: "score",
              score: 2.7,
              confidence: 0.9,
              probabilities: { "0": 0.0, "1": 0.0, "2": 0.3, "3": 0.7 },
            },
          },
        });
      }) as typeof fetch,
    });

    const gemRes = await gemini.evaluate({
      textContext: "Panel audit context",
      images: [
        {
          label: "candidate",
          mimeType: "image/png",
          bytes: MINIMAL_VALID_PNG_BYTES,
        },
      ],
      questions: {
        hands_ok: { type: "noul", instructions: "Are hands ok?" },
        shot_scale: {
          type: "choice",
          instructions: "Pick scale",
          options: { closeup: "Close", wide: "Wide" },
        },
        composition_ok: {
          type: "score",
          instructions: "Rate composition",
          rubricLevels: ["bad", "ok", "good", "great"],
        },
      },
    });
    expect(geminiUrl).toBe("https://example.googleapis.com/v1beta/decisions");
    expect(geminiApiKey).toBe("test-gemini-key");
    expect(geminiReqBody!.model).toBe("gemini-decision-2");
    expect(gemRes.answers.hands_ok).toEqual({
      type: "noul",
      yesProbability: 0.91,
      confidence: 0.93,
    });
    expect(gemRes.answers.composition_ok?.type).toBe("score");
    if (gemRes.answers.composition_ok?.type === "score") {
      expect(gemRes.answers.composition_ok.normalizedScore).toBeCloseTo(
        2.7 / 3,
        4,
      );
    }

    let jevUrl = "";
    let jevModel = "";
    const jev = new JevDecisionProvider({
      apiKey: "test-jev-key",
      baseUrl: "https://api.typesafe.example",
      fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
        jevUrl = String(input);
        const body = JSON.parse(String(init?.body)) as { model: string };
        jevModel = body.model;
        return Response.json({
          answers: {
            hands_ok: { type: "noul", noul: 0.88, confidence: 0.9 },
          },
        });
      }) as typeof fetch,
    });
    const jevRes = await jev.evaluate({
      textContext: "JEV audit",
      questions: {
        hands_ok: { type: "noul", instructions: "Are hands ok?" },
      },
    });
    expect(jevUrl).toBe("https://api.typesafe.example/v1/decisions");
    expect(jevModel).toBe("typesafe/jev-1.16.0");
    expect(jevRes.answers.hands_ok).toEqual({
      type: "noul",
      yesProbability: 0.88,
      confidence: 0.9,
    });

    // Beat attribute classification & critique pin routing with --compare
    const fakeGem = createFakeDecisionProvider("gemini-decision-2");
    const fakeJev = createFakeDecisionProvider("jev-1.16.0");
    const beat = await classifyBeatAttributes(
      fakeGem,
      "アリスが驚いて振り向くクローズアップ！",
      { compare: true, secondary: fakeJev },
    );
    expect(beat.comparison?.primary.model).toBe("gemini-decision-2");
    expect(beat.comparison?.secondary.model).toBe("jev-1.16.0");

    const pinRoute = await classifyFeedbackPinAction(
      fakeGem,
      {
        id: "pin_1",
        position: [0.4, 0.3],
        instruction: "Fix six fingers on right hand",
        resolved: false,
      },
      "hero panel",
    );
    expect(pinRoute.route).toBe("inpaint");
    expect(pinRoute.repairTargetNoun).toBeTruthy();
  });

  test("SAM3 direct auto-repair loop handles hand repair, non-degradation rollback, mask-area gate awaiting_review, and back-view face_visible exclusion", async () => {
    running.engine.execute({
      actor: "agent",
      command: {
        type: "create-project",
        projectId: "proj_loop",
        title: "Repair Loop",
        casts: [
          {
            id: "alice",
            name: "アリス",
            tier: "supporting",
            appearancePrompt: "silver hair pilot",
          },
        ],
      },
    });
    const fullBodySlot = running.engine.execute({
      actor: "agent",
      command: {
        type: "ensure-reference-slot",
        projectId: "proj_loop",
        role: "full_body",
        castId: "alice",
        variantId: "base",
      },
    }).slot!;
    const refPath = await saveProjectAssetBytes(
      running.store,
      "proj_loop",
      "refs/alice_full.png",
      MINIMAL_VALID_PNG_BYTES,
    );
    running.engine.execute({
      actor: "agent",
      command: {
        type: "record-revision",
        projectId: "proj_loop",
        slotId: fullBodySlot.id,
        kind: "txt2img",
        imagePath: refPath,
        auditScore: 0.95,
      },
    });
    const page = running.engine.execute({
      actor: "agent",
      command: {
        type: "create-page",
        projectId: "proj_loop",
        pageId: "p1",
        presetId: "builtin:two-horizontal",
      },
    }).page!;
    const panelId = page.spec.panels[0]!.id;
    running.engine.execute({
      actor: "agent",
      command: {
        type: "upsert-stage-pawn",
        projectId: "proj_loop",
        pageId: "p1",
        expectedVersion: 1,
        panelId,
        pawn: {
          id: "pawn_a",
          castId: "alice",
          variantId: "base",
          bbox: [0.2, 0.1, 0.7, 0.45],
          facing: "S",
          allowBreakout: false,
          zOrder: 0,
        },
      },
    });

    // Stateful scripted decision provider:
    // Call 1 (initial txt2img): composition OK, hands_ok = 0.25 (fails!) -> triggers SAM3("hand") + flux3_inpaint
    // Call 2 (inpaint 1): hands_ok = 0.10 (WORSE than parent!) -> triggers automatic rollback to parent
    // Call 3 (inpaint 2): hands_ok = 0.96 -> passes & approves!
    let evalCount = 0;
    const scriptedDecision: DecisionProvider = {
      id: "scripted-gemini",
      defaultModel: "gemini-decision-2",
      async evaluate(
        req: DecisionBatchRequest,
      ): Promise<DecisionBatchResponse> {
        evalCount += 1;
        const answers: Record<string, DecisionAnswer> = {};
        for (const [qId, q] of Object.entries(req.questions)) {
          if (q.type === "score") {
            answers[qId] = {
              type: "score",
              normalizedScore: 0.92,
              confidence: 0.95,
              levelProbabilities: [0, 0, 0.1, 0.9],
            };
          } else if (q.type === "noul") {
            let prob = 0.95;
            if (qId === "hands_ok") {
              prob = evalCount === 1 ? 0.25 : evalCount === 2 ? 0.1 : 0.96;
            }
            answers[qId] = {
              type: "noul",
              yesProbability: prob,
              confidence: 0.9,
            };
          }
        }
        return {
          providerId: "scripted-gemini",
          model: "gemini-decision-2",
          latencyMs: 1,
          answers,
        };
      },
    };

    const report = await runPanelGenerationAndRepairLoop(
      {
        store: running.store,
        engine: running.engine,
        imageProvider: fakeImageProvider,
        primaryDecisionProvider: scriptedDecision,
        secondaryDecisionProvider: createFakeDecisionProvider("jev-1.16.0"),
      },
      {
        projectId: "proj_loop",
        pageId: "p1",
        panelId,
        compare: true,
      },
    );

    expect(report.finalStatus).toBe("approved");
    expect(report.inpaintsUsed).toBe(2);
    expect(report.rollbacksTriggered).toBe(1);
    expect(report.detectedFaceAvoidZones.length).toBeGreaterThanOrEqual(1);
    // Verify --compare saved a comparison record in SQLite
    expect(running.store.listDecisionComparisons("proj_loop", 10)).toHaveLength(
      1,
    );
    // Verify SAM3 was called directly for "hand" and "face"
    const callLog = getFakeProviderCallLog();
    expect(
      callLog.some((c) => c.kind === "sam3_detect" && c.targetNoun === "hand"),
    ).toBe(true);
    expect(
      callLog.some((c) => c.kind === "sam3_detect" && c.targetNoun === "face"),
    ).toBe(true);

    // Mask area gate failure (>45% runaway) halts inpaint and escalates to awaiting_review
    resetFakeProviders();
    programFakeSam3Result("hand", {
      maskPngBytes: MINIMAL_VALID_PNG_BYTES,
      detectedNormalizedBBox: [0, 0, 1, 1],
      maskAreaRatio: 0.72, // > 45% gate!
    });
    programFakeDecisionAnswers("gemini-decision-2", {
      hands_ok: { type: "noul", yesProbability: 0.2, confidence: 0.9 },
    });
    const secondPanelId = page.spec.panels[1]!.id;
    running.engine.execute({
      actor: "agent",
      command: {
        type: "upsert-stage-pawn",
        projectId: "proj_loop",
        pageId: "p1",
        expectedVersion: 2,
        panelId: secondPanelId,
        pawn: {
          id: "pawn_b",
          castId: "alice",
          variantId: "base",
          bbox: [0.2, 0.55, 0.7, 0.92],
          facing: "N",
          allowBreakout: false,
          zOrder: 0,
        },
      },
    });
    const escalated = await runPanelGenerationAndRepairLoop(
      {
        store: running.store,
        engine: running.engine,
        imageProvider: fakeImageProvider,
        primaryDecisionProvider:
          createFakeDecisionProvider("gemini-decision-2"),
      },
      {
        projectId: "proj_loop",
        pageId: "p1",
        panelId: secondPanelId,
      },
    );
    expect(escalated.finalStatus).toBe("awaiting_review");
    expect(escalated.inpaintsUsed).toBe(0);
    // Back-view face_visible exclusion check: low face_visible + low hair_and_face_match still passes!
    resetFakeProviders();
    programFakeDecisionAnswers("gemini-decision-2", {
      face_visible: { type: "noul", yesProbability: 0.1, confidence: 0.95 },
      hair_and_face_match: {
        type: "noul",
        yesProbability: 0.05,
        confidence: 0.5,
      },
    });
    const backView = await runPanelGenerationAndRepairLoop(
      {
        store: running.store,
        engine: running.engine,
        imageProvider: fakeImageProvider,
        primaryDecisionProvider:
          createFakeDecisionProvider("gemini-decision-2"),
      },
      {
        projectId: "proj_loop",
        pageId: "p1",
        panelId: secondPanelId,
      },
    );
    expect(backView.lastAudit.faceVisible).toBe(false);
    expect(backView.finalStatus).toBe("approved");
  });

  test("Full E2E: Browser Viewer UI routes, CLI generate + rescue-inpaint + 2-stage SFX + PhotoCraft-verified 5-layer PSD (350 & 600dpi) + PNG + PDF + Dialogue TXT/JSON", async () => {
    // 1. Browser Viewer UI routes (ADR-003)
    const htmlRes = await fetch(`${running.baseUrl}/`);
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain('id="app"');

    const jsRes = await fetch(`${running.baseUrl}/assets/app.js`);
    expect(jsRes.status).toBe(200);
    const jsBody = await jsRes.text();
    expect(jsBody).toContain("SSE_EVENT_RECEIVED");
    expect(jsBody).toContain("POST_COMMAND");

    const cssRes = await fetch(`${running.baseUrl}/assets/styles.css`);
    expect(cssRes.status).toBe(200);

    // 2. Create project, principal cast + all 6 sliced ReferenceSlots, StorySection, and page
    expect(
      (
        await invokeCli([
          "create-project",
          "--id",
          "proj_full",
          "--title",
          "ALICE//PHOTOCRAFT",
        ])
      ).code,
    ).toBe(0);

    running.engine.execute({
      actor: "agent",
      command: {
        type: "upsert-cast",
        projectId: "proj_full",
        cast: {
          id: "alice",
          name: "アリス",
          tier: "principal",
          appearancePrompt: "silver bob hair, white pilot suit",
        },
      },
    });

    const refPng = await createBinaryRectMaskPng(128, 128, [20, 10, 108, 118]);
    for (const role of PRINCIPAL_REQUIRED_REFERENCE_ROLES) {
      const rSlot = running.engine.execute({
        actor: "agent",
        command: {
          type: "ensure-reference-slot",
          projectId: "proj_full",
          role,
          castId: "alice",
          variantId: "base",
        },
      }).slot!;
      const p = await saveProjectAssetBytes(
        running.store,
        "proj_full",
        `refs/alice_${role}.png`,
        refPng,
      );
      running.engine.execute({
        actor: "agent",
        command: {
          type: "record-revision",
          projectId: "proj_full",
          slotId: rSlot.id,
          kind: "txt2img",
          imagePath: p,
          auditScore: 0.94,
        },
      });
    }

    expect(
      (
        await invokeCli([
          "create-page",
          "--project",
          "proj_full",
          "--id",
          "p01",
          "--preset",
          "builtin:three-hero-top",
        ])
      ).code,
    ).toBe(0);

    // Add pawn, enable top protrusion, add ruby dialogue via auto-layout-balloons with face avoidZones, and add SFX
    expect(
      (
        await invokeCli([
          "upsert-pawn",
          "--project",
          "proj_full",
          "--page",
          "p01",
          "--expected-version",
          "1",
          "--panel",
          "hero",
          "--id",
          "pawn_alice",
          "--cast",
          "alice",
          "--bbox",
          "0.25,0.06,0.72,0.58",
          "--facing",
          "SE",
          "--allow-breakout",
        ])
      ).code,
    ).toBe(0);

    running.engine.execute({
      actor: "agent",
      command: {
        type: "set-panel-protrusion",
        projectId: "proj_full",
        pageId: "p01",
        expectedVersion: 2,
        panelId: "hero",
        protrusion: {
          allowedEdges: ["top"],
          overscanMargin: 0.06,
          frameKnockoutHalo: 0.008,
        },
      },
    });

    // Generate panel via CLI with --compare
    const genRes = await invokeCli([
      "generate-panel",
      "--project",
      "proj_full",
      "--page",
      "p01",
      "--panel",
      "hero",
      "--decision-model",
      "gemini-decision-2",
      "--compare",
    ]);
    expect(genRes.code).toBe(0);
    const genJson = JSON.parse(genRes.stdout) as {
      ok: boolean;
      finalStatus: string;
      detectedFaceAvoidZones: Array<{
        x: number;
        y: number;
        width: number;
        height: number;
      }>;
    };
    expect(genJson.ok).toBe(true);
    expect(genJson.finalStatus).toBe("approved");
    expect(genJson.detectedFaceAvoidZones.length).toBeGreaterThanOrEqual(1);

    // Human rescue-inpaint via CLI using a binary rescue mask PNG
    const rescueMaskPath = join(tempDir, "human_rescue.png");
    await Bun.write(rescueMaskPath, refPng);
    const rescueRes = await invokeCli([
      "rescue-inpaint",
      "--project",
      "proj_full",
      "--page",
      "p01",
      "--panel",
      "hero",
      "--mask",
      rescueMaskPath,
      "--instruction",
      "sharpen visor reflection",
    ]);
    expect(rescueRes.code).toBe(0);

    // Place ruby dialogue avoiding SAM3-detected face zone
    running.engine.execute({
      actor: "agent",
      command: {
        type: "auto-layout-balloons",
        projectId: "proj_full",
        pageId: "p01",
        expectedVersion: 3,
        seed: 3,
        avoidZones: genJson.detectedFaceAvoidZones,
        items: [
          {
            id: "dlg_1",
            text: "｜超電磁砲《レールガン》発射！",
            speakerCastId: "alice",
            preferredPanelId: "hero",
          },
        ],
      },
    });

    // Add & render 2-stage SFX (draft then clean) via CLI
    expect(
      (
        await invokeCli([
          "upsert-sfx",
          "--project",
          "proj_full",
          "--page",
          "p01",
          "--expected-version",
          "4",
          "--id",
          "sfx_1",
          "--text",
          "ドォォン",
          "--center",
          "0.3,0.75",
          "--size",
          "0.3,0.14",
          "--stage",
          "draft",
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await invokeCli([
          "render-sfx",
          "--project",
          "proj_full",
          "--page",
          "p01",
          "--sfx",
          "sfx_1",
          "--stage",
          "draft",
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await invokeCli([
          "render-sfx",
          "--project",
          "proj_full",
          "--page",
          "p01",
          "--sfx",
          "sfx_1",
          "--stage",
          "clean",
        ])
      ).code,
    ).toBe(0);

    // Export 350dpi & 600dpi PhotoCraft 5-layer PSDs via CLI
    const psd350Path = join(tempDir, "p01_350.psd");
    const psd600Path = join(tempDir, "p01_600.psd");
    expect(
      (
        await invokeCli([
          "export-psd",
          "--project",
          "proj_full",
          "--page",
          "p01",
          "--dpi",
          "350",
          "--width",
          "364",
          "--out",
          psd350Path,
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await invokeCli([
          "export-psd",
          "--project",
          "proj_full",
          "--page",
          "p01",
          "--dpi",
          "600",
          "--width",
          "420",
          "--out",
          psd600Path,
        ])
      ).code,
    ).toBe(0);
    expect(existsSync(psd350Path)).toBe(true);
    expect(existsSync(psd600Path)).toBe(true);

    // Headless PhotoCraft CLI roundtrip verification on the exported PSDs (skipped when PhotoCraft is not installed)
    const photocraftCli = locatePhotocraftCli();
    if (photocraftCli) {
      for (const psdPath of [psd350Path, psd600Path]) {
        const infoProc = Bun.spawnSync(
          [photocraftCli, "info", "--compact", psdPath],
          { stdout: "pipe", stderr: "pipe" },
        );
        expect(infoProc.exitCode).toBe(0);
        const infoText = new TextDecoder().decode(infoProc.stdout);
        for (const group of [
          "Texts",
          "Balloons",
          "SFX_and_Figures",
          "Panel_Frames",
          "Panels",
          "Paper",
        ]) {
          expect(infoText).toContain(group);
        }
        const roundtripPng = `${psdPath}.png`;
        const convProc = Bun.spawnSync(
          [photocraftCli, "convert", "--no-gpu", psdPath, roundtripPng],
          { stdout: "pipe", stderr: "pipe" },
        );
        expect(convProc.exitCode).toBe(0);
        const meta = await new Bun.Image(roundtripPng).metadata();
        expect(meta.format).toBe("png");
        expect(meta.width).toBeGreaterThan(300);
      }
    } else {
      console.warn(
        "[phase5EndToEnd] Skipping photocraft-cli roundtrip verification: photocraft-cli not found (set PHOTOCRAFT_CLI_BIN to enable).",
      );
    }

    // Export PNG, PDF, Dialogue TXT, and Dialogue JSON via CLI
    const pngPath = join(tempDir, "p01.png");
    const pdfPath = join(tempDir, "book.pdf");
    const txtPath = join(tempDir, "dialogue.txt");
    const jsonPath = join(tempDir, "dialogue.json");

    expect(
      (
        await invokeCli([
          "export-png",
          "--project",
          "proj_full",
          "--page",
          "p01",
          "--width",
          "480",
          "--out",
          pngPath,
        ])
      ).code,
    ).toBe(0);
    expect((await new Bun.Image(pngPath).metadata()).width).toBe(480);

    expect(
      (
        await invokeCli([
          "export-pdf",
          "--project",
          "proj_full",
          "--width",
          "480",
          "--out",
          pdfPath,
        ])
      ).code,
    ).toBe(0);
    const pdfBytes = await Bun.file(pdfPath).bytes();
    expect(new TextDecoder().decode(pdfBytes.slice(0, 8))).toBe("%PDF-1.4");

    expect(
      (
        await invokeCli([
          "export-dialogue",
          "--project",
          "proj_full",
          "--format",
          "txt",
          "--out",
          txtPath,
        ])
      ).code,
    ).toBe(0);
    expect(await Bun.file(txtPath).text()).toContain("超電磁砲発射！");

    expect(
      (
        await invokeCli([
          "export-dialogue",
          "--project",
          "proj_full",
          "--format",
          "json",
          "--out",
          jsonPath,
        ])
      ).code,
    ).toBe(0);
    const dlgJson = JSON.parse(await Bun.file(jsonPath).text()) as {
      pages: Array<{ items: Array<{ rawText: string; plainText: string }> }>;
    };
    expect(dlgJson.pages[0]!.items[0]!.rawText).toBe(
      "｜超電磁砲《レールガン》発射！",
    );
    expect(dlgJson.pages[0]!.items[0]!.plainText).toBe("超電磁砲発射！");
  });
});
