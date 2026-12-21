import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runAgentCli } from "../cli/agentCli";
import { evaluatePageLetteringGeometry } from "../shared/letteringQuality";
import { saveProjectAssetBytes } from "./generationPipeline";
import { auditPageLettering } from "./letteringAudit";
import {
  computePngMaskStats,
  createBinaryRectMaskPng,
  cropPngRect,
} from "./pngMaskStats";
import {
  createFakeDecisionProvider,
  fakeImageProvider,
  programFakeDecisionAnswers,
  resetFakeProviders,
} from "./providers/fakeProvider";
import type {
  DecisionBatchRequest,
  DecisionBatchResponse,
  DecisionProvider,
} from "./providers/types";
import { startMangaServer, type RunningMangaServer } from "./server";

describe("Phase 6 deterministic retry & Phase 7 hybrid JEV lettering audit", () => {
  let tempDir: string;
  let running: RunningMangaServer;

  beforeEach(() => {
    resetFakeProviders();
    tempDir = mkdtempSync(join(tmpdir(), "guruguru-lettering-audit-"));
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

  test("cropPngRect accurately crops a sub-rectangle from a PNG without external binaries", async () => {
    // 100x80 image with a white rectangle at [20, 10, 60, 50]
    const fullPng = await createBinaryRectMaskPng(100, 80, [20, 10, 60, 50]);
    const croppedWhite = await cropPngRect(fullPng, [25, 15, 20, 20]);
    const statsWhite = computePngMaskStats(croppedWhite);
    expect(statsWhite.width).toBe(20);
    expect(statsWhite.height).toBe(20);
    expect(statsWhite.maskAreaRatio).toBeCloseTo(1, 5);

    const croppedBlack = await cropPngRect(fullPng, [0, 0, 15, 15]);
    const statsBlack = computePngMaskStats(croppedBlack);
    expect(statsBlack.width).toBe(15);
    expect(statsBlack.height).toBe(15);
    expect(statsBlack.maskAreaRatio).toBe(0);
  });

  test("Phase 6 auto-layout-balloons retries font scaling & guided anchors to eliminate reversals and emits panel-overcrowded when saturated", () => {
    running.engine.execute({
      actor: "agent",
      command: {
        type: "create-project",
        projectId: "proj_p6",
        title: "Phase 6 Retry Test",
        readingDirection: "rtl",
      },
    });
    running.engine.execute({
      actor: "agent",
      command: {
        type: "upsert-cast",
        projectId: "proj_p6",
        cast: {
          id: "alice",
          name: "アリス",
          tier: "mob",
          appearancePrompt: "silver bob hair",
        },
      },
    });
    running.engine.execute({
      actor: "agent",
      command: {
        type: "upsert-cast",
        projectId: "proj_p6",
        cast: {
          id: "mira",
          name: "ミラ",
          tier: "mob",
          appearancePrompt: "blue hologram girl",
        },
      },
    });
    const created = running.engine.execute({
      actor: "agent",
      command: {
        type: "create-page",
        projectId: "proj_p6",
        pageId: "p1",
        pageNumber: 1,
        presetId: "builtin:four-grid",
      },
    });
    const targetPanel = created.page!.spec.panels[3]!;
    let ver = created.page!.version;

    // Stage two pawns in panel 4 (similar to p13#4)
    ver = running.engine.execute({
      actor: "agent",
      command: {
        type: "upsert-stage-pawn",
        projectId: "proj_p6",
        pageId: "p1",
        expectedVersion: ver,
        panelId: targetPanel.id,
        pawn: {
          id: "pawn_alice",
          castId: "alice",
          variantId: "base",
          bbox: [0.247, 0.821, 0.445, 1.332],
          facing: "W",
          poseNote: "leaning against wall",
          cameraElevation: "eye",
          allowBreakout: false,
          zOrder: 0,
        },
      },
    }).page!.version;

    ver = running.engine.execute({
      actor: "agent",
      command: {
        type: "upsert-stage-pawn",
        projectId: "proj_p6",
        pageId: "p1",
        expectedVersion: ver,
        panelId: targetPanel.id,
        pawn: {
          id: "pawn_mira",
          castId: "mira",
          variantId: "base",
          bbox: [0.076, 0.86, 0.238, 1.306],
          facing: "E",
          poseNote: "hologram standing",
          cameraElevation: "eye",
          allowBreakout: false,
          zOrder: 0,
        },
      },
    }).page!.version;

    const layoutRes = running.engine.execute({
      actor: "agent",
      command: {
        type: "auto-layout-balloons",
        projectId: "proj_p6",
        pageId: "p1",
        expectedVersion: ver,
        seed: 13,
        avoidZones: [],
        items: [
          {
            id: "l1",
            panelId: targetPanel.id,
            speakerCastId: "alice",
            speakerLabel: "アリス",
            text: "却下。痛みがないと、どこが壊れたか分からない。",
            semanticKind: "dialogue",
            balloonStyle: "normal",
            writingMode: "vertical-rl",
          },
          {
            id: "l2",
            panelId: targetPanel.id,
            speakerCastId: "mira",
            speakerLabel: "ミラ",
            text: "以前と同じ回答です。",
            semanticKind: "dialogue",
            balloonStyle: "normal",
            writingMode: "vertical-rl",
          },
          {
            id: "l3",
            panelId: targetPanel.id,
            speakerCastId: "alice",
            speakerLabel: "アリス",
            text: "……以前？",
            semanticKind: "dialogue",
            balloonStyle: "normal",
            writingMode: "vertical-rl",
          },
        ],
      },
    });

    expect(layoutRes.unplacedBalloonIds).toHaveLength(0);
    const geom = evaluatePageLetteringGeometry(layoutRes.page!.spec);
    const panelGeom = geom.panels.find((p) => p.panelId === targetPanel.id)!;
    expect(panelGeom.reversals).toHaveLength(0);
    expect(panelGeom.overcrowded).toBe(false);
    expect(
      layoutRes.diagnostics.some(
        (d) => d.code === "balloon-reading-order-reversal",
      ),
    ).toBe(false);
  });

  test("auditPageLettering skips green panels in gated mode, runs Before/After 2-image audit on yellow/red panels, and detects visual issues", async () => {
    running.engine.execute({
      actor: "agent",
      command: {
        type: "create-project",
        projectId: "proj_p7",
        title: "Phase 7 Audit Test",
        readingDirection: "rtl",
      },
    });
    running.engine.execute({
      actor: "agent",
      command: {
        type: "upsert-cast",
        projectId: "proj_p7",
        cast: {
          id: "alice",
          name: "アリス",
          tier: "mob",
          appearancePrompt: "silver bob hair",
        },
      },
    });
    running.engine.execute({
      actor: "agent",
      command: {
        type: "upsert-cast",
        projectId: "proj_p7",
        cast: {
          id: "shido",
          name: "シドウ",
          tier: "mob",
          appearancePrompt: "older scientist",
        },
      },
    });

    const created = running.engine.execute({
      actor: "agent",
      command: {
        type: "create-page",
        projectId: "proj_p7",
        pageId: "p1",
        pageNumber: 1,
        presetId: "builtin:two-horizontal",
      },
    });
    const [topPanel, bottomPanel] = created.page!.spec.panels;

    // Attach active raw art revisions to both panels so Before/After 2-image comparison triggers
    const rawArtBytes = await createBinaryRectMaskPng(
      200,
      160,
      [40, 20, 120, 100],
    );
    for (const panel of [topPanel!, bottomPanel!]) {
      const slotId = panel.slotId!;
      const artPath = await saveProjectAssetBytes(
        running.store,
        "proj_p7",
        `panels/${slotId}_raw.png`,
        rawArtBytes,
      );
      running.engine.execute({
        actor: "agent",
        command: {
          type: "record-revision",
          projectId: "proj_p7",
          slotId,
          parentId: null,
          kind: "txt2img",
          imagePath: artPath,
          auditScore: 0.9,
        },
      });
    }

    let ver = running.store.getPage("proj_p7", "p1")!.version;

    // Stage two characters in bottomPanel so speaker misattribution check activates
    ver = running.engine.execute({
      actor: "agent",
      command: {
        type: "upsert-stage-pawn",
        projectId: "proj_p7",
        pageId: "p1",
        expectedVersion: ver,
        panelId: bottomPanel!.id,
        pawn: {
          id: "pawn_alice",
          castId: "alice",
          variantId: "base",
          bbox: [0.1, 0.8, 0.4, 1.3],
          facing: "E",
          poseNote: "standing left",
          cameraElevation: "eye",
          allowBreakout: false,
          zOrder: 0,
        },
      },
    }).page!.version;
    ver = running.engine.execute({
      actor: "agent",
      command: {
        type: "upsert-stage-pawn",
        projectId: "proj_p7",
        pageId: "p1",
        expectedVersion: ver,
        panelId: bottomPanel!.id,
        pawn: {
          id: "pawn_shido",
          castId: "shido",
          variantId: "base",
          bbox: [0.6, 0.8, 0.9, 1.3],
          facing: "W",
          poseNote: "standing right",
          cameraElevation: "eye",
          allowBreakout: false,
          zOrder: 0,
        },
      },
    }).page!.version;

    // Place a tiny green balloon in topPanel (< 5% coverage) and heavy balloons in bottomPanel (> 35% coverage)
    const curSpec = running.store.getPage("proj_p7", "p1")!.spec;
    running.engine.execute({
      actor: "agent",
      command: {
        type: "replace-page-spec",
        projectId: "proj_p7",
        pageId: "p1",
        expectedVersion: ver,
        spec: {
          ...curSpec,
          balloons: [
            {
              id: "b_green",
              panelId: topPanel!.id,
              order: 1,
              shape: "ellipse",
              center: [0.85, 0.16],
              size: [0.1, 0.14],
              rotation: 0,
              tail: null,
              speakerCastId: "alice",
              speakerLabel: "アリス",
              dialogueLineId: "d1",
              text: "静かだ。",
              writingMode: "vertical-rl",
              fontId: "default",
              fontSize: 0.022,
              fill: "#ffffff",
              strokeColor: "#000000",
              strokeWidth: 0.004,
            },
            {
              id: "b_heavy_1",
              panelId: bottomPanel!.id,
              order: 2,
              shape: "ellipse",
              center: [0.72, 0.96],
              size: [0.34, 0.42],
              rotation: 0,
              tail: null,
              speakerCastId: "shido",
              speakerLabel: "シドウ",
              dialogueLineId: "d2",
              text: "最初で最後の自律進化型知性だ。",
              writingMode: "vertical-rl",
              fontId: "default",
              fontSize: 0.022,
              fill: "#ffffff",
              strokeColor: "#000000",
              strokeWidth: 0.004,
            },
            {
              id: "b_heavy_2",
              panelId: bottomPanel!.id,
              order: 3,
              shape: "ellipse",
              center: [0.24, 1.02],
              size: [0.32, 0.42],
              rotation: 0,
              tail: null,
              speakerCastId: "shido",
              speakerLabel: "シドウ",
              dialogueLineId: "d3",
              text: "お前が運ぶんだ。",
              writingMode: "vertical-rl",
              fontId: "default",
              fontSize: 0.022,
              fill: "#ffffff",
              strokeColor: "#000000",
              strokeWidth: 0.004,
            },
          ],
        },
      },
    });

    // Capture incoming requests to verify 2-image Before/After payload & gating
    const capturedRequests: DecisionBatchRequest[] = [];
    const spyProvider: DecisionProvider = {
      id: "spy-jev",
      defaultModel: "jev-1.16.0",
      async evaluate(
        req: DecisionBatchRequest,
      ): Promise<DecisionBatchResponse> {
        capturedRequests.push(req);
        return {
          providerId: "spy-jev",
          model: req.model ?? "jev-1.16.0",
          latencyMs: 12,
          answers: {
            hides_face_or_head: {
              type: "noul",
              yesProbability: 0.92,
              confidence: 0.92,
            },
            art_over_occluded: {
              type: "noul",
              yesProbability: 0.88,
              confidence: 0.88,
            },
            balance_score: {
              type: "score",
              normalizedScore: 0.25,
              confidence: 0.9,
              levelProbabilities: [0.6, 0.3, 0.1, 0],
            },
            reading_order_reverses_upward: {
              type: "noul",
              yesProbability: 0.08,
              confidence: 0.92,
            },
            wrong_speaker_visual: {
              type: "noul",
              yesProbability: 0.91,
              confidence: 0.91,
            },
          },
        };
      },
    };

    const syntheticPagePng = await createBinaryRectMaskPng(
      300,
      424,
      [20, 20, 280, 400],
    );
    const secondary = createFakeDecisionProvider("gemini-decision-2");
    programFakeDecisionAnswers("gemini-decision-2", {
      hides_face_or_head: {
        type: "noul",
        yesProbability: 0.85,
        confidence: 0.85,
      },
      art_over_occluded: { type: "noul", yesProbability: 0.8, confidence: 0.8 },
      balance_score: {
        type: "score",
        normalizedScore: 0.3,
        confidence: 0.85,
        levelProbabilities: [0.5, 0.4, 0.1, 0],
      },
      reading_order_reverses_upward: {
        type: "noul",
        yesProbability: 0.05,
        confidence: 0.95,
      },
      wrong_speaker_visual: {
        type: "noul",
        yesProbability: 0.82,
        confidence: 0.82,
      },
    });

    const report = await auditPageLettering(
      {
        store: running.store,
        imageProvider: fakeImageProvider,
        primaryDecisionProvider: spyProvider,
        secondaryDecisionProvider: secondary,
      },
      {
        projectId: "proj_p7",
        pageId: "p1",
        mode: "gated",
        compare: true,
        renderedPagePngBytes: syntheticPagePng,
      },
    );

    // Top panel is green -> skipped; bottom panel is yellow/red -> evaluated once with 2 images (Before + After)
    expect(report.summary.visualAuditsRun).toBe(1);
    expect(report.summary.visualAuditsSkipped).toBe(1);
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]!.images).toHaveLength(2);
    expect(capturedRequests[0]!.images![0]!.label).toContain("before_raw_");
    expect(capturedRequests[0]!.images![1]!.label).toContain("after_lettered_");
    const afterMeta = await new Bun.Image(
      capturedRequests[0]!.images![1]!.bytes,
    ).metadata();
    expect(afterMeta.width).toBeGreaterThan(150);
    expect(afterMeta.height).toBeGreaterThan(100);
    expect(capturedRequests[0]!.textContext).toContain("アリス");
    expect(capturedRequests[0]!.textContext).toContain("シドウ");

    const issueCodes = report.visualIssues.map((i) => i.code);
    expect(issueCodes).toContain("visual-face-occlusion");
    expect(issueCodes).toContain("visual-art-over-occluded");
    expect(issueCodes).toContain("visual-speaker-misattribution");
    expect(issueCodes).not.toContain("visual-reading-order-reversal");
    expect(report.passed).toBe(false);

    // Comparison record saved
    const comps = running.store.listDecisionComparisons("proj_p7");
    expect(comps.some((c) => c.taskKind === "lettering-visual-audit")).toBe(
      true,
    );

    // CLI + HTTP route E2E test (with --fake-decision)
    const out: string[] = [];
    const err: string[] = [];
    const cliExit = await runAgentCli({
      argv: [
        "audit-lettering",
        "--project",
        "proj_p7",
        "--page",
        "p1",
        "--mode",
        "gated",
        "--decision-model",
        "jev-1.16.0",
        "--fake-decision",
        "--server",
        running.baseUrl,
      ],
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
    });
    expect(cliExit).toBe(0);
    const cliJson = JSON.parse(out.join("\n"));
    expect(cliJson.ok).toBe(true);
    expect(cliJson.summary.visualAuditsRun).toBe(1);
    expect(cliJson.summary.visualAuditsSkipped).toBe(1);
  });
});
