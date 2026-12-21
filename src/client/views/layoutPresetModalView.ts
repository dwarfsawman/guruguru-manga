/**
 * ADR-003 Passive View: `guruguru` コマ割りテンプレート選択モーダル (`LayoutPresetModalView`).
 *
 * - 任意の位置（先頭 / ページ間 / 末尾）へページを挿し挟む際に開き、内蔵 28 種テンプレートの
 *   SVG ワイヤーフレーム比較・コマ数フィルタ・StorySection 継承・外部 `.json5` 読込を提供する。
 */
import type { CorHandler } from "../core/cor";
import { createHtmlEl, type PassiveView } from "../core/passiveView";
import type { LayoutPickerState, RootHsmEvent } from "../hsm/rootMachine";
import { iconClose, iconMangaPanel, iconPlus } from "../icons";
import type { ProjectSnapshot } from "../../shared/commands";
import { LAYOUT_PRESETS } from "../../shared/layoutPresets";
import { renderPresetWireframeSvg } from "./miniPageSvg";

export interface LayoutPresetModalParams {
  picker: LayoutPickerState | null;
  snapshot: ProjectSnapshot | null;
}

export class LayoutPresetModalView implements PassiveView<LayoutPresetModalParams> {
  readonly el: HTMLDivElement;
  private readonly titleEl: HTMLHeadingElement;
  private readonly subtitleEl: HTMLParagraphElement;
  private readonly filterGroupEl: HTMLDivElement;
  private readonly sectionSelectEl: HTMLSelectElement;
  private readonly gridEl: HTMLDivElement;
  private currentPicker: LayoutPickerState | null = null;

  constructor(private readonly emitRoot: CorHandler<RootHsmEvent>) {
    this.el = createHtmlEl("div", {
      class: "gm-modal-backdrop",
      role: "dialog",
      "aria-modal": "true",
      "aria-label": "コマ割りテンプレート選択",
    });
    this.el.style.display = "none";
    this.el.addEventListener("click", (ev) => {
      if (ev.target === this.el) {
        this.emitRoot({ type: "CLOSE_LAYOUT_PICKER" });
      }
    });

    const dialog = createHtmlEl("section", { class: "gm-modal-dialog" });

    const header = createHtmlEl("header", { class: "gm-modal-header" });
    const headCopy = createHtmlEl("div");
    headCopy.appendChild(
      createHtmlEl(
        "p",
        { class: "gm-section-kicker" },
        "Book · コマ割りテンプレート",
      ),
    );
    this.titleEl = createHtmlEl("h2", {}, "ページを挿入");
    this.subtitleEl = createHtmlEl("p", { class: "gm-muted" });
    headCopy.append(this.titleEl, this.subtitleEl);

    const headActions = createHtmlEl("div", { class: "gm-btn-row" });
    const uploadLabel = createHtmlEl("label", {
      class: "gm-btn gm-file-upload-btn",
      title: ".guruguru-layout.json5 / .json を読み込んでページ挿入",
    });
    uploadLabel.innerHTML = `${iconMangaPanel()}JSON5 読込`;
    const fileInput = createHtmlEl("input", {
      type: "file",
      accept: ".json5,.json,application/json,text/plain",
    });
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      fileInput.value = "";
      if (!file || !this.currentPicker) return;
      const picker = this.currentPicker;
      void file.text().then((text) => {
        this.emitRoot({
          type: "CREATE_PAGE",
          externalTemplateJson5: text,
          pageNumber: picker.insertAtPageNumber,
          storySectionId: picker.storySectionId,
        });
      });
    });
    uploadLabel.appendChild(fileInput);

    const closeBtn = createHtmlEl("button", {
      class: "gm-icon-btn",
      type: "button",
      title: "閉じる (Esc)",
      "aria-label": "閉じる",
    });
    closeBtn.innerHTML = iconClose();
    closeBtn.addEventListener("click", () => {
      this.emitRoot({ type: "CLOSE_LAYOUT_PICKER" });
    });
    headActions.append(uploadLabel, closeBtn);
    header.append(headCopy, headActions);

    const controls = createHtmlEl("div", { class: "gm-modal-controls" });
    this.filterGroupEl = createHtmlEl("div", { class: "gm-segment-group" });

    const secWrap = createHtmlEl("div", { class: "gm-btn-row" });
    secWrap.appendChild(
      createHtmlEl("span", { class: "gm-muted" }, "StorySection:"),
    );
    this.sectionSelectEl = createHtmlEl("select", { class: "gm-select" });
    this.sectionSelectEl.addEventListener("change", () => {
      this.emitRoot({
        type: "SET_LAYOUT_PICKER_SECTION",
        storySectionId: this.sectionSelectEl.value || null,
      });
    });
    secWrap.appendChild(this.sectionSelectEl);
    controls.append(this.filterGroupEl, secWrap);

    const body = createHtmlEl("div", { class: "gm-modal-body" });
    this.gridEl = createHtmlEl("div", { class: "gm-preset-grid" });
    body.appendChild(this.gridEl);

    dialog.append(header, controls, body);
    this.el.appendChild(dialog);
  }

  update(params: LayoutPresetModalParams): void {
    this.currentPicker = params.picker;
    if (!params.picker || !params.snapshot) {
      this.el.style.display = "none";
      return;
    }

    const picker = params.picker;
    const total = params.snapshot.pages.length;
    this.el.style.display = "grid";

    if (picker.insertAtPageNumber <= 1) {
      this.titleEl.textContent = "先頭（新 P1）にページを挿入";
    } else if (picker.insertAtPageNumber > total) {
      this.titleEl.textContent = `末尾（新 P${total + 1}）にページを追加`;
    } else {
      this.titleEl.textContent = `P${picker.insertAtPageNumber - 1} と P${picker.insertAtPageNumber} の間に挿入（新 P${picker.insertAtPageNumber}）`;
    }
    this.subtitleEl.textContent =
      "以降のページ番号は自動的に +1 繰り下げられます。好みのコマ割りテンプレートをクリックしてください。";

    // Filter tabs: All, 1..6 panels
    this.filterGroupEl.innerHTML = "";
    const filterOptions: Array<{ count: number | null; label: string }> = [
      { count: null, label: "すべて" },
      { count: 1, label: "1コマ" },
      { count: 2, label: "2コマ" },
      { count: 3, label: "3コマ" },
      { count: 4, label: "4コマ" },
      { count: 5, label: "5コマ" },
      { count: 6, label: "6コマ" },
    ];
    for (const opt of filterOptions) {
      const btn = createHtmlEl(
        "button",
        {
          class: `gm-segment-btn${picker.panelCountFilter === opt.count ? " active" : ""}`,
          type: "button",
        },
        opt.label,
      );
      btn.addEventListener("click", () => {
        this.emitRoot({
          type: "SET_LAYOUT_PICKER_FILTER",
          panelCount: opt.count,
        });
      });
      this.filterGroupEl.appendChild(btn);
    }

    // StorySection select
    this.sectionSelectEl.innerHTML = "";
    const noneOpt = createHtmlEl("option", { value: "" }, "(セクション未指定)");
    noneOpt.selected = !picker.storySectionId;
    this.sectionSelectEl.appendChild(noneOpt);
    for (const sec of params.snapshot.storySections) {
      const opt = createHtmlEl(
        "option",
        { value: sec.id },
        `${sec.orderIndex + 1}. ${sec.title}`,
      );
      opt.selected = sec.id === picker.storySectionId;
      this.sectionSelectEl.appendChild(opt);
    }

    // Preset cards
    this.gridEl.innerHTML = "";
    const presets =
      picker.panelCountFilter === null
        ? LAYOUT_PRESETS
        : LAYOUT_PRESETS.filter(
            (p) => p.layout.panels.length === picker.panelCountFilter,
          );

    for (const preset of presets) {
      const card = createHtmlEl("article", { class: "gm-preset-card" });
      const previewBtn = createHtmlEl("button", {
        class: "gm-preset-preview-btn",
        type: "button",
        title: `${preset.name} (${preset.id}) を挿入`,
      });
      previewBtn.innerHTML = renderPresetWireframeSvg(preset.layout);
      const triggerInsert = () => {
        this.emitRoot({
          type: "CREATE_PAGE",
          presetId: preset.id,
          pageNumber: picker.insertAtPageNumber,
          storySectionId: picker.storySectionId,
        });
      };
      previewBtn.addEventListener("click", triggerInsert);

      const nameRow = createHtmlEl("div", { class: "gm-card-head" });
      nameRow.appendChild(
        createHtmlEl(
          "span",
          { class: "gm-preset-name", title: preset.name },
          preset.name,
        ),
      );
      nameRow.appendChild(
        createHtmlEl(
          "span",
          { class: "gm-tag" },
          `${preset.layout.panels.length}コマ`,
        ),
      );

      const addBtn = createHtmlEl("button", {
        class: "gm-btn gm-btn-xs gm-btn-primary",
        type: "button",
      });
      addBtn.innerHTML = `${iconPlus()}ここへ挿入`;
      addBtn.addEventListener("click", triggerInsert);

      card.append(previewBtn, nameRow, addBtn);
      this.gridEl.appendChild(card);
    }
  }

  destroy(): void {
    this.el.remove();
  }
}
