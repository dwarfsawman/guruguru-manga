/**
 * ADR-003 Passive View: Balloons & SFX SVG Preview Layer.
 * 縦書き (`vertical-rl`) 吹き出しも枠内に収まる縦列プレビューで描画し、横はみ出しを防ぐ。
 */
import { createSvgEl, type PassiveView } from "../core/passiveView";
import { renderBalloonSvg } from "../../shared/balloonShape";
import type { BalloonObject } from "../../shared/pageObjects";
import type { SpecPageV04 } from "../../shared/specV04";
import { stripRubyAnnotations } from "../../shared/textLayout";

export interface BalloonSfxLayerParams {
  spec: SpecPageV04;
  visible?: boolean;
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
    ...(b.tail && shape !== "jagged"
      ? {
          tail: {
            tip: { x: b.tail.tip[0], y: b.tail.tip[1] },
            width: b.tail.width,
          },
        }
      : {}),
  };
}

function verticalizeChar(ch: string): string {
  switch (ch) {
    case "―":
    case "—":
    case "ー":
    case "-":
      return "｜";
    case "…":
      return "⋮";
    case "「":
      return "﹁";
    case "」":
      return "﹂";
    case "（":
    case "(":
      return "︵";
    case "）":
    case ")":
      return "︶";
    default:
      return ch;
  }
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
    if (params.visible === false) return;

    for (const sfx of params.spec.sfx) {
      const [cx, cy] = sfx.center;
      const [sw, sh] = sfx.size;
      const g = createSvgEl("g", {
        transform: `translate(${cx} ${cy}) rotate(${(sfx.rotation * 180) / Math.PI})`,
      });
      const t = createSvgEl("text", {
        x: 0,
        y: 0,
        "text-anchor": "middle",
        "dominant-baseline": "central",
        "font-size": Math.min(
          sh * 0.62,
          sw / Math.max(2, sfx.text.length * 0.9),
          0.048,
        ),
        fill: sfx.color,
        stroke: sfx.haloColor,
        "stroke-width": Math.max(sfx.haloWidth, 0.008),
        "paint-order": "stroke",
        "stroke-linejoin": "round",
        "font-weight": "900",
      });
      t.textContent = sfx.text;
      g.appendChild(t);
      this.el.appendChild(g);
    }

    for (const balloon of params.spec.balloons) {
      const group = createSvgEl("g", { class: "gm-balloon" });
      const obj = toBalloonObject(balloon);
      group.innerHTML = renderBalloonSvg(obj, obj.position, obj.rotation);

      const plain = stripRubyAnnotations(balloon.text).trim();
      const [bw, bh] = balloon.size;
      const [cx, cy] = balloon.center;
      const usableW = bw * 0.72;
      const usableH = bh * 0.74;

      if (balloon.writingMode === "vertical-rl") {
        const chars = Array.from(plain.replace(/\r/g, ""));
        const fs = Math.min(
          balloon.fontSize,
          Math.max(0.011, usableW * 0.42),
          0.024,
        );
        const charStep = fs * 1.08;
        const maxPerCol = Math.max(1, Math.floor(usableH / charStep));
        const cols: string[][] = [];
        let cur: string[] = [];
        for (const ch of chars) {
          if (ch === "\n") {
            if (cur.length > 0) cols.push(cur);
            cur = [];
            continue;
          }
          cur.push(ch);
          if (cur.length >= maxPerCol) {
            cols.push(cur);
            cur = [];
          }
        }
        if (cur.length > 0) cols.push(cur);
        const colStep = Math.min(fs * 1.18, usableW / Math.max(1, cols.length));
        const totalW = (cols.length - 1) * colStep;
        const startX = cx + totalW * 0.5;

        cols.forEach((col, colIdx) => {
          const x = startX - colIdx * colStep;
          const totalH = (col.length - 1) * charStep;
          const startY = cy - totalH * 0.5;
          col.forEach((ch, rowIdx) => {
            const t = createSvgEl("text", {
              x,
              y: startY + rowIdx * charStep,
              "text-anchor": "middle",
              "dominant-baseline": "central",
              "font-size": fs,
              fill: "#111827",
              "font-weight": "600",
            });
            t.textContent = verticalizeChar(ch);
            group.appendChild(t);
          });
        });
      } else {
        const lines = plain.split(/\r?\n/).filter(Boolean);
        const maxLen = Math.max(1, ...lines.map((l) => l.length));
        const fs = Math.min(
          balloon.fontSize,
          usableW / Math.max(2, maxLen * 0.85),
          usableH / Math.max(1, lines.length * 1.25),
          0.022,
        );
        const lineStep = fs * 1.22;
        const startY = cy - (lines.length - 1) * lineStep * 0.5;
        lines.forEach((line, idx) => {
          const textEl = createSvgEl("text", {
            x: cx,
            y: startY + idx * lineStep,
            "text-anchor": "middle",
            "dominant-baseline": "central",
            "font-size": fs,
            fill: "#111827",
            "font-weight": "600",
          });
          textEl.textContent = line;
          group.appendChild(textEl);
        });
      }

      this.el.appendChild(group);
    }
  }

  destroy(): void {
    this.el.remove();
  }
}
