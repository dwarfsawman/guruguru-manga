import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fc from "fast-check";
import { BODY_FACING_8, type BodyFacing8 } from "../shared/domain";
import {
  detectSharedBoundaries,
  toEditableNameLayout,
} from "../shared/nameLayoutEdit";
import { specV04ToPageLayout } from "../shared/specV04";
import {
  CommandEngine,
  CommandValidationError,
  VersionConflictError,
} from "./commandEngine";
import { MangaStore } from "./db";

describe("Phase 2 CommandEngine & hybrid bun:sqlite store", () => {
  let tempDir: string;
  let store: MangaStore;
  let engine: CommandEngine;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "guruguru-cmd-test-"));
    store = new MangaStore({ dbPath: ":memory:", dataDir: tempDir });
    engine = new CommandEngine(store);
  });

  afterEach(() => {
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("records Bun.diff unified patches on script updates and page spatial edits", () => {
    engine.execute({
      actor: "agent",
      command: {
        type: "create-project",
        projectId: "proj_alice",
        title: "ALICE//REBOOT",
        fountainSource: "INT. COCKPIT - NIGHT\n\n@アリス\n行くよ。\n",
      },
    });

    const scriptUpdate = engine.execute({
      actor: "human",
      command: {
        type: "update-script",
        projectId: "proj_alice",
        fountainSource: "INT. COCKPIT - NIGHT\n\n@アリス\nまだ終われない！\n",
      },
    });
    expect(scriptUpdate.logEntry.diffPatch).toContain("-行くよ。");
    expect(scriptUpdate.logEntry.diffPatch).toContain("+まだ終われない！");

    const createdPage = engine.execute({
      actor: "agent",
      command: {
        type: "create-page",
        projectId: "proj_alice",
        pageId: "page_001",
        presetId: "builtin:three-hero-top",
      },
    });
    expect(createdPage.page?.version).toBe(1);
    expect(createdPage.page?.spec.panels).toHaveLength(3);
    // Every panel automatically receives a PanelSlot in SQLite
    for (const panel of createdPage.page!.spec.panels) {
      expect(panel.slotId).toBeTruthy();
      expect(store.getSlot("proj_alice", panel.slotId!)?.kind).toBe("panel");
    }

    const heroPanelId = createdPage.page!.spec.panels[0]!.id;
    const pawnAdded = engine.execute({
      actor: "agent",
      command: {
        type: "upsert-stage-pawn",
        projectId: "proj_alice",
        pageId: "page_001",
        expectedVersion: 1,
        panelId: heroPanelId,
        pawn: {
          id: "pawn_alice",
          castId: "alice",
          variantId: "pilot",
          bbox: [0.25, 0.08, 0.72, 0.68],
          facing: "S",
          poseNote: "gripping cockpit stick",
          allowBreakout: true,
          zOrder: 0,
        },
      },
    });
    expect(pawnAdded.page?.version).toBe(2);
    expect(pawnAdded.regenerationRoute).toBe("txt2img");
    expect(pawnAdded.logEntry.diffPatch).toContain('"pawn_alice"');

    // Stale expectedVersion must throw VersionConflictError (409)
    expect(() =>
      engine.execute({
        actor: "human",
        command: {
          type: "add-feedback-pin",
          projectId: "proj_alice",
          pageId: "page_001",
          expectedVersion: 1,
          panelId: heroPanelId,
          pin: {
            id: "pin_1",
            position: [0.4, 0.4],
            pawnId: "pawn_alice",
            targetNoun: "hand",
            instruction: "fix fingers",
            resolved: false,
          },
        },
      }),
    ).toThrow(VersionConflictError);

    // Pin with matching expectedVersion=2 routes to local SAM3 inpaint
    const pinAdded = engine.execute({
      actor: "human",
      command: {
        type: "add-feedback-pin",
        projectId: "proj_alice",
        pageId: "page_001",
        expectedVersion: 2,
        panelId: heroPanelId,
        pin: {
          id: "pin_1",
          position: [0.4, 0.4],
          pawnId: "pawn_alice",
          targetNoun: "hand",
          instruction: "fix fingers",
          resolved: false,
        },
      },
    });
    expect(pinAdded.page?.version).toBe(3);
    expect(pinAdded.regenerationRoute).toBe("inpaint");
  });

  test("supports polygon split, shared boundary gutter slide, and balloon auto-layout", () => {
    engine.execute({
      actor: "agent",
      command: {
        type: "create-project",
        projectId: "proj_geom",
        title: "Geometry Ops",
      },
    });
    const pageOut = engine.execute({
      actor: "agent",
      command: {
        type: "create-page",
        projectId: "proj_geom",
        pageId: "p1",
        presetId: "builtin:two-vertical",
      },
    });
    const editable = toEditableNameLayout(
      specV04ToPageLayout(pageOut.page!.spec),
    );
    const boundaries = detectSharedBoundaries(editable);
    expect(boundaries.length).toBeGreaterThanOrEqual(1);

    const slid = engine.execute({
      actor: "human",
      command: {
        type: "slide-shared-boundary",
        projectId: "proj_geom",
        pageId: "p1",
        expectedVersion: 1,
        boundaryId: boundaries[0]!.id,
        delta: 0.04,
      },
    });
    expect(slid.page?.version).toBe(2);

    const firstPanelId = slid.page!.spec.panels[0]!.id;
    const split = engine.execute({
      actor: "human",
      command: {
        type: "split-panel",
        projectId: "proj_geom",
        pageId: "p1",
        expectedVersion: 2,
        panelId: firstPanelId,
        newPanelId: "p_split_new",
        lineStart: [-0.1, 0.65],
        lineEnd: [1.1, 0.72],
        gutter: 0.02,
      },
    });
    expect(split.page?.version).toBe(3);
    expect(split.page?.spec.panels).toHaveLength(3);
    expect(
      store.listSlots("proj_geom").filter((s) => s.kind === "panel"),
    ).toHaveLength(3);

    const laidOut = engine.execute({
      actor: "agent",
      command: {
        type: "auto-layout-balloons",
        projectId: "proj_geom",
        pageId: "p1",
        expectedVersion: 3,
        seed: 7,
        items: [
          { id: "line_1", text: "聞こえるかアリス！", speakerCastId: "man" },
          { id: "line_2", text: "私が止めなきゃ。", speakerCastId: "alice" },
        ],
      },
    });
    expect(laidOut.page?.version).toBe(4);
    expect(laidOut.page?.spec.balloons).toHaveLength(2);
  });

  test("enforces asymmetric preflight and non-degradation revision rollback in SQLite", () => {
    engine.execute({
      actor: "agent",
      command: {
        type: "create-project",
        projectId: "proj_gate",
        title: "Gate & Rollback",
      },
    });
    const created = engine.execute({
      actor: "agent",
      command: {
        type: "create-page",
        projectId: "proj_gate",
        pageId: "p1",
        presetId: "builtin:two-horizontal",
      },
    });
    const spec = structuredClone(created.page!.spec);
    spec.panels[0]!.shotScale = "closeup";
    spec.panels[0]!.subjects = [
      {
        id: "s1",
        castId: "alice",
        variantId: "base",
        bbox: [0.1, 0.1, 0.45, 0.5],
        facing: "S",
        allowBreakout: false,
        zOrder: 0,
      },
      {
        id: "s2",
        castId: "mira",
        variantId: "base",
        bbox: [0.5, 0.1, 0.85, 0.5],
        facing: "S",
        allowBreakout: false,
        zOrder: 1,
      },
    ];

    // Agent is blocked by closeup crowding hard constraint
    expect(() =>
      engine.execute({
        actor: "agent",
        command: {
          type: "replace-page-spec",
          projectId: "proj_gate",
          pageId: "p1",
          expectedVersion: 1,
          spec,
        },
      }),
    ).toThrow(CommandValidationError);

    // Human GUI drop is allowed with non-blocking warning
    const humanSaved = engine.execute({
      actor: "human",
      command: {
        type: "replace-page-spec",
        projectId: "proj_gate",
        pageId: "p1",
        expectedVersion: 1,
        spec,
      },
    });
    expect(humanSaved.page?.version).toBe(2);
    expect(humanSaved.diagnostics[0]?.severity).toBe("warning");

    // Non-degradation rollback on Slot revisions
    const slotId = humanSaved.page!.spec.panels[0]!.slotId!;
    const baseRev = engine.execute({
      actor: "agent",
      command: {
        type: "record-revision",
        projectId: "proj_gate",
        slotId,
        revisionId: "rev_base",
        kind: "txt2img",
        imagePath: "/data/rev_base.png",
        auditScore: 0.84,
      },
    });
    expect(baseRev.rolledBackToParent).toBe(false);
    expect(baseRev.revision?.id).toBe("rev_base");

    const degradedInpaint = engine.execute({
      actor: "agent",
      command: {
        type: "record-revision",
        projectId: "proj_gate",
        slotId,
        revisionId: "rev_bad_inpaint",
        parentId: "rev_base",
        kind: "inpaint",
        imagePath: "/data/rev_bad.png",
        maskPath: "/data/mask.png",
        auditScore: 0.61,
      },
    });
    expect(degradedInpaint.rolledBackToParent).toBe(true);
    expect(degradedInpaint.revision?.id).toBe("rev_base");
    const persistedRevs = store.listRevisionsForSlot(slotId);
    expect(persistedRevs.find((r) => r.isActive)?.id).toBe("rev_base");
  });

  test("fast-check stateful command sequences preserve optimistic locking and slot invariants", () => {
    interface SimModel {
      version: number;
      logCount: number;
      panelId: string;
    }

    const cmdsArb = fc.commands<SimModel, CommandEngine>(
      [
        fc
          .record({
            actor: fc.constantFrom<"human" | "agent">("human", "agent"),
            pawnId: fc.constantFrom("pawn_a", "pawn_b"),
            x: fc.double({
              min: 0.1,
              max: 0.5,
              noNaN: true,
              noDefaultInfinity: true,
            }),
            y: fc.double({
              min: 0.1,
              max: 0.4,
              noNaN: true,
              noDefaultInfinity: true,
            }),
            facing: fc.constantFrom<BodyFacing8>(...BODY_FACING_8),
          })
          .map((p) => ({
            check: () => true,
            run(m: SimModel, real: CommandEngine) {
              const out = real.execute({
                actor: p.actor,
                command: {
                  type: "upsert-stage-pawn",
                  projectId: "proj_fc",
                  pageId: "page_fc",
                  expectedVersion: m.version,
                  panelId: m.panelId,
                  pawn: {
                    id: p.pawnId,
                    castId: "alice",
                    variantId: "base",
                    bbox: [p.x, p.y, p.x + 0.25, p.y + 0.3],
                    facing: p.facing,
                    allowBreakout: false,
                    zOrder: 0,
                  },
                },
              });
              m.version += 1;
              m.logCount += 1;
              expect(out.page?.version).toBe(m.version);
            },
            toString: () => `UpsertPawn(${p.pawnId},${p.facing})`,
          })),
        fc.integer({ min: 1, max: 5 }).map((offset) => ({
          check: (m: Readonly<SimModel>) => m.version > 1,
          run(m: SimModel, real: CommandEngine) {
            const staleVersion = Math.max(1, m.version - offset);
            if (staleVersion === m.version) return;
            expect(() =>
              real.execute({
                actor: "agent",
                command: {
                  type: "add-feedback-pin",
                  projectId: "proj_fc",
                  pageId: "page_fc",
                  expectedVersion: staleVersion,
                  panelId: m.panelId,
                  pin: {
                    id: "stale_pin",
                    position: [0.3, 0.3],
                    instruction: "stale attempt",
                    resolved: false,
                  },
                },
              }),
            ).toThrow(VersionConflictError);
            // Version and command_log count must NOT advance on conflict
            expect(real.store.getPage("proj_fc", "page_fc")?.version).toBe(
              m.version,
            );
            expect(real.store.listCommandLogs("proj_fc", 500)).toHaveLength(
              m.logCount,
            );
          },
          toString: () => `StaleAttempt(-${offset})`,
        })),
      ],
      { maxCommands: 20 },
    );

    fc.assert(
      fc.property(cmdsArb, (cmds) => {
        const localStore = new MangaStore({
          dbPath: ":memory:",
          dataDir: tempDir,
        });
        try {
          const localEngine = new CommandEngine(localStore);
          localEngine.execute({
            actor: "agent",
            command: {
              type: "create-project",
              projectId: "proj_fc",
              title: "FC Sim",
            },
          });
          const p = localEngine.execute({
            actor: "agent",
            command: {
              type: "create-page",
              projectId: "proj_fc",
              pageId: "page_fc",
              presetId: "builtin:two-horizontal",
            },
          });
          const model: SimModel = {
            version: 1,
            logCount: 2,
            panelId: p.page!.spec.panels[0]!.id,
          };
          fc.modelRun(() => ({ model, real: localEngine }), cmds);
        } finally {
          localStore.close();
        }
      }),
      { numRuns: 40 },
    );
  });
});
