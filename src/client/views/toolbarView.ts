/**
 * ADR-003 Passive View: Top Toolbar (`guruguru` header スタイル継承).
 * - プロジェクト切替 + インライン新規作成（`window.prompt` 廃止）
 * - ワークスペース切替（`ページ一覧` / `ページ編集` / `読む`）
 * - ページ送りステッパー（`[◀ 前へ] P03 / 22 [次へ ▶]` + プルダウン + `[+ ページ挿入]`）
 * - 編集ツール・エクスポート・SSE 接続インジケータ
 */
import type { CorHandler } from "../core/cor";
import { createHtmlEl, type PassiveView } from "../core/passiveView";
import type {
  InteractionTool,
  RootHsmPhase,
  UiNotice,
  WorkspaceViewMode,
} from "../hsm/rootMachine";
import {
  iconChevronLeft,
  iconChevronRight,
  iconDownload,
  iconGrid,
  iconMangaPanel,
  iconMask,
  iconOpenBook,
  iconPin,
  iconPlus,
  iconPose,
  iconSidebar,
  iconSparkle,
} from "../icons";
import type { PageRecord, ProjectRecord } from "../../shared/commands";

export type ToolbarEvent =
  | { kind: "select-project"; projectId: string }
  | { kind: "select-page"; pageId: string }
  | { kind: "step-page"; delta: -1 | 1 }
  | { kind: "set-workspace-view"; view: WorkspaceViewMode }
  | { kind: "toggle-filmstrip" }
  | { kind: "select-tool"; tool: InteractionTool }
  | { kind: "toggle-new-project"; open?: boolean }
  | { kind: "create-project"; title: string }
  | { kind: "open-insert-page" }
  | { kind: "generate-selected-panel"; compare: boolean };

export interface ToolbarViewParams {
  phase: RootHsmPhase;
  workspaceView: WorkspaceViewMode;
  filmstripOpen: boolean;
  newProjectPopoverOpen: boolean;
  projects: readonly ProjectRecord[];
  activeProjectId: string | null;
  pages: readonly PageRecord[];
  activePageId: string | null;
  pageVersion: number | null;
  selectedPanelId: string | null;
  activePageUnresolvedPins: number;
  tool: InteractionTool;
  sseConnected: boolean;
  pendingSseCount: number;
  notice: UiNotice | null;
}

const TOOLS: ReadonlyArray<{
  id: InteractionTool;
  label: string;
  title: string;
  icon?: () => string;
}> = [
  { id: "select", label: "選択・頂点", title: "コマ選択と多角形頂点の移動" },
  { id: "split", label: "分割線", title: "コマをドラッグ線で 2 分割" },
  { id: "gutter", label: "ガター移動", title: "共有コマ枠線をスライド調整" },
  {
    id: "pawn",
    label: "2Dポーン",
    title: "キャラ配置 BBox と 8方向向きダイヤル",
    icon: iconPose,
  },
  {
    id: "pin",
    label: "注釈ピン (C)",
    title: "漫画ページ上をクリック／ドラッグ範囲指定して注釈を記入",
    icon: iconPin,
  },
  {
    id: "mask",
    label: "救済マスク",
    title: "SAM3 救済ブラシマスクを描画して局所 Inpaint",
    icon: iconMask,
  },
];

export class ToolbarView implements PassiveView<ToolbarViewParams> {
  readonly el: HTMLElement;
  private readonly projectSelect: HTMLSelectElement;
  private readonly viewButtons = new Map<
    WorkspaceViewMode,
    HTMLButtonElement
  >();
  private readonly prevPageBtn: HTMLButtonElement;
  private readonly nextPageBtn: HTMLButtonElement;
  private readonly pageCounterEl: HTMLSpanElement;
  private readonly pageSelect: HTMLSelectElement;
  private readonly insertPageBtn: HTMLButtonElement;
  private readonly railToggleBtn: HTMLButtonElement;
  private readonly secondaryRow: HTMLDivElement;
  private readonly toolButtons = new Map<InteractionTool, HTMLButtonElement>();
  private readonly statusDot: HTMLSpanElement;
  private readonly statusText: HTMLSpanElement;
  private readonly exportLinks: HTMLDivElement;
  private readonly genBtn: HTMLButtonElement;
  private readonly genCompareBtn: HTMLButtonElement;
  private readonly newProjectBar: HTMLDivElement;
  private readonly newProjectInput: HTMLInputElement;
  private readonly noticeBar: HTMLDivElement;
  private lastProjectOptionsKey = "";
  private lastPageOptionsKey = "";
  private lastExportKey = "";
  private lastPinLabel = "";

  constructor(private readonly emit: CorHandler<ToolbarEvent>) {
    this.el = createHtmlEl("header", { class: "gm-toolbar" });

    // --- Row 1: Brand / Project / View Switcher / Page Stepper / SSE ---
    const primaryRow = createHtmlEl("div", { class: "gm-toolbar-primary" });

    const leftGroup = createHtmlEl("div", { class: "gm-toolbar-group" });
    const brandBtn = createHtmlEl("button", {
      class: "gm-brand",
      type: "button",
      title: "ページ一覧グリッドへ (G)",
    });
    const brandMark = createHtmlEl("span", { class: "gm-brand-mark" });
    brandMark.appendChild(
      createHtmlEl("img", {
        src: "/spiral.svg",
        alt: "",
        draggable: "false",
      }),
    );
    const brandCopy = createHtmlEl("span", { class: "gm-brand-copy" });
    brandCopy.innerHTML = `<strong>GURUGURU</strong><small>MANGA</small>`;
    brandBtn.append(brandMark, brandCopy);
    brandBtn.addEventListener("click", () => {
      this.emit({ kind: "set-workspace-view", view: "grid" });
    });
    leftGroup.appendChild(brandBtn);

    this.projectSelect = createHtmlEl("select", {
      class: "gm-select",
      "aria-label": "Project",
    });
    this.projectSelect.addEventListener("change", () => {
      if (this.projectSelect.value) {
        this.emit({
          kind: "select-project",
          projectId: this.projectSelect.value,
        });
      }
    });
    leftGroup.appendChild(this.projectSelect);

    const newProjBtn = createHtmlEl("button", {
      class: "gm-icon-btn",
      type: "button",
      title: "新規プロジェクトを作成",
      "aria-label": "新規プロジェクトを作成",
    });
    newProjBtn.innerHTML = iconPlus();
    newProjBtn.addEventListener("click", () => {
      this.emit({ kind: "toggle-new-project" });
    });
    leftGroup.appendChild(newProjBtn);

    // Workspace mode segment switcher (`ページ一覧` / `ページ編集` / `読む`)
    const viewSeg = createHtmlEl("div", {
      class: "gm-segment-group",
      role: "tablist",
      "aria-label": "表示モード",
    });
    const viewDefs: Array<{
      id: WorkspaceViewMode;
      label: string;
      icon: () => string;
      title: string;
    }> = [
      {
        id: "grid",
        label: "ページ一覧",
        icon: iconGrid,
        title: "グリッド表示・ドラッグ並び替え・ページ挿入 (G)",
      },
      {
        id: "stage",
        label: "ページ編集",
        icon: iconMangaPanel,
        title: "コマ割り・台本・注釈ピン・リビジョン検品",
      },
      {
        id: "reader",
        label: "読む",
        icon: iconOpenBook,
        title: "単ページ／右綴じ見開き漫画ビューワー (R)",
      },
    ];
    for (const def of viewDefs) {
      const btn = createHtmlEl("button", {
        class: "gm-segment-btn",
        type: "button",
        role: "tab",
        title: def.title,
      });
      btn.innerHTML = `${def.icon()}<span>${def.label}</span>`;
      btn.addEventListener("click", () => {
        this.emit({ kind: "set-workspace-view", view: def.id });
      });
      this.viewButtons.set(def.id, btn);
      viewSeg.appendChild(btn);
    }

    // Center: Prominent Page Stepper (`◀ 前へ` | `P03 / 22` + `<select>` | `次へ ▶` | `+ ページ挿入`)
    const centerGroup = createHtmlEl("div", { class: "gm-toolbar-group" });
    const pager = createHtmlEl("div", { class: "gm-pager" });

    this.prevPageBtn = createHtmlEl("button", {
      class: "gm-btn gm-btn-xs gm-btn-ghost",
      type: "button",
      title: "前のページ (← / PageUp)",
      "aria-label": "前のページ",
    });
    this.prevPageBtn.innerHTML = `${iconChevronLeft()}<span>前へ</span>`;
    this.prevPageBtn.addEventListener("click", () => {
      this.emit({ kind: "step-page", delta: -1 });
    });

    this.pageCounterEl = createHtmlEl(
      "span",
      { class: "gm-pager-counter" },
      "P0 / 0",
    );

    this.pageSelect = createHtmlEl("select", {
      class: "gm-pager-select",
      "aria-label": "Page",
    });
    this.pageSelect.addEventListener("change", () => {
      if (this.pageSelect.value) {
        this.emit({ kind: "select-page", pageId: this.pageSelect.value });
      }
    });

    this.nextPageBtn = createHtmlEl("button", {
      class: "gm-btn gm-btn-xs gm-btn-ghost",
      type: "button",
      title: "次のページ (→ / PageDown)",
      "aria-label": "次のページ",
    });
    this.nextPageBtn.innerHTML = `<span>次へ</span>${iconChevronRight()}`;
    this.nextPageBtn.addEventListener("click", () => {
      this.emit({ kind: "step-page", delta: 1 });
    });

    pager.append(
      this.prevPageBtn,
      this.pageCounterEl,
      this.pageSelect,
      this.nextPageBtn,
    );

    this.insertPageBtn = createHtmlEl("button", {
      class: "gm-btn gm-btn-xs",
      type: "button",
      title: "現在ページの後ろへテンプレートからページを挿入",
    });
    this.insertPageBtn.innerHTML = `${iconPlus()}ページ挿入`;
    this.insertPageBtn.addEventListener("click", () => {
      this.emit({ kind: "open-insert-page" });
    });

    centerGroup.append(viewSeg, pager, this.insertPageBtn);

    // Right: SSE Status
    const rightGroup = createHtmlEl("div", { class: "gm-toolbar-group" });
    const connBadge = createHtmlEl("span", { class: "gm-connection" });
    this.statusDot = createHtmlEl("span", { class: "gm-status-dot" });
    this.statusText = createHtmlEl("span", {}, "Booting");
    connBadge.append(this.statusDot, this.statusText);
    rightGroup.appendChild(connBadge);

    primaryRow.append(leftGroup, centerGroup, rightGroup);

    // --- Inline New Project Bar (replaces window.prompt) ---
    this.newProjectBar = createHtmlEl("div", { class: "gm-new-project-bar" });
    this.newProjectBar.style.display = "none";
    this.newProjectBar.appendChild(
      createHtmlEl("span", { class: "gm-section-kicker" }, "NEW PROJECT"),
    );
    this.newProjectInput = createHtmlEl("input", {
      type: "text",
      placeholder: "新しい漫画タイトルを入力…",
    });
    const submitProj = () => {
      const title = this.newProjectInput.value.trim();
      if (!title) return;
      this.newProjectInput.value = "";
      this.emit({ kind: "create-project", title });
    };
    this.newProjectInput.addEventListener("keydown", (ev) => {
      if (ev.isComposing) return;
      if (ev.key === "Enter") {
        ev.preventDefault();
        submitProj();
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        this.emit({ kind: "toggle-new-project", open: false });
      }
    });
    const createBtn = createHtmlEl(
      "button",
      { class: "gm-btn gm-btn-xs gm-btn-primary", type: "button" },
      "作成",
    );
    createBtn.addEventListener("click", submitProj);
    const cancelProjBtn = createHtmlEl(
      "button",
      { class: "gm-btn gm-btn-xs", type: "button" },
      "キャンセル",
    );
    cancelProjBtn.addEventListener("click", () => {
      this.emit({ kind: "toggle-new-project", open: false });
    });
    this.newProjectBar.append(this.newProjectInput, createBtn, cancelProjBtn);

    // --- Row 2: Stage Tools + Generate + Export Links ---
    this.secondaryRow = createHtmlEl("div", { class: "gm-toolbar-secondary" });
    const toolGroup = createHtmlEl("div", { class: "gm-toolbar-group" });

    this.railToggleBtn = createHtmlEl("button", {
      class: "gm-icon-btn",
      type: "button",
      title: "左ページレールの表示／非表示",
      "aria-label": "左ページレールの表示切替",
    });
    this.railToggleBtn.innerHTML = iconSidebar();
    this.railToggleBtn.addEventListener("click", () => {
      this.emit({ kind: "toggle-filmstrip" });
    });
    toolGroup.appendChild(this.railToggleBtn);

    for (const t of TOOLS) {
      const btn = createHtmlEl("button", {
        class: "gm-btn gm-btn-xs gm-tool-btn",
        type: "button",
        "data-tool": t.id,
        title: t.title,
      });
      btn.innerHTML = `${t.icon ? t.icon() : ""}<span>${t.label}</span>`;
      btn.addEventListener("click", () => {
        this.emit({ kind: "select-tool", tool: t.id });
      });
      this.toolButtons.set(t.id, btn);
      toolGroup.appendChild(btn);
    }

    const actionGroup = createHtmlEl("div", { class: "gm-toolbar-group" });
    this.genBtn = createHtmlEl("button", {
      class: "gm-btn gm-btn-xs gm-btn-primary",
      type: "button",
    });
    this.genBtn.innerHTML = `${iconSparkle()}<span>生成＋監査</span>`;
    this.genBtn.addEventListener("click", () => {
      this.emit({ kind: "generate-selected-panel", compare: false });
    });

    this.genCompareBtn = createHtmlEl(
      "button",
      { class: "gm-btn gm-btn-xs", type: "button" },
      "Audit --compare",
    );
    this.genCompareBtn.addEventListener("click", () => {
      this.emit({ kind: "generate-selected-panel", compare: true });
    });

    this.exportLinks = createHtmlEl("div", { class: "gm-export-links" });
    actionGroup.append(this.genBtn, this.genCompareBtn, this.exportLinks);
    this.secondaryRow.append(toolGroup, actionGroup);

    this.noticeBar = createHtmlEl("div", { class: "gm-notice" });
    this.noticeBar.style.display = "none";

    this.el.append(
      primaryRow,
      this.newProjectBar,
      this.secondaryRow,
      this.noticeBar,
    );
  }

  update(params: ToolbarViewParams): void {
    const projectOptionsKey = params.projects
      .map((proj) => `${proj.id}:${proj.title}`)
      .join("|");
    if (projectOptionsKey !== this.lastProjectOptionsKey) {
      this.projectSelect.innerHTML = "";
      for (const proj of params.projects) {
        const opt = createHtmlEl("option", { value: proj.id }, proj.title);
        opt.selected = proj.id === params.activeProjectId;
        this.projectSelect.appendChild(opt);
      }
      this.lastProjectOptionsKey = projectOptionsKey;
    }
    this.projectSelect.value = params.activeProjectId ?? "";

    for (const [view, btn] of this.viewButtons) {
      const isActive = view === params.workspaceView;
      btn.classList.toggle("active", isActive);
      btn.setAttribute("aria-selected", isActive ? "true" : "false");
    }

    const total = params.pages.length;
    const currentIdx = params.pages.findIndex(
      (p) => p.id === params.activePageId,
    );
    const activeNum =
      currentIdx >= 0 ? params.pages[currentIdx]!.pageNumber : 0;
    this.pageCounterEl.textContent =
      total > 0 ? `P${String(activeNum).padStart(2, "0")} / ${total}` : "0 / 0";
    this.prevPageBtn.disabled =
      params.phase !== "Ready.Idle" || currentIdx <= 0;
    this.nextPageBtn.disabled =
      params.phase !== "Ready.Idle" ||
      currentIdx < 0 ||
      currentIdx >= total - 1;
    this.insertPageBtn.disabled =
      params.phase !== "Ready.Idle" || !params.activeProjectId;

    const pageOptionsKey = params.pages
      .map((page) => `${page.id}:${page.pageNumber}:${page.version}`)
      .join("|");
    if (pageOptionsKey !== this.lastPageOptionsKey) {
      this.pageSelect.innerHTML = "";
      for (const page of params.pages) {
        const opt = createHtmlEl(
          "option",
          { value: page.id },
          `P${page.pageNumber} (${page.id}) v${page.version}`,
        );
        opt.selected = page.id === params.activePageId;
        this.pageSelect.appendChild(opt);
      }
      this.lastPageOptionsKey = pageOptionsKey;
    }
    this.pageSelect.value = params.activePageId ?? "";

    this.secondaryRow.style.display =
      params.workspaceView === "stage" ? "flex" : "none";
    this.railToggleBtn.classList.toggle("active", params.filmstripOpen);

    for (const [id, btn] of this.toolButtons) {
      btn.classList.toggle("active", id === params.tool);
      btn.disabled = params.phase !== "Ready.Idle";
      if (id === "pin") {
        const pinLabel =
          params.activePageUnresolvedPins > 0
            ? `注釈ピン (${params.activePageUnresolvedPins})`
            : "注釈ピン (C)";
        if (pinLabel !== this.lastPinLabel) {
          this.lastPinLabel = pinLabel;
          btn.innerHTML = `${iconPin()}<span>${pinLabel}</span>`;
        }
      }
    }

    const canGenerate =
      params.phase === "Ready.Idle" && Boolean(params.selectedPanelId);
    this.genBtn.disabled = !canGenerate;
    this.genCompareBtn.disabled = !canGenerate;

    const isBusy = params.phase !== "Ready.Idle";
    this.statusDot.className = `gm-status-dot ${
      isBusy ? "busy" : params.sseConnected ? "connected" : "disconnected"
    }`;
    const sseLabel = params.sseConnected ? "SSE ON" : "SSE OFF";
    const queueLabel =
      params.pendingSseCount > 0 ? ` [q:${params.pendingSseCount}]` : "";
    const verLabel =
      params.pageVersion !== null ? ` v${params.pageVersion}` : "";
    this.statusText.textContent = `${params.phase}${verLabel} · ${sseLabel}${queueLabel}`;

    const wasNewOpen = this.newProjectBar.style.display !== "none";
    this.newProjectBar.style.display = params.newProjectPopoverOpen
      ? "flex"
      : "none";
    if (params.newProjectPopoverOpen && !wasNewOpen) {
      requestAnimationFrame(() => this.newProjectInput.focus());
    }

    const exportKey = `${params.activeProjectId ?? ""}:${params.activePageId ?? ""}`;
    if (exportKey !== this.lastExportKey) {
      this.lastExportKey = exportKey;
      this.exportLinks.innerHTML = "";
      if (params.activeProjectId && params.activePageId) {
        const p = encodeURIComponent(params.activeProjectId);
        const pg = encodeURIComponent(params.activePageId);
        const links: Array<[string, string]> = [
          ["PSD 350", `/api/projects/${p}/pages/${pg}/export.psd?dpi=350`],
          ["PSD 600", `/api/projects/${p}/pages/${pg}/export.psd?dpi=600`],
          ["PNG", `/api/projects/${p}/pages/${pg}/export.png`],
          ["PDF", `/api/projects/${p}/export.pdf`],
          ["台詞TXT", `/api/projects/${p}/export/dialogue.txt`],
          ["JSON", `/api/projects/${p}/export/dialogue.json`],
          ["ZIP", `/api/projects/${p}/archive.zip`],
        ];
        for (const [label, href] of links) {
          const a = createHtmlEl("a", {
            class: "gm-link-btn gm-btn-xs",
            href,
            target: "_blank",
            rel: "noopener",
          });
          if (label === "PNG" || label === "PDF") {
            a.innerHTML = `${iconDownload()}<span>${label}</span>`;
          } else {
            a.textContent = label;
          }
          this.exportLinks.appendChild(a);
        }
      }
    }

    if (params.notice) {
      this.noticeBar.style.display = "block";
      this.noticeBar.className = `gm-notice gm-notice-${params.notice.severity}`;
      this.noticeBar.textContent = params.notice.message;
    } else {
      this.noticeBar.style.display = "none";
      this.noticeBar.textContent = "";
    }
  }

  destroy(): void {
    this.el.remove();
  }
}
