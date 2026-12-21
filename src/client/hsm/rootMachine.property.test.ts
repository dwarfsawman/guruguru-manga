import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import type {
  PageRecord,
  ProjectSnapshot,
  ProjectSseEvent,
} from "../../shared/commands";
import { findLayoutPreset } from "../../shared/layoutPresets";
import { pageLayoutToSpecV04 } from "../../shared/specV04";
import {
  createInitialRootHsmState,
  transitionRootHsm,
  type RootHsmEvent,
  type RootHsmState,
} from "./rootMachine";

function makeBaseSnapshot(): ProjectSnapshot {
  const preset = findLayoutPreset("builtin:two-horizontal")!;
  const spec = pageLayoutToSpecV04(preset.layout, {
    pageId: "page_1",
    title: "Test Page",
  });
  const now = "2026-12-20T00:00:00.000Z";
  const page: PageRecord = {
    id: "page_1",
    projectId: "proj_1",
    pageNumber: 1,
    storySectionId: null,
    version: 1,
    spec,
    createdAt: now,
    updatedAt: now,
  };
  return {
    project: {
      id: "proj_1",
      title: "HSM Test",
      readingDirection: "rtl",
      aspectRatio: [182, 257],
      fountainSource: "",
      casts: [],
      createdAt: now,
      updatedAt: now,
    },
    storySections: [],
    pages: [page],
    slots: [],
    revisions: [],
  };
}

function makeReadyState(): RootHsmState {
  const init = createInitialRootHsmState();
  const snap = makeBaseSnapshot();
  return transitionRootHsm(init, { type: "SNAPSHOT_LOADED", snapshot: snap })
    .nextState;
}

describe("ADR-003 Pure Root HSM Mediator property-based tests (fast-check)", () => {
  test("fc.property: transitionRootHsm is strictly pure and deterministic", () => {
    const eventArb: fc.Arbitrary<RootHsmEvent> = fc.oneof(
      fc.constant<RootHsmEvent>({ type: "SELECT_TOOL", tool: "select" }),
      fc.constant<RootHsmEvent>({ type: "SELECT_TOOL", tool: "mask" }),
      fc.record<RootHsmEvent>({
        type: fc.constant("SSE_EVENT_RECEIVED" as const),
        event: fc.record<ProjectSseEvent>({
          eventId: fc.string({ minLength: 1, maxLength: 8 }),
          projectId: fc.constant("proj_1"),
          pageId: fc.constant("page_1"),
          version: fc.integer({ min: 1, max: 10 }),
          actor: fc.constantFrom<"human" | "agent">("human", "agent"),
          commandType: fc.constant("upsert-stage-pawn" as const),
          timestamp: fc.constant("2026-12-20T00:00:01.000Z"),
        }),
      }),
    );

    fc.assert(
      fc.property(eventArb, (ev) => {
        const base = makeReadyState();
        const r1 = transitionRootHsm(base, ev);
        const r2 = transitionRootHsm(base, ev);
        expect(r1).toEqual(r2);
      }),
      { numRuns: 60 },
    );
  });

  test("fc.commands: random interleaved drags, mask brushes, mid-drag SSE bursts, saves, 409 conflicts, and cancels preserve HSM invariants", () => {
    interface Model {
      committedVersion: number;
      sseBufferedCount: number;
    }

    interface RealHarness {
      state: RootHsmState;
      lastEffectsCount: number;
    }

    const panelId = makeBaseSnapshot().pages[0]!.spec.panels[0]!.id;

    const startVertexDrag = fc
      .record({
        x: fc.double({
          min: 0.05,
          max: 0.9,
          noNaN: true,
          noDefaultInfinity: true,
        }),
        y: fc.double({
          min: 0.05,
          max: 0.6,
          noNaN: true,
          noDefaultInfinity: true,
        }),
      })
      .map(({ x, y }) => ({
        check: (_m: Readonly<Model>) => true,
        run(_m: Model, real: RealHarness) {
          if (real.state.phase !== "Ready.Idle") return;
          const res = transitionRootHsm(real.state, {
            type: "GIZMO_POINTER_DOWN",
            pageId: "page_1",
            drag: {
              kind: "vertex",
              panelId,
              vertexIndex: 0,
              origin: [0.05, 0.05],
              current: [x, y],
            },
          });
          real.state = res.nextState;
          expect(real.state.phase).toBe("Ready.DraggingGizmo");
          expect(res.effects).toHaveLength(0);
        },
        toString: () => "StartVertexDrag",
      }));

    const moveVertexDrag = fc
      .record({
        x: fc.double({
          min: 0.02,
          max: 0.95,
          noNaN: true,
          noDefaultInfinity: true,
        }),
        y: fc.double({
          min: 0.02,
          max: 0.7,
          noNaN: true,
          noDefaultInfinity: true,
        }),
      })
      .map(({ x, y }) => ({
        check: () => true,
        run(_m: Model, real: RealHarness) {
          if (real.state.phase !== "Ready.DraggingGizmo") return;
          const res = transitionRootHsm(real.state, {
            type: "GIZMO_POINTER_MOVE",
            pageId: "page_1",
            pointer: [x, y],
          });
          real.state = res.nextState;
          expect(real.state.phase).toBe("Ready.DraggingGizmo");
          expect(res.effects).toHaveLength(0);
        },
        toString: () => "MoveVertexDrag",
      }));

    const startMaskBrush = fc
      .record({
        x: fc.double({
          min: 0.1,
          max: 0.9,
          noNaN: true,
          noDefaultInfinity: true,
        }),
        y: fc.double({
          min: 0.1,
          max: 0.9,
          noNaN: true,
          noDefaultInfinity: true,
        }),
      })
      .map(({ x, y }) => ({
        check: () => true,
        run(_m: Model, real: RealHarness) {
          if (real.state.phase !== "Ready.Idle") return;
          const res = transitionRootHsm(real.state, {
            type: "MASK_STROKE_START",
            pageId: "page_1",
            panelId,
            slotId: "pslot_1",
            mode: "add",
            brushRadiusNorm: 0.02,
            point: [x, y],
          });
          real.state = res.nextState;
          expect(real.state.phase).toBe("Ready.BrushingMask");
          expect(res.effects).toHaveLength(0);
        },
        toString: () => "StartMaskBrush",
      }));

    const arriveSse = fc.integer({ min: 1, max: 15 }).map((v) => ({
      check: () => true,
      run(m: Model, real: RealHarness) {
        const beforeWorking = real.state.workingPage;
        const wasContinuous =
          real.state.phase === "Ready.DraggingGizmo" ||
          real.state.phase === "Ready.BrushingMask" ||
          real.state.phase === "Ready.SavingCommand";
        const res = transitionRootHsm(real.state, {
          type: "SSE_EVENT_RECEIVED",
          event: {
            eventId: `ev_${v}`,
            projectId: "proj_1",
            pageId: "page_1",
            version: m.committedVersion + (v % 3),
            actor: "agent",
            commandType: "add-feedback-pin",
            timestamp: "2026-12-20T00:00:05.000Z",
          },
        });
        real.state = res.nextState;
        if (wasContinuous) {
          // ADR-003 invariant: SSE must be strictly queued, never clobbering active drag/brush preview
          m.sseBufferedCount += 1;
          expect(real.state.pendingSseEvents).toHaveLength(m.sseBufferedCount);
          expect(real.state.workingPage).toBe(beforeWorking);
          expect(res.effects).toHaveLength(0);
        } else {
          expect(real.state.pendingSseEvents).toHaveLength(0);
        }
      },
      toString: () => `SseArrival(${v})`,
    }));

    const finishGesture = fc
      .constantFrom<"commit" | "cancel">("commit", "cancel")
      .map((kind) => ({
        check: () => true,
        run(m: Model, real: RealHarness) {
          if (kind === "cancel") {
            if (
              real.state.phase !== "Ready.DraggingGizmo" &&
              real.state.phase !== "Ready.BrushingMask"
            ) {
              return;
            }
            const res = transitionRootHsm(real.state, {
              type: "POINTER_CANCEL",
            });
            real.state = res.nextState;
            m.sseBufferedCount = 0;
            expect(real.state.phase).toBe("Ready.Idle");
            expect(real.state.pendingSseEvents).toHaveLength(0);
            expect(real.state.workingPage).toEqual(real.state.committedPage);
            return;
          }

          if (real.state.phase === "Ready.DraggingGizmo") {
            const res = transitionRootHsm(real.state, {
              type: "GIZMO_POINTER_UP",
              pageId: "page_1",
            });
            real.state = res.nextState;
            expect(real.state.phase).toBe("Ready.SavingCommand");
            const post = res.effects.find((e) => e.type === "POST_COMMAND");
            expect(post).toBeDefined();
            if (post && post.type === "POST_COMMAND") {
              expect(post.envelope.actor).toBe("human");
            }
          } else if (real.state.phase === "Ready.BrushingMask") {
            const res = transitionRootHsm(real.state, {
              type: "MASK_STROKE_END",
              pageId: "page_1",
            });
            real.state = res.nextState;
            m.sseBufferedCount = 0;
            expect(real.state.phase).toBe("Ready.Idle");
            expect(real.state.pendingSseEvents).toHaveLength(0);
          }
        },
        toString: () => `FinishGesture(${kind})`,
      }));

    const resolveSave = fc
      .constantFrom<"ok" | "conflict" | "validation">(
        "ok",
        "conflict",
        "validation",
      )
      .map((outcomeKind) => ({
        check: () => true,
        run(m: Model, real: RealHarness) {
          if (real.state.phase !== "Ready.SavingCommand") return;
          const prevCommitted = real.state.committedPage!;
          if (outcomeKind === "ok") {
            const nextVersion = prevCommitted.version + 1;
            const nextPage: PageRecord = {
              ...prevCommitted,
              version: nextVersion,
            };
            const res = transitionRootHsm(real.state, {
              type: "COMMAND_SUCCEEDED",
              outcome: {
                commandType: "move-panel-vertex",
                projectId: "proj_1",
                page: nextPage,
                diagnostics: [],
                logEntry: {
                  id: "cmd_ok",
                  projectId: "proj_1",
                  pageId: "page_1",
                  actor: "human",
                  commandType: "move-panel-vertex",
                  expectedVersion: prevCommitted.version,
                  resultingVersion: nextVersion,
                  payloadJson: "{}",
                  diffPatch: null,
                  createdAt: "2026-12-20T00:00:10.000Z",
                },
              },
            });
            real.state = res.nextState;
            m.committedVersion = nextVersion;
            m.sseBufferedCount = 0;
          } else if (outcomeKind === "conflict") {
            const serverVersion = prevCommitted.version + 2;
            const latestPage: PageRecord = {
              ...prevCommitted,
              version: serverVersion,
            };
            const res = transitionRootHsm(real.state, {
              type: "COMMAND_CONFLICTED",
              pageId: "page_1",
              expectedVersion: prevCommitted.version,
              currentVersion: serverVersion,
              latestPage,
            });
            real.state = res.nextState;
            m.committedVersion = serverVersion;
            m.sseBufferedCount = 0;
            expect(real.state.committedPage?.version).toBe(serverVersion);
          } else {
            const res = transitionRootHsm(real.state, {
              type: "COMMAND_VALIDATION_FAILED",
              message: "Invalid geometry",
            });
            real.state = res.nextState;
            m.sseBufferedCount = 0;
            expect(real.state.committedPage?.version).toBe(m.committedVersion);
          }

          // Post-resolution invariants
          expect(real.state.phase).toBe("Ready.Idle");
          expect(real.state.pendingSseEvents).toHaveLength(0);
          expect(real.state.committedPage!.version).toBeGreaterThanOrEqual(
            prevCommitted.version,
          );
          expect(real.state.workingPage).toEqual(real.state.committedPage);
        },
        toString: () => `ResolveSave(${outcomeKind})`,
      }));

    const cmdsArb = fc.commands<Model, RealHarness>(
      [
        startVertexDrag,
        moveVertexDrag,
        startMaskBrush,
        arriveSse,
        finishGesture,
        resolveSave,
      ],
      { maxCommands: 30 },
    );

    fc.assert(
      fc.property(cmdsArb, (cmds) => {
        const model: Model = { committedVersion: 1, sseBufferedCount: 0 };
        const real: RealHarness = {
          state: makeReadyState(),
          lastEffectsCount: 0,
        };
        fc.modelRun(() => ({ model, real }), cmds);
      }),
      { numRuns: 50 },
    );
  });

  test("On-page critique pin gesture buffers SSE during Ready.PlacingPin and produces point or region draft", () => {
    const base = makeReadyState();
    const panelId = base.committedPage!.spec.panels[0]!.id;

    // 1. Start dragging a region box on the manga page
    const s1 = transitionRootHsm(base, {
      type: "PIN_GESTURE_START",
      pageId: "page_1",
      panelId,
      point: [0.2, 0.2],
    });
    expect(s1.nextState.phase).toBe("Ready.PlacingPin");

    // Mid-gesture SSE must be buffered, never clobbering activePinGesture
    const sSse = transitionRootHsm(s1.nextState, {
      type: "SSE_EVENT_RECEIVED",
      event: {
        eventId: "ev_pin_mid",
        projectId: "proj_1",
        pageId: "page_1",
        version: 2,
        actor: "agent",
        commandType: "upsert-sfx",
        timestamp: "2026-12-20T00:01:00.000Z",
      },
    });
    expect(sSse.nextState.pendingSseEvents).toHaveLength(1);
    expect(sSse.effects).toHaveLength(0);

    const s2 = transitionRootHsm(sSse.nextState, {
      type: "PIN_GESTURE_MOVE",
      pageId: "page_1",
      point: [0.45, 0.5],
    });
    const s3 = transitionRootHsm(s2.nextState, {
      type: "PIN_GESTURE_END",
      pageId: "page_1",
    });
    expect(s3.nextState.phase).toBe("Ready.Idle");
    expect(s3.nextState.pinDraft?.mode).toBe("create");
    expect(s3.nextState.pinDraft?.region).toEqual([0.2, 0.2, 0.45, 0.5]);
    expect(s3.nextState.pinDraft?.position).toEqual([0.325, 0.35]);
    // Buffered SSE drained after gesture end
    expect(s3.effects.some((e) => e.type === "FETCH_PROJECT_SNAPSHOT")).toBe(
      true,
    );

    // 2. Type annotation text & target noun, then commit
    const s4 = transitionRootHsm(s3.nextState, {
      type: "UPDATE_PIN_DRAFT",
      instruction: "右手の指を修正",
      targetNoun: "hand",
    });
    const s5 = transitionRootHsm(s4.nextState, { type: "COMMIT_PIN_DRAFT" });
    expect(s5.nextState.phase).toBe("Ready.SavingCommand");
    expect(s5.effects).toHaveLength(1);
    const post = s5.effects[0]!;
    expect(post.type).toBe("POST_COMMAND");
    if (post.type === "POST_COMMAND") {
      expect(post.envelope.command.type).toBe("add-feedback-pin");
      if (post.envelope.command.type === "add-feedback-pin") {
        expect(post.envelope.command.pin.region).toEqual([0.2, 0.2, 0.45, 0.5]);
        expect(post.envelope.command.pin.instruction).toBe("右手の指を修正");
      }
    }
  });

  test("STEP_PAGE / FIRST_PAGE / LAST_PAGE and REORDER_PAGES obey bounds and emit commands cleanly", () => {
    const snap = makeBaseSnapshot();
    const p2: PageRecord = {
      ...snap.pages[0]!,
      id: "page_2",
      pageNumber: 2,
    };
    const p3: PageRecord = {
      ...snap.pages[0]!,
      id: "page_3",
      pageNumber: 3,
    };
    const multiSnap: ProjectSnapshot = {
      ...snap,
      pages: [snap.pages[0]!, p2, p3],
    };
    const ready = transitionRootHsm(createInitialRootHsmState(), {
      type: "SNAPSHOT_LOADED",
      snapshot: multiSnap,
    }).nextState;

    const next1 = transitionRootHsm(ready, {
      type: "STEP_PAGE",
      delta: 1,
    }).nextState;
    expect(next1.activePageId).toBe("page_2");

    const last = transitionRootHsm(next1, { type: "LAST_PAGE" }).nextState;
    expect(last.activePageId).toBe("page_3");

    // Stepping past last page is a no-op
    const pastLast = transitionRootHsm(last, { type: "STEP_PAGE", delta: 1 });
    expect(pastLast.nextState.activePageId).toBe("page_3");

    const first = transitionRootHsm(last, { type: "FIRST_PAGE" }).nextState;
    expect(first.activePageId).toBe("page_1");

    // Reorder emits reorder-pages command
    const reordered = transitionRootHsm(first, {
      type: "REORDER_PAGES",
      orderedPageIds: ["page_3", "page_1", "page_2"],
    });
    expect(reordered.nextState.phase).toBe("Ready.SavingCommand");
    expect(reordered.effects[0]?.type).toBe("POST_COMMAND");
  });
});
