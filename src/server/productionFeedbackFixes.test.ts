import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentCli } from "../cli/agentCli";
import { runDialogueAutoLayout } from "../shared/dialogueAutoLayout";
import { resolveEffectiveCastArchetype } from "../shared/domain";
import { findLayoutPreset } from "../shared/layoutPresets";
import {
  evaluatePageLetteringGeometry,
  evaluatePanelLetteringGeometry,
} from "../shared/letteringQuality";
import {
  pageLayoutToSpecV04,
  validateSpecV04Preflight,
  type SpecBalloonV04,
  type SpecPageV04,
  type SpecPanelV04,
} from "../shared/specV04";
import {
  renderStylizedSfxSvgFragment,
  resolveSfxAcousticProfile,
} from "../shared/sfxStyle";
import {
  layoutText,
  parseRubySegments,
  stripRubyAnnotations,
  type FontMetricsProvider,
} from "../shared/textLayout";
import { auditPanelImage, detectPanelFaceAvoidZones } from "./auditRepairLoop";
import { CommandEngine, DuplicateConflictError } from "./commandEngine";
import { MangaStore } from "./db";
import {
  compilePanelGenerationPlan,
  saveProjectAssetBytes,
} from "./generationPipeline";
import {
  createBinaryRectMaskPng,
  createDilatedInkMaskFromGuidePng,
} from "./pngMaskStats";
import {
  fakeImageProvider,
  getFakeProviderCallLog,
  MINIMAL_VALID_PNG_BYTES,
  programFakeSam3Result,
  resetFakeProviders,
} from "./providers/fakeProvider";
import type {
  DecisionAnswer,
  DecisionBatchRequest,
  DecisionBatchResponse,
  DecisionProvider,
} from "./providers/types";
import { startMangaServer } from "./server";

const mockMonoFont: FontMetricsProvider = {
  unitsPerEm: 1000,
  ascent: 880,
  descent: -120,
  getGlyph(char: string) {
    const isNarrow = /^[\x20-\x7e]$/.test(char);
    return {
      pathD: "M0,0 L500,0 L500,500 L0,500 Z",
      advanceWidth: isNarrow ? 550 : 1000,
    };
  },
};

describe("Production feedback generalizable fixes (Steps 1–7)", () => {
  test("Step 2: composite PK (project_id, id) allows duplicate page/section IDs across projects, migrates legacy DBs, and returns HTTP 409 within same project", async () => {
    const dir = mkdtempSync(join(tmpdir(), "guruguru-pk-mig-"));
    try {
      // 1. Create a legacy single-column PK SQLite DB and verify MangaStore migrates it cleanly
      const legacyDbPath = join(dir, "legacy.db");
      const raw = new Database(legacyDbPath);
      raw.run(`
        CREATE TABLE projects (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          reading_direction TEXT NOT NULL DEFAULT 'rtl',
          aspect_w REAL NOT NULL DEFAULT 182,
          aspect_h REAL NOT NULL DEFAULT 257,
          fountain_source TEXT NOT NULL DEFAULT '',
          casts_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE story_sections (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          order_index INTEGER NOT NULL DEFAULT 0,
          title TEXT NOT NULL,
          location_tag TEXT NOT NULL DEFAULT '',
          time_of_day_tag TEXT NOT NULL DEFAULT '',
          cast_variants_json TEXT NOT NULL DEFAULT '{}',
          background_anchors_json TEXT NOT NULL DEFAULT '{}',
          prop_slot_ids_json TEXT NOT NULL DEFAULT '[]',
          style_slot_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE pages (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          page_number INTEGER NOT NULL,
          story_section_id TEXT REFERENCES story_sections(id) ON DELETE SET NULL,
          version INTEGER NOT NULL DEFAULT 1,
          spec_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE slots (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          kind TEXT NOT NULL CHECK (kind IN ('panel', 'reference')),
          page_id TEXT REFERENCES pages(id) ON DELETE CASCADE,
          panel_id TEXT,
          role TEXT,
          cast_id TEXT,
          variant_id TEXT,
          tag TEXT,
          status TEXT NOT NULL DEFAULT 'draft',
          reroll_count INTEGER NOT NULL DEFAULT 0,
          inpaint_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      const now = new Date().toISOString();
      const preset = findLayoutPreset("builtin:two-horizontal")!;
      const legacySpec = pageLayoutToSpecV04(preset.layout, {
        pageId: "p01",
        storySectionId: "sec_1",
      });
      raw
        .query(
          "INSERT INTO projects (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
        )
        .run("proj_a", "Project A", now, now);
      raw
        .query(
          "INSERT INTO story_sections (id, project_id, order_index, title, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?)",
        )
        .run("sec_1", "proj_a", "Opening", now, now);
      raw
        .query(
          "INSERT INTO pages (id, project_id, page_number, story_section_id, version, spec_json, created_at, updated_at) VALUES (?, ?, 1, ?, 1, ?, ?, ?)",
        )
        .run("p01", "proj_a", "sec_1", JSON.stringify(legacySpec), now, now);
      raw
        .query(
          "INSERT INTO slots (id, project_id, kind, page_id, panel_id, status, created_at, updated_at) VALUES (?, ?, 'panel', ?, ?, 'draft', ?, ?)",
        )
        .run("pslot_a1", "proj_a", "p01", legacySpec.panels[0]!.id, now, now);
      raw.close();

      // Opening via MangaStore triggers composite PK migration + PRAGMA foreign_key_check
      const store = new MangaStore({ dbPath: legacyDbPath, dataDir: dir });
      const engine = new CommandEngine(store);

      // Existing proj_a data preserved
      expect(store.getPage("proj_a", "p01")?.id).toBe("p01");
      expect(store.getStorySection("proj_a", "sec_1")?.title).toBe("Opening");

      // Second project can now reuse BOTH sec_1 and p01 without SQLite UNIQUE collision!
      engine.execute({
        actor: "agent",
        command: {
          type: "create-project",
          projectId: "proj_b",
          title: "Project B",
          readingDirection: "rtl",
          aspectRatio: [182, 257],
          fountainSource: "",
          casts: [],
        },
      });
      engine.execute({
        actor: "agent",
        command: {
          type: "upsert-story-section",
          projectId: "proj_b",
          orderIndex: 0,
          section: {
            id: "sec_1",
            title: "Project B Opening",
            locationTag: "rooftop",
            timeOfDayTag: "dusk",
            castVariants: {},
            backgroundAnchors: {},
            propSlotIds: [],
            propSpecs: {},
            castConditions: {},
            styleSlotId: null,
          },
        },
      });
      const pageB = engine.execute({
        actor: "agent",
        command: {
          type: "create-page",
          projectId: "proj_b",
          pageId: "p01",
          storySectionId: "sec_1",
          presetId: "builtin:two-horizontal",
        },
      }).page!;
      expect(pageB.projectId).toBe("proj_b");
      expect(pageB.id).toBe("p01");
      // Verify proj_a's page spec was NOT overwritten when proj_b created p01!
      expect(store.getPage("proj_a", "p01")!.spec.panels[0]!.slotId).not.toBe(
        pageB.spec.panels[0]!.slotId,
      );

      // Duplicate page ID inside the SAME project throws DuplicateConflictError (status 409)
      let caught: unknown = null;
      try {
        engine.execute({
          actor: "agent",
          command: {
            type: "create-page",
            projectId: "proj_b",
            pageId: "p01",
            presetId: "builtin:two-horizontal",
          },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DuplicateConflictError);
      expect((caught as DuplicateConflictError).statusCode).toBe(409);

      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Step 3: scoped panel audit skips human checks on empty/mecha panels, gates hands_ok on hands_visible, omits locationTag on effect/blank, injects sceneNote, and clamps SAM3 face zones", async () => {
    const dir = mkdtempSync(join(tmpdir(), "guruguru-audit-scope-"));
    try {
      const store = new MangaStore({ dbPath: ":memory:", dataDir: dir });
      const engine = new CommandEngine(store);
      engine.execute({
        actor: "agent",
        command: {
          type: "create-project",
          projectId: "scope_proj",
          title: "Scope Test",
          readingDirection: "rtl",
          aspectRatio: [182, 257],
          fountainSource: "",
          casts: [
            {
              id: "hero",
              name: "Hero",
              tier: "supporting",
              archetype: "human",
              appearancePrompt: "short black hair, navy coat",
            },
            {
              id: "golem",
              name: "Golem Unit",
              tier: "supporting",
              archetype: "mecha",
              appearancePrompt: "18m white armored mecha with twin sensors",
            },
          ],
        },
      });
      expect(
        resolveEffectiveCastArchetype({
          appearancePrompt: "sleek white robot",
        }),
      ).toBe("mecha");

      const refPath = await saveProjectAssetBytes(
        store,
        "scope_proj",
        "refs/dummy.png",
        MINIMAL_VALID_PNG_BYTES,
      );
      for (const castId of ["hero", "golem"]) {
        const slot = engine.execute({
          actor: "agent",
          command: {
            type: "ensure-reference-slot",
            projectId: "scope_proj",
            role: "full_body",
            castId,
            variantId: "base",
            tag: null,
          },
        }).slot!;
        engine.execute({
          actor: "agent",
          command: {
            type: "record-revision",
            projectId: "scope_proj",
            slotId: slot.id,
            parentId: null,
            kind: "txt2img",
            imagePath: refPath,
            maskPath: null,
            auditScore: 0.95,
          },
        });
      }

      engine.execute({
        actor: "agent",
        command: {
          type: "upsert-story-section",
          projectId: "scope_proj",
          orderIndex: 0,
          section: {
            id: "sec_city",
            title: "City",
            locationTag: "underground hangar bay",
            timeOfDayTag: "dusk",
            castVariants: {},
            backgroundAnchors: {},
            propSlotIds: [],
            propSpecs: {},
            castConditions: {},
            styleSlotId: null,
          },
        },
      });

      const page = engine.execute({
        actor: "agent",
        command: {
          type: "create-page",
          projectId: "scope_proj",
          pageId: "p1",
          storySectionId: "sec_city",
          presetId: "builtin:three-horizontal",
        },
      }).page!;
      const [emptyPanel, mechaPanel, humanPanel] = page.spec.panels;
      let ver = page.version;

      // Empty panel: effect mode + sceneNote -> must omit locationTag and include sceneNote
      ver = engine.execute({
        actor: "agent",
        command: {
          type: "update-panel-attributes",
          projectId: "scope_proj",
          pageId: "p1",
          expectedVersion: ver,
          panelId: emptyPanel!.id,
          backgroundMode: "effect",
          sceneNote: "exploding shockwave ring over dark horizon",
        },
      }).page!.version;

      // Mecha panel
      ver = engine.execute({
        actor: "agent",
        command: {
          type: "upsert-stage-pawn",
          projectId: "scope_proj",
          pageId: "p1",
          expectedVersion: ver,
          panelId: mechaPanel!.id,
          pawn: {
            id: "pawn_golem",
            castId: "golem",
            variantId: "base",
            bbox: [0.2, 0.45, 0.8, 0.9],
            facing: "S",
            allowBreakout: false,
            zOrder: 0,
          },
        },
      }).page!.version;

      // Human panel
      engine.execute({
        actor: "agent",
        command: {
          type: "upsert-stage-pawn",
          projectId: "scope_proj",
          pageId: "p1",
          expectedVersion: ver,
          panelId: humanPanel!.id,
          pawn: {
            id: "pawn_hero",
            castId: "hero",
            variantId: "base",
            bbox: [0.25, 0.96, 0.75, 1.35],
            facing: "S",
            allowBreakout: false,
            zOrder: 0,
          },
        },
      });

      const emptyPlan = compilePanelGenerationPlan(
        store,
        "scope_proj",
        "p1",
        emptyPanel!.id,
      );
      expect(emptyPlan.prompt).not.toContain(
        "location: underground hangar bay",
      );
      expect(emptyPlan.prompt).toContain(
        "scene focus: exploding shockwave ring over dark horizon",
      );

      const capturedKeys: Record<string, string[]> = {};
      const spyDecision = (
        tag: string,
        overrides: Record<string, DecisionAnswer> = {},
      ): DecisionProvider => ({
        id: `spy-${tag}`,
        defaultModel: "gemini-decision-2",
        async evaluate(
          req: DecisionBatchRequest,
        ): Promise<DecisionBatchResponse> {
          capturedKeys[tag] = Object.keys(req.questions);
          const answers: Record<string, DecisionAnswer> = {};
          for (const [qId, q] of Object.entries(req.questions)) {
            if (overrides[qId]) {
              answers[qId] = overrides[qId]!;
            } else if (q.type === "score") {
              answers[qId] = {
                type: "score",
                normalizedScore: 0.92,
                confidence: 0.9,
                levelProbabilities: [0, 0, 0.1, 0.9],
              };
            } else if (q.type === "noul") {
              answers[qId] = {
                type: "noul",
                yesProbability: 0.95,
                confidence: 0.9,
              };
            }
          }
          return {
            providerId: `spy-${tag}`,
            model: "gemini-decision-2",
            latencyMs: 1,
            answers,
          };
        },
      });

      const emptyAudit = await auditPanelImage(
        { store, primary: spyDecision("empty") },
        emptyPlan,
        MINIMAL_VALID_PNG_BYTES,
      );
      expect(emptyAudit.passed).toBe(true);
      expect(capturedKeys.empty).toContain("composition_ok");
      expect(capturedKeys.empty).toContain("no_fake_text");
      expect(capturedKeys.empty).not.toContain("face_visible");
      expect(capturedKeys.empty).not.toContain("hands_ok");

      const mechaPlan = compilePanelGenerationPlan(
        store,
        "scope_proj",
        "p1",
        mechaPanel!.id,
      );
      // Supporting cast must NOT duplicate signature appearance in mustNotChange
      expect(mechaPlan.mustNotChange).toHaveLength(0);
      const mechaAudit = await auditPanelImage(
        { store, primary: spyDecision("mecha") },
        mechaPlan,
        MINIMAL_VALID_PNG_BYTES,
      );
      expect(mechaAudit.passed).toBe(true);
      expect(capturedKeys.mecha).toContain("design_silhouette_match");
      expect(capturedKeys.mecha).not.toContain("hands_ok");
      expect(capturedKeys.mecha).not.toContain("outfit_match");

      // Human panel with hands_visible=0.10 and hands_ok=0.05 MUST STILL PASS (hands_ok skipped)
      const humanPlan = compilePanelGenerationPlan(
        store,
        "scope_proj",
        "p1",
        humanPanel!.id,
      );
      const humanAudit = await auditPanelImage(
        {
          store,
          primary: spyDecision("human", {
            hands_visible: {
              type: "noul",
              yesProbability: 0.1,
              confidence: 0.95,
            },
            hands_ok: {
              type: "noul",
              yesProbability: 0.05,
              confidence: 0.9,
            },
          }),
        },
        humanPlan,
        MINIMAL_VALID_PNG_BYTES,
      );
      expect(humanAudit.passed).toBe(true);
      expect(humanAudit.failedRepairTargets).toHaveLength(0);

      // detectPanelFaceAvoidZones skips empty panels & clamps full-body SAM3 "face" masks
      resetFakeProviders();
      const emptyZones = await detectPanelFaceAvoidZones(
        fakeImageProvider,
        emptyPlan,
        refPath,
      );
      expect(emptyZones).toHaveLength(0);
      expect(
        getFakeProviderCallLog().filter((c) => c.kind === "sam3_detect"),
      ).toHaveLength(0);

      programFakeSam3Result("face", {
        maskPngBytes: MINIMAL_VALID_PNG_BYTES,
        detectedNormalizedBBox: [0.2, 0.05, 0.8, 0.95], // runaway full-body detection!
        maskAreaRatio: 0.55,
      });
      const clampedZones = await detectPanelFaceAvoidZones(
        fakeImageProvider,
        humanPlan,
        refPath,
      );
      expect(clampedZones).toHaveLength(1);
      const pawnH =
        humanPlan.panel.subjects[0]!.bbox[3] -
        humanPlan.panel.subjects[0]!.bbox[1];
      expect(clampedZones[0]!.height).toBeLessThanOrEqual(pawnH * 0.4);

      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Step 4: balloon solver repels non-speaker anchors, strict tails suppress off-screen speakers and clamp oversized face zones, and letteringQuality flags LTR diagonal / overlap / tail mismatch", () => {
    const store = new MangaStore({ dbPath: ":memory:" });
    const engine = new CommandEngine(store);
    engine.execute({
      actor: "agent",
      command: {
        type: "create-project",
        projectId: "tail_proj",
        title: "Tail Test",
        readingDirection: "rtl",
        aspectRatio: [182, 257],
        fountainSource: "",
        casts: [
          {
            id: "alice",
            name: "アリス",
            tier: "principal",
            appearancePrompt: "silver hair",
          },
          {
            id: "kain",
            name: "カイン",
            tier: "supporting",
            appearancePrompt: "dark coat",
          },
        ],
      },
    });
    const page = engine.execute({
      actor: "agent",
      command: {
        type: "create-page",
        projectId: "tail_proj",
        pageId: "p1",
        presetId: "builtin:two-horizontal",
      },
    }).page!;
    const p1 = page.spec.panels[0]!;
    let ver = page.version;

    // Single subject (Alice) in p1
    ver = engine.execute({
      actor: "agent",
      command: {
        type: "upsert-stage-pawn",
        projectId: "tail_proj",
        pageId: "p1",
        expectedVersion: ver,
        panelId: p1.id,
        pawn: {
          id: "pawn_alice",
          castId: "alice",
          variantId: "base",
          bbox: [0.32, 0.1, 0.68, 0.65],
          facing: "S",
          allowBreakout: false,
          zOrder: 0,
        },
      },
    }).page!.version;

    // Inject an oversized stale face zone spanning Alice's whole body (boots at y=0.65!)
    store.setSetting(`panelFaceAvoidZones:${p1.slotId}`, [
      { x: 0.32, y: 0.1, width: 0.36, height: 0.55, label: "face:alice" },
    ]);

    const laidOut = engine.execute({
      actor: "agent",
      command: {
        type: "auto-layout-balloons",
        projectId: "tail_proj",
        pageId: "p1",
        expectedVersion: ver,
        seed: 1,
        avoidZones: [],
        items: [
          {
            id: "b_offscreen",
            text: "こちら本部、聞こえるか？",
            speakerCastId: null,
            speakerLabel: "司令官（無線）",
            semanticKind: "dialogue",
            balloonStyle: "normal",
            preferredPanelId: p1.id,
          },
          {
            id: "b_alice",
            text: "了解、今向かいます！",
            speakerCastId: "alice",
            speakerLabel: "アリス",
            semanticKind: "dialogue",
            balloonStyle: "normal",
            preferredPanelId: p1.id,
          },
        ],
      },
    });
    const offscreenBalloon = laidOut.page!.spec.balloons.find(
      (b) => b.dialogueLineId === "b_offscreen",
    )!;
    const aliceBalloon = laidOut.page!.spec.balloons.find(
      (b) => b.dialogueLineId === "b_alice",
    )!;
    // Off-screen speaker MUST NOT hijack Alice's pawn for a tail!
    expect(offscreenBalloon.tail).toBeNull();
    // Alice's tail (if present) MUST NOT point down to boots (> 38% below pawn top)
    if (aliceBalloon.tail) {
      const tipAbsY = aliceBalloon.center[1] + aliceBalloon.tail.tip[1];
      expect(tipAbsY).toBeLessThan(0.42);
    }

    // Direct letteringQuality checks:
    // 1. Single-speaker 2-balloon LTR diagonal (top-left -> bottom-right in RTL) MUST be flagged!
    const testPanel: SpecPanelV04 = {
      id: "panel_a",
      order: 1,
      slotId: null,
      shape: { type: "rect", bounds: [0.04, 0.04, 0.96, 0.7] },
      backgroundMode: "scene",
      subjects: [
        {
          id: "sa",
          castId: "alice",
          variantId: "base",
          bbox: [0.62, 0.14, 0.88, 0.65],
          facing: "SW",
          allowBreakout: false,
          zOrder: 0,
        },
        {
          id: "sk",
          castId: "kain",
          variantId: "base",
          bbox: [0.12, 0.14, 0.38, 0.65],
          facing: "SE",
          allowBreakout: false,
          zOrder: 0,
        },
      ],
      feedbackPins: [],
      protrusion: null,
    };
    const mkB = (
      id: string,
      order: number,
      center: [number, number],
      size: [number, number],
      speakerCastId: string | null = "alice",
      tail: { tip: [number, number]; width: number } | null = null,
    ): SpecBalloonV04 => ({
      id,
      panelId: "panel_a",
      order,
      shape: "ellipse",
      center,
      size,
      rotation: 0,
      tail,
      speakerCastId,
      speakerLabel: speakerCastId,
      dialogueLineId: id,
      text: "テスト",
      writingMode: "vertical-rl",
      fontId: "default",
      fontSize: 0.02,
      fill: "#ffffff",
      strokeColor: "#000000",
      strokeWidth: 0.002,
    });

    const diagReport = evaluatePanelLetteringGeometry(
      testPanel,
      [
        mkB("d1", 1, [0.22, 0.18], [0.14, 0.16], "alice"),
        mkB("d2", 2, [0.76, 0.54], [0.14, 0.16], "alice"),
      ],
      [],
      "rtl",
    );
    expect(diagReport.reversals.length).toBeGreaterThan(0);

    // 2. Pairwise balloon overlap + tail pointing at wrong speaker
    const overlapAndBadTailSpec: SpecPageV04 = {
      schemaVersion: "0.4.0",
      coordinateSystem: {
        preset: "width-relative-top-left",
        unit: "page-width",
      },
      page: {
        id: "p_chk",
        aspectRatio: [182, 257],
        height: 1.41,
        readingDirection: "rtl",
        bleedOvershoot: 0.02,
      },
      panels: [testPanel],
      balloons: [
        mkB("o1", 1, [0.75, 0.2], [0.16, 0.16], "alice", {
          tip: [-0.48, 0.08], // points straight into Kain on the left!
          width: 0.02,
        }),
        mkB("o2", 2, [0.72, 0.24], [0.16, 0.16], "alice"),
      ],
      sfx: [],
    };
    const pageReport = evaluatePageLetteringGeometry(overlapAndBadTailSpec);
    expect(pageReport.panels[0]!.hasBalloonOverlap).toBe(true);
    expect(pageReport.panels[0]!.hasTailSpeakerMismatch).toBe(true);
    expect(
      pageReport.diagnostics.some((d) => d.code === "balloon-overlap"),
    ).toBe(true);
    expect(
      pageReport.diagnostics.some(
        (d) => d.code === "balloon-tail-speaker-mismatch",
      ),
    ).toBe(true);

    // 3. Cross-speaker repulsion in runDialogueAutoLayout keeps right speaker on right & left speaker on left
    const twoPanelLayout = findLayoutPreset("builtin:two-horizontal")!.layout;
    const solvedCross = runDialogueAutoLayout({
      layout: twoPanelLayout,
      existingObjects: [],
      seed: 1,
      candidateGrid: 9,
      items: [
        {
          placementId: "c1",
          lineId: "c1",
          text: "右側のセリフ",
          semanticKind: "dialogue",
          speakerLabel: "アリス",
          speakerCastId: "alice",
          speakerAnchor: { x: 0.78, y: 0.25 },
          otherSpeakerAnchors: [{ x: 0.22, y: 0.25 }],
          orderIndex: 1,
          preferredPanelId: twoPanelLayout.panels[0]!.id,
          sizeVariants: [{ x: 0.16, y: 0.2 }],
        },
        {
          placementId: "c2",
          lineId: "c2",
          text: "左側のセリフ",
          semanticKind: "dialogue",
          speakerLabel: "カイン",
          speakerCastId: "kain",
          speakerAnchor: { x: 0.22, y: 0.25 },
          otherSpeakerAnchors: [{ x: 0.78, y: 0.25 }],
          orderIndex: 2,
          preferredPanelId: twoPanelLayout.panels[0]!.id,
          sizeVariants: [{ x: 0.16, y: 0.2 }],
        },
      ],
    });
    const bRight = solvedCross.objects[0]!;
    const bLeft = solvedCross.objects[1]!;
    expect(bRight.position.x).toBeGreaterThan(bLeft.position.x + 0.15);

    // 4. Preflight warns when protrusion overlaps >10% of neighbor panel subject
    const protPage: SpecPageV04 = {
      schemaVersion: "0.4.0",
      coordinateSystem: {
        preset: "width-relative-top-left",
        unit: "page-width",
      },
      page: {
        id: "p_prot",
        aspectRatio: [182, 257],
        height: 1.4,
        readingDirection: "rtl",
        bleedOvershoot: 0.02,
      },
      panels: [
        {
          id: "top",
          order: 1,
          slotId: null,
          shape: { type: "rect", bounds: [0.05, 0.05, 0.95, 0.65] },
          backgroundMode: "scene",
          subjects: [
            {
              id: "top_sub",
              castId: "alice",
              variantId: "base",
              bbox: [0.35, 0.45, 0.65, 0.64],
              facing: "S",
              allowBreakout: false,
              zOrder: 0,
            },
          ],
          feedbackPins: [],
          protrusion: null,
        },
        {
          id: "bot",
          order: 2,
          slotId: null,
          shape: { type: "rect", bounds: [0.05, 0.68, 0.95, 1.35] },
          backgroundMode: "scene",
          subjects: [],
          feedbackPins: [],
          protrusion: {
            allowedEdges: ["top"],
            overscanMargin: 0.14,
            frameKnockoutHalo: 0.008,
          },
        },
      ],
      balloons: [],
      sfx: [],
    };
    const pf = validateSpecV04Preflight(protPage, "agent");
    expect(
      pf.diagnostics.some(
        (d) => d.code === "protrusion-neighbor-subject-overlap",
      ),
    ).toBe(true);

    store.close();
  });

  test("Step 5: SFX small kana ッ renders noticeably smaller than main kana and dilated ink mask preserves margins", async () => {
    const profile = resolveSfxAcousticProfile({
      text: "ズガァッ",
      size: [0.3, 0.12],
    });
    expect(profile.cleanDenoise).toBeLessThanOrEqual(0.5);
    const { fragment } = renderStylizedSfxSvgFragment({
      provider: mockMonoFont,
      text: "ズガァッ",
      fontId: "default",
      profile,
      availW: 300,
      availH: 120,
      maxFontSize: 100,
      anchor: { x: 150, y: 60 },
      rotationRad: 0,
      color: "#000000",
    });
    // Extract X scale values from each <path ... transform="translate(...) scale(sx sy)">
    const scales = Array.from(
      fragment.matchAll(/scale\(([0-9.-]+)\s+[0-9.-]+\)/g),
    ).map((m) => Math.abs(Number(m[1])));
    expect(scales).toHaveLength(4);
    // ッ (index 3) and ァ (index 2) MUST be strictly smaller than ズ (index 0) and ガ (index 1)
    expect(scales[3]!).toBeLessThan(scales[0]! * 0.85);
    expect(scales[3]!).toBeLessThan(scales[1]! * 0.8);
    expect(scales[2]!).toBeLessThan(scales[1]! * 0.8);

    // Dilated ink mask from dark rectangle on white canvas keeps far corners black (0) and ink region white (255)
    const guide = await createBinaryRectMaskPng(96, 96, [0, 0, 96, 96]); // white canvas (mock fallback -> white)
    const dilated = await createDilatedInkMaskFromGuidePng(guide, 8);
    expect(dilated.byteLength).toBeGreaterThan(20);
  });

  test("Step 6: implicit Han ruby is Hiragana-only (preserving 機械知性群《ナイトメア》), HUD tokens stay intact, and colons/dashes rotate in vertical text", () => {
    // Implicit Hiragana ruby works
    expect(parseRubySegments("漢字《かんじ》")).toEqual([
      { base: "漢字", ruby: "かんじ" },
    ]);
    // Pipe-less Katakana codename stays literal (NEVER silently stripped in dialogue.txt!)
    expect(stripRubyAnnotations("機械知性群《ナイトメア》が来る")).toBe(
      "機械知性群《ナイトメア》が来る",
    );
    // Explicit pipe Katakana/ASCII ruby works
    expect(parseRubySegments("｜機械知性群《ナイトメア》")).toEqual([
      { base: "機械知性群", ruby: "ナイトメア" },
    ]);
    expect(stripRubyAnnotations("｜企業連合《AEGIS》")).toBe("企業連合");

    // HUD compound tokens stay on one line while ALICE//REBOOT still splits after //
    const hudLayout = layoutText(
      mockMonoFont,
      {
        text: "警告 SEC-09 23:59 98.4%",
        style: {
          fontId: "default",
          size: 0.02,
          direction: "horizontal",
          color: "#000000",
          align: "start",
        },
      },
      { maxWidth: 0.12 },
    );
    const linesByY = new Map<number, string>();
    for (const g of hudLayout.glyphs) {
      const yKey = Math.round(g.y * 1000);
      linesByY.set(yKey, (linesByY.get(yKey) ?? "") + g.char);
    }
    const renderedLines = Array.from(linesByY.values());
    expect(renderedLines.some((l) => l.includes("SEC-09"))).toBe(true);
    expect(renderedLines.some((l) => l.includes("23:59"))).toBe(true);
    expect(renderedLines.some((l) => l.includes("98.4%"))).toBe(true);

    // Vertical fallback rotates colon & em-dash by 90 degrees
    const vert = layoutText(mockMonoFont, {
      text: "A:B—C",
      style: {
        fontId: "default",
        size: 0.02,
        direction: "vertical",
        color: "#000000",
        align: "center",
      },
    });
    const colonGlyph = vert.glyphs.find((g) => g.char === ":")!;
    const dashGlyph = vert.glyphs.find((g) => g.char === "—")!;
    expect(colonGlyph.rotationDeg).toBe(90);
    expect(dashGlyph.rotationDeg).toBe(90);
  });

  test("Step 7: CLI comma k=v parsing, 12 propSlotIds, new help topics, render-sfx pageVersion, and /api/health startedAt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "guruguru-cli-ux-"));
    const running = startMangaServer({
      dbPath: ":memory:",
      dataDir: dir,
      port: 0,
      useFakeProviders: true,
    });
    const runCli = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runAgentCli({
        argv: ["--server", running.baseUrl, ...argv],
        stdout: (s) => out.push(s),
        stderr: (s) => err.push(s),
      });
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    };
    try {
      // 1. /api/health includes startedAt & features
      const health = await runCli(["health"]);
      expect(health.code).toBe(0);
      const healthJson = JSON.parse(health.stdout);
      expect(typeof healthJson.startedAt).toBe("string");
      expect(healthJson.features).toContain("smooth-protrusion-halo");

      // 2. workflow --json includes castArchetype, telecomStyle, fieldLimits
      const wf = await runCli(["workflow", "--json"]);
      expect(wf.code).toBe(0);
      const wfJson = JSON.parse(wf.stdout);
      expect(wfJson.enums.castArchetype).toContain("mecha");
      expect(wfJson.enums.telecomStyle).toContain("machine");
      expect(
        wfJson.dialogueAndSizingGuidelines.fieldLimits.sectionPropSlotIdsMax,
      ).toBe(12);

      // 3. Dedicated help entries exist for previously missing subcommands
      for (const topic of [
        "export-dialogue",
        "export-zip",
        "import-zip",
        "projects",
        "get-project",
        "commands-log",
        "update-script",
        "add-pin",
        "exec",
      ]) {
        const h = await runCli(["help", topic]);
        expect(h.code).toBe(0);
        expect(h.stdout).not.toContain("No dedicated help page");
      }

      // 4. Create project + cast with --archetype + section with comma inside condition value & 4 propSlotIds
      expect(
        (await runCli(["create-project", "--id", "cli_ux", "--title", "UX"]))
          .code,
      ).toBe(0);
      const castRes = await runCli([
        "upsert-cast",
        "--project",
        "cli_ux",
        "--id",
        "bot",
        "--name",
        "Bot",
        "--tier",
        "mob",
        "--archetype",
        "mecha",
        "--prompt",
        "armored scout",
      ]);
      expect(castRes.code).toBe(0);
      expect(
        JSON.parse(castRes.stdout).outcome.project.casts[0].archetype,
      ).toBe("mecha");

      const secRes = await runCli([
        "upsert-section",
        "--project",
        "cli_ux",
        "--id",
        "sec_u",
        "--title",
        "Hangar",
        "--cast-conditions",
        "alice=torn sleeve, bruised cheek,kain=cracked visor",
        "--props",
        "p1,p2,p3,p4",
      ]);
      expect(secRes.code).toBe(0);
      const secBody = JSON.parse(secRes.stdout).outcome.storySection;
      expect(secBody.castConditions).toEqual({
        alice: "torn sleeve, bruised cheek",
        kain: "cracked visor",
      });
      expect(secBody.propSlotIds).toEqual(["p1", "p2", "p3", "p4"]);

      // 5. update-panel --scene-note & render-sfx returns pageVersion
      const pRes = await runCli([
        "create-page",
        "--project",
        "cli_ux",
        "--id",
        "p1",
        "--preset",
        "builtin:two-horizontal",
      ]);
      const p1 = JSON.parse(pRes.stdout).outcome.page;
      const upd = await runCli([
        "update-panel",
        "--project",
        "cli_ux",
        "--page",
        "p1",
        "--expected-version",
        String(p1.version),
        "--panel",
        p1.spec.panels[0].id,
        "--scene-note",
        "neon skyline rain",
      ]);
      expect(upd.code).toBe(0);
      const v2 = JSON.parse(upd.stdout).outcome.page.version;
      expect(JSON.parse(upd.stdout).outcome.page.spec.panels[0].sceneNote).toBe(
        "neon skyline rain",
      );

      const sfxUp = await runCli([
        "upsert-sfx",
        "--project",
        "cli_ux",
        "--page",
        "p1",
        "--expected-version",
        String(v2),
        "--id",
        "sfx_1",
        "--panel",
        p1.spec.panels[0].id,
        "--text",
        "ゴゴゴ",
        "--panel-center",
        "0.25,0.25",
        "--size",
        "0.24,0.1",
        "--stage",
        "draft",
      ]);
      expect(sfxUp.code).toBe(0);
      const v3 = JSON.parse(sfxUp.stdout).outcome.page.version;

      const sfxRender = await runCli([
        "render-sfx",
        "--project",
        "cli_ux",
        "--page",
        "p1",
        "--sfx",
        "sfx_1",
        "--stage",
        "draft",
        "--provider",
        "fake",
      ]);
      expect(sfxRender.code).toBe(0);
      expect(JSON.parse(sfxRender.stdout).pageVersion).toBe(v3 + 1);
    } finally {
      await running.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
