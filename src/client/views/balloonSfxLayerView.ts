/**
 * ADR-003 Passive View: Balloons & SFX SVG Preview Layer.
 */
import { createSvgEl, type PassiveView } from "../core/passiveView";
import { renderBalloonSvg } from "../../shared/balloonShape";
import type { BalloonObject } from "../../shared/pageObjects";
import type { SpecPageV04 } from "../../shared/specV04";
import { stripRubyAnnotations } from "../../shared/textLayout";

export interface BalloonSfxLayerParams {
  spec: SpecPageV04;
}

function toBalloonObject(b: SpecPageV04["balloons"][number]): BalloonObject {
  const shape =
    b.shape === "ellipse" ||
    b.shape === "rounded" ||
    b.shape === "cloud" ||
    b.shape === "jagged" ||
    b.shape === "thought" ||
    b.shape === "compound" ||
    b.shape === "spike" ||
    b.shape === "roundRect" ||
    b.shape === "caption"
      ? b.shape
      : "ellipse";
  return {
    id: b.id,
    kind: "balloon",
    shape,
    position: { x: b.center[0], y: b.center[1] },
    size: { x: b.size[0], y: b.size[1] },
    rotation: b.rotation,
    fill: b.fill,
    strokeColor: b.strokeColor,
    strokeWidth: b.strokeWidth,
    ...(b.tail
      ? {
          tail: {
            tip: { x: b.tail.tip[0], y: b.tail.tip[1] },
            width: b.tail.width,
          },
        }
      : {}),
  };
}

export class BalloonSfxLayerView implements PassiveView<BalloonSfxLayerParams> {
  readonly el: SVGGElement;

  constructor() {
    this.el = createSvgEl("g", {
      class: "gm-balloon-sfx-layer",
      "pointer-events": "none",
    });
  }

  update(params: BalloonSfxLayerParams): void {
    this.el.innerHTML = "";

    for (const sfx of params.spec.sfx) {
      const [cx, cy] = sfx.center;
      const [sw, sh] = sfx.size;
      const g = createSvgEl("g", {
        transform: `translate(${cx} ${cy}) rotate(${(sfx.rotation * 180) / Math.PI})`,
      });
      g.appendChild(
        createSvgEl("rect", {
          x: -sw / 2,
          y: -sh / 2,
          width: sw,
          height: sh,
          fill: "rgba(255,255,255,0.45)",
          stroke: sfx.stage === "clean" ? "#7c3aed" : "#64748b",
          "stroke-width": 0.003,
          "stroke-dasharray": "0.01 0.008",
        }),
      );
      const t = createSvgEl("text", {
        x: 0,
        y: 0.012,
        "text-anchor": "middle",
        "font-size": Math.min(sh * 0.6, 0.05),
        fill: sfx.color,
        stroke: sfx.haloColor,
        "stroke-width": sfx.haloWidth,
        "paint-order": "stroke",
        "font-weight": "bold",
      });
      t.textContent = sfx.text;
      g.appendChild(t);
      this.el.appendChild(g);
    }

    for (const balloon of params.spec.balloons) {
      const group = createSvgEl("g", { class: "gm-balloon" });
      const obj = toBalloonObject(balloon);
      group.innerHTML = renderBalloonSvg(obj, obj.position, obj.rotation);
      const textEl = createSvgEl("text", {
        x: balloon.center[0],
        y: balloon.center[1],
        "text-anchor": "middle",
        "dominant-baseline": "central",
        "font-size": balloon.fontSize,
        fill: "#111827",
      });
      textEl.textContent = stripRubyAnnotations(balloon.text).slice(0, 16);
      group.appendChild(textEl);
      this.el.appendChild(group);
    }
  }

  destroy(): void {
    this.el.remove();
  }
}
