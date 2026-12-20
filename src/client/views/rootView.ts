/**
 * ADR-003 Passive View Root (`RootView`):
 * 単一ツリーの頂点として `ToolbarView` / `PageStageView` / `InspectorView` を束ね、
 * Root HSM State から各子 Passive View へ細粒度描画パッチを配布する。
 */
import type { CorHandler } from "../core/cor";
import { createHtmlEl, type PassiveView } from "../core/passiveView";
import type { RootHsmEvent, RootHsmState } from "../hsm/rootMachine";
import { InspectorView } from "./inspectorView";
import { PageStageView } from "./pageStageView";
import { ToolbarView, type ToolbarEvent } from "./toolbarView";

export interface RootViewParams {
  state: RootHsmState;
}

function buildSlotImageUrls(
  state: RootHsmState,
): Readonly<Record<string, string>> {
  const snapshot = state.snapshot;
  if (!snapshot) return {};
  const projectId = encodeURIComponent(snapshot.project.id);
  const map: Record<string, string> = {};
  for (const rev of snapshot.revisions) {
    if (!rev.isActive || !rev.imagePath) continue;
    const normalized = rev.imagePath.replace(/\\/g, "/");
    const marker = `/assets/`;
    const idx = normalized.lastIndexOf(marker);
    if (idx >= 0) {
      const rel = normalized.slice(idx + marker.length);
      map[rev.slotId] = `/api/projects/${projectId}/assets/${rel}`;
    }
  }
  return map;
}

export class RootView implements PassiveView<RootViewParams> {
  readonly el: HTMLElement;
  private readonly toolbar: ToolbarView;
  private readonly stage: PageStageView;
  private readonly inspector: InspectorView;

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
        case "select-tool":
          this.dispatch({ type: "SELECT_TOOL", tool: ev.tool });
          break;
        case "create-project":
          this.dispatch({ type: "CREATE_PROJECT", title: ev.title });
          break;
        case "create-page":
          this.dispatch({ type: "CREATE_PAGE", presetId: ev.presetId });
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

    const body = createHtmlEl("div", { class: "gm-workspace" });
    this.stage = new PageStageView(dispatch);
    this.inspector = new InspectorView(dispatch);
    body.append(this.stage.el, this.inspector.el);
    this.el.append(this.toolbar.el, body);
  }

  private lastSelectedPanelId: string | null = null;

  update(params: RootViewParams): void {
    const { state } = params;
    this.lastSelectedPanelId = state.selectedPanelId;
    const activePage = state.workingPage ?? state.committedPage;
    const slotImageUrls = buildSlotImageUrls(state);

    this.toolbar.update({
      phase: state.phase,
      projects: state.projects,
      activeProjectId: state.snapshot?.project.id ?? null,
      pages: state.snapshot?.pages ?? [],
      activePageId: state.activePageId,
      pageVersion: state.committedPage?.version ?? null,
      selectedPanelId: state.selectedPanelId,
      tool: state.tool,
      sseConnected: state.sseConnected,
      pendingSseCount: state.pendingSseEvents.length,
      notice: state.notice,
    });

    this.stage.update({
      page: activePage,
      slotImageUrls,
      selectedPanelId: state.selectedPanelId,
      selectedPawnId: state.selectedPawnId,
      tool: state.tool,
      activeDrag: state.activeDrag,
      activeMaskStroke: state.activeMaskStroke,
      rescueMaskStrokes: state.rescueMaskStrokes,
    });

    this.inspector.update({
      snapshot: state.snapshot,
      page: activePage,
      selectedPanelId: state.selectedPanelId,
      selectedPawnId: state.selectedPawnId,
      tool: state.tool,
      rescueStrokeCount: state.rescueMaskStrokes.length,
      getRescueMaskBase64: () => this.stage.maskCanvas.exportBinaryMaskBase64(),
    });
  }

  destroy(): void {
    this.toolbar.destroy();
    this.stage.destroy();
    this.inspector.destroy();
    this.el.remove();
  }
}
