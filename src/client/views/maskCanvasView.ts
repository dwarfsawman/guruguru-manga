/**
 * ADR-001 / ADR-003 Passive View: Lightweight `maskCanvas` exclusively for rescuing
 * `SAM3` auto-extraction misses (no heavy paint / WASM / Mosaic tools).
 */
import type { CorHandler } from "../core/cor";
import { createHtmlEl, type PassiveView } from "../core/passiveView";
import type { MaskStroke } from "../hsm/rootMachine";

export type MaskCanvasEvent =
  | { kind: "stroke-start"; point: [number, number] }
  | { kind: "stroke-move"; point: [number, number] }
  | { kind: "stroke-end" };

export interface MaskCanvasParams {
  active: boolean;
  pageHeight: number;
  strokes: readonly MaskStroke[];
  activeStroke: MaskStroke | null;
}

export class MaskCanvasView implements PassiveView<MaskCanvasParams> {
  readonly el: HTMLCanvasElement;
  private pageHeight = 257 / 182;

  constructor(private readonly emit: CorHandler<MaskCanvasEvent>) {
    this.el = createHtmlEl("canvas", {
      class: "gm-mask-canvas",
      width: "600",
      height: "848",
    });

    const toNormPoint = (ev: PointerEvent): [number, number] => {
      const rect = this.el.getBoundingClientRect();
      const nx = (ev.clientX - rect.left) / Math.max(1, rect.width);
      const ny =
        ((ev.clientY - rect.top) / Math.max(1, rect.height)) * this.pageHeight;
      return [nx, ny];
    };

    this.el.addEventListener("pointerdown", (ev) => {
      this.el.setPointerCapture(ev.pointerId);
      this.emit({ kind: "stroke-start", point: toNormPoint(ev) });
    });
    this.el.addEventListener("pointermove", (ev) => {
      if (ev.buttons === 0) return;
      this.emit({ kind: "stroke-move", point: toNormPoint(ev) });
    });
    this.el.addEventListener("pointerup", () => {
      this.emit({ kind: "stroke-end" });
    });
  }

  update(params: MaskCanvasParams): void {
    this.pageHeight = params.pageHeight;
    this.el.style.pointerEvents = params.active ? "auto" : "none";
    this.el.classList.toggle("active", params.active);

    const w = 600;
    const h = Math.max(64, Math.round(w * params.pageHeight));
    if (this.el.width !== w || this.el.height !== h) {
      this.el.width = w;
      this.el.height = h;
    }

    const ctx = this.el.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);

    const all = params.activeStroke
      ? [...params.strokes, params.activeStroke]
      : params.strokes;

    for (const stroke of all) {
      if (stroke.points.length === 0) continue;
      ctx.save();
      ctx.globalCompositeOperation =
        stroke.mode === "erase" ? "destination-out" : "source-over";
      ctx.strokeStyle = "rgba(239, 68, 68, 0.55)";
      ctx.fillStyle = "rgba(239, 68, 68, 0.55)";
      ctx.lineWidth = Math.max(4, stroke.brushRadiusNorm * w * 2);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      const first = stroke.points[0]!;
      ctx.moveTo(first[0] * w, first[1] * w);
      for (let i = 1; i < stroke.points.length; i += 1) {
        const pt = stroke.points[i]!;
        ctx.lineTo(pt[0] * w, pt[1] * w);
      }
      if (stroke.points.length === 1) {
        ctx.arc(first[0] * w, first[1] * w, ctx.lineWidth / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  /** Exports the lightweight mask canvas as a binary white-on-black PNG base64 string for `flux3_inpaint`. */
  exportBinaryMaskBase64(): string {
    const w = this.el.width;
    const h = this.el.height;
    const off = document.createElement("canvas");
    off.width = w;
    off.height = h;
    const octx = off.getContext("2d");
    const sctx = this.el.getContext("2d");
    if (!octx || !sctx) return "";
    const src = sctx.getImageData(0, 0, w, h);
    const dst = octx.createImageData(w, h);
    for (let i = 0; i < src.data.length; i += 4) {
      const on = (src.data[i + 3] ?? 0) > 16 ? 255 : 0;
      dst.data[i] = on;
      dst.data[i + 1] = on;
      dst.data[i + 2] = on;
      dst.data[i + 3] = 255;
    }
    octx.putImageData(dst, 0, 0);
    const dataUrl = off.toDataURL("image/png");
    return dataUrl.split(",")[1] ?? "";
  }

  destroy(): void {
    this.el.remove();
  }
}
