/**
 * ADR-003 Passive View: PageStageView.
 * 中間ノードとして `pageId` / `selectedPanelId` / `slotId` 階層コンテキストを付与し、
 * 子 Passive View 群からの CoR イベントを Root へ中継する。
 */
import { createCorRelay, type CorHandler } from "../core/cor";
import {
  createHtmlEl,
  createSvgEl,
  type PassiveView,
} from "../core/passiveView";
import type {
  ActiveGizmoDrag,
  InteractionTool,
  MaskStroke,
  RootHsmEvent,
} from "../hsm/rootMachine";
import type { PageRecord } from "../../shared/commands";
import { BalloonSfxLayerView } from "./balloonSfxLayerView";
import { FeedbackPinLayerView } from "./feedbackPinLayerView";
import { MaskCanvasView } from "./maskCanvasView";
import {
  PanelPolygonLayerView,
  type PanelPolygonEvent,
} from "./panelPolygonLayerView";
import {
  StagePawnLayerView,
  type StagePawnLayerEvent,
} from "./stagePawnLayerView";

export interface PageStageParams {
  page: PageRecord | null;
  slotImageUrls: Readonly<Record<string, string>>;
  selectedPanelId: string | null;
  selectedPawnId: string | null;
  tool: InteractionTool;
  activeDrag: ActiveGizmoDrag | null;
  activeMaskStroke: MaskStroke | null;
  rescueMaskStrokes: readonly MaskStroke[];
}

export class PageStageView implements PassiveView<PageStageParams> {
  readonly el: HTMLElement;
  private readonly svg: SVGSVGElement;
  private readonly panelLayer: PanelPolygonLayerView;
  private readonly pawnLayer: StagePawnLayerView;
  private readonly balloonLayer: BalloonSfxLayerView;
  private readonly pinLayer: FeedbackPinLayerView;
  readonly maskCanvas: MaskCanvasView;
  private currentPageId: string | null = null;
  private currentSelectedPanelId: string | null = null;
  private currentSelectedSlotId: string | null = null;
  private currentPageHeight = 257 / 182;

  constructor(private readonly emitRoot: CorHandler<RootHsmEvent>) {
    this.el = createHtmlEl("main", { class: "gm-stage-wrap" });
    const stageBox = createHtmlEl("div", { class: "gm-stage-box" });
    this.svg = createSvgEl("svg", {
      class: "gm-page-svg",
      viewBox: "0 0 1 1.412",
    });

    const panelRelay = createCorRelay<PanelPolygonEvent, RootHsmEvent>(
      emitRoot,
      (child): RootHsmEvent => {
        const pageId = this.currentPageId ?? "";
        switch (child.kind) {
          case "select-panel":
            return { type: "SELECT_PANEL", panelId: child.panelId };
          case "vertex-pointer-down":
            return {
              type: "GIZMO_POINTER_DOWN",
              pageId,
              drag: {
                kind: "vertex",
                panelId: child.panelId,
                vertexIndex: child.vertexIndex,
                origin: child.origin,
                current: child.origin,
              },
            };
          case "split-pointer-down":
            return {
              type: "GIZMO_POINTER_DOWN",
              pageId,
              drag: {
                kind: "split-line",
                panelId: child.panelId,
                start: child.start,
                current: child.start,
              },
            };
          case "gutter-pointer-down":
            return {
              type: "GIZMO_POINTER_DOWN",
              pageId,
              drag: {
                kind: "gutter",
                boundaryId: child.boundaryId,
                startPointer: child.startPointer,
                normal: child.normal,
                delta: 0,
              },
            };
          case "pin-canvas-click": {
            const instruction =
              window
                .prompt(
                  `Critique pin on panel "${child.panelId}" (e.g. fix hand):`,
                  "Fix hand fingers",
                )
                ?.trim() ?? "";
            if (!instruction) {
              return { type: "SELECT_PANEL", panelId: child.panelId };
            }
            const noun =
              window
                .prompt(
                  "Optional SAM3 target noun (hand / face / text):",
                  "hand",
                )
                ?.trim() || undefined;
            return {
              type: "ADD_FEEDBACK_PIN",
              pageId,
              panelId: child.panelId,
              position: child.position,
              ...(noun ? { targetNoun: noun } : {}),
              instruction,
            };
          }
        }
      },
    );

    const pawnRelay = createCorRelay<StagePawnLayerEvent, RootHsmEvent>(
      emitRoot,
      (child): RootHsmEvent => {
        const pageId = this.currentPageId ?? "";
        switch (child.kind) {
          case "select-pawn":
            return {
              type: "SELECT_PAWN",
              panelId: child.panelId,
              pawnId: child.pawnId,
            };
          case "pawn-move-down":
            return {
              type: "GIZMO_POINTER_DOWN",
              pageId,
              drag: {
                kind: "pawn-move",
                panelId: child.panelId,
                pawnId: child.pawnId,
                startPointer: child.startPointer,
                originBBox: child.originBBox,
                currentBBox: child.originBBox,
              },
            };
          case "pawn-facing-click":
            return {
              type: "GIZMO_POINTER_DOWN",
              pageId,
              drag: {
                kind: "pawn-facing",
                panelId: child.panelId,
                pawnId: child.pawnId,
                facing: child.facing,
              },
            };
        }
      },
    );

    this.panelLayer = new PanelPolygonLayerView(panelRelay);
    this.pawnLayer = new StagePawnLayerView(pawnRelay);
    this.balloonLayer = new BalloonSfxLayerView();
    this.pinLayer = new FeedbackPinLayerView();
    this.maskCanvas = new MaskCanvasView((ev) => {
      const pageId = this.currentPageId ?? "";
      if (ev.kind === "stroke-start") {
        this.emitRoot({
          type: "MASK_STROKE_START",
          pageId,
          panelId: this.currentSelectedPanelId ?? "",
          slotId: this.currentSelectedSlotId,
          mode: "add",
          brushRadiusNorm: 0.025,
          point: ev.point,
        });
      } else if (ev.kind === "stroke-move") {
        this.emitRoot({
          type: "MASK_STROKE_MOVE",
          pageId,
          point: ev.point,
        });
      } else {
        this.emitRoot({ type: "MASK_STROKE_END", pageId });
      }
    });

    this.svg.append(
      this.panelLayer.el,
      this.pawnLayer.el,
      this.balloonLayer.el,
      this.pinLayer.el,
    );

    const toPagePoint = (
      clientX: number,
      clientY: number,
    ): [number, number] => {
      const rect = this.svg.getBoundingClientRect();
      const x = (clientX - rect.left) / Math.max(1, rect.width);
      const y =
        ((clientY - rect.top) / Math.max(1, rect.height)) *
        this.currentPageHeight;
      return [x, y];
    };

    this.svg.addEventListener("pointermove", (ev) => {
      if (!this.currentPageId || ev.buttons === 0) return;
      this.emitRoot({
        type: "GIZMO_POINTER_MOVE",
        pageId: this.currentPageId,
        pointer: toPagePoint(ev.clientX, ev.clientY),
      });
    });

    this.svg.addEventListener("pointerup", () => {
      if (!this.currentPageId) return;
      this.emitRoot({
        type: "GIZMO_POINTER_UP",
        pageId: this.currentPageId,
      });
    });

    stageBox.append(this.svg, this.maskCanvas.el);
    this.el.appendChild(stageBox);
  }

  update(params: PageStageParams): void {
    const page = params.page;
    this.currentPageId = page?.id ?? null;
    this.currentSelectedPanelId = params.selectedPanelId;
    const selPanel = page?.spec.panels.find(
      (p) => p.id === params.selectedPanelId,
    );
    this.currentSelectedSlotId = selPanel?.slotId ?? null;

    if (!page) {
      this.svg.innerHTML = "";
      this.maskCanvas.update({
        active: false,
        pageHeight: 257 / 182,
        strokes: [],
        activeStroke: null,
      });
      return;
    }

    this.currentPageHeight = page.spec.page.height;
    this.svg.setAttribute("viewBox", `0 0 1 ${this.currentPageHeight}`);
    this.svg.append(
      this.panelLayer.el,
      this.pawnLayer.el,
      this.balloonLayer.el,
      this.pinLayer.el,
    );

    const toPagePoint = (
      clientX: number,
      clientY: number,
    ): [number, number] => {
      const rect = this.svg.getBoundingClientRect();
      const x = (clientX - rect.left) / Math.max(1, rect.width);
      const y =
        ((clientY - rect.top) / Math.max(1, rect.height)) *
        this.currentPageHeight;
      return [x, y];
    };

    this.panelLayer.update({
      spec: page.spec,
      slotImageUrls: params.slotImageUrls,
      selectedPanelId: params.selectedPanelId,
      tool: params.tool,
      activeDrag: params.activeDrag,
      toPagePoint,
    });
    this.pawnLayer.update({
      spec: page.spec,
      selectedPawnId: params.selectedPawnId,
      interactive: params.tool === "pawn" || params.tool === "select",
      toPagePoint,
    });
    this.balloonLayer.update({ spec: page.spec });
    this.pinLayer.update({ spec: page.spec });
    this.maskCanvas.update({
      active: params.tool === "mask",
      pageHeight: this.currentPageHeight,
      strokes: params.rescueMaskStrokes,
      activeStroke: params.activeMaskStroke,
    });
  }

  destroy(): void {
    this.panelLayer.destroy();
    this.pawnLayer.destroy();
    this.balloonLayer.destroy();
    this.pinLayer.destroy();
    this.maskCanvas.destroy();
    this.el.remove();
  }
}
