/**
 * ADR-003: Passive View 契約 (`PassiveView<TParams>`).
 *
 * - すべての UI コンポーネントはこの契約を実装し、内部状態や非同期通信 (`fetch`, `EventSource`) を一切持たない。
 * - Root HSM Mediator から渡された描画パラメータ (`TParams`) を DOM / SVG / Canvas へ細粒度反映する責務のみを持つ。
 */

export interface PassiveView<TParams> {
  readonly el: Element;
  update(params: TParams): void;
  destroy(): void;
}

export const SVG_NS = "http://www.w3.org/2000/svg";

export function createSvgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

export function createHtmlEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  textContent?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, v);
  }
  if (textContent !== undefined) {
    node.textContent = textContent;
  }
  return node;
}
