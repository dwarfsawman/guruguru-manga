/**
 * ADR-003 / ADR-004 Passive View: 2D Stage Pawns (Normalized BBox + 8-Direction Facing Dial).
 */
import type { CorHandler } from "../core/cor";
import { createSvgEl, type PassiveView } from "../core/passiveView";
import { BODY_FACING_8, type BodyFacing8 } from "../../shared/domain";
import type { SpecPageV04 } from "../../shared/specV04";

export type StagePawnLayerEvent =
  | { kind: "select-pawn"; panelId: string; pawnId: string }
  | {
      kind: "pawn-move-down";
      panelId: string;
      pawnId: string;
      startPointer: [number, number];
      originBBox: [number, number, number, number];
    }
  | {
      kind: "pawn-facing-click";
      panelId: string;
      pawnId: string;
      facing: BodyFacing8;
    };

export interface StagePawnLayerParams {
  spec: SpecPageV04;
  selectedPawnId: string | null;
  interactive: boolean;
  toPagePoint: (clientX: number, clientY: number) => [number, number];
}

function facingUnit(facing: BodyFacing8): [number, number] {
  const d = Math.SQRT1_2;
  switch (facing) {
    case "N":
      return [0, -1];
    case "NE":
      return [d, -d];
    case "E":
      return [1, 0];
    case "SE":
      return [d, d];
    case "S":
      return [0, 1];
    case "SW":
      return [-d, d];
    case "W":
      return [-1, 0];
    case "NW":
      return [-d, -d];
  }
}

export class StagePawnLayerView implements PassiveView<StagePawnLayerParams> {
  readonly el: SVGGElement;

  constructor(private readonly emit: CorHandler<StagePawnLayerEvent>) {
    this.el = createSvgEl("g", { class: "gm-pawn-layer" });
  }

  update(params: StagePawnLayerParams): void {
    this.el.innerHTML = "";
    for (const panel of params.spec.panels) {
      for (const pawn of panel.subjects) {
        const [x1, y1, x2, y2] = pawn.bbox;
        const w = Math.max(0.01, x2 - x1);
        const h = Math.max(0.01, y2 - y1);
        const cx = x1 + w / 2;
        const cy = y1 + h / 2;
        const isSelected = pawn.id === params.selectedPawnId;

        const rect = createSvgEl("rect", {
          x: x1,
          y: y1,
          width: w,
          height: h,
          fill: isSelected ? "rgba(37,99,235,0.22)" : "rgba(37,99,235,0.10)",
          stroke: pawn.allowBreakout ? "#ea580c" : "#2563eb",
          "stroke-width": isSelected ? 0.007 : 0.004,
          "pointer-events": params.interactive ? "auto" : "none",
          class: "gm-pawn-box",
        });

        if (params.interactive) {
          rect.addEventListener("pointerdown", (ev) => {
            ev.stopPropagation();
            this.emit({
              kind: "pawn-move-down",
              panelId: panel.id,
              pawnId: pawn.id,
              startPointer: params.toPagePoint(ev.clientX, ev.clientY),
              originBBox: [...pawn.bbox] as [number, number, number, number],
            });
          });
        }
        this.el.appendChild(rect);

        const [vx, vy] = facingUnit(pawn.facing);
        const radius = Math.min(w, h) * 0.28;
        this.el.appendChild(
          createSvgEl("line", {
            x1: cx,
            y1: cy,
            x2: cx + vx * radius,
            y2: cy + vy * radius,
            stroke: "#1d4ed8",
            "stroke-width": 0.006,
            "pointer-events": "none",
          }),
        );

        const tag = createSvgEl("text", {
          x: x1 + 0.008,
          y: y1 + 0.024,
          "font-size": 0.02,
          fill: "#1e3a8a",
          "pointer-events": "none",
        });
        tag.textContent = `${pawn.castId} (${pawn.facing})`;
        this.el.appendChild(tag);

        if (params.interactive && isSelected) {
          // 8-direction dial buttons around pawn center
          const dialR = Math.max(0.035, Math.min(w, h) * 0.34);
          for (const dir of BODY_FACING_8) {
            const [dx, dy] = facingUnit(dir);
            const dot = createSvgEl("circle", {
              cx: cx + dx * dialR,
              cy: cy + dy * dialR,
              r: 0.01,
              fill: dir === pawn.facing ? "#2563eb" : "#ffffff",
              stroke: "#1d4ed8",
              "stroke-width": 0.003,
              class: "gm-facing-dot",
            });
            dot.addEventListener("pointerdown", (ev) => {
              ev.stopPropagation();
              this.emit({
                kind: "pawn-facing-click",
                panelId: panel.id,
                pawnId: pawn.id,
                facing: dir,
              });
            });
            this.el.appendChild(dot);
          }
        }
      }
    }
  }

  destroy(): void {
    this.el.remove();
  }
}
