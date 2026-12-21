/**
 * ADR-003 Passive View: Collapsible Left Page Filmstrip Rail (`ページレール`).
 *
 * - 全ページを縦サムネイルで一覧表示し、ワンクリックでページ遷移。
 * - 各ページの前後・間に `+` 挿入スロットを配置し、好きな位置へページを挿し挟める。
 * - Pointer Events によるドラッグ並び替え（縦インジケータ付き）で `REORDER_PAGES` を発行。
 */
import type { CorHandler } from "../core/cor";
import { createHtmlEl, type PassiveView } from "../core/passiveView";
import type { RootHsmEvent } from "../hsm/rootMachine";
import { iconPin, iconPlus } from "../icons";
import type { PageRecord } from "../../shared/commands";
import { renderMiniSpecPageSvg } from "./miniPageSvg";

export interface PageFilmstripParams {
  pages: readonly PageRecord[];
  activePageId: string | null;
  slotImageUrls: Readonly<Record<string, string>>;
  disabled: boolean;
}

const DRAG_THRESHOLD_PX = 6;

export function buildFilmstripStructureKey(
  pages: readonly PageRecord[],
  slotImageUrls: Readonly<Record<string, string>>,
): string {
  return pages
    .map((page) => {
      const unresolvedPins = page.spec.panels.reduce(
        (sum, p) => sum + p.feedbackPins.filter((pin) => !pin.resolved).length,
        0,
      );
      const panelSig = page.spec.panels
        .map(
          (panel) =>
            `${panel.id}=${panel.slotId ? (slotImageUrls[panel.slotId] ?? "") : ""}`,
        )
        .join(",");
      return `${page.id}:${page.pageNumber}:${page.version}:${page.storySectionId ?? ""}:${page.spec.panels.length}:${unresolvedPins}:${panelSig}`;
    })
    .join("|");
}

export function computeMinimalScrollTopForBounds(args: {
  containerScrollTop: number;
  containerClientHeight: number;
  itemTop: number;
  itemHeight: number;
  paddingPx?: number;
}): number {
  const pad = Math.max(0, args.paddingPx ?? 6);
  if (args.containerClientHeight <= 0) {
    return args.containerScrollTop;
  }
  const viewTop = args.containerScrollTop + pad;
  const viewBottom = args.containerScrollTop + args.containerClientHeight - pad;
  const itemBottom = args.itemTop + args.itemHeight;
  if (args.itemHeight + pad * 2 > args.containerClientHeight) {
    return Math.max(0, args.itemTop - pad);
  }
  if (args.itemTop < viewTop) {
    return Math.max(0, args.itemTop - pad);
  }
  if (itemBottom > viewBottom) {
    return Math.max(0, itemBottom - args.containerClientHeight + pad);
  }
  return args.containerScrollTop;
}

interface RailDragState {
  pointerId: number;
  draggedId: string;
  card: HTMLElement;
  startX: number;
  startY: number;
  dragging: boolean;
  refId: string | null;
  before: boolean;
}

export class PageFilmstripView implements PassiveView<PageFilmstripParams> {
  readonly el: HTMLElement;
  private readonly countEl: HTMLSpanElement;
  private readonly listEl: HTMLDivElement;
  private lastActivePageId: string | null = null;
  private lastStructureKey = "";
  private pendingClickedPageId: string | null = null;
  private currentPages: readonly PageRecord[] = [];
  private disabled = false;
  private drag: RailDragState | null = null;
  private suppressClick = false;

  constructor(private readonly emitRoot: CorHandler<RootHsmEvent>) {
    this.el = createHtmlEl("aside", {
      class: "gm-filmstrip",
      "aria-label": "ページ一覧レール",
    });

    const head = createHtmlEl("div", { class: "gm-filmstrip-head" });
    head.appendChild(
      createHtmlEl("span", { class: "gm-section-kicker" }, "PAGES"),
    );
    this.countEl = createHtmlEl("span", { class: "gm-tag" }, "0");
    head.appendChild(this.countEl);

    this.listEl = createHtmlEl("div", { class: "gm-filmstrip-list" });
    this.el.append(head, this.listEl);
    this.bindDragEvents();
  }

  private bindDragEvents(): void {
    this.listEl.addEventListener("pointerdown", (ev) => {
      if (this.disabled || ev.button !== 0) return;
      const target = ev.target as HTMLElement;
      if (target.closest(".gm-rail-insert")) return;
      const card = target.closest<HTMLElement>(".gm-rail-card");
      if (!card?.dataset.pageId) return;
      this.drag = {
        pointerId: ev.pointerId,
        draggedId: card.dataset.pageId,
        card,
        startX: ev.clientX,
        startY: ev.clientY,
        dragging: false,
        refId: null,
        before: true,
      };
      this.suppressClick = false;
    });

    this.listEl.addEventListener("pointermove", (ev) => {
      const d = this.drag;
      if (!d || ev.pointerId !== d.pointerId) return;
      if (!d.dragging) {
        const dx = ev.clientX - d.startX;
        const dy = ev.clientY - d.startY;
        if (dx * dx + dy * dy < DRAG_THRESHOLD_PX * DRAG_THRESHOLD_PX) return;
        d.dragging = true;
        d.card.classList.add("dragging");
        try {
          d.card.setPointerCapture(d.pointerId);
        } catch {
          // ignore
        }
      }
      ev.preventDefault();
      const cards = Array.from(
        this.listEl.querySelectorAll<HTMLElement>(".gm-rail-card"),
      ).filter((c) => c.dataset.pageId !== d.draggedId);
      if (cards.length === 0) return;

      let nearest = cards[0]!;
      let bestDist = Infinity;
      for (const c of cards) {
        const r = c.getBoundingClientRect();
        const dist = Math.abs(ev.clientY - (r.top + r.height * 0.5));
        if (dist < bestDist) {
          bestDist = dist;
          nearest = c;
        }
      }
      const rect = nearest.getBoundingClientRect();
      d.refId = nearest.dataset.pageId ?? null;
      d.before = ev.clientY < rect.top + rect.height * 0.5;
      this.renderDropBar(nearest, d.before);
    });

    const finish = (ev: PointerEvent, commit: boolean) => {
      const d = this.drag;
      if (!d || ev.pointerId !== d.pointerId) return;
      this.drag = null;
      d.card.classList.remove("dragging");
      this.removeDropBar();
      try {
        d.card.releasePointerCapture(d.pointerId);
      } catch {
        // ignore
      }
      if (commit && d.dragging && d.refId) {
        this.suppressClick = true;
        const currentIds = this.currentPages.map((p) => p.id);
        const ids = currentIds.filter((id) => id !== d.draggedId);
        const idx = ids.indexOf(d.refId);
        const insertAt = idx < 0 ? ids.length : d.before ? idx : idx + 1;
        ids.splice(insertAt, 0, d.draggedId);
        if (!ids.every((id, i) => id === currentIds[i])) {
          this.emitRoot({ type: "REORDER_PAGES", orderedPageIds: ids });
        }
      }
    };

    this.listEl.addEventListener("pointerup", (ev) => finish(ev, true));
    this.listEl.addEventListener("pointercancel", (ev) => finish(ev, false));
    this.listEl.addEventListener(
      "click",
      (ev) => {
        if (!this.suppressClick) return;
        this.suppressClick = false;
        ev.preventDefault();
        ev.stopPropagation();
      },
      true,
    );
  }

  private renderDropBar(refCard: HTMLElement, before: boolean): void {
    let bar = this.listEl.querySelector<HTMLElement>(".gm-rail-drop-bar");
    if (!bar) {
      bar = createHtmlEl("div", { class: "gm-rail-drop-bar" });
      this.listEl.appendChild(bar);
    }
    const listRect = this.listEl.getBoundingClientRect();
    const cardRect = refCard.getBoundingClientRect();
    const topPx =
      (before ? cardRect.top : cardRect.bottom) -
      listRect.top +
      this.listEl.scrollTop;
    bar.style.top = `${topPx}px`;
  }

  private removeDropBar(): void {
    this.listEl.querySelector(".gm-rail-drop-bar")?.remove();
  }

  private makeInsertButton(
    insertAt: number,
    storySectionId: string | null,
    label: string,
  ): HTMLButtonElement {
    const btn = createHtmlEl("button", {
      class: "gm-rail-insert",
      type: "button",
      title: label,
      "aria-label": label,
    });
    const pill = createHtmlEl("span", { class: "gm-rail-insert-pill" });
    pill.innerHTML = `${iconPlus()}P${insertAt}`;
    btn.appendChild(pill);
    btn.addEventListener("mousedown", (ev) => {
      if (ev.button === 0) ev.preventDefault();
    });
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.emitRoot({
        type: "OPEN_LAYOUT_PICKER",
        insertAtPageNumber: insertAt,
        storySectionId,
      });
    });
    return btn;
  }

  update(params: PageFilmstripParams): void {
    this.currentPages = params.pages;
    this.disabled = params.disabled;
    this.countEl.textContent = `${params.pages.length}P`;

    const structureKey = buildFilmstripStructureKey(
      params.pages,
      params.slotImageUrls,
    );

    if (structureKey !== this.lastStructureKey) {
      const prevScrollTop = this.listEl.scrollTop;
      const frag = document.createDocumentFragment();

      const firstSection = params.pages[0]?.storySectionId ?? null;
      frag.appendChild(
        this.makeInsertButton(1, firstSection, "先頭 (P1) にページを挿入"),
      );

      params.pages.forEach((page, idx) => {
        const isActive = page.id === params.activePageId;
        const unresolvedPins = page.spec.panels.reduce(
          (sum, p) =>
            sum + p.feedbackPins.filter((pin) => !pin.resolved).length,
          0,
        );

        const card = createHtmlEl("div", {
          class: `gm-rail-card${isActive ? " active" : ""}`,
          "data-page-id": page.id,
          role: "button",
          tabindex: "0",
          title: `P${page.pageNumber} (${page.id}) — クリックで表示 / ドラッグで並び替え`,
        });
        const thumb = createHtmlEl("div", { class: "gm-rail-thumb" });
        thumb.innerHTML = renderMiniSpecPageSvg(
          page.spec,
          params.slotImageUrls,
          `rail_${page.id}`,
          { showBalloons: false },
        );

        const meta = createHtmlEl("div", { class: "gm-rail-meta" });
        meta.appendChild(
          createHtmlEl(
            "span",
            { class: "gm-rail-num" },
            `P${String(page.pageNumber).padStart(2, "0")}`,
          ),
        );

        const badges = createHtmlEl("span", { class: "gm-rail-badges" });
        badges.appendChild(
          createHtmlEl(
            "span",
            { class: "gm-muted" },
            `${page.spec.panels.length}コマ`,
          ),
        );
        if (unresolvedPins > 0) {
          const pinPill = createHtmlEl("span", { class: "gm-pin-pill" });
          pinPill.innerHTML = `${iconPin()}${unresolvedPins}`;
          badges.appendChild(pinPill);
        }
        meta.appendChild(badges);

        card.append(thumb, meta);
        card.addEventListener("mousedown", (ev) => {
          if (ev.button === 0) ev.preventDefault();
        });
        card.addEventListener("click", () => {
          this.pendingClickedPageId = page.id;
          this.emitRoot({ type: "SELECT_PAGE", pageId: page.id });
        });
        card.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            this.pendingClickedPageId = page.id;
            this.emitRoot({ type: "SELECT_PAGE", pageId: page.id });
          }
        });

        frag.appendChild(card);

        frag.appendChild(
          this.makeInsertButton(
            idx + 2,
            page.storySectionId,
            `P${page.pageNumber} の後ろ (新 P${idx + 2}) にページを挿入`,
          ),
        );
      });

      this.listEl.replaceChildren(frag);
      this.lastStructureKey = structureKey;
      this.listEl.scrollTop = prevScrollTop;
    } else {
      for (const card of this.listEl.querySelectorAll<HTMLElement>(
        ".gm-rail-card",
      )) {
        card.classList.toggle(
          "active",
          card.dataset.pageId === params.activePageId,
        );
      }
    }

    const clickedInRail =
      params.activePageId !== null &&
      this.pendingClickedPageId === params.activePageId;
    this.pendingClickedPageId = null;

    if (params.activePageId !== this.lastActivePageId) {
      this.lastActivePageId = params.activePageId;
      if (!clickedInRail && params.activePageId) {
        let activeCardEl: HTMLElement | null = null;
        for (const card of this.listEl.querySelectorAll<HTMLElement>(
          ".gm-rail-card",
        )) {
          if (card.dataset.pageId === params.activePageId) {
            activeCardEl = card;
            break;
          }
        }
        if (activeCardEl) {
          this.listEl.scrollTop = computeMinimalScrollTopForBounds({
            containerScrollTop: this.listEl.scrollTop,
            containerClientHeight: this.listEl.clientHeight,
            itemTop: activeCardEl.offsetTop,
            itemHeight: activeCardEl.offsetHeight,
            paddingPx: 8,
          });
        }
      }
    }
  }

  destroy(): void {
    this.el.remove();
  }
}
