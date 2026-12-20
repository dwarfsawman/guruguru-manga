/**
 * ADR-003 Passive View: Polygon Panels, Protrusion Overscan, Vertex Handles,
 * Shared Boundary Gutter Handles, and Split Line Rubberband.
 */
import type { CorHandler } from "../core/cor";
import { createSvgEl, type PassiveView } from "../core/passiveView";
import type { ActiveGizmoDrag, InteractionTool } from "../hsm/rootMachine";
import {
  detectSharedBoundaries,
  toEditableNameLayout,
} from "../../shared/nameLayoutEdit";
import { panelBounds } from "../../shared/pageLayout";
import { panelShapeToPolygon } from "../../shared/panelShapeEdit";
import {
  panelGenerationBounds,
  specV04ToPageLayout,
  type SpecPageV04,
} from "../../shared/specV04";

export type PanelPolygonEvent =
  | { kind: "select-panel"; panelId: string }
  | {
      kind: "vertex-pointer-down";
      panelId: string;
      vertexIndex: number;
      origin: [number, number];
    }
  | {
      kind: "split-pointer-down";
      panelId: string;
      start: [number, number];
    }
  | {
      kind: "gutter-pointer-down";
      boundaryId: string;
      startPointer: [number, number];
      normal: [number, number];
    }
  | {
      kind: "pin-canvas-click";
      panelId: string;
      position: [number, number];
    };

export interface PanelPolygonLayerParams {
  spec: SpecPageV04;
  slotImageUrls: Readonly<Record<string, string>>;
  selectedPanelId: string | null;
  tool: InteractionTool;
  activeDrag: ActiveGizmoDrag | null;
  toPagePoint: (clientX: number, clientY: number) => [number, number];
}

export class PanelPolygonLayerView implements PassiveView<PanelPolygonLayerParams> {
  readonly el: SVGGElement;
  private toPagePoint: (cx: number, cy: number) => [number, number] = () => [
    0, 0,
  ];

  constructor(private readonly emit: CorHandler<PanelPolygonEvent>) {
    this.el = createSvgEl("g", { class: "gm-panel-layer" });
  }

  update(params: PanelPolygonLayerParams): void {
    this.toPagePoint = params.toPagePoint;
    this.el.innerHTML = "";
    const defs = createSvgEl("defs");
    this.el.appendChild(defs);

    for (const panel of params.spec.panels) {
      const poly = panelShapeToPolygon(panel.shape);
      const isSelected = panel.id === params.selectedPanelId;

      if (panel.protrusion) {
        const [gx1, gy1, gx2, gy2] = panelGenerationBounds(panel);
        this.el.appendChild(
          createSvgEl("rect", {
            x: gx1,
            y: gy1,
            width: Math.max(0.001, gx2 - gx1),
            height: Math.max(0.001, gy2 - gy1),
            fill: "none",
            stroke: "#f97316",
            "stroke-width": 0.004,
            "stroke-dasharray": "0.015 0.01",
          }),
        );
      }

      if (poly && poly.length >= 3) {
        const ptsAttr = poly.map(([x, y]) => `${x},${y}`).join(" ");
        const clipId = `clip_${panel.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
        const clipPath = createSvgEl("clipPath", { id: clipId });
        clipPath.appendChild(createSvgEl("polygon", { points: ptsAttr }));
        defs.appendChild(clipPath);

        const imgUrl = panel.slotId
          ? params.slotImageUrls[panel.slotId]
          : undefined;
        if (imgUrl) {
          const [gx1, gy1, gx2, gy2] = panelGenerationBounds(panel);
          this.el.appendChild(
            createSvgEl("image", {
              href: imgUrl,
              x: gx1,
              y: gy1,
              width: Math.max(0.001, gx2 - gx1),
              height: Math.max(0.001, gy2 - gy1),
              preserveAspectRatio: "none",
              "clip-path": `url(#${clipId})`,
            }),
          );
        }

        const polyEl = createSvgEl("polygon", {
          points: ptsAttr,
          fill: imgUrl ? "transparent" : isSelected ? "#eef2ff" : "#f8fafc",
          stroke: isSelected ? "#2563eb" : "#111827",
          "stroke-width": isSelected
            ? 0.008
            : (panel.frame?.strokeWidth ?? 0.005),
          class: "gm-panel-polygon",
        });

        polyEl.addEventListener("pointerdown", (ev) => {
          const pt = this.toPagePoint(ev.clientX, ev.clientY);
          if (params.tool === "split") {
            ev.stopPropagation();
            this.emit({
              kind: "split-pointer-down",
              panelId: panel.id,
              start: pt,
            });
          } else if (params.tool === "pin") {
            ev.stopPropagation();
            this.emit({
              kind: "pin-canvas-click",
              panelId: panel.id,
              position: pt,
            });
          } else {
            this.emit({ kind: "select-panel", panelId: panel.id });
          }
        });
        this.el.appendChild(polyEl);

        const [bx1, by1] = panelBounds(panel.shape);
        const label = createSvgEl("text", {
          x: bx1 + 0.015,
          y: by1 + 0.032,
          "font-size": 0.026,
          fill: "#1d4ed8",
          "font-weight": "bold",
          "pointer-events": "none",
        });
        label.textContent = `#${panel.order} ${panel.id}`;
        this.el.appendChild(label);

        if (params.tool === "select" && isSelected) {
          poly.forEach((pt, vertexIndex) => {
            const handle = createSvgEl("circle", {
              cx: pt[0],
              cy: pt[1],
              r: 0.014,
              fill: "#ffffff",
              stroke: "#2563eb",
              "stroke-width": 0.005,
              class: "gm-vertex-handle",
            });
            handle.addEventListener("pointerdown", (ev) => {
              ev.stopPropagation();
              this.emit({
                kind: "vertex-pointer-down",
                panelId: panel.id,
                vertexIndex,
                origin: [pt[0], pt[1]],
              });
            });
            this.el.appendChild(handle);
          });
        }
      }
    }

    // Shared boundary gutter handles in gutter mode
    if (params.tool === "gutter") {
      const editable = toEditableNameLayout(specV04ToPageLayout(params.spec));
      const boundaries = detectSharedBoundaries(editable);
      for (const b of boundaries) {
        const line = createSvgEl("line", {
          x1: b.start[0],
          y1: b.start[1],
          x2: b.end[0],
          y2: b.end[1],
          stroke: "#10b981",
          "stroke-width": 0.012,
          "stroke-linecap": "round",
          class: "gm-gutter-handle",
        });
        line.addEventListener("pointerdown", (ev) => {
          ev.stopPropagation();
          const pt = this.toPagePoint(ev.clientX, ev.clientY);
          this.emit({
            kind: "gutter-pointer-down",
            boundaryId: b.id,
            startPointer: pt,
            normal: [b.normal[0], b.normal[1]],
          });
        });
        this.el.appendChild(line);
      }
    }

    // Active split line rubberband
    if (params.activeDrag?.kind === "split-line") {
      this.el.appendChild(
        createSvgEl("line", {
          x1: params.activeDrag.start[0],
          y1: params.activeDrag.start[1],
          x2: params.activeDrag.current[0],
          y2: params.activeDrag.current[1],
          stroke: "#ef4444",
          "stroke-width": 0.006,
          "stroke-dasharray": "0.015 0.01",
          "pointer-events": "none",
        }),
      );
    }
  }

  destroy(): void {
    this.el.remove();
  }
}
