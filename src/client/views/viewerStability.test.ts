import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { PageRecord, ProjectSnapshot } from "../../shared/commands";
import { findLayoutPreset } from "../../shared/layoutPresets";
import { pageLayoutToSpecV04 } from "../../shared/specV04";
import {
  createInitialRootHsmState,
  transitionRootHsm,
} from "../hsm/rootMachine";
import {
  buildInspectorRenderKey,
  type InspectorViewParams,
} from "./inspectorView";
import {
  buildFilmstripStructureKey,
  computeMinimalScrollTopForBounds,
} from "./pageFilmstripView";
import { isToolbarOnlyFastPath } from "./rootView";

function makePage(id: string, pageNumber: number, version = 1): PageRecord {
  const preset = findLayoutPreset("builtin:two-horizontal")!;
  const spec = pageLayoutToSpecV04(preset.layout, {
    pageId: id,
    title: `Page ${pageNumber}`,
  });
  const now = "2026-12-20T00:00:00.000Z";
  return {
    id,
    projectId: "proj_1",
    pageNumber,
    storySectionId: "sec_1",
    version,
    spec,
    createdAt: now,
    updatedAt: now,
  };
}

function makeSnapshot(pages: PageRecord[]): ProjectSnapshot {
  const now = "2026-12-20T00:00:00.000Z";
  return {
    project: {
      id: "proj_1",
      title: "Viewer Stability Test",
      readingDirection: "rtl",
      aspectRatio: [182, 257],
      fountainSource: "",
      casts: [],
      createdAt: now,
      updatedAt: now,
    },
    storySections: [],
    pages,
    slots: [],
    revisions: [],
  };
}

describe("Viewer scroll & DOM stability helpers", () => {
  test("buildFilmstripStructureKey stays identical on active-page switch and changes on structural/image/pin mutations", () => {
    const p1 = makePage("p1", 1, 1);
    const p2 = makePage("p2", 2, 1);
    const panelSlotId = "slot_p1_0";
    p1.spec.panels[0]!.slotId = panelSlotId;

    const urls1 = { [panelSlotId]: "/api/projects/proj_1/assets/r1.png" };
    const baseKey = buildFilmstripStructureKey([p1, p2], urls1);
    expect(buildFilmstripStructureKey([p1, p2], { ...urls1 })).toBe(baseKey);

    // Unrelated slot URL must not invalidate filmstrip DOM
    expect(
      buildFilmstripStructureKey([p1, p2], {
        ...urls1,
        unrelated_slot: "/api/projects/proj_1/assets/other.png",
      }),
    ).toBe(baseKey);

    // Active image URL change must invalidate
    const urls2 = { [panelSlotId]: "/api/projects/proj_1/assets/r2.png" };
    expect(buildFilmstripStructureKey([p1, p2], urls2)).not.toBe(baseKey);

    // Page reorder must invalidate
    expect(buildFilmstripStructureKey([p2, p1], urls1)).not.toBe(baseKey);

    // Page version bump must invalidate
    const p1v2 = { ...p1, version: 2 };
    expect(buildFilmstripStructureKey([p1v2, p2], urls1)).not.toBe(baseKey);

    // Unresolved feedback pin addition must invalidate
    const p1WithPin: PageRecord = {
      ...p1,
      spec: {
        ...p1.spec,
        panels: p1.spec.panels.map((panel, idx) =>
          idx === 0
            ? {
                ...panel,
                feedbackPins: [
                  {
                    id: "pin_1",
                    position: [0.5, 0.5],
                    pawnId: null,
                    instruction: "Fix hand",
                    resolved: false,
                  },
                ],
              }
            : panel,
        ),
      },
    };
    expect(buildFilmstripStructureKey([p1WithPin, p2], urls1)).not.toBe(
      baseKey,
    );
  });

  test("computeMinimalScrollTopForBounds never moves scrollTop when item is already visible and moves minimally when offscreen", () => {
    // Already visible -> exact same scrollTop
    expect(
      computeMinimalScrollTopForBounds({
        containerScrollTop: 320,
        containerClientHeight: 600,
        itemTop: 420,
        itemHeight: 150,
        paddingPx: 8,
      }),
    ).toBe(320);

    // Item above viewport -> aligns top with padding
    expect(
      computeMinimalScrollTopForBounds({
        containerScrollTop: 500,
        containerClientHeight: 600,
        itemTop: 200,
        itemHeight: 150,
        paddingPx: 8,
      }),
    ).toBe(192);

    // Item below viewport -> aligns bottom with padding
    expect(
      computeMinimalScrollTopForBounds({
        containerScrollTop: 100,
        containerClientHeight: 600,
        itemTop: 720,
        itemHeight: 150,
        paddingPx: 8,
      }),
    ).toBe(278);

    // Property-based invariant check
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5000 }),
        fc.integer({ min: 80, max: 1600 }),
        fc.integer({ min: 0, max: 5000 }),
        fc.integer({ min: 20, max: 400 }),
        fc.integer({ min: 0, max: 20 }),
        (scrollTop, clientHeight, itemTop, itemHeight, paddingPx) => {
          const next = computeMinimalScrollTopForBounds({
            containerScrollTop: scrollTop,
            containerClientHeight: clientHeight,
            itemTop,
            itemHeight,
            paddingPx,
          });
          expect(next).toBeGreaterThanOrEqual(0);

          const fitsInViewport = itemHeight + paddingPx * 2 <= clientHeight;
          if (!fitsInViewport) return;

          const alreadyVisible =
            itemTop >= scrollTop + paddingPx &&
            itemTop + itemHeight <= scrollTop + clientHeight - paddingPx;
          if (alreadyVisible) {
            expect(next).toBe(scrollTop);
          } else {
            expect(itemTop).toBeGreaterThanOrEqual(next);
            expect(itemTop + itemHeight).toBeLessThanOrEqual(
              next + clientHeight,
            );
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  test("isToolbarOnlyFastPath short-circuits SSE status updates without skipping phase/layout/stage transitions", () => {
    const base = transitionRootHsm(createInitialRootHsmState(), {
      type: "SNAPSHOT_LOADED",
      snapshot: makeSnapshot([makePage("p1", 1), makePage("p2", 2)]),
    }).nextState;

    // SSE_DISCONNECTED and SSE_CONNECTED emit toolbar-only patches with unchanged phase/view/filmstrip
    const disconnected = transitionRootHsm(base, { type: "SSE_DISCONNECTED" });
    expect(
      isToolbarOnlyFastPath({
        patches: disconnected.viewPatches,
        prevPhase: base.phase,
        nextPhase: disconnected.nextState.phase,
        prevWorkspaceView: base.workspaceView,
        nextWorkspaceView: disconnected.nextState.workspaceView,
        prevFilmstripOpen: base.filmstripOpen,
        nextFilmstripOpen: disconnected.nextState.filmstripOpen,
      }),
    ).toBe(true);

    const reconnected = transitionRootHsm(disconnected.nextState, {
      type: "SSE_CONNECTED",
    });
    expect(
      isToolbarOnlyFastPath({
        patches: reconnected.viewPatches,
        prevPhase: disconnected.nextState.phase,
        nextPhase: reconnected.nextState.phase,
        prevWorkspaceView: disconnected.nextState.workspaceView,
        nextWorkspaceView: reconnected.nextState.workspaceView,
        prevFilmstripOpen: disconnected.nextState.filmstripOpen,
        nextFilmstripOpen: reconnected.nextState.filmstripOpen,
      }),
    ).toBe(true);

    // Phase change (e.g. REORDER_PAGES -> Ready.SavingCommand) must NOT take toolbar-only fast path
    const reordered = transitionRootHsm(base, {
      type: "REORDER_PAGES",
      orderedPageIds: ["p2", "p1"],
    });
    expect(
      isToolbarOnlyFastPath({
        patches: reordered.viewPatches,
        prevPhase: base.phase,
        nextPhase: reordered.nextState.phase,
        prevWorkspaceView: base.workspaceView,
        nextWorkspaceView: reordered.nextState.workspaceView,
        prevFilmstripOpen: base.filmstripOpen,
        nextFilmstripOpen: reordered.nextState.filmstripOpen,
      }),
    ).toBe(false);

    // Stage/inspector patch (e.g. SELECT_PAGE) must NOT take toolbar-only fast path
    const selected = transitionRootHsm(base, {
      type: "SELECT_PAGE",
      pageId: "p2",
    });
    expect(
      isToolbarOnlyFastPath({
        patches: selected.viewPatches,
        prevPhase: base.phase,
        nextPhase: selected.nextState.phase,
        prevWorkspaceView: base.workspaceView,
        nextWorkspaceView: selected.nextState.workspaceView,
        prevFilmstripOpen: base.filmstripOpen,
        nextFilmstripOpen: selected.nextState.filmstripOpen,
      }),
    ).toBe(false);

    // Initial render (prevPhase === null) must NOT take fast path
    expect(
      isToolbarOnlyFastPath({
        patches: [{ target: "toolbar" }],
        prevPhase: null,
        nextPhase: base.phase,
        prevWorkspaceView: null,
        nextWorkspaceView: base.workspaceView,
        prevFilmstripOpen: null,
        nextFilmstripOpen: base.filmstripOpen,
      }),
    ).toBe(false);
  });

  test("buildInspectorRenderKey is stable when inspector inputs are unchanged and invalidates on selection/tab/revision changes", () => {
    const p1 = makePage("p1", 1, 1);
    const panelId0 = p1.spec.panels[0]!.id;
    const panelId1 = p1.spec.panels[1]!.id;
    const slotId = "slot_p1_0";
    p1.spec.panels[0]!.slotId = slotId;

    const snapshot = makeSnapshot([p1]);
    snapshot.slots.push({
      id: slotId,
      kind: "panel",
      projectId: "proj_1",
      pageId: "p1",
      panelId: panelId0,
      status: "ready",
      rerollCount: 0,
      inpaintCount: 0,
    });
    snapshot.revisions.push({
      id: "rev_1",
      slotId,
      parentId: null,
      kind: "txt2img",
      imagePath: "/data/assets/rev_1.png",
      maskPath: null,
      auditScore: 0.91,
      isActive: true,
      createdAt: "2026-12-20T00:00:00.000Z",
    });

    const baseParams: InspectorViewParams = {
      snapshot,
      page: p1,
      scriptIndex: null,
      revisionImageUrls: { rev_1: "/api/projects/proj_1/assets/rev_1.png" },
      selectedPanelId: panelId0,
      selectedPawnId: null,
      activePinId: null,
      tool: "select",
      inspectorTab: "script",
      scriptScope: "page",
      rescueStrokeCount: 0,
      getRescueMaskBase64: () => "",
    };

    const k1 = buildInspectorRenderKey(baseParams);
    expect(buildInspectorRenderKey({ ...baseParams })).toBe(k1);
    expect(
      buildInspectorRenderKey({ ...baseParams, selectedPanelId: panelId1 }),
    ).not.toBe(k1);
    expect(
      buildInspectorRenderKey({ ...baseParams, inspectorTab: "panel" }),
    ).not.toBe(k1);
    expect(
      buildInspectorRenderKey({ ...baseParams, scriptScope: "episode" }),
    ).not.toBe(k1);
    expect(
      buildInspectorRenderKey({
        ...baseParams,
        page: { ...p1, version: 2 },
      }),
    ).not.toBe(k1);
  });
});
