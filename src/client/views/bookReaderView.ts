/**
 * ADR-003 Passive View: `guruguru` Book Reader View (`読む` — 単ページ / 右綴じ見開き 2P 閲覧).
 *
 * - Rust `manga-compositor` で縦書きセリフ・ルビ・ぶち抜き白フチまで合成された
 *   `/api/projects/:projectId/pages/:pageId/preview.png?width=1100&wireframe=0&v=:version` を表示する。
 */
import type { CorHandler } from "../core/cor";
import { createHtmlEl, type PassiveView } from "../core/passiveView";
import type { RootHsmEvent } from "../hsm/rootMachine";
import {
  iconChevronLeft,
  iconChevronRight,
  iconClose,
  iconSettings,
} from "../icons";
import {
  getVisibleReaderPages,
  readerPageLabel,
  type BookReaderBackground,
  type BookReaderDirection,
  type BookReaderFitMode,
  type BookReaderLayout,
  type BookReaderSettings,
} from "../../shared/bookReaderLogic";
import type { ProjectSnapshot } from "../../shared/commands";

export interface BookReaderParams {
  snapshot: ProjectSnapshot | null;
  activePageId: string | null;
  settings: BookReaderSettings;
  settingsOpen: boolean;
}

export class BookReaderView implements PassiveView<BookReaderParams> {
  readonly el: HTMLElement;
  private readonly titleEl: HTMLSpanElement;
  private readonly counterEl: HTMLSpanElement;
  private readonly prevBtn: HTMLButtonElement;
  private readonly nextBtn: HTMLButtonElement;
  private readonly settingsBtn: HTMLButtonElement;
  private readonly canvasEl: HTMLDivElement;
  private readonly pillEl: HTMLDivElement;
  private readonly settingsPanelEl: HTMLElement;

  constructor(private readonly emitRoot: CorHandler<RootHsmEvent>) {
    this.el = createHtmlEl("main", { class: "gm-book-reader" });

    const topbar = createHtmlEl("div", { class: "gm-reader-topbar" });
    const leftGroup = createHtmlEl("div", { class: "gm-btn-row" });
    const closeBtn = createHtmlEl("button", {
      class: "gm-btn",
      type: "button",
      title: "編集に戻る (Esc)",
    });
    closeBtn.innerHTML = `${iconClose()}編集へ戻る`;
    closeBtn.addEventListener("click", () => {
      this.emitRoot({ type: "SET_WORKSPACE_VIEW", view: "stage" });
    });
    this.titleEl = createHtmlEl("span", { class: "gm-muted" });
    leftGroup.append(closeBtn, this.titleEl);

    const rightGroup = createHtmlEl("div", { class: "gm-btn-row" });
    this.prevBtn = createHtmlEl("button", {
      class: "gm-btn",
      type: "button",
      title: "前のページ (←)",
    });
    this.prevBtn.innerHTML = `${iconChevronLeft()}前へ`;
    this.prevBtn.addEventListener("click", () => {
      this.emitRoot({ type: "STEP_PAGE", delta: -1 });
    });

    this.counterEl = createHtmlEl("span", { class: "gm-pager-counter" });

    this.nextBtn = createHtmlEl("button", {
      class: "gm-btn",
      type: "button",
      title: "次のページ (→ / Space)",
    });
    this.nextBtn.innerHTML = `次へ${iconChevronRight()}`;
    this.nextBtn.addEventListener("click", () => {
      this.emitRoot({ type: "STEP_PAGE", delta: 1 });
    });

    this.settingsBtn = createHtmlEl("button", {
      class: "gm-btn",
      type: "button",
      title: "閲覧設定",
    });
    this.settingsBtn.innerHTML = `${iconSettings()}設定`;
    this.settingsBtn.addEventListener("click", () => {
      this.emitRoot({ type: "TOGGLE_READER_SETTINGS_PANEL" });
    });
    rightGroup.append(
      this.prevBtn,
      this.counterEl,
      this.nextBtn,
      this.settingsBtn,
    );
    topbar.append(leftGroup, rightGroup);

    const stage = createHtmlEl("div", { class: "gm-reader-stage" });
    const leftZone = createHtmlEl("button", {
      class: "gm-reader-zone gm-reader-zone-left",
      type: "button",
      tabindex: "-1",
      "aria-label": "前のページ",
    });
    leftZone.addEventListener("click", () => {
      this.emitRoot({ type: "STEP_PAGE", delta: -1 });
    });

    const rightZone = createHtmlEl("button", {
      class: "gm-reader-zone gm-reader-zone-right",
      type: "button",
      tabindex: "-1",
      "aria-label": "次のページ",
    });
    rightZone.addEventListener("click", () => {
      this.emitRoot({ type: "STEP_PAGE", delta: 1 });
    });

    this.canvasEl = createHtmlEl("div", { class: "gm-reader-canvas" });
    this.pillEl = createHtmlEl("div", { class: "gm-reader-page-pill" });
    stage.append(leftZone, rightZone, this.canvasEl, this.pillEl);

    this.settingsPanelEl = createHtmlEl("aside", {
      class: "gm-reader-settings",
    });
    this.settingsPanelEl.style.display = "none";

    this.el.append(topbar, stage, this.settingsPanelEl);
  }

  private renderSegmentRow<T extends string>(
    label: string,
    options: ReadonlyArray<{ id: T; label: string }>,
    current: T,
    onSelect: (id: T) => void,
  ): HTMLDivElement {
    const row = createHtmlEl("div", { class: "gm-reader-setting-row" });
    row.appendChild(createHtmlEl("span", { class: "gm-muted" }, label));
    const seg = createHtmlEl("div", { class: "gm-segment-group" });
    for (const opt of options) {
      const btn = createHtmlEl(
        "button",
        {
          class: `gm-segment-btn${opt.id === current ? " active" : ""}`,
          type: "button",
        },
        opt.label,
      );
      btn.addEventListener("click", () => onSelect(opt.id));
      seg.appendChild(btn);
    }
    row.appendChild(seg);
    return row;
  }

  update(params: BookReaderParams): void {
    const snapshot = params.snapshot;
    const s = params.settings;
    this.el.dataset.bg = s.background;
    this.settingsBtn.classList.toggle("gm-btn-primary", params.settingsOpen);
    this.canvasEl.className = `gm-reader-canvas ${s.layout} ${s.fitMode}`;
    this.canvasEl.innerHTML = "";

    if (!snapshot || snapshot.pages.length === 0) {
      this.titleEl.textContent = "ページがありません";
      this.counterEl.textContent = "0 / 0";
      this.pillEl.style.display = "none";
      return;
    }

    const pages = snapshot.pages;
    const idx = Math.max(
      0,
      pages.findIndex((p) => p.id === params.activePageId),
    );
    const visible = getVisibleReaderPages(pages, idx, s);
    const label = readerPageLabel(visible, pages.length);

    this.titleEl.textContent = snapshot.project.title;
    this.counterEl.textContent = label;
    this.prevBtn.disabled = idx <= 0;
    const maxVisibleIdx = Math.max(...visible.map((v) => v.index));
    this.nextBtn.disabled = maxVisibleIdx >= pages.length - 1;

    this.pillEl.style.display = s.showPageNumber ? "block" : "none";
    this.pillEl.textContent = label;

    const projEncoded = encodeURIComponent(snapshot.project.id);
    visible.forEach((entry, i) => {
      if (s.layout === "spread" && visible.length === 2 && i === 1) {
        this.canvasEl.appendChild(
          createHtmlEl("div", { class: "gm-reader-gutter" }),
        );
      }
      const fig = createHtmlEl("figure", { class: "gm-reader-page" });
      const img = createHtmlEl("img", {
        class: "gm-reader-image",
        src: `/api/projects/${projEncoded}/pages/${encodeURIComponent(entry.page.id)}/preview.png?width=1100&wireframe=0&v=${entry.page.version}`,
        alt: `Page ${entry.pageNumber}`,
        draggable: "false",
      });
      fig.appendChild(img);
      this.canvasEl.appendChild(fig);
    });

    // Settings drawer
    this.settingsPanelEl.style.display = params.settingsOpen ? "flex" : "none";
    if (params.settingsOpen) {
      this.settingsPanelEl.innerHTML = "";
      const head = createHtmlEl("div", { class: "gm-card-head" });
      head.appendChild(
        createHtmlEl("span", { class: "gm-section-kicker" }, "Reader 設定"),
      );
      const closeSettings = createHtmlEl("button", {
        class: "gm-icon-btn",
        type: "button",
      });
      closeSettings.innerHTML = iconClose();
      closeSettings.addEventListener("click", () => {
        this.emitRoot({ type: "TOGGLE_READER_SETTINGS_PANEL" });
      });
      head.appendChild(closeSettings);
      this.settingsPanelEl.appendChild(head);

      this.settingsPanelEl.appendChild(
        this.renderSegmentRow<BookReaderDirection>(
          "方向",
          [
            { id: "rtl", label: "右→左" },
            { id: "ltr", label: "左→右" },
          ],
          s.direction,
          (direction) =>
            this.emitRoot({
              type: "UPDATE_READER_SETTINGS",
              patch: { direction },
            }),
        ),
      );
      this.settingsPanelEl.appendChild(
        this.renderSegmentRow<BookReaderLayout>(
          "表示",
          [
            { id: "single", label: "1ページ" },
            { id: "spread", label: "見開き" },
          ],
          s.layout,
          (layout) =>
            this.emitRoot({
              type: "UPDATE_READER_SETTINGS",
              patch: { layout },
            }),
        ),
      );

      // Spread start stepper
      const spreadRow = createHtmlEl("div", { class: "gm-reader-setting-row" });
      spreadRow.appendChild(
        createHtmlEl("span", { class: "gm-muted" }, "見開き開始"),
      );
      const stepper = createHtmlEl("div", { class: "gm-btn-row" });
      const decBtn = createHtmlEl(
        "button",
        { class: "gm-btn gm-btn-xs", type: "button" },
        "−",
      );
      decBtn.disabled = s.spreadStartIndex <= 1;
      decBtn.addEventListener("click", () => {
        this.emitRoot({
          type: "UPDATE_READER_SETTINGS",
          patch: { spreadStartIndex: Math.max(1, s.spreadStartIndex - 1) },
        });
      });
      const valSpan = createHtmlEl(
        "span",
        { class: "gm-mono" },
        `P${s.spreadStartIndex}〜`,
      );
      const incBtn = createHtmlEl(
        "button",
        { class: "gm-btn gm-btn-xs", type: "button" },
        "＋",
      );
      incBtn.addEventListener("click", () => {
        this.emitRoot({
          type: "UPDATE_READER_SETTINGS",
          patch: {
            spreadStartIndex: Math.min(pages.length, s.spreadStartIndex + 1),
          },
        });
      });
      stepper.append(decBtn, valSpan, incBtn);
      spreadRow.appendChild(stepper);
      this.settingsPanelEl.appendChild(spreadRow);

      this.settingsPanelEl.appendChild(
        this.renderSegmentRow<BookReaderFitMode>(
          "フィット",
          [
            { id: "fit-screen", label: "画面" },
            { id: "fit-width", label: "幅" },
            { id: "fit-height", label: "高さ" },
          ],
          s.fitMode,
          (fitMode) =>
            this.emitRoot({
              type: "UPDATE_READER_SETTINGS",
              patch: { fitMode },
            }),
        ),
      );
      this.settingsPanelEl.appendChild(
        this.renderSegmentRow<BookReaderBackground>(
          "背景",
          [
            { id: "black", label: "黒" },
            { id: "gray", label: "グレー" },
            { id: "white", label: "白" },
          ],
          s.background,
          (background) =>
            this.emitRoot({
              type: "UPDATE_READER_SETTINGS",
              patch: { background },
            }),
        ),
      );
    }
  }

  destroy(): void {
    this.el.remove();
  }
}
