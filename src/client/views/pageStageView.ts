/**
 * ADR-003 Passive View: PageStageView.
 *
 * - 上部サブバー（StorySection 表示・レイヤー表示切替ピル・前後ページ挿入ボタン）
 * - 左右外側のワンクリックページ送りボタン（`◀` / `▶`）
 * - 中央 B5 ステージ（SVG コマ／ポーン／吹き出し・任意ネーム文字オーバーレイ・救済マスク・Antigravity 風ページ上注釈レイヤー）
 */
import { createCorRelay, type CorHandler } from "../core/cor";
import {
  createHtmlEl,
  createSvgEl,
  type PassiveView,
} from "../core/passiveView";
import type {
  ActiveGizmoDrag,
  ActivePinGesture,
  CritiquePinDraft,
  InteractionTool,
  MaskStroke,
  RootHsmEvent,
  StageLayerVisibility,
} from "../hsm/rootMachine";
import { iconChevronLeft, iconChevronRight, iconPlus } from "../icons";
import type { PageRecord, StorySectionRecord } from "../../shared/commands";
import { panelBounds } from "../../shared/pageLayout";
import type { PageScriptSlice } from "../../shared/pageScriptView";
import { BalloonSfxLayerView } from "./balloonSfxLayerView";
import { CritiqueAnnotationLayerView } from "./critiqueAnnotationLayerView";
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
  pageIndex: number;
  totalPages: number;
  storySection: StorySectionRecord | null;
  pageScript: PageScriptSlice | null;
  slotImageUrls: Readonly<Record<string, string>>;
  selectedPanelId: string | null;
  selectedPawnId: string | null;
  tool: InteractionTool;
  layers: StageLayerVisibility;
  activeDrag: ActiveGizmoDrag | null;
  activePinGesture: ActivePinGesture | null;
  pinDraft: CritiquePinDraft | null;
  activeMaskStroke: MaskStroke | null;
  rescueMaskStrokes: readonly MaskStroke[];
}

const LAYER_TOGGLES: ReadonlyArray<{
  key: keyof StageLayerVisibility;
  label: string;
}> = [
  { key: "artwork", label: "原画" },
  { key: "frames", label: "コマ枠" },
  { key: "balloons", label: "吹き出し" },
  { key: "pawns", label: "ポーン" },
  { key: "nameText", label: "ネーム文字" },
  { key: "pins", label: "注釈ピン" },
];

export class PageStageView implements PassiveView<PageStageParams> {
  readonly el: HTMLElement;
  private readonly pageNumEl: HTMLSpanElement;
  private readonly sectionNameEl: HTMLSpanElement;
  private readonly presetSubEl: HTMLSpanElement;
  private readonly layerButtons = new Map<
    keyof StageLayerVisibility,
    HTMLButtonElement
  >();
  private readonly insertBeforeBtn: HTMLButtonElement;
  private readonly insertAfterBtn: HTMLButtonElement;
  private readonly prevEdgeBtn: HTMLButtonElement;
  private readonly nextEdgeBtn: HTMLButtonElement;
  private readonly stageBox: HTMLDivElement;
  private readonly svg: SVGSVGElement;
  private readonly nameOverlayEl: HTMLDivElement;
  private readonly panelLayer: PanelPolygonLayerView;
  private readonly pawnLayer: StagePawnLayerView;
  private readonly balloonLayer: BalloonSfxLayerView;
  readonly maskCanvas: MaskCanvasView;
  private readonly critiqueLayer: CritiqueAnnotationLayerView;

  private currentPageId: string | null = null;
  private currentPageNumber = 1;
  private currentStorySectionId: string | null = null;
  private currentSelectedPanelId: string | null = null;
  private currentSelectedSlotId: string | null = null;
  private currentPageHeight = 257 / 182;

  constructor(private readonly emitRoot: CorHandler<RootHsmEvent>) {
    this.el = createHtmlEl("div", { class: "gm-stage-column" });

    // --- Stage Sub-Bar ---
    const subbar = createHtmlEl("div", { class: "gm-stage-subbar" });
    const titleWrap = createHtmlEl("div", { class: "gm-stage-title-wrap" });
    this.pageNumEl = createHtmlEl(
      "span",
      { class: "gm-stage-page-num" },
      "P01",
    );
    this.sectionNameEl = createHtmlEl("span", {
      class: "gm-stage-section-name",
    });
    this.presetSubEl = createHtmlEl("span", { class: "gm-stage-preset-sub" });
    titleWrap.append(this.pageNumEl, this.sectionNameEl, this.presetSubEl);

    const rightControls = createHtmlEl("div", { class: "gm-btn-row" });
    const layerPills = createHtmlEl("div", {
      class: "gm-layer-pills",
      "aria-label": "表示レイヤー切替",
    });
    for (const def of LAYER_TOGGLES) {
      const btn = createHtmlEl(
        "button",
        { class: "gm-layer-pill", type: "button" },
        def.label,
      );
      btn.addEventListener("click", () => {
        this.emitRoot({ type: "TOGGLE_LAYER", layer: def.key });
      });
      this.layerButtons.set(def.key, btn);
      layerPills.appendChild(btn);
    }

    this.insertBeforeBtn = createHtmlEl("button", {
      class: "gm-btn gm-btn-xs",
      type: "button",
      title: "このページの直前に新規ページを挿入",
    });
    this.insertBeforeBtn.innerHTML = `${iconPlus()}前に挿入`;
    this.insertBeforeBtn.addEventListener("click", () => {
      this.emitRoot({
        type: "OPEN_LAYOUT_PICKER",
        insertAtPageNumber: this.currentPageNumber,
        storySectionId: this.currentStorySectionId,
      });
    });

    this.insertAfterBtn = createHtmlEl("button", {
      class: "gm-btn gm-btn-xs",
      type: "button",
      title: "このページの直後に新規ページを挿入",
    });
    this.insertAfterBtn.innerHTML = `${iconPlus()}後に挿入`;
    this.insertAfterBtn.addEventListener("click", () => {
      this.emitRoot({
        type: "OPEN_LAYOUT_PICKER",
        insertAtPageNumber: this.currentPageNumber + 1,
        storySectionId: this.currentStorySectionId,
      });
    });

    rightControls.append(layerPills, this.insertBeforeBtn, this.insertAfterBtn);
    subbar.append(titleWrap, rightControls);

    // --- Stage Viewport + Flanking Margin Prev/Next Buttons ---
    const viewport = createHtmlEl("main", { class: "gm-stage-viewport" });

    this.prevEdgeBtn = createHtmlEl("button", {
      class: "gm-stage-nav-arrow gm-stage-nav-prev",
      type: "button",
      title: "前のページ (←)",
      "aria-label": "前のページ",
    });
    this.prevEdgeBtn.innerHTML = iconChevronLeft();
    this.prevEdgeBtn.addEventListener("click", () => {
      this.emitRoot({ type: "STEP_PAGE", delta: -1 });
    });

    this.nextEdgeBtn = createHtmlEl("button", {
      class: "gm-stage-nav-arrow gm-stage-nav-next",
      type: "button",
      title: "次のページ (→)",
      "aria-label": "次のページ",
    });
    this.nextEdgeBtn.innerHTML = iconChevronRight();
    this.nextEdgeBtn.addEventListener("click", () => {
      this.emitRoot({ type: "STEP_PAGE", delta: 1 });
    });

    this.stageBox = createHtmlEl("div", { class: "gm-stage-box" });
    this.svg = createSvgEl("svg", {
      class: "gm-page-svg",
      viewBox: "0 0 1 1.412",
    });
    this.nameOverlayEl = createHtmlEl("div", { class: "gm-name-overlay" });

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
          case "quick-pin-start":
            return {
              type: "PIN_GESTURE_START",
              pageId,
              panelId: child.panelId,
              point: child.point,
            };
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
    this.critiqueLayer = new CritiqueAnnotationLayerView(emitRoot);

    this.svg.append(
      this.panelLayer.el,
      this.pawnLayer.el,
      this.balloonLayer.el,
    );

    this.svg.addEventListener("pointermove", (ev) => {
      if (!this.currentPageId || ev.buttons === 0) return;
      const pt = toPagePoint(ev.clientX, ev.clientY);
      this.emitRoot({
        type: "GIZMO_POINTER_MOVE",
        pageId: this.currentPageId,
        pointer: pt,
      });
      this.emitRoot({
        type: "PIN_GESTURE_MOVE",
        pageId: this.currentPageId,
        point: pt,
      });
    });

    this.svg.addEventListener("pointerup", () => {
      if (!this.currentPageId) return;
      this.emitRoot({
        type: "GIZMO_POINTER_UP",
        pageId: this.currentPageId,
      });
      this.emitRoot({
        type: "PIN_GESTURE_END",
        pageId: this.currentPageId,
      });
    });

    this.stageBox.append(
      this.svg,
      this.nameOverlayEl,
      this.maskCanvas.el,
      this.critiqueLayer.el,
    );
    viewport.append(this.prevEdgeBtn, this.stageBox, this.nextEdgeBtn);
    this.el.append(subbar, viewport);
  }

  private renderNameOverlay(
    page: PageRecord,
    pageScript: PageScriptSlice | null,
    visible: boolean,
  ): void {
    this.nameOverlayEl.innerHTML = "";
    if (!visible || !pageScript) return;
    const h = page.spec.page.height;
    const panelById = new Map(page.spec.panels.map((p) => [p.id, p]));
    for (const entry of pageScript.panels) {
      const panel = panelById.get(entry.panelId);
      if (!panel) continue;
      const [x1, y1, x2, y2] = panelBounds(panel.shape);
      const lx = Math.max(0, x1);
      const ly = Math.max(0, y1);
      const lw = Math.min(1, x2) - lx;
      const lh = Math.min(h, y2) - ly;
      if (lw <= 0.02 || lh <= 0.02) continue;

      const box = createHtmlEl("div", { class: "gm-name-panel-box" });
      box.style.left = `${(lx * 100).toFixed(2)}%`;
      box.style.top = `${((ly / h) * 100).toFixed(2)}%`;
      box.style.width = `${(lw * 100).toFixed(2)}%`;
      box.style.height = `${((lh / h) * 100).toFixed(2)}%`;

      const head = createHtmlEl("div", { class: "gm-name-panel-head" });
      head.textContent = `#${entry.order} ${entry.shotScale ?? "auto"} · ${entry.backgroundMode}`;
      box.appendChild(head);

      if (entry.viewTag) {
        box.appendChild(
          createHtmlEl(
            "span",
            { class: "gm-muted" },
            entry.viewTag.slice(0, 72),
          ),
        );
      }
      for (const b of entry.balloons.slice(0, 4)) {
        const line = createHtmlEl("span", { class: "gm-name-panel-line" });
        if (b.speaker) {
          line.appendChild(createHtmlEl("strong", {}, `${b.speaker}:`));
        }
        line.appendChild(document.createTextNode(b.plainText));
        box.appendChild(line);
      }
      this.nameOverlayEl.appendChild(box);
    }
  }

  update(params: PageStageParams): void {
    const page = params.page;
    this.currentPageId = page?.id ?? null;
    this.currentPageNumber = page?.pageNumber ?? 1;
    this.currentStorySectionId = page?.storySectionId ?? null;
    this.currentSelectedPanelId = params.selectedPanelId;
    const selPanel = page?.spec.panels.find(
      (p) => p.id === params.selectedPanelId,
    );
    this.currentSelectedSlotId = selPanel?.slotId ?? null;

    this.prevEdgeBtn.disabled = params.pageIndex <= 0;
    this.nextEdgeBtn.disabled =
      params.pageIndex < 0 || params.pageIndex >= params.totalPages - 1;
    this.insertBeforeBtn.disabled = !page;
    this.insertAfterBtn.disabled = !page;

    for (const [key, btn] of this.layerButtons) {
      const effectiveOn =
        key === "pawns"
          ? params.layers.pawns || params.tool === "pawn"
          : params.layers[key];
      btn.classList.toggle("active", effectiveOn);
    }

    this.stageBox.classList.toggle("tool-pin", params.tool === "pin");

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

    if (!page) {
      this.pageNumEl.textContent = "—";
      this.sectionNameEl.textContent = "ページを選択してください";
      this.presetSubEl.textContent = "";
      this.svg.innerHTML = "";
      this.nameOverlayEl.innerHTML = "";
      this.maskCanvas.update({
        active: false,
        pageHeight: 257 / 182,
        strokes: [],
        activeStroke: null,
      });
      this.critiqueLayer.update({
        page: null,
        tool: params.tool,
        visible: false,
        activePinGesture: null,
        pinDraft: null,
        toPagePoint,
      });
      return;
    }

    this.pageNumEl.textContent = `P${String(page.pageNumber).padStart(2, "0")}`;
    this.sectionNameEl.textContent =
      params.storySection?.title ?? page.spec.metadata?.title ?? page.id;
    this.presetSubEl.textContent = `${page.spec.panels.length}コマ · 吹${page.spec.balloons.length} · SFX${page.spec.sfx.length}`;

    this.currentPageHeight = page.spec.page.height;
    this.svg.setAttribute("viewBox", `0 0 1 ${this.currentPageHeight}`);
    if (this.panelLayer.el.parentNode !== this.svg) {
      this.svg.append(
        this.panelLayer.el,
        this.pawnLayer.el,
        this.balloonLayer.el,
      );
    }

    this.panelLayer.update({
      spec: page.spec,
      slotImageUrls: params.slotImageUrls,
      selectedPanelId: params.selectedPanelId,
      tool: params.tool,
      showArtwork: params.layers.artwork,
      showFrames: params.layers.frames,
      activeDrag: params.activeDrag,
      toPagePoint,
    });

    const showPawns = params.layers.pawns || params.tool === "pawn";
    if (showPawns) {
      this.pawnLayer.update({
        spec: page.spec,
        selectedPawnId: params.selectedPawnId,
        interactive: params.tool === "pawn" || params.tool === "select",
        toPagePoint,
      });
    } else {
      this.pawnLayer.el.innerHTML = "";
    }

    this.balloonLayer.update({
      spec: page.spec,
      visible: params.layers.balloons,
    });
    this.renderNameOverlay(page, params.pageScript, params.layers.nameText);

    this.maskCanvas.update({
      active: params.tool === "mask",
      pageHeight: this.currentPageHeight,
      strokes: params.rescueMaskStrokes,
      activeStroke: params.activeMaskStroke,
    });

    this.critiqueLayer.update({
      page,
      tool: params.tool,
      visible: params.layers.pins,
      activePinGesture: params.activePinGesture,
      pinDraft: params.pinDraft,
      toPagePoint,
    });
  }

  destroy(): void {
    this.panelLayer.destroy();
    this.pawnLayer.destroy();
    this.balloonLayer.destroy();
    this.maskCanvas.destroy();
    this.critiqueLayer.destroy();
    this.el.remove();
  }
}
