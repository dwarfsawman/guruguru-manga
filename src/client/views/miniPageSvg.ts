/**
 * Filmstrip / BookGrid / PresetPicker 共通の軽量 SVG ページサムネイル生成と、
 * ページ座標から対象コマを特定する幾何ヘルパー。
 */
import { escapeHtml } from "../../shared/htmlEscape";
import { panelBounds, type PageLayout } from "../../shared/pageLayout";
import { panelShapeToPolygon } from "../../shared/panelShapeEdit";
import { panelGenerationBounds, type SpecPageV04 } from "../../shared/specV04";

function isPointInPolygon(
  point: readonly [number, number],
  polygon: ReadonlyArray<readonly [number, number]>,
): boolean {
  const [px, py] = point;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const [xi, yi] = polygon[i]!;
    const [xj, yj] = polygon[j]!;
    const intersects =
      yi > py !== yj > py &&
      px < ((xj - xi) * (py - yi)) / (yj - yi || 1e-12) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

/** ページ上のクリック座標から包含（または最近傍）コマ ID を解決する。 */
export function resolvePanelIdAtPoint(
  spec: SpecPageV04,
  point: readonly [number, number],
): string | null {
  if (spec.panels.length === 0) return null;
  for (const panel of spec.panels) {
    const poly = panelShapeToPolygon(panel.shape);
    if (poly && poly.length >= 3 && isPointInPolygon(point, poly)) {
      return panel.id;
    }
  }
  let bestId = spec.panels[0]!.id;
  let bestDist = Infinity;
  for (const panel of spec.panels) {
    const [x1, y1, x2, y2] = panelBounds(panel.shape);
    const cx = Math.min(x2, Math.max(x1, point[0]));
    const cy = Math.min(y2, Math.max(y1, point[1]));
    const d = (point[0] - cx) ** 2 + (point[1] - cy) ** 2;
    if (d < bestDist) {
      bestDist = d;
      bestId = panel.id;
    }
  }
  return bestId;
}

/** ページ上の全注釈ピンをコマ読み順でフラット化し、通し番号 (#1, #2...) を付与する。 */
export function collectIndexedPagePins(spec: SpecPageV04): Array<{
  index: number;
  panelId: string;
  panelOrder: number;
  pin: SpecPageV04["panels"][number]["feedbackPins"][number];
}> {
  const out: Array<{
    index: number;
    panelId: string;
    panelOrder: number;
    pin: SpecPageV04["panels"][number]["feedbackPins"][number];
  }> = [];
  const ordered = [...spec.panels].sort((a, b) => a.order - b.order);
  let idx = 1;
  for (const panel of ordered) {
    for (const pin of panel.feedbackPins) {
      out.push({
        index: idx,
        panelId: panel.id,
        panelOrder: panel.order,
        pin,
      });
      idx += 1;
    }
  }
  return out;
}

/** 実生成画像 + コマ枠 + 吹き出しシルエットを描画する高速ミニページ SVG（ゼロ遅延）。 */
export function renderMiniSpecPageSvg(
  spec: SpecPageV04,
  slotImageUrls: Readonly<Record<string, string>>,
  uidPrefix: string,
  options: { showBalloons?: boolean; showOrderNumbers?: boolean } = {},
): string {
  const h = spec.page.height;
  const parts: string[] = [
    `<svg class="gm-mini-svg" viewBox="0 0 1 ${h.toFixed(4)}" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">`,
    `<rect x="0" y="0" width="1" height="${h.toFixed(4)}" fill="#efece6" stroke="none" />`,
    `<defs>`,
  ];

  const ordered = [...spec.panels].sort((a, b) => a.order - b.order);
  const polys = new Map<string, string>();
  for (const panel of ordered) {
    const poly = panelShapeToPolygon(panel.shape);
    if (!poly || poly.length < 3) continue;
    const pts = poly
      .map(([x, y]) => `${x.toFixed(4)},${y.toFixed(4)}`)
      .join(" ");
    polys.set(panel.id, pts);
    const clipId = `${uidPrefix}_${panel.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    parts.push(
      `<clipPath id="${escapeHtml(clipId)}"><polygon points="${pts}" /></clipPath>`,
    );
  }
  parts.push(`</defs>`);

  for (const panel of ordered) {
    const pts = polys.get(panel.id);
    if (!pts) continue;
    const clipId = `${uidPrefix}_${panel.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    const imgUrl = panel.slotId ? slotImageUrls[panel.slotId] : undefined;
    if (imgUrl) {
      const [gx1, gy1, gx2, gy2] = panelGenerationBounds(panel);
      parts.push(
        `<image href="${escapeHtml(imgUrl)}" x="${gx1.toFixed(4)}" y="${gy1.toFixed(4)}" width="${Math.max(0.001, gx2 - gx1).toFixed(4)}" height="${Math.max(0.001, gy2 - gy1).toFixed(4)}" preserveAspectRatio="none" clip-path="url(#${escapeHtml(clipId)})" />`,
      );
    }
    const isProtrusion = Boolean(panel.protrusion);
    parts.push(
      `<polygon points="${pts}" fill="${imgUrl ? "none" : "#dedad2"}" stroke="${isProtrusion ? "#e2ad81" : "#17140f"}" stroke-width="${isProtrusion ? "0.014" : "0.01"}" />`,
    );
    if (options.showOrderNumbers) {
      const [bx1, by1, bx2, by2] = panelBounds(panel.shape);
      const cx = (bx1 + bx2) * 0.5;
      const cy = (by1 + by2) * 0.5;
      parts.push(
        `<text x="${cx.toFixed(3)}" y="${cy.toFixed(3)}" text-anchor="middle" dominant-baseline="central" font-size="0.11" font-weight="700" fill="${imgUrl ? "rgba(255,255,255,0.85)" : "#57575e"}" stroke="none">${panel.order}</text>`,
      );
    }
  }

  if (options.showBalloons) {
    for (const b of spec.balloons) {
      const rx = Math.max(0.012, b.size[0] * 0.45);
      const ry = Math.max(0.014, b.size[1] * 0.45);
      parts.push(
        `<ellipse cx="${b.center[0].toFixed(3)}" cy="${b.center[1].toFixed(3)}" rx="${rx.toFixed(3)}" ry="${ry.toFixed(3)}" fill="rgba(255,255,255,0.88)" stroke="#17140f" stroke-width="0.005" />`,
      );
    }
  }

  parts.push(`</svg>`);
  return parts.join("");
}

/** テンプレート選択モーダル用の軽量ワイヤーフレーム SVG。 */
export function renderPresetWireframeSvg(layout: PageLayout): string {
  const h = layout.page.height;
  const parts: string[] = [
    `<svg class="gm-preset-svg" viewBox="0 0 1 ${h.toFixed(4)}" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">`,
    `<rect x="0" y="0" width="1" height="${h.toFixed(4)}" fill="#efece6" stroke="none" />`,
  ];
  layout.panels.forEach((panel, idx) => {
    const poly = panelShapeToPolygon(panel.shape);
    if (!poly || poly.length < 3) return;
    const pts = poly
      .map(([x, y]) => `${x.toFixed(4)},${y.toFixed(4)}`)
      .join(" ");
    const isFigure = panel.role === "figure";
    const [x1, y1, x2, y2] = panelBounds(panel.shape);
    const hasBleed = x1 < 0 || y1 < 0 || x2 > 1 || y2 > h;
    const fill = isFigure
      ? "rgba(226, 173, 129, 0.35)"
      : hasBleed
        ? "rgba(226, 173, 129, 0.16)"
        : "#ffffff";
    parts.push(
      `<polygon points="${pts}" fill="${fill}" stroke="#17140f" stroke-width="0.012" ${isFigure ? 'stroke-dasharray="0.03 0.02"' : ""} />`,
    );
    const cx = (Math.max(0, x1) + Math.min(1, x2)) * 0.5;
    const cy = (Math.max(0, y1) + Math.min(h, y2)) * 0.5;
    parts.push(
      `<text x="${cx.toFixed(3)}" y="${cy.toFixed(3)}" text-anchor="middle" dominant-baseline="central" font-size="0.11" font-weight="700" font-family="IBM Plex Mono, monospace" fill="#57575e" stroke="none">${idx + 1}</text>`,
    );
  });
  parts.push(`</svg>`);
  return parts.join("");
}
