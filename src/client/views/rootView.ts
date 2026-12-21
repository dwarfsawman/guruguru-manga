/**
 * ADR-003 Passive View Root (`RootView`):
 * 単一ツリーの頂点として `ToolbarView` / `BookGridView` / `BookReaderView` /
 * (`PageFilmstripView` + `PageStageView` + `InspectorView`) / `LayoutPresetModalView` を束ね、
 * Root HSM State から各子 Passive View へ細粒度描画パッチを配布する。
 */
import type { CorHandler } from "../core/cor";
import { createHtmlEl, type PassiveView } from "../core/passiveView";
import type {
  RootHsmEvent,
  RootHsmState,
  RootViewPatch,
} from "../hsm/rootMachine";
import type { ProjectSnapshot } from "../../shared/commands";
import {
  buildProjectScriptIndex,
  type ProjectScriptIndex,
} from "../../shared/pageScriptView";
import { BookGridView } from "./bookGridView";
import { BookReaderView } from "./bookReaderView";
import { InspectorView } from "./inspectorView";
import { LayoutPresetModalView } from "./layoutPresetModalView";
import { PageFilmstripView } from "./pageFilmstripView";
import { PageStageView } from "./pageStageView";
import { ToolbarView, type ToolbarEvent } from "./toolbarView";

export interface RootViewParams {
  state: RootHsmState;
  patches?: readonly RootViewPatch[];
}

export function isToolbarOnlyFastPath(args: {
  patches: readonly RootViewPatch[] | undefined;
  prevPhase: RootHsmState["phase"] | null;
  nextPhase: RootHsmState["phase"];
  prevWorkspaceView: RootHsmState["workspaceView"] | null;
  nextWorkspaceView: RootHsmState["workspaceView"];
  prevFilmstripOpen: boolean | null;
  nextFilmstripOpen: boolean;
}): boolean {
  if (!args.patches || args.patches.length === 0) {
    return false;
  }
  if (
    args.prevPhase !== args.nextPhase ||
    args.prevWorkspaceView !== args.nextWorkspaceView ||
    args.prevFilmstripOpen !== args.nextFilmstripOpen
  ) {
    return false;
  }
  return args.patches.every(
    (patch) => patch.target === "toolbar" || patch.target === "notice",
  );
}

function buildImageUrlMaps(state: RootHsmState): {
  slotImageUrls: Readonly<Record<string, string>>;
  revisionImageUrls: Readonly<Record<string, string>>;
} {
  const snapshot = state.snapshot;
  if (!snapshot) return { slotImageUrls: {}, revisionImageUrls: {} };
  const projectId = encodeURIComponent(snapshot.project.id);
  const slotImageUrls: Record<string, string> = {};
  const revisionImageUrls: Record<string, string> = {};
  for (const rev of snapshot.revisions) {
    if (!rev.imagePath) continue;
    const normalized = rev.imagePath.replace(/\\/g, "/");
    const marker = `/assets/`;
    const idx = normalized.lastIndexOf(marker);
    if (idx >= 0) {
      const rel = normalized.slice(idx + marker.length);
      const url = `/api/projects/${projectId}/assets/${rel}`;
      revisionImageUrls[rev.id] = url;
      if (rev.isActive) {
        slotImageUrls[rev.slotId] = url;
      }
    }
  }
  return { slotImageUrls, revisionImageUrls };
}

export class RootView implements PassiveView<RootViewParams> {
  readonly el: HTMLElement;
  private readonly toolbar: ToolbarView;
  private readonly mainHost: HTMLDivElement;
  private readonly workspaceEl: HTMLDivElement;
  private readonly filmstrip: PageFilmstripView;
  private readonly stage: PageStageView;
  private readonly inspector: InspectorView;
  private readonly bookGrid: BookGridView;
  private readonly bookReader: BookReaderView;
  private readonly presetModal: LayoutPresetModalView;

  private lastSelectedPanelId: string | null = null;
  private lastActivePageNumber = 1;
  private lastActiveSectionId: string | null = null;
  private lastPhase: RootHsmState["phase"] | null = null;
  private lastWorkspaceView: RootHsmState["workspaceView"] | null = null;
  private lastFilmstripOpen: boolean | null = null;
  private cachedScriptSnapshot: ProjectSnapshot | null = null;
  private cachedScriptIndex: ProjectScriptIndex | null = null;

  constructor(private readonly dispatch: CorHandler<RootHsmEvent>) {
    this.el = createHtmlEl("div", { class: "gm-app-shell" });

    this.toolbar = new ToolbarView((ev: ToolbarEvent) => {
      switch (ev.kind) {
        case "select-project":
          this.dispatch({ type: "SELECT_PROJECT", projectId: ev.projectId });
          break;
        case "select-page":
          this.dispatch({ type: "SELECT_PAGE", pageId: ev.pageId });
          break;
        case "step-page":
          this.dispatch({ type: "STEP_PAGE", delta: ev.delta });
          break;
        case "set-workspace-view":
          this.dispatch({ type: "SET_WORKSPACE_VIEW", view: ev.view });
          break;
        case "toggle-filmstrip":
          this.dispatch({ type: "TOGGLE_FILMSTRIP" });
          break;
        case "select-tool":
          this.dispatch({ type: "SELECT_TOOL", tool: ev.tool });
          break;
        case "toggle-new-project":
          this.dispatch({
            type: "TOGGLE_NEW_PROJECT_POPOVER",
            ...(ev.open !== undefined ? { open: ev.open } : {}),
          });
          break;
        case "create-project":
          this.dispatch({ type: "CREATE_PROJECT", title: ev.title });
          break;
        case "open-insert-page":
          this.dispatch({
            type: "OPEN_LAYOUT_PICKER",
            insertAtPageNumber: this.lastActivePageNumber + 1,
            storySectionId: this.lastActiveSectionId,
          });
          break;
        case "generate-selected-panel":
          if (this.lastSelectedPanelId) {
            this.dispatch({
              type: "TRIGGER_GENERATE_PANEL",
              panelId: this.lastSelectedPanelId,
              compare: ev.compare,
            });
          }
          break;
      }
    });

    this.mainHost = createHtmlEl("div", { class: "gm-main-host" });
    this.workspaceEl = createHtmlEl("div", { class: "gm-workspace" });
    this.filmstrip = new PageFilmstripView(dispatch);
    this.stage = new PageStageView(dispatch);
    this.inspector = new InspectorView(dispatch);
    this.workspaceEl.append(
      this.filmstrip.el,
      this.stage.el,
      this.inspector.el,
    );

    this.bookGrid = new BookGridView(dispatch);
    this.bookReader = new BookReaderView(dispatch);
    this.presetModal = new LayoutPresetModalView(dispatch);

    this.mainHost.append(
      this.workspaceEl,
      this.bookGrid.el,
      this.bookReader.el,
    );
    this.el.append(this.toolbar.el, this.mainHost, this.presetModal.el);
  }

  private getScriptIndex(
    snapshot: ProjectSnapshot | null,
  ): ProjectScriptIndex | null {
    if (!snapshot) {
      this.cachedScriptSnapshot = null;
      this.cachedScriptIndex = null;
      return null;
    }
    if (this.cachedScriptSnapshot !== snapshot) {
      this.cachedScriptSnapshot = snapshot;
      this.cachedScriptIndex = buildProjectScriptIndex(snapshot);
    }
    return this.cachedScriptIndex;
  }

  update(params: RootViewParams): void {
    const { state } = params;
    this.lastSelectedPanelId = state.selectedPanelId;
    const activePage = state.workingPage ?? state.committedPage;
    this.lastActivePageNumber = activePage?.pageNumber ?? 0;
    this.lastActiveSectionId = activePage?.storySectionId ?? null;

    const pages = state.snapshot?.pages ?? [];

    if (typeof document !== "undefined") {
      let nextTitle = "GURUGURU MANGA — Spatial Viewer";
      if (state.snapshot) {
        const projTitle = state.snapshot.project.title;
        if (state.workspaceView === "grid") {
          nextTitle = `全${pages.length}P · ${projTitle} — GURUGURU MANGA`;
        } else if (activePage) {
          nextTitle = `P${String(activePage.pageNumber).padStart(2, "0")}/${pages.length} · ${projTitle} — GURUGURU MANGA`;
        } else {
          nextTitle = `${projTitle} — GURUGURU MANGA`;
        }
      }
      if (document.title !== nextTitle) {
        document.title = nextTitle;
      }
    }

    const activePageIndex = pages.findIndex((p) => p.id === state.activePageId);
    const activePageUnresolvedPins = activePage
      ? activePage.spec.panels.reduce(
          (sum, p) =>
            sum + p.feedbackPins.filter((pin) => !pin.resolved).length,
          0,
        )
      : 0;

    this.toolbar.update({
      phase: state.phase,
      workspaceView: state.workspaceView,
      filmstripOpen: state.filmstripOpen,
      newProjectPopoverOpen: state.newProjectPopoverOpen,
      projects: state.projects,
      activeProjectId: state.snapshot?.project.id ?? null,
      pages,
      activePageId: state.activePageId,
      pageVersion: state.committedPage?.version ?? null,
      selectedPanelId: state.selectedPanelId,
      activePageUnresolvedPins,
      tool: state.tool,
      sseConnected: state.sseConnected,
      pendingSseCount: state.pendingSseEvents.length,
      notice: state.notice,
    });

    const toolbarOnly = isToolbarOnlyFastPath({
      patches: params.patches,
      prevPhase: this.lastPhase,
      nextPhase: state.phase,
      prevWorkspaceView: this.lastWorkspaceView,
      nextWorkspaceView: state.workspaceView,
      prevFilmstripOpen: this.lastFilmstripOpen,
      nextFilmstripOpen: state.filmstripOpen,
    });
    this.lastPhase = state.phase;
    this.lastWorkspaceView = state.workspaceView;
    this.lastFilmstripOpen = state.filmstripOpen;
    if (toolbarOnly) {
      return;
    }

    const { slotImageUrls, revisionImageUrls } = buildImageUrlMaps(state);

    this.workspaceEl.style.display =
      state.workspaceView === "stage" ? "grid" : "none";
    this.workspaceEl.classList.toggle(
      "filmstrip-collapsed",
      !state.filmstripOpen,
    );
    this.bookGrid.el.style.display =
      state.workspaceView === "grid" ? "block" : "none";
    this.bookReader.el.style.display =
      state.workspaceView === "reader" ? "flex" : "none";

    if (state.workspaceView === "grid") {
      this.bookGrid.update({
        snapshot: state.snapshot,
        activePageId: state.activePageId,
        slotImageUrls,
        pendingDeletePageId: state.pendingDeletePageId,
        disabled: state.phase !== "Ready.Idle",
      });
    } else if (state.workspaceView === "reader") {
      this.bookReader.update({
        snapshot: state.snapshot,
        activePageId: state.activePageId,
        settings: state.reader,
        settingsOpen: state.readerSettingsOpen,
      });
    } else {
      const scriptIndex = this.getScriptIndex(state.snapshot);
      const pageScript =
        activePage && scriptIndex
          ? (scriptIndex.byPageId[activePage.id] ?? null)
          : null;
      const storySection =
        activePage?.storySectionId && state.snapshot
          ? (state.snapshot.storySections.find(
              (s) => s.id === activePage.storySectionId,
            ) ?? null)
          : null;

      if (state.filmstripOpen) {
        this.filmstrip.update({
          pages,
          activePageId: state.activePageId,
          slotImageUrls,
          disabled: state.phase !== "Ready.Idle",
        });
      }

      this.stage.update({
        page: activePage,
        pageIndex: activePageIndex,
        totalPages: pages.length,
        storySection,
        pageScript,
        slotImageUrls,
        selectedPanelId: state.selectedPanelId,
        selectedPawnId: state.selectedPawnId,
        tool: state.tool,
        layers: state.layers,
        activeDrag: state.activeDrag,
        activePinGesture: state.activePinGesture,
        pinDraft: state.pinDraft,
        activeMaskStroke: state.activeMaskStroke,
        rescueMaskStrokes: state.rescueMaskStrokes,
      });

      this.inspector.update({
        snapshot: state.snapshot,
        page: activePage,
        scriptIndex,
        revisionImageUrls,
        selectedPanelId: state.selectedPanelId,
        selectedPawnId: state.selectedPawnId,
        activePinId:
          state.pinDraft?.mode === "edit" ? state.pinDraft.pinId : null,
        tool: state.tool,
        inspectorTab: state.inspectorTab,
        scriptScope: state.scriptScope,
        rescueStrokeCount: state.rescueMaskStrokes.length,
        getRescueMaskBase64: () =>
          this.stage.maskCanvas.exportBinaryMaskBase64(),
      });
    }

    this.presetModal.update({
      picker: state.layoutPicker,
      snapshot: state.snapshot,
    });
  }

  destroy(): void {
    this.toolbar.destroy();
    this.filmstrip.destroy();
    this.stage.destroy();
    this.inspector.destroy();
    this.bookGrid.destroy();
    this.bookReader.destroy();
    this.presetModal.destroy();
    this.el.remove();
  }
}
