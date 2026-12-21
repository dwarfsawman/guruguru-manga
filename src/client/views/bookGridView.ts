/**
 * ADR-003 Passive View: `guruguru` Book Grid View (`ページ一覧`).
 *
 * - 全ページを B5 比率グリッドで一覧表示し、クリックで `ページ編集` へ遷移。
 * - Pointer Events によるドラッグ並び替え（カード間ギャップに銅色縦バー `.gm-page-drop-indicator` 表示）で
 *   Command API `reorder-pages` を実行。
 * - カード左右の `+` エッジボタンおよび末尾の `+ ページを追加` カードから、任意の位置へページを挿し挟める。
 */
import type { CorHandler } from "../core/cor";
import { createHtmlEl, type PassiveView } from "../core/passiveView";
import type { RootHsmEvent } from "../hsm/rootMachine";
import {
  iconDownload,
  iconMangaPanel,
  iconOpenBook,
  iconPin,
  iconPlus,
  iconTrash,
} from "../icons";
import type { PageRecord, ProjectSnapshot } from "../../shared/commands";
import { renderMiniSpecPageSvg } from "./miniPageSvg";

export interface BookGridParams {
  snapshot: ProjectSnapshot | null;
  activePageId: string | null;
  slotImageUrls: Readonly<Record<string, string>>;
  pendingDeletePageId: string | null;
  disabled: boolean;
}

const PAGE_DRAG_THRESHOLD_PX = 6;
const PAGE_DROP_INDICATOR_OFFSET_PX = 14;

interface PageDropSlot {
  refId: string | null;
  before: boolean;
}

interface GridDragState {
  pointerId: number;
  draggedId: string;
  card: HTMLElement;
  startX: number;
  startY: number;
  dragging: boolean;
  slot: PageDropSlot | null;
}

export class BookGridView implements PassiveView<BookGridParams> {
  readonly el: HTMLElement;
  private readonly panelEl: HTMLElement;
  private readonly titleEl: HTMLHeadingElement;
  private readonly countEl: HTMLSpanElement;
  private readonly headActionsEl: HTMLDivElement;
  private readonly gridEl: HTMLDivElement;

  private currentPages: readonly PageRecord[] = [];
  private disabled = false;
  private drag: GridDragState | null = null;
  private suppressClick = false;

  constructor(private readonly emitRoot: CorHandler<RootHsmEvent>) {
    this.el = createHtmlEl("main", { class: "gm-book-grid-view" });
    this.panelEl = createHtmlEl("section", { class: "gm-book-panel" });

    const heading = createHtmlEl("div", { class: "gm-book-heading" });
    const copy = createHtmlEl("div");
    copy.appendChild(
      createHtmlEl("p", { class: "gm-section-kicker" }, "Book · ページ一覧"),
    );
    this.titleEl = createHtmlEl("h1", {}, "—");
    const sub = createHtmlEl(
      "p",
      { class: "gm-book-subtitle" },
      "カードをクリックして編集ステージを開きます。カードをドラッグしてページ順を並び替え、左右の ＋ から任意の位置へページを挿し挟めます。",
    );
    copy.append(this.titleEl, sub);

    this.headActionsEl = createHtmlEl("div", { class: "gm-btn-row" });
    this.countEl = createHtmlEl(
      "span",
      { class: "gm-tag gm-tag-accent" },
      "0 pages",
    );
    const insertHeadBtn = createHtmlEl("button", {
      class: "gm-btn",
      type: "button",
    });
    insertHeadBtn.innerHTML = `${iconPlus()}先頭に挿入`;
    insertHeadBtn.addEventListener("click", () => {
      this.emitRoot({ type: "OPEN_LAYOUT_PICKER", insertAtPageNumber: 1 });
    });

    const addEndBtn = createHtmlEl("button", {
      class: "gm-btn",
      type: "button",
    });
    addEndBtn.innerHTML = `${iconMangaPanel()}テンプレから追加`;
    addEndBtn.addEventListener("click", () => {
      this.emitRoot({
        type: "OPEN_LAYOUT_PICKER",
        insertAtPageNumber: this.currentPages.length + 1,
      });
    });

    const readBtn = createHtmlEl("button", {
      class: "gm-btn gm-btn-primary",
      type: "button",
    });
    readBtn.innerHTML = `${iconOpenBook()}読む`;
    readBtn.addEventListener("click", () => {
      this.emitRoot({ type: "SET_WORKSPACE_VIEW", view: "reader" });
    });

    this.headActionsEl.append(this.countEl, insertHeadBtn, addEndBtn, readBtn);
    heading.append(copy, this.headActionsEl);

    this.gridEl = createHtmlEl("div", { class: "gm-page-grid" });
    this.panelEl.append(heading, this.gridEl);
    this.el.appendChild(this.panelEl);
    this.bindDragEvents();
  }

  private realCards(): HTMLElement[] {
    return Array.from(
      this.gridEl.querySelectorAll<HTMLElement>(".gm-page-card"),
    );
  }

  private pickSlot(x: number, y: number, draggedId: string): PageDropSlot {
    const cards = this.realCards().filter(
      (c) => c.dataset.pageId !== draggedId,
    );
    if (cards.length === 0) return { refId: null, before: false };
    let nearest = cards[0]!;
    let nearestDist = Infinity;
    for (const card of cards) {
      const rect = card.getBoundingClientRect();
      const dx = x - (rect.left + rect.width * 0.5);
      const dy = y - (rect.top + rect.height * 0.5);
      const dist = dx * dx + dy * dy;
      if (dist < nearestDist) {
        nearestDist = dist;
        nearest = card;
      }
    }
    const rect = nearest.getBoundingClientRect();
    return {
      refId: nearest.dataset.pageId ?? null,
      before: x < rect.left + rect.width * 0.5,
    };
  }

  private updateDropIndicator(slot: PageDropSlot): void {
    const cards = this.realCards();
    let refCard = slot.refId
      ? (cards.find((c) => c.dataset.pageId === slot.refId) ?? null)
      : null;
    let leftEdge: boolean;
    if (refCard) {
      leftEdge = slot.before;
    } else {
      refCard = cards[cards.length - 1] ?? null;
      leftEdge = false;
    }
    if (!refCard) {
      this.removeDropIndicator();
      return;
    }
    const gridRect = this.gridEl.getBoundingClientRect();
    const rect = refCard.getBoundingClientRect();
    const x = leftEdge
      ? rect.left - gridRect.left - PAGE_DROP_INDICATOR_OFFSET_PX
      : rect.right - gridRect.left + PAGE_DROP_INDICATOR_OFFSET_PX;
    let indicator = this.gridEl.querySelector<HTMLElement>(
      ".gm-page-drop-indicator",
    );
    if (!indicator) {
      indicator = createHtmlEl("div", {
        class: "gm-page-drop-indicator",
        "aria-hidden": "true",
      });
      this.gridEl.appendChild(indicator);
    }
    indicator.style.left = `${x}px`;
    indicator.style.top = `${rect.top - gridRect.top}px`;
    indicator.style.height = `${rect.height}px`;
  }

  private removeDropIndicator(): void {
    this.gridEl.querySelector(".gm-page-drop-indicator")?.remove();
  }

  private bindDragEvents(): void {
    this.gridEl.addEventListener("pointerdown", (ev) => {
      if (this.disabled || ev.button !== 0) return;
      const target = ev.target as HTMLElement;
      if (
        target.closest(".gm-page-card-actions") ||
        target.closest(".gm-card-insert-edge") ||
        target.closest(".gm-page-delete-confirm") ||
        target.closest(".gm-page-add-card")
      ) {
        return;
      }
      const card = target.closest<HTMLElement>(".gm-page-card");
      if (!card?.dataset.pageId) return;
      this.drag = {
        pointerId: ev.pointerId,
        draggedId: card.dataset.pageId,
        card,
        startX: ev.clientX,
        startY: ev.clientY,
        dragging: false,
        slot: null,
      };
      this.suppressClick = false;
    });

    this.gridEl.addEventListener("pointermove", (ev) => {
      const d = this.drag;
      if (!d || ev.pointerId !== d.pointerId) return;
      if (!d.dragging) {
        const dx = ev.clientX - d.startX;
        const dy = ev.clientY - d.startY;
        if (
          dx * dx + dy * dy <
          PAGE_DRAG_THRESHOLD_PX * PAGE_DRAG_THRESHOLD_PX
        ) {
          return;
        }
        d.dragging = true;
        d.card.classList.add("page-dragging");
        try {
          d.card.setPointerCapture(d.pointerId);
        } catch {
          // ignore
        }
      }
      ev.preventDefault();
      d.slot = this.pickSlot(ev.clientX, ev.clientY, d.draggedId);
      this.updateDropIndicator(d.slot);
    });

    const finish = (ev: PointerEvent, commit: boolean) => {
      const d = this.drag;
      if (!d || ev.pointerId !== d.pointerId) return;
      this.drag = null;
      this.removeDropIndicator();
      d.card.classList.remove("page-dragging");
      try {
        d.card.releasePointerCapture(d.pointerId);
      } catch {
        // ignore
      }
      if (commit && d.dragging && d.slot) {
        this.suppressClick = true;
        const current = this.currentPages.map((p) => p.id);
        const ids = current.filter((id) => id !== d.draggedId);
        let insertAt: number;
        if (!d.slot.refId || d.slot.refId === d.draggedId) {
          insertAt = ids.length;
        } else {
          const idx = ids.indexOf(d.slot.refId);
          insertAt = idx < 0 ? ids.length : d.slot.before ? idx : idx + 1;
        }
        ids.splice(Math.max(0, Math.min(ids.length, insertAt)), 0, d.draggedId);
        if (!ids.every((id, i) => id === current[i])) {
          this.emitRoot({ type: "REORDER_PAGES", orderedPageIds: ids });
        }
      }
    };

    this.gridEl.addEventListener("pointerup", (ev) => finish(ev, true));
    this.gridEl.addEventListener("pointercancel", (ev) => finish(ev, false));
    this.gridEl.addEventListener(
      "click",
      (ev) => {
        if (!this.suppressClick) return;
        this.suppressClick = false;
        if ((ev.target as HTMLElement).closest(".gm-page-card")) {
          ev.preventDefault();
          ev.stopPropagation();
        }
      },
      true,
    );
  }

  update(params: BookGridParams): void {
    this.disabled = params.disabled;
    const snapshot = params.snapshot;
    this.gridEl.innerHTML = "";
    if (!snapshot) {
      this.currentPages = [];
      this.titleEl.textContent = "プロジェクト未選択";
      this.countEl.textContent = "0 pages";
      return;
    }

    this.currentPages = snapshot.pages;
    this.titleEl.textContent = snapshot.project.title;
    this.countEl.textContent = `${snapshot.pages.length} pages`;
    const sectionById = new Map(
      snapshot.storySections.map((s) => [s.id, s.title]),
    );
    const encodedProject = encodeURIComponent(snapshot.project.id);

    snapshot.pages.forEach((page, idx) => {
      const isActive = page.id === params.activePageId;
      const isConfirmingDelete = page.id === params.pendingDeletePageId;
      const unresolvedPins = page.spec.panels.reduce(
        (sum, p) => sum + p.feedbackPins.filter((pin) => !pin.resolved).length,
        0,
      );
      const protrusionCount = page.spec.panels.filter(
        (p) => p.protrusion,
      ).length;

      const card = createHtmlEl("article", {
        class: `gm-page-card${isActive ? " active" : ""}${isConfirmingDelete ? " confirming-delete" : ""}`,
        "data-page-id": page.id,
      });

      // Left/Right edge `+` insert triggers for inserting directly before/after this page
      const leftInsert = createHtmlEl("button", {
        class: "gm-card-insert-edge left",
        type: "button",
        title: `P${page.pageNumber} の前にページを挿入`,
        "aria-label": `P${page.pageNumber} の前にページを挿入`,
      });
      leftInsert.innerHTML = iconPlus();
      leftInsert.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.emitRoot({
          type: "OPEN_LAYOUT_PICKER",
          insertAtPageNumber: idx + 1,
          storySectionId: page.storySectionId,
        });
      });

      const rightInsert = createHtmlEl("button", {
        class: "gm-card-insert-edge right",
        type: "button",
        title: `P${page.pageNumber} の後ろにページを挿入`,
        "aria-label": `P${page.pageNumber} の後ろにページを挿入`,
      });
      rightInsert.innerHTML = iconPlus();
      rightInsert.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.emitRoot({
          type: "OPEN_LAYOUT_PICKER",
          insertAtPageNumber: idx + 2,
          storySectionId: page.storySectionId,
        });
      });

      const thumb = createHtmlEl("div", {
        class: "gm-page-card-thumb",
        title: `P${page.pageNumber} (${page.id}) を編集ステージで開く`,
      });
      thumb.innerHTML = renderMiniSpecPageSvg(
        page.spec,
        params.slotImageUrls,
        `grid_${page.id}`,
        { showBalloons: true },
      );
      thumb.addEventListener("click", () => {
        this.emitRoot({ type: "OPEN_PAGE_IN_STAGE", pageId: page.id });
      });

      const footer = createHtmlEl("div", { class: "gm-page-card-footer" });
      footer.appendChild(
        createHtmlEl(
          "span",
          { class: "gm-page-card-index" },
          `P${String(page.pageNumber).padStart(2, "0")}`,
        ),
      );
      const rightTags = createHtmlEl("div", { class: "gm-btn-row" });
      rightTags.appendChild(
        createHtmlEl(
          "span",
          { class: "gm-tag" },
          `${page.spec.panels.length}コマ`,
        ),
      );
      if (protrusionCount > 0) {
        rightTags.appendChild(
          createHtmlEl("span", { class: "gm-tag gm-tag-accent" }, "ぶち抜き"),
        );
      }
      if (unresolvedPins > 0) {
        const pinTag = createHtmlEl("span", { class: "gm-pin-pill" });
        pinTag.innerHTML = `${iconPin()}${unresolvedPins}`;
        rightTags.appendChild(pinTag);
      }
      footer.appendChild(rightTags);

      const sectionTitle = page.storySectionId
        ? (sectionById.get(page.storySectionId) ?? page.storySectionId)
        : (page.spec.metadata?.title ?? page.id);
      const secEl = createHtmlEl(
        "div",
        { class: "gm-page-card-section", title: sectionTitle },
        sectionTitle,
      );

      // Hover actions
      const actions = createHtmlEl("div", { class: "gm-page-card-actions" });
      const dlLink = createHtmlEl("a", {
        class: "gm-card-icon",
        href: `/api/projects/${encodedProject}/pages/${encodeURIComponent(page.id)}/export.png`,
        target: "_blank",
        rel: "noopener",
        title: `P${page.pageNumber} を PNG エクスポート`,
        "aria-label": `P${page.pageNumber} を PNG エクスポート`,
      });
      dlLink.innerHTML = iconDownload();
      dlLink.addEventListener("click", (ev) => ev.stopPropagation());

      const delBtn = createHtmlEl("button", {
        class: "gm-card-icon danger",
        type: "button",
        title: `P${page.pageNumber} を削除`,
        "aria-label": `P${page.pageNumber} を削除`,
      });
      delBtn.innerHTML = iconTrash();
      delBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.emitRoot({ type: "REQUEST_DELETE_PAGE", pageId: page.id });
      });
      actions.append(dlLink, delBtn);

      card.append(leftInsert, rightInsert, thumb, footer, secEl, actions);

      if (isConfirmingDelete) {
        const confirmOverlay = createHtmlEl("div", {
          class: "gm-page-delete-confirm",
        });
        confirmOverlay.appendChild(
          createHtmlEl(
            "strong",
            {},
            `P${page.pageNumber} (${page.id}) を削除しますか？`,
          ),
        );
        const btnRow = createHtmlEl("div", { class: "gm-btn-row" });
        const cancelBtn = createHtmlEl(
          "button",
          { class: "gm-btn gm-btn-xs", type: "button" },
          "やめる",
        );
        cancelBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this.emitRoot({ type: "CANCEL_DELETE_PAGE" });
        });
        const confirmBtn = createHtmlEl(
          "button",
          { class: "gm-btn gm-btn-xs gm-btn-danger", type: "button" },
          "削除する",
        );
        confirmBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this.emitRoot({ type: "CONFIRM_DELETE_PAGE", pageId: page.id });
        });
        btnRow.append(cancelBtn, confirmBtn);
        confirmOverlay.appendChild(btnRow);
        card.appendChild(confirmOverlay);
      }

      this.gridEl.appendChild(card);
    });

    // Trailing "+ ページを追加" tile
    const addCard = createHtmlEl("button", {
      class: "gm-page-add-card",
      type: "button",
      "aria-label": "末尾にページを追加",
    });
    addCard.innerHTML = `${iconPlus()}<span>末尾にページを追加</span>`;
    addCard.addEventListener("click", () => {
      this.emitRoot({
        type: "OPEN_LAYOUT_PICKER",
        insertAtPageNumber: snapshot.pages.length + 1,
      });
    });
    this.gridEl.appendChild(addCard);
  }

  destroy(): void {
    this.el.remove();
  }
}
