/**
 * ADR-003 Passive View: Antigravity-Style On-Page Critique Annotations Overlay.
 *
 * - `window.prompt()` を完全に排除し、漫画ページ上へのクリック（点ピン）または
 *   ドラッグ（矩形領域注釈）で直接アンカー付きコメントカードを開く。
 * - 日本語 IME 変換が途切れないよう、開いているポップオーバーの `<textarea>` DOM ノードは
 *   同一ドラフト編集中に再生成せず維持する。
 */
import type { CorHandler } from "../core/cor";
import { createHtmlEl, type PassiveView } from "../core/passiveView";
import type {
  ActivePinGesture,
  CritiquePinDraft,
  InteractionTool,
  RootHsmEvent,
} from "../hsm/rootMachine";
import { iconCheck, iconClose, iconTrash } from "../icons";
import type { PageRecord } from "../../shared/commands";
import { collectIndexedPagePins, resolvePanelIdAtPoint } from "./miniPageSvg";

export interface CritiqueAnnotationLayerParams {
  page: PageRecord | null;
  tool: InteractionTool;
  visible: boolean;
  activePinGesture: ActivePinGesture | null;
  pinDraft: CritiquePinDraft | null;
  toPagePoint: (clientX: number, clientY: number) => [number, number];
}

const TARGET_NOUN_PRESETS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "", label: "指定なし" },
  { id: "hand", label: "手 (hand)" },
  { id: "face", label: "顔 (face)" },
  { id: "clothing", label: "衣装 (clothing)" },
  { id: "text", label: "文字ゴミ (text)" },
  { id: "prop", label: "小道具 (prop)" },
  { id: "person", label: "人物全体 (person)" },
];

export class CritiqueAnnotationLayerView implements PassiveView<CritiqueAnnotationLayerParams> {
  readonly el: HTMLDivElement;
  private readonly markersEl: HTMLDivElement;
  private readonly popoverEl: HTMLDivElement;
  private readonly popoverTitleEl: HTMLSpanElement;
  private readonly popoverBadgeEl: HTMLSpanElement;
  private readonly textareaEl: HTMLTextAreaElement;
  private readonly chipsEl: HTMLDivElement;
  private readonly resolveBtn: HTMLButtonElement;
  private readonly deleteBtn: HTMLButtonElement;
  private readonly saveBtn: HTMLButtonElement;

  private currentParams: CritiqueAnnotationLayerParams | null = null;
  private activeDraftKey: string | null = null;
  private draggingPointerId: number | null = null;

  constructor(private readonly emitRoot: CorHandler<RootHsmEvent>) {
    this.el = createHtmlEl("div", { class: "gm-pin-overlay" });
    this.markersEl = createHtmlEl("div");
    this.el.appendChild(this.markersEl);

    // Persistent IME-safe floating annotation card anchored on the manga page
    this.popoverEl = createHtmlEl("div", {
      class: "gm-pin-popover",
      role: "dialog",
      "aria-label": "ページ上注釈メモ",
    });
    this.popoverEl.style.display = "none";

    const head = createHtmlEl("div", { class: "gm-pin-popover-head" });
    const titleWrap = createHtmlEl("div", { class: "gm-pin-popover-title" });
    this.popoverBadgeEl = createHtmlEl("span", {
      class: "gm-tag gm-tag-accent",
    });
    this.popoverTitleEl = createHtmlEl("span");
    titleWrap.append(this.popoverBadgeEl, this.popoverTitleEl);

    const closeBtn = createHtmlEl("button", {
      class: "gm-icon-btn",
      type: "button",
      title: "閉じる (Esc)",
      "aria-label": "閉じる",
    });
    closeBtn.innerHTML = iconClose();
    closeBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.emitRoot({ type: "CANCEL_PIN_DRAFT" });
    });
    head.append(titleWrap, closeBtn);

    this.textareaEl = createHtmlEl("textarea", {
      rows: "3",
      placeholder:
        "ここへの修正指示・注釈を入力…\n例: 右手の指を5本に修正 / 表情をもっと鋭く",
    });
    this.textareaEl.addEventListener("input", () => {
      this.emitRoot({
        type: "UPDATE_PIN_DRAFT",
        instruction: this.textareaEl.value,
      });
    });
    this.textareaEl.addEventListener("keydown", (ev) => {
      if (ev.isComposing) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        this.emitRoot({ type: "CANCEL_PIN_DRAFT" });
      } else if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
        ev.preventDefault();
        ev.stopPropagation();
        this.emitRoot({ type: "COMMIT_PIN_DRAFT" });
      }
    });

    this.chipsEl = createHtmlEl("div", { class: "gm-pin-noun-chips" });
    for (const preset of TARGET_NOUN_PRESETS) {
      const chip = createHtmlEl(
        "button",
        {
          class: "gm-pin-chip",
          type: "button",
          "data-noun": preset.id,
        },
        preset.label,
      );
      chip.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.emitRoot({ type: "UPDATE_PIN_DRAFT", targetNoun: preset.id });
      });
      this.chipsEl.appendChild(chip);
    }

    const actions = createHtmlEl("div", { class: "gm-pin-popover-actions" });
    const leftActions = createHtmlEl("div", { class: "gm-btn-row" });
    this.resolveBtn = createHtmlEl("button", {
      class: "gm-btn gm-btn-xs",
      type: "button",
    });
    this.resolveBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const draft = this.currentParams?.pinDraft;
      if (!draft?.pinId) return;
      this.emitRoot({
        type: "TOGGLE_RESOLVE_FEEDBACK_PIN",
        panelId: draft.panelId,
        pinId: draft.pinId,
        resolved: !draft.resolved,
      });
    });

    this.deleteBtn = createHtmlEl("button", {
      class: "gm-btn gm-btn-xs gm-btn-danger",
      type: "button",
      title: "この注釈を削除",
    });
    this.deleteBtn.innerHTML = `${iconTrash()}削除`;
    this.deleteBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const draft = this.currentParams?.pinDraft;
      if (!draft?.pinId) return;
      this.emitRoot({
        type: "DELETE_FEEDBACK_PIN",
        panelId: draft.panelId,
        pinId: draft.pinId,
      });
    });
    leftActions.append(this.resolveBtn, this.deleteBtn);

    const rightActions = createHtmlEl("div", {
      class: "gm-pin-popover-actions-right",
    });
    const cancelBtn = createHtmlEl(
      "button",
      { class: "gm-btn gm-btn-xs", type: "button" },
      "キャンセル",
    );
    cancelBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.emitRoot({ type: "CANCEL_PIN_DRAFT" });
    });

    this.saveBtn = createHtmlEl(
      "button",
      { class: "gm-btn gm-btn-xs gm-btn-primary", type: "button" },
      "保存",
    );
    this.saveBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.emitRoot({ type: "COMMIT_PIN_DRAFT" });
    });
    rightActions.append(cancelBtn, this.saveBtn);

    actions.append(leftActions, rightActions);

    const hint = createHtmlEl(
      "div",
      { class: "gm-pin-hint" },
      "Ctrl+Enter で保存 · Esc でキャンセル · ドラッグで範囲指定可",
    );

    this.popoverEl.append(head, this.textareaEl, this.chipsEl, actions, hint);
    this.popoverEl.addEventListener("pointerdown", (ev) => {
      ev.stopPropagation();
    });
    this.el.appendChild(this.popoverEl);

    // Direct pointer capture on manga page in `pin` mode (click point or drag box)
    this.el.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      const params = this.currentParams;
      if (!params?.page || params.tool !== "pin") return;
      const target = ev.target as HTMLElement;
      if (
        target.closest(".gm-pin-popover") ||
        target.closest(".gm-pin-marker") ||
        target.closest(".gm-pin-region")
      ) {
        return;
      }
      const pt = params.toPagePoint(ev.clientX, ev.clientY);
      const panelId = resolvePanelIdAtPoint(params.page.spec, pt);
      if (!panelId) return;
      ev.preventDefault();
      ev.stopPropagation();
      this.draggingPointerId = ev.pointerId;
      try {
        this.el.setPointerCapture(ev.pointerId);
      } catch {
        // ignore pointer capture failure in synthetic tests
      }
      this.emitRoot({
        type: "PIN_GESTURE_START",
        pageId: params.page.id,
        panelId,
        point: pt,
      });
    });

    this.el.addEventListener("pointermove", (ev) => {
      if (this.draggingPointerId !== ev.pointerId) return;
      const params = this.currentParams;
      if (!params?.page || !params.activePinGesture) return;
      ev.preventDefault();
      const pt = params.toPagePoint(ev.clientX, ev.clientY);
      this.emitRoot({
        type: "PIN_GESTURE_MOVE",
        pageId: params.page.id,
        point: pt,
      });
    });

    const finishGesture = (ev: PointerEvent, cancel: boolean) => {
      if (this.draggingPointerId !== ev.pointerId) return;
      this.draggingPointerId = null;
      try {
        this.el.releasePointerCapture(ev.pointerId);
      } catch {
        // ignore
      }
      const params = this.currentParams;
      if (!params?.page) return;
      if (cancel) {
        this.emitRoot({ type: "POINTER_CANCEL" });
      } else {
        this.emitRoot({ type: "PIN_GESTURE_END", pageId: params.page.id });
      }
    };

    this.el.addEventListener("pointerup", (ev) => finishGesture(ev, false));
    this.el.addEventListener("pointercancel", (ev) => finishGesture(ev, true));
  }

  update(params: CritiqueAnnotationLayerParams): void {
    this.currentParams = params;
    const page = params.page;
    const isPinMode = params.tool === "pin";
    this.el.classList.toggle("capture-mode", isPinMode && Boolean(page));
    this.markersEl.innerHTML = "";

    if (!page || (!params.visible && !isPinMode && !params.pinDraft)) {
      this.popoverEl.style.display = "none";
      this.activeDraftKey = null;
      return;
    }

    const pageHeight = page.spec.page.height;
    const indexedPins = collectIndexedPagePins(page.spec);
    const activePinId =
      params.pinDraft?.mode === "edit" ? params.pinDraft.pinId : null;

    // 1. Saved pins (optional region box + numbered pin badge clickable in ANY tool)
    for (const item of indexedPins) {
      const { pin, panelId, index } = item;
      const isEditing = activePinId === pin.id;

      if (pin.region) {
        const [rx1, ry1, rx2, ry2] = pin.region;
        const box = createHtmlEl("div", {
          class: `gm-pin-region${pin.resolved ? " resolved" : ""}${isEditing ? " active" : ""}`,
          title: `#${index} ${pin.instruction}`,
        });
        box.style.left = `${(rx1 * 100).toFixed(3)}%`;
        box.style.top = `${((ry1 / pageHeight) * 100).toFixed(3)}%`;
        box.style.width = `${((rx2 - rx1) * 100).toFixed(3)}%`;
        box.style.height = `${(((ry2 - ry1) / pageHeight) * 100).toFixed(3)}%`;
        box.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this.emitRoot({ type: "OPEN_EXISTING_PIN", panelId, pinId: pin.id });
        });
        this.markersEl.appendChild(box);
      }

      const [anchorX, anchorY] = pin.region
        ? [pin.region[0], pin.region[1]]
        : pin.position;
      const marker = createHtmlEl("button", {
        type: "button",
        class: `gm-pin-marker${pin.resolved ? " resolved" : ""}${isEditing ? " active" : ""}${anchorX > 0.62 ? " opens-left" : ""}`,
        "aria-label": `注釈 #${index}: ${pin.instruction}`,
      });
      marker.style.left = `${(anchorX * 100).toFixed(3)}%`;
      marker.style.top = `${((anchorY / pageHeight) * 100).toFixed(3)}%`;
      marker.textContent = pin.resolved ? "✓" : String(index);

      const callout = createHtmlEl(
        "span",
        { class: "gm-pin-callout" },
        pin.targetNoun
          ? `[${pin.targetNoun}] ${pin.instruction}`
          : pin.instruction,
      );
      marker.appendChild(callout);

      marker.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.emitRoot({ type: "OPEN_EXISTING_PIN", panelId, pinId: pin.id });
      });
      this.markersEl.appendChild(marker);
    }

    // 2. Live rubberband region preview during drag
    if (params.activePinGesture && params.activePinGesture.pageId === page.id) {
      const g = params.activePinGesture;
      const rx1 = Math.min(g.start[0], g.current[0]);
      const ry1 = Math.min(g.start[1], g.current[1]);
      const rx2 = Math.max(g.start[0], g.current[0]);
      const ry2 = Math.max(g.start[1], g.current[1]);
      if (rx2 - rx1 > 0.004 || ry2 - ry1 > 0.004) {
        const preview = createHtmlEl("div", {
          class: "gm-pin-region draft-preview",
        });
        preview.style.left = `${(rx1 * 100).toFixed(3)}%`;
        preview.style.top = `${((ry1 / pageHeight) * 100).toFixed(3)}%`;
        preview.style.width = `${Math.max(0.4, (rx2 - rx1) * 100).toFixed(3)}%`;
        preview.style.height = `${Math.max(0.4, ((ry2 - ry1) / pageHeight) * 100).toFixed(3)}%`;
        this.markersEl.appendChild(preview);
      }
    }

    // 3. Draft anchor preview when creating a new pin
    const draft = params.pinDraft;
    if (draft && draft.pageId === page.id && draft.mode === "create") {
      if (draft.region) {
        const [rx1, ry1, rx2, ry2] = draft.region;
        const box = createHtmlEl("div", {
          class: "gm-pin-region draft-preview active",
        });
        box.style.left = `${(rx1 * 100).toFixed(3)}%`;
        box.style.top = `${((ry1 / pageHeight) * 100).toFixed(3)}%`;
        box.style.width = `${((rx2 - rx1) * 100).toFixed(3)}%`;
        box.style.height = `${(((ry2 - ry1) / pageHeight) * 100).toFixed(3)}%`;
        this.markersEl.appendChild(box);
      }
      const [dx, dy] = draft.region
        ? [draft.region[0], draft.region[1]]
        : draft.position;
      const draftMarker = createHtmlEl("div", {
        class: "gm-pin-marker draft-marker",
      });
      draftMarker.style.left = `${(dx * 100).toFixed(3)}%`;
      draftMarker.style.top = `${((dy / pageHeight) * 100).toFixed(3)}%`;
      draftMarker.textContent = "+";
      this.markersEl.appendChild(draftMarker);
    }

    // 4. Anchored floating comment popover card (IME-safe persistence!)
    if (!draft || draft.pageId !== page.id) {
      this.popoverEl.style.display = "none";
      this.activeDraftKey = null;
      return;
    }

    const draftKey = `${draft.mode}:${draft.pinId ?? "new"}:${draft.position[0].toFixed(4)}:${draft.position[1].toFixed(4)}`;
    const panelObj = page.spec.panels.find((p) => p.id === draft.panelId);
    const panelLabel = panelObj
      ? `#${panelObj.order} ${panelObj.id}`
      : draft.panelId;

    this.popoverEl.style.display = "flex";
    this.popoverBadgeEl.textContent =
      draft.mode === "create"
        ? draft.region
          ? "範囲注釈"
          : "新規ピン"
        : draft.resolved
          ? "解決済み"
          : "注釈編集";
    this.popoverTitleEl.textContent = `コマ ${panelLabel}`;

    const isEdit = draft.mode === "edit" && Boolean(draft.pinId);
    this.resolveBtn.style.display = isEdit ? "inline-flex" : "none";
    this.deleteBtn.style.display = isEdit ? "inline-flex" : "none";
    if (isEdit) {
      this.resolveBtn.innerHTML = `${iconCheck()}${draft.resolved ? "未解決に戻す" : "解決済みにする"}`;
    }
    this.saveBtn.textContent = isEdit ? "更新" : "保存";

    // Sync target noun chips active class
    const chipBtns =
      this.chipsEl.querySelectorAll<HTMLButtonElement>(".gm-pin-chip");
    for (const chip of chipBtns) {
      chip.classList.toggle(
        "active",
        (chip.dataset.noun ?? "") === draft.targetNoun,
      );
    }

    // Smart-position popover beside anchor point/region without overflowing stage edges
    const anchorX = draft.region ? draft.region[2] : draft.position[0];
    const anchorY = draft.region ? draft.region[1] : draft.position[1];
    const relY = anchorY / pageHeight;
    const opensLeft = anchorX > 0.54;
    const opensUp = relY > 0.65;

    if (opensLeft) {
      const rightAnchor = draft.region ? draft.region[0] : draft.position[0];
      const rightPct = Math.max(2, Math.min(60, (1 - rightAnchor) * 100 + 2));
      this.popoverEl.style.left = "auto";
      this.popoverEl.style.right = `${rightPct.toFixed(2)}%`;
    } else {
      const leftPct = Math.max(2, Math.min(54, anchorX * 100 + 2.5));
      this.popoverEl.style.right = "auto";
      this.popoverEl.style.left = `${leftPct.toFixed(2)}%`;
    }

    if (opensUp) {
      const bottomPct = Math.max(2, Math.min(64, (1 - relY) * 100 + 2));
      this.popoverEl.style.top = "auto";
      this.popoverEl.style.bottom = `${bottomPct.toFixed(2)}%`;
    } else {
      const topPct = Math.max(2, Math.min(68, relY * 100 + 1));
      this.popoverEl.style.bottom = "auto";
      this.popoverEl.style.top = `${topPct.toFixed(2)}%`;
    }

    if (this.activeDraftKey !== draftKey) {
      this.activeDraftKey = draftKey;
      this.textareaEl.value = draft.instruction;
      requestAnimationFrame(() => {
        this.textareaEl.focus();
        const len = this.textareaEl.value.length;
        this.textareaEl.setSelectionRange(len, len);
      });
    }
  }

  destroy(): void {
    this.el.remove();
  }
}
