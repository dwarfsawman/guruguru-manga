/**
 * ADR-003: 純粋関数 Root HSM Mediator (`transitionRootHsm`).
 *
 * - DOM や `fetch` / `EventSource` への依存を一切持たず、`(state, event) => { nextState, viewPatches, effects }` の
 *   純粋関数として全 UI イベントとサーバー SSE 更新・楽観ロック競合 (`409` + `latestPage`) を裁定する。
 * - `Ready.DraggingGizmo` / `Ready.BrushingMask` / `Ready.SavingCommand` 中に到着した SSE イベントは
 *   必ず `pendingSseEvents` キューへ保留し、`pointerup` と保存確定／競合解決／キャンセル後に合流させる。
 */
import type {
  CommandEnvelope,
  CommandExecutionOutcome,
  MangaCommand,
  PageRecord,
  ProjectRecord,
  ProjectSnapshot,
  ProjectSseEvent,
} from "../../shared/commands";
import type { BodyFacing8 } from "../../shared/domain";
import {
  detectSharedBoundaries,
  moveBoundaryAlongNormal,
  toEditableNameLayout,
} from "../../shared/nameLayoutEdit";
import { panelShapeToPolygon } from "../../shared/panelShapeEdit";
import {
  specV04ToPageLayout,
  type ProtrusionSpecV04,
  type SpecPageV04,
  type SpecPreflightDiagnostic,
  type StagePawnV04,
} from "../../shared/specV04";

export type InteractionTool =
  "select" | "split" | "gutter" | "pawn" | "pin" | "mask";

export type RootHsmPhase =
  | "Booting"
  | "LoadingProject"
  | "Ready.Idle"
  | "Ready.DraggingGizmo"
  | "Ready.BrushingMask"
  | "Ready.SavingCommand";

export type ActiveGizmoDrag =
  | {
      kind: "vertex";
      panelId: string;
      vertexIndex: number;
      origin: [number, number];
      current: [number, number];
    }
  | {
      kind: "split-line";
      panelId: string;
      start: [number, number];
      current: [number, number];
    }
  | {
      kind: "gutter";
      boundaryId: string;
      startPointer: [number, number];
      normal: [number, number];
      delta: number;
    }
  | {
      kind: "pawn-move";
      panelId: string;
      pawnId: string;
      startPointer: [number, number];
      originBBox: [number, number, number, number];
      currentBBox: [number, number, number, number];
    }
  | {
      kind: "pawn-facing";
      panelId: string;
      pawnId: string;
      facing: BodyFacing8;
    };

export interface MaskStroke {
  panelId: string;
  slotId: string | null;
  brushRadiusNorm: number;
  mode: "add" | "erase";
  points: Array<[number, number]>;
}

export interface UiNotice {
  severity: "info" | "warning" | "error";
  message: string;
}

export interface RootHsmState {
  readonly phase: RootHsmPhase;
  readonly projects: readonly ProjectRecord[];
  readonly snapshot: ProjectSnapshot | null;
  readonly activePageId: string | null;
  readonly committedPage: PageRecord | null;
  readonly workingPage: PageRecord | null;
  readonly selectedPanelId: string | null;
  readonly selectedPawnId: string | null;
  readonly tool: InteractionTool;
  readonly activeDrag: ActiveGizmoDrag | null;
  readonly activeMaskStroke: MaskStroke | null;
  readonly rescueMaskStrokes: readonly MaskStroke[];
  readonly pendingSseEvents: readonly ProjectSseEvent[];
  readonly sseConnected: boolean;
  readonly diagnostics: readonly SpecPreflightDiagnostic[];
  readonly notice: UiNotice | null;
  readonly inFlightCommandType: MangaCommand["type"] | null;
}

export type RootHsmEvent =
  | { type: "BOOT" }
  | { type: "PROJECTS_LOADED"; projects: ProjectRecord[] }
  | { type: "SELECT_PROJECT"; projectId: string }
  | { type: "SNAPSHOT_LOADED"; snapshot: ProjectSnapshot }
  | { type: "SELECT_PAGE"; pageId: string }
  | { type: "SELECT_TOOL"; tool: InteractionTool }
  | { type: "SELECT_PANEL"; panelId: string | null }
  | { type: "SELECT_PAWN"; panelId: string; pawnId: string | null }
  | {
      type: "GIZMO_POINTER_DOWN";
      pageId: string;
      drag: ActiveGizmoDrag;
    }
  | {
      type: "GIZMO_POINTER_MOVE";
      pageId: string;
      pointer: [number, number];
      facing?: BodyFacing8;
    }
  | { type: "GIZMO_POINTER_UP"; pageId: string }
  | {
      type: "MASK_STROKE_START";
      pageId: string;
      panelId: string;
      slotId: string | null;
      mode: "add" | "erase";
      brushRadiusNorm: number;
      point: [number, number];
    }
  | { type: "MASK_STROKE_MOVE"; pageId: string; point: [number, number] }
  | { type: "MASK_STROKE_END"; pageId: string }
  | { type: "CLEAR_RESCUE_MASK" }
  | {
      type: "COMMIT_RESCUE_MASK";
      panelId: string;
      instruction: string;
      maskPngBase64: string;
    }
  | { type: "POINTER_CANCEL" }
  | {
      type: "ADD_FEEDBACK_PIN";
      pageId: string;
      panelId: string;
      position: [number, number];
      pawnId?: string | null;
      targetNoun?: string;
      instruction: string;
    }
  | {
      type: "UPSERT_PAWN_METADATA";
      pageId: string;
      panelId: string;
      pawn: StagePawnV04;
    }
  | {
      type: "SET_PANEL_PROTRUSION";
      pageId: string;
      panelId: string;
      protrusion: ProtrusionSpecV04 | null;
    }
  | { type: "ACTIVATE_REVISION"; slotId: string; revisionId: string }
  | { type: "CREATE_PROJECT"; title: string }
  | { type: "CREATE_PAGE"; presetId: string }
  | {
      type: "TRIGGER_GENERATE_PANEL";
      panelId: string;
      decisionModel?: string;
      compare?: boolean;
    }
  | { type: "COMMAND_SUCCEEDED"; outcome: CommandExecutionOutcome }
  | {
      type: "COMMAND_CONFLICTED";
      pageId: string;
      expectedVersion: number;
      currentVersion: number;
      latestPage: PageRecord | null;
    }
  | { type: "COMMAND_VALIDATION_FAILED"; message: string }
  | { type: "COMMAND_TRANSPORT_FAILED"; message: string }
  | { type: "RESCUE_INPAINT_COMPLETED"; message: string }
  | { type: "SSE_CONNECTED" }
  | { type: "SSE_DISCONNECTED" }
  | { type: "SSE_EVENT_RECEIVED"; event: ProjectSseEvent };

export type RootViewPatch =
  | { target: "toolbar" }
  | { target: "stage" }
  | { target: "mask-canvas" }
  | { target: "inspector" }
  | { target: "notice" };

export type RootEffect =
  | { type: "FETCH_PROJECTS" }
  | { type: "FETCH_PROJECT_SNAPSHOT"; projectId: string }
  | { type: "OPEN_SSE"; projectId: string }
  | { type: "CLOSE_SSE" }
  | { type: "POST_COMMAND"; envelope: CommandEnvelope }
  | {
      type: "POST_RESCUE_INPAINT";
      projectId: string;
      pageId: string;
      panelId: string;
      instruction: string;
      maskPngBase64: string;
    }
  | {
      type: "POST_GENERATE_PANEL";
      projectId: string;
      pageId: string;
      panelId: string;
      decisionModel?: string;
      compare?: boolean;
    };

export interface RootTransitionResult {
  nextState: RootHsmState;
  viewPatches: RootViewPatch[];
  effects: RootEffect[];
}

export function createInitialRootHsmState(): RootHsmState {
  return {
    phase: "Booting",
    projects: [],
    snapshot: null,
    activePageId: null,
    committedPage: null,
    workingPage: null,
    selectedPanelId: null,
    selectedPawnId: null,
    tool: "select",
    activeDrag: null,
    activeMaskStroke: null,
    rescueMaskStrokes: [],
    pendingSseEvents: [],
    sseConnected: false,
    diagnostics: [],
    notice: null,
    inFlightCommandType: null,
  };
}

function isContinuousOrSaving(phase: RootHsmPhase): boolean {
  return (
    phase === "Ready.DraggingGizmo" ||
    phase === "Ready.BrushingMask" ||
    phase === "Ready.SavingCommand"
  );
}

function clampToBleed(
  spec: SpecPageV04,
  point: [number, number],
): [number, number] {
  const b = spec.page.bleedOvershoot;
  return [
    Math.min(1 + b, Math.max(-b, point[0])),
    Math.min(spec.page.height + b, Math.max(-b, point[1])),
  ];
}

function applyDragPreview(
  basePage: PageRecord,
  drag: ActiveGizmoDrag,
): PageRecord {
  const spec = basePage.spec;
  if (drag.kind === "vertex") {
    const clamped = clampToBleed(spec, drag.current);
    const panels = spec.panels.map((panel) => {
      if (panel.id !== drag.panelId) return panel;
      const poly = panelShapeToPolygon(panel.shape);
      if (!poly || drag.vertexIndex >= poly.length) return panel;
      const nextPts = poly.map((pt, idx) =>
        idx === drag.vertexIndex
          ? clamped
          : ([pt[0], pt[1]] as [number, number]),
      );
      return {
        ...panel,
        shape: { type: "polygon" as const, points: nextPts },
      };
    });
    return { ...basePage, spec: { ...spec, panels } };
  }

  if (drag.kind === "gutter") {
    const editable = toEditableNameLayout(specV04ToPageLayout(spec));
    const boundary = detectSharedBoundaries(editable).find(
      (b) => b.id === drag.boundaryId,
    );
    if (!boundary) return basePage;
    const moved = moveBoundaryAlongNormal(editable, boundary, drag.delta);
    const shapeById = new Map(moved.panels.map((p) => [p.id, p.shape]));
    const panels = spec.panels.map((panel) => ({
      ...panel,
      shape: shapeById.get(panel.id) ?? panel.shape,
    }));
    return { ...basePage, spec: { ...spec, panels } };
  }

  if (drag.kind === "pawn-move") {
    const panels = spec.panels.map((panel) => {
      if (panel.id !== drag.panelId) return panel;
      return {
        ...panel,
        subjects: panel.subjects.map((pawn) =>
          pawn.id === drag.pawnId ? { ...pawn, bbox: drag.currentBBox } : pawn,
        ),
      };
    });
    return { ...basePage, spec: { ...spec, panels } };
  }

  if (drag.kind === "pawn-facing") {
    const panels = spec.panels.map((panel) => {
      if (panel.id !== drag.panelId) return panel;
      return {
        ...panel,
        subjects: panel.subjects.map((pawn) =>
          pawn.id === drag.pawnId ? { ...pawn, facing: drag.facing } : pawn,
        ),
      };
    });
    return { ...basePage, spec: { ...spec, panels } };
  }

  return basePage;
}

function buildCommandFromDrag(
  projectId: string,
  page: PageRecord,
  drag: ActiveGizmoDrag,
): MangaCommand | null {
  switch (drag.kind) {
    case "vertex": {
      const clamped = clampToBleed(page.spec, drag.current);
      return {
        type: "move-panel-vertex",
        projectId,
        pageId: page.id,
        expectedVersion: page.version,
        panelId: drag.panelId,
        vertexIndex: drag.vertexIndex,
        position: clamped,
      };
    }
    case "split-line": {
      const dx = drag.current[0] - drag.start[0];
      const dy = drag.current[1] - drag.start[1];
      if (Math.hypot(dx, dy) < 0.02) return null;
      return {
        type: "split-panel",
        projectId,
        pageId: page.id,
        expectedVersion: page.version,
        panelId: drag.panelId,
        lineStart: drag.start,
        lineEnd: drag.current,
        gutter: 0.02,
      };
    }
    case "gutter": {
      if (Math.abs(drag.delta) < 1e-4) return null;
      return {
        type: "slide-shared-boundary",
        projectId,
        pageId: page.id,
        expectedVersion: page.version,
        boundaryId: drag.boundaryId,
        delta: drag.delta,
      };
    }
    case "pawn-move": {
      const panel = page.spec.panels.find((p) => p.id === drag.panelId);
      const existing = panel?.subjects.find((s) => s.id === drag.pawnId);
      if (!existing) return null;
      return {
        type: "upsert-stage-pawn",
        projectId,
        pageId: page.id,
        expectedVersion: page.version,
        panelId: drag.panelId,
        pawn: {
          ...existing,
          bbox: drag.currentBBox,
        },
      };
    }
    case "pawn-facing": {
      const panel = page.spec.panels.find((p) => p.id === drag.panelId);
      const existing = panel?.subjects.find((s) => s.id === drag.pawnId);
      if (!existing) return null;
      return {
        type: "upsert-stage-pawn",
        projectId,
        pageId: page.id,
        expectedVersion: page.version,
        panelId: drag.panelId,
        pawn: {
          ...existing,
          facing: drag.facing,
        },
      };
    }
  }
}

function shouldSyncAfterDrainingSse(
  pending: readonly ProjectSseEvent[],
  activeProjectId: string | null,
  activePageId: string | null,
  committedVersion: number,
): boolean {
  if (!activeProjectId || pending.length === 0) return false;
  return pending.some((ev) => {
    if (ev.projectId !== activeProjectId) return false;
    if (ev.pageId !== activePageId) return true;
    if (ev.version === null) return true;
    return ev.version > committedVersion;
  });
}

function replacePageInSnapshot(
  snapshot: ProjectSnapshot | null,
  updatedPage: PageRecord,
): ProjectSnapshot | null {
  if (!snapshot) return null;
  const exists = snapshot.pages.some((p) => p.id === updatedPage.id);
  const pages = exists
    ? snapshot.pages.map((p) => (p.id === updatedPage.id ? updatedPage : p))
    : [...snapshot.pages, updatedPage];
  return { ...snapshot, pages };
}

/**
 * 純粋関数 Root HSM Mediator:
 * 同一の `(state, event)` に対し常に決定論的な `{ nextState, viewPatches, effects }` を返す。
 */
export function transitionRootHsm(
  state: RootHsmState,
  event: RootHsmEvent,
): RootTransitionResult {
  const activeProjectId = state.snapshot?.project.id ?? null;

  // --- SSE Events: buffer unconditionally during DraggingGizmo / BrushingMask / SavingCommand ---
  if (event.type === "SSE_EVENT_RECEIVED") {
    if (isContinuousOrSaving(state.phase)) {
      return {
        nextState: {
          ...state,
          pendingSseEvents: [...state.pendingSseEvents, event.event],
        },
        viewPatches: [{ target: "toolbar" }],
        effects: [],
      };
    }

    if (
      activeProjectId &&
      event.event.projectId === activeProjectId &&
      (event.event.pageId !== state.activePageId ||
        event.event.version === null ||
        event.event.version > (state.committedPage?.version ?? 0))
    ) {
      return {
        nextState: state,
        viewPatches: [{ target: "toolbar" }],
        effects: [
          { type: "FETCH_PROJECT_SNAPSHOT", projectId: activeProjectId },
        ],
      };
    }

    return { nextState: state, viewPatches: [], effects: [] };
  }

  if (event.type === "SSE_CONNECTED") {
    return {
      nextState: { ...state, sseConnected: true },
      viewPatches: [{ target: "toolbar" }],
      effects: [],
    };
  }

  if (event.type === "SSE_DISCONNECTED") {
    return {
      nextState: { ...state, sseConnected: false },
      viewPatches: [{ target: "toolbar" }],
      effects: [],
    };
  }

  switch (event.type) {
    case "BOOT":
      return {
        nextState: { ...state, phase: "LoadingProject" },
        viewPatches: [{ target: "toolbar" }],
        effects: [{ type: "FETCH_PROJECTS" }],
      };

    case "PROJECTS_LOADED": {
      const firstId = activeProjectId ?? event.projects[0]?.id ?? null;
      if (!firstId) {
        return {
          nextState: {
            ...state,
            phase: "Ready.Idle",
            projects: event.projects,
            snapshot: null,
            activePageId: null,
            committedPage: null,
            workingPage: null,
          },
          viewPatches: [
            { target: "toolbar" },
            { target: "stage" },
            { target: "inspector" },
          ],
          effects: [],
        };
      }
      return {
        nextState: {
          ...state,
          phase: "LoadingProject",
          projects: event.projects,
        },
        viewPatches: [{ target: "toolbar" }],
        effects: [
          { type: "FETCH_PROJECT_SNAPSHOT", projectId: firstId },
          { type: "OPEN_SSE", projectId: firstId },
        ],
      };
    }

    case "SELECT_PROJECT":
      return {
        nextState: {
          ...state,
          phase: "LoadingProject",
          activePageId: null,
          committedPage: null,
          workingPage: null,
          selectedPanelId: null,
          selectedPawnId: null,
          activeDrag: null,
          activeMaskStroke: null,
          rescueMaskStrokes: [],
          pendingSseEvents: [],
        },
        viewPatches: [
          { target: "toolbar" },
          { target: "stage" },
          { target: "inspector" },
        ],
        effects: [
          { type: "CLOSE_SSE" },
          { type: "FETCH_PROJECT_SNAPSHOT", projectId: event.projectId },
          { type: "OPEN_SSE", projectId: event.projectId },
        ],
      };

    case "SNAPSHOT_LOADED": {
      // Never clobber an active drag or rescue mask brush mid-gesture!
      if (
        state.phase === "Ready.DraggingGizmo" ||
        state.phase === "Ready.BrushingMask"
      ) {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      const nextPage =
        event.snapshot.pages.find((p) => p.id === state.activePageId) ??
        event.snapshot.pages[0] ??
        null;
      // Preserve monotonic committedPage.version for the same page
      const chosenPage =
        nextPage &&
        state.committedPage &&
        nextPage.id === state.committedPage.id &&
        nextPage.version < state.committedPage.version
          ? state.committedPage
          : nextPage;
      const selectedPanelId = chosenPage?.spec.panels.some(
        (p) => p.id === state.selectedPanelId,
      )
        ? state.selectedPanelId
        : (chosenPage?.spec.panels[0]?.id ?? null);
      return {
        nextState: {
          ...state,
          phase: "Ready.Idle",
          snapshot: event.snapshot,
          activePageId: chosenPage?.id ?? null,
          committedPage: chosenPage,
          workingPage: chosenPage,
          selectedPanelId,
          selectedPawnId: null,
          activeDrag: null,
          activeMaskStroke: null,
          pendingSseEvents: [],
          inFlightCommandType: null,
        },
        viewPatches: [
          { target: "toolbar" },
          { target: "stage" },
          { target: "mask-canvas" },
          { target: "inspector" },
        ],
        effects: [],
      };
    }

    case "SELECT_PAGE": {
      if (state.phase !== "Ready.Idle" || !state.snapshot) {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      const nextPage =
        state.snapshot.pages.find((p) => p.id === event.pageId) ?? null;
      if (!nextPage) return { nextState: state, viewPatches: [], effects: [] };
      return {
        nextState: {
          ...state,
          activePageId: nextPage.id,
          committedPage: nextPage,
          workingPage: nextPage,
          selectedPanelId: nextPage.spec.panels[0]?.id ?? null,
          selectedPawnId: null,
          rescueMaskStrokes: [],
        },
        viewPatches: [
          { target: "toolbar" },
          { target: "stage" },
          { target: "mask-canvas" },
          { target: "inspector" },
        ],
        effects: [],
      };
    }

    case "SELECT_TOOL": {
      if (state.phase !== "Ready.Idle") {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      return {
        nextState: { ...state, tool: event.tool },
        viewPatches: [
          { target: "toolbar" },
          { target: "stage" },
          { target: "mask-canvas" },
        ],
        effects: [],
      };
    }

    case "SELECT_PANEL": {
      if (state.phase !== "Ready.Idle") {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      return {
        nextState: {
          ...state,
          selectedPanelId: event.panelId,
          selectedPawnId: null,
        },
        viewPatches: [{ target: "stage" }, { target: "inspector" }],
        effects: [],
      };
    }

    case "SELECT_PAWN": {
      if (state.phase !== "Ready.Idle") {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      return {
        nextState: {
          ...state,
          selectedPanelId: event.panelId,
          selectedPawnId: event.pawnId,
        },
        viewPatches: [{ target: "stage" }, { target: "inspector" }],
        effects: [],
      };
    }

    case "GIZMO_POINTER_DOWN": {
      if (
        state.phase !== "Ready.Idle" ||
        !state.committedPage ||
        state.committedPage.id !== event.pageId
      ) {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      const workingPage = applyDragPreview(state.committedPage, event.drag);
      return {
        nextState: {
          ...state,
          phase: "Ready.DraggingGizmo",
          activeDrag: event.drag,
          workingPage,
          selectedPanelId:
            "panelId" in event.drag
              ? event.drag.panelId
              : state.selectedPanelId,
          selectedPawnId:
            "pawnId" in event.drag ? event.drag.pawnId : state.selectedPawnId,
          notice: null,
        },
        viewPatches: [{ target: "stage" }, { target: "inspector" }],
        effects: [],
      };
    }

    case "GIZMO_POINTER_MOVE": {
      if (
        state.phase !== "Ready.DraggingGizmo" ||
        !state.activeDrag ||
        !state.committedPage ||
        state.committedPage.id !== event.pageId
      ) {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      let nextDrag: ActiveGizmoDrag = state.activeDrag;
      if (state.activeDrag.kind === "vertex") {
        nextDrag = { ...state.activeDrag, current: event.pointer };
      } else if (state.activeDrag.kind === "split-line") {
        nextDrag = { ...state.activeDrag, current: event.pointer };
      } else if (state.activeDrag.kind === "gutter") {
        const dx = event.pointer[0] - state.activeDrag.startPointer[0];
        const dy = event.pointer[1] - state.activeDrag.startPointer[1];
        const delta =
          dx * state.activeDrag.normal[0] + dy * state.activeDrag.normal[1];
        nextDrag = { ...state.activeDrag, delta };
      } else if (state.activeDrag.kind === "pawn-move") {
        const dx = event.pointer[0] - state.activeDrag.startPointer[0];
        const dy = event.pointer[1] - state.activeDrag.startPointer[1];
        const [x1, y1, x2, y2] = state.activeDrag.originBBox;
        const w = x2 - x1;
        const h = y2 - y1;
        const nx1 = Math.max(0, Math.min(1 - w, x1 + dx));
        const ny1 = Math.max(
          0,
          Math.min(state.committedPage.spec.page.height - h, y1 + dy),
        );
        nextDrag = {
          ...state.activeDrag,
          currentBBox: [nx1, ny1, nx1 + w, ny1 + h],
        };
      } else if (state.activeDrag.kind === "pawn-facing" && event.facing) {
        nextDrag = { ...state.activeDrag, facing: event.facing };
      }
      const workingPage = applyDragPreview(state.committedPage, nextDrag);
      return {
        nextState: {
          ...state,
          activeDrag: nextDrag,
          workingPage,
        },
        viewPatches: [{ target: "stage" }],
        effects: [],
      };
    }

    case "GIZMO_POINTER_UP": {
      if (
        state.phase !== "Ready.DraggingGizmo" ||
        !state.activeDrag ||
        !state.committedPage ||
        !activeProjectId
      ) {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      const command = buildCommandFromDrag(
        activeProjectId,
        state.committedPage,
        state.activeDrag,
      );
      if (!command) {
        const needSync = shouldSyncAfterDrainingSse(
          state.pendingSseEvents,
          activeProjectId,
          state.activePageId,
          state.committedPage.version,
        );
        return {
          nextState: {
            ...state,
            phase: "Ready.Idle",
            activeDrag: null,
            workingPage: state.committedPage,
            pendingSseEvents: [],
          },
          viewPatches: [{ target: "toolbar" }, { target: "stage" }],
          effects: needSync
            ? [{ type: "FETCH_PROJECT_SNAPSHOT", projectId: activeProjectId }]
            : [],
        };
      }
      return {
        nextState: {
          ...state,
          phase: "Ready.SavingCommand",
          activeDrag: null,
          inFlightCommandType: command.type,
        },
        viewPatches: [{ target: "toolbar" }, { target: "stage" }],
        effects: [
          {
            type: "POST_COMMAND",
            envelope: { actor: "human", command },
          },
        ],
      };
    }

    case "MASK_STROKE_START": {
      if (
        state.phase !== "Ready.Idle" ||
        !state.committedPage ||
        state.committedPage.id !== event.pageId
      ) {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      const stroke: MaskStroke = {
        panelId: event.panelId,
        slotId: event.slotId,
        brushRadiusNorm: Math.max(0.004, Math.min(0.15, event.brushRadiusNorm)),
        mode: event.mode,
        points: [event.point],
      };
      return {
        nextState: {
          ...state,
          phase: "Ready.BrushingMask",
          selectedPanelId: event.panelId,
          activeMaskStroke: stroke,
        },
        viewPatches: [{ target: "mask-canvas" }],
        effects: [],
      };
    }

    case "MASK_STROKE_MOVE": {
      if (
        state.phase !== "Ready.BrushingMask" ||
        !state.activeMaskStroke ||
        state.activePageId !== event.pageId
      ) {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      const updatedStroke: MaskStroke = {
        ...state.activeMaskStroke,
        points: [...state.activeMaskStroke.points, event.point],
      };
      return {
        nextState: { ...state, activeMaskStroke: updatedStroke },
        viewPatches: [{ target: "mask-canvas" }],
        effects: [],
      };
    }

    case "MASK_STROKE_END": {
      if (state.phase !== "Ready.BrushingMask" || !state.activeMaskStroke) {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      const committedStrokes = [
        ...state.rescueMaskStrokes,
        state.activeMaskStroke,
      ];
      const needSync = shouldSyncAfterDrainingSse(
        state.pendingSseEvents,
        activeProjectId,
        state.activePageId,
        state.committedPage?.version ?? 0,
      );
      return {
        nextState: {
          ...state,
          phase: "Ready.Idle",
          activeMaskStroke: null,
          rescueMaskStrokes: committedStrokes,
          pendingSseEvents: [],
        },
        viewPatches: [{ target: "toolbar" }, { target: "mask-canvas" }],
        effects:
          needSync && activeProjectId
            ? [{ type: "FETCH_PROJECT_SNAPSHOT", projectId: activeProjectId }]
            : [],
      };
    }

    case "CLEAR_RESCUE_MASK": {
      if (state.phase !== "Ready.Idle") {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      return {
        nextState: { ...state, rescueMaskStrokes: [] },
        viewPatches: [{ target: "mask-canvas" }],
        effects: [],
      };
    }

    case "COMMIT_RESCUE_MASK": {
      if (
        state.phase !== "Ready.Idle" ||
        !activeProjectId ||
        !state.activePageId
      ) {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      return {
        nextState: {
          ...state,
          phase: "Ready.SavingCommand",
          notice: {
            severity: "info",
            message: `Submitting SAM3 rescue mask inpaint for panel "${event.panelId}"...`,
          },
        },
        viewPatches: [{ target: "toolbar" }, { target: "notice" }],
        effects: [
          {
            type: "POST_RESCUE_INPAINT",
            projectId: activeProjectId,
            pageId: state.activePageId,
            panelId: event.panelId,
            instruction: event.instruction,
            maskPngBase64: event.maskPngBase64,
          },
        ],
      };
    }

    case "RESCUE_INPAINT_COMPLETED": {
      const needSync = Boolean(activeProjectId);
      return {
        nextState: {
          ...state,
          phase: "Ready.Idle",
          rescueMaskStrokes: [],
          pendingSseEvents: [],
          inFlightCommandType: null,
          notice: { severity: "info", message: event.message },
        },
        viewPatches: [
          { target: "toolbar" },
          { target: "mask-canvas" },
          { target: "notice" },
        ],
        effects:
          needSync && activeProjectId
            ? [{ type: "FETCH_PROJECT_SNAPSHOT", projectId: activeProjectId }]
            : [],
      };
    }

    case "POINTER_CANCEL": {
      if (
        state.phase !== "Ready.DraggingGizmo" &&
        state.phase !== "Ready.BrushingMask"
      ) {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      const needSync = shouldSyncAfterDrainingSse(
        state.pendingSseEvents,
        activeProjectId,
        state.activePageId,
        state.committedPage?.version ?? 0,
      );
      return {
        nextState: {
          ...state,
          phase: "Ready.Idle",
          activeDrag: null,
          activeMaskStroke: null,
          workingPage: state.committedPage,
          pendingSseEvents: [],
        },
        viewPatches: [
          { target: "toolbar" },
          { target: "stage" },
          { target: "mask-canvas" },
        ],
        effects:
          needSync && activeProjectId
            ? [{ type: "FETCH_PROJECT_SNAPSHOT", projectId: activeProjectId }]
            : [],
      };
    }

    case "ADD_FEEDBACK_PIN": {
      if (
        state.phase !== "Ready.Idle" ||
        !activeProjectId ||
        !state.committedPage ||
        state.committedPage.id !== event.pageId
      ) {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      const command: MangaCommand = {
        type: "add-feedback-pin",
        projectId: activeProjectId,
        pageId: state.committedPage.id,
        expectedVersion: state.committedPage.version,
        panelId: event.panelId,
        pin: {
          id: `pin_${state.committedPage.version}_${event.panelId}`,
          position: event.position,
          pawnId: event.pawnId ?? null,
          ...(event.targetNoun ? { targetNoun: event.targetNoun } : {}),
          instruction: event.instruction,
          resolved: false,
        },
      };
      return {
        nextState: {
          ...state,
          phase: "Ready.SavingCommand",
          inFlightCommandType: command.type,
        },
        viewPatches: [{ target: "toolbar" }],
        effects: [
          { type: "POST_COMMAND", envelope: { actor: "human", command } },
        ],
      };
    }

    case "UPSERT_PAWN_METADATA": {
      if (
        state.phase !== "Ready.Idle" ||
        !activeProjectId ||
        !state.committedPage ||
        state.committedPage.id !== event.pageId
      ) {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      const command: MangaCommand = {
        type: "upsert-stage-pawn",
        projectId: activeProjectId,
        pageId: state.committedPage.id,
        expectedVersion: state.committedPage.version,
        panelId: event.panelId,
        pawn: event.pawn,
      };
      return {
        nextState: {
          ...state,
          phase: "Ready.SavingCommand",
          inFlightCommandType: command.type,
        },
        viewPatches: [{ target: "toolbar" }],
        effects: [
          { type: "POST_COMMAND", envelope: { actor: "human", command } },
        ],
      };
    }

    case "SET_PANEL_PROTRUSION": {
      if (
        state.phase !== "Ready.Idle" ||
        !activeProjectId ||
        !state.committedPage ||
        state.committedPage.id !== event.pageId
      ) {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      const command: MangaCommand = {
        type: "set-panel-protrusion",
        projectId: activeProjectId,
        pageId: state.committedPage.id,
        expectedVersion: state.committedPage.version,
        panelId: event.panelId,
        protrusion: event.protrusion,
      };
      return {
        nextState: {
          ...state,
          phase: "Ready.SavingCommand",
          inFlightCommandType: command.type,
        },
        viewPatches: [{ target: "toolbar" }],
        effects: [
          { type: "POST_COMMAND", envelope: { actor: "human", command } },
        ],
      };
    }

    case "ACTIVATE_REVISION": {
      if (state.phase !== "Ready.Idle" || !activeProjectId) {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      const command: MangaCommand = {
        type: "activate-revision",
        projectId: activeProjectId,
        slotId: event.slotId,
        revisionId: event.revisionId,
      };
      return {
        nextState: {
          ...state,
          phase: "Ready.SavingCommand",
          inFlightCommandType: command.type,
        },
        viewPatches: [{ target: "inspector" }],
        effects: [
          { type: "POST_COMMAND", envelope: { actor: "human", command } },
        ],
      };
    }

    case "CREATE_PROJECT": {
      if (state.phase !== "Ready.Idle") {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      const command: MangaCommand = {
        type: "create-project",
        title: event.title,
        readingDirection: "rtl",
        aspectRatio: [182, 257],
        fountainSource: "",
        casts: [],
      };
      return {
        nextState: {
          ...state,
          phase: "Ready.SavingCommand",
          inFlightCommandType: command.type,
        },
        viewPatches: [{ target: "toolbar" }],
        effects: [
          { type: "POST_COMMAND", envelope: { actor: "human", command } },
        ],
      };
    }

    case "CREATE_PAGE": {
      if (state.phase !== "Ready.Idle" || !activeProjectId) {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      const command: MangaCommand = {
        type: "create-page",
        projectId: activeProjectId,
        presetId: event.presetId,
      };
      return {
        nextState: {
          ...state,
          phase: "Ready.SavingCommand",
          inFlightCommandType: command.type,
        },
        viewPatches: [{ target: "toolbar" }],
        effects: [
          { type: "POST_COMMAND", envelope: { actor: "human", command } },
        ],
      };
    }

    case "TRIGGER_GENERATE_PANEL": {
      if (
        state.phase !== "Ready.Idle" ||
        !activeProjectId ||
        !state.activePageId
      ) {
        return { nextState: state, viewPatches: [], effects: [] };
      }
      return {
        nextState: {
          ...state,
          phase: "Ready.SavingCommand",
          notice: {
            severity: "info",
            message: `Generating & auditing panel "${event.panelId}"...`,
          },
        },
        viewPatches: [{ target: "toolbar" }, { target: "notice" }],
        effects: [
          {
            type: "POST_GENERATE_PANEL",
            projectId: activeProjectId,
            pageId: state.activePageId,
            panelId: event.panelId,
            ...(event.decisionModel
              ? { decisionModel: event.decisionModel }
              : {}),
            ...(event.compare !== undefined ? { compare: event.compare } : {}),
          },
        ],
      };
    }

    case "COMMAND_SUCCEEDED": {
      const updatedPage = event.outcome.page ?? state.committedPage;
      const nextSnapshot = event.outcome.page
        ? replacePageInSnapshot(state.snapshot, event.outcome.page)
        : state.snapshot;
      const nextVersion = updatedPage?.version ?? 0;
      const needSync =
        event.outcome.commandType === "create-project" ||
        event.outcome.commandType === "create-page" ||
        event.outcome.commandType === "activate-revision" ||
        shouldSyncAfterDrainingSse(
          state.pendingSseEvents,
          event.outcome.projectId,
          updatedPage?.id ?? state.activePageId,
          nextVersion,
        );

      const warnings = event.outcome.diagnostics.filter(
        (d) => d.severity === "warning",
      );
      const notice: UiNotice | null =
        warnings.length > 0
          ? {
              severity: "warning",
              message: warnings.map((w) => w.message).join(" / "),
            }
          : null;

      const effects: RootEffect[] = [];
      if (event.outcome.commandType === "create-project") {
        effects.push(
          { type: "FETCH_PROJECTS" },
          { type: "OPEN_SSE", projectId: event.outcome.projectId },
        );
      } else if (needSync) {
        effects.push({
          type: "FETCH_PROJECT_SNAPSHOT",
          projectId: event.outcome.projectId,
        });
      }

      return {
        nextState: {
          ...state,
          phase: "Ready.Idle",
          snapshot: nextSnapshot,
          activePageId: updatedPage?.id ?? state.activePageId,
          committedPage: updatedPage,
          workingPage: updatedPage,
          pendingSseEvents: [],
          diagnostics: event.outcome.diagnostics,
          notice,
          inFlightCommandType: null,
        },
        viewPatches: [
          { target: "toolbar" },
          { target: "stage" },
          { target: "inspector" },
          { target: "notice" },
        ],
        effects,
      };
    }

    case "COMMAND_CONFLICTED": {
      // Adopt latestPage returned in 409 Conflict body immediately (ADR-004)
      const adoptedPage =
        event.latestPage &&
        (!state.committedPage ||
          event.latestPage.id !== state.committedPage.id ||
          event.latestPage.version >= state.committedPage.version)
          ? event.latestPage
          : state.committedPage;
      const nextSnapshot = adoptedPage
        ? replacePageInSnapshot(state.snapshot, adoptedPage)
        : state.snapshot;
      const needSync =
        !event.latestPage ||
        shouldSyncAfterDrainingSse(
          state.pendingSseEvents,
          activeProjectId,
          adoptedPage?.id ?? state.activePageId,
          adoptedPage?.version ?? event.currentVersion,
        );
      return {
        nextState: {
          ...state,
          phase: "Ready.Idle",
          snapshot: nextSnapshot,
          committedPage: adoptedPage,
          workingPage: adoptedPage,
          activeDrag: null,
          activeMaskStroke: null,
          pendingSseEvents: [],
          inFlightCommandType: null,
          notice: {
            severity: "warning",
            message: `Version conflict on "${event.pageId}" (expected v${event.expectedVersion}, server is v${event.currentVersion}). Synchronized to latest state.`,
          },
        },
        viewPatches: [
          { target: "toolbar" },
          { target: "stage" },
          { target: "inspector" },
          { target: "notice" },
        ],
        effects:
          needSync && activeProjectId
            ? [{ type: "FETCH_PROJECT_SNAPSHOT", projectId: activeProjectId }]
            : [],
      };
    }

    case "COMMAND_VALIDATION_FAILED":
    case "COMMAND_TRANSPORT_FAILED": {
      const needSync = shouldSyncAfterDrainingSse(
        state.pendingSseEvents,
        activeProjectId,
        state.activePageId,
        state.committedPage?.version ?? 0,
      );
      return {
        nextState: {
          ...state,
          phase: "Ready.Idle",
          workingPage: state.committedPage,
          activeDrag: null,
          activeMaskStroke: null,
          pendingSseEvents: [],
          inFlightCommandType: null,
          notice: { severity: "error", message: event.message },
        },
        viewPatches: [
          { target: "toolbar" },
          { target: "stage" },
          { target: "notice" },
        ],
        effects:
          needSync && activeProjectId
            ? [{ type: "FETCH_PROJECT_SNAPSHOT", projectId: activeProjectId }]
            : [],
      };
    }
  }
}
