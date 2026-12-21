/**
 * ADR-003 Passive View: Polygon Panels, Protrusion Overscan, Vertex Handles,
 * Shared Boundary Gutter Handles, and Split Line Rubberband.
 * (`guruguru` 銅色アクセント `#e2ad81` 採用 + レイヤー表示トグル対応 + `window.prompt` 完全排除)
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
      kind: "quick-pin-start";
      panelId: string;
      point: [number, number];
    };

export interface PanelPolygonLayerParams {
  spec: SpecPageV04;
  slotImageUrls: Readonly<Record<string, string>>;
  selectedPanelId: string | null;
  tool: InteractionTool;
  showArtwork: boolean;
  showFrames: boolean;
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

    const showFrameBadges =
      params.showFrames &&
      (params.tool === "select" ||
        params.tool === "split" ||
        params.tool === "gutter" ||
        !params.showArtwork);

    for (const panel of params.spec.panels) {
      const poly = panelShapeToPolygon(panel.shape);
      const isSelected = panel.id === params.selectedPanelId;

      if (panel.protrusion && params.showFrames) {
        const [gx1, gy1, gx2, gy2] = panelGenerationBounds(panel);
        this.el.appendChild(
          createSvgEl("rect", {
            x: gx1,
            y: gy1,
            width: Math.max(0.001, gx2 - gx1),
            height: Math.max(0.001, gy2 - gy1),
            fill: "none",
            stroke: "#e2ad81",
            "stroke-width": 0.0045,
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

        const imgUrl =
          params.showArtwork && panel.slotId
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
          fill: imgUrl ? "transparent" : isSelected ? "#f5eadf" : "#ffffff",
          stroke: params.showFrames
            ? isSelected
              ? "#e2ad81"
              : "#17140f"
            : "transparent",
          "stroke-width": isSelected
            ? 0.0075
            : (panel.frame?.strokeWidth ?? 0.005),
          class: "gm-panel-polygon",
        });

        polyEl.addEventListener("pointerdown", (ev) => {
          const pt = this.toPagePoint(ev.clientX, ev.clientY);
          if (ev.shiftKey) {
            ev.stopPropagation();
            this.emit({
              kind: "quick-pin-start",
              panelId: panel.id,
              point: pt,
            });
            return;
          }
          if (params.tool === "split") {
            ev.stopPropagation();
            this.emit({
              kind: "split-pointer-down",
              panelId: panel.id,
              start: pt,
            });
          } else {
            this.emit({ kind: "select-panel", panelId: panel.id });
          }
        });
        this.el.appendChild(polyEl);

        if (showFrameBadges) {
          const [bx1, by1] = panelBounds(panel.shape);
          const badgeGroup = createSvgEl("g", { "pointer-events": "none" });
          const badgeX = Math.max(0.01, bx1 + 0.012);
          const badgeY = Math.max(0.01, by1 + 0.012);
          badgeGroup.appendChild(
            createSvgEl("rect", {
              x: badgeX,
              y: badgeY,
              width: 0.044,
              height: 0.032,
              rx: 0.004,
              fill: isSelected ? "#e2ad81" : "rgba(10, 10, 14, 0.78)",
            }),
          );
          const label = createSvgEl("text", {
            x: badgeX + 0.022,
            y: badgeY + 0.017,
            "text-anchor": "middle",
            "dominant-baseline": "central",
            "font-size": 0.02,
            "font-family": "IBM Plex Mono, monospace",
            fill: isSelected ? "#08120f" : "#f4f4f5",
            "font-weight": "700",
          });
          label.textContent = `#${panel.order}`;
          badgeGroup.appendChild(label);
          this.el.appendChild(badgeGroup);
        }

        if (params.tool === "select" && params.showFrames && isSelected) {
          poly.forEach((pt, vertexIndex) => {
            const handle = createSvgEl("circle", {
              cx: pt[0],
              cy: pt[1],
              r: 0.013,
              fill: "#0a0a0c",
              stroke: "#e2ad81",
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
          stroke: "#4ade80",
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
          stroke: "#f87171",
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
