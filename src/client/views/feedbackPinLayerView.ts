/**
 * ADR-003 / ADR-004 Passive View: Natural-Language Critique Pins Overlay.
 */
import { createSvgEl, type PassiveView } from "../core/passiveView";
import type { SpecPageV04 } from "../../shared/specV04";

export interface FeedbackPinLayerParams {
  spec: SpecPageV04;
}

export class FeedbackPinLayerView implements PassiveView<FeedbackPinLayerParams> {
  readonly el: SVGGElement;

  constructor() {
    this.el = createSvgEl("g", {
      class: "gm-pin-layer",
      "pointer-events": "none",
    });
  }

  update(params: FeedbackPinLayerParams): void {
    this.el.innerHTML = "";
    for (const panel of params.spec.panels) {
      for (const pin of panel.feedbackPins) {
        const [px, py] = pin.position;
        this.el.appendChild(
          createSvgEl("circle", {
            cx: px,
            cy: py,
            r: 0.013,
            fill: pin.resolved ? "#22c55e" : "#dc2626",
            stroke: "#ffffff",
            "stroke-width": 0.004,
          }),
        );
        const label = createSvgEl("text", {
          x: px + 0.018,
          y: py + 0.007,
          "font-size": 0.018,
          fill: pin.resolved ? "#15803d" : "#991b1b",
        });
        label.textContent = pin.targetNoun
          ? `[${pin.targetNoun}] ${pin.instruction.slice(0, 14)}`
          : pin.instruction.slice(0, 18);
        this.el.appendChild(label);
      }
    }
  }

  destroy(): void {
    this.el.remove();
  }
}
