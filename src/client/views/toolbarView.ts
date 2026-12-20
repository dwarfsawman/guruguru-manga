/**
 * ADR-003 Passive View: Top Toolbar.
 * 内部状態・通信を持たず、Root HSM から渡されたパラメータを DOM へ反映し、
 * ユーザー操作イベントのみを親 CoR へ通知する。
 */
import type { CorHandler } from "../core/cor";
import { createHtmlEl, type PassiveView } from "../core/passiveView";
import type {
  InteractionTool,
  RootHsmPhase,
  UiNotice,
} from "../hsm/rootMachine";
import type { PageRecord, ProjectRecord } from "../../shared/commands";

export type ToolbarEvent =
  | { kind: "select-project"; projectId: string }
  | { kind: "select-page"; pageId: string }
  | { kind: "select-tool"; tool: InteractionTool }
  | { kind: "create-project"; title: string }
  | { kind: "create-page"; presetId: string }
  | { kind: "generate-selected-panel"; compare: boolean };

export interface ToolbarViewParams {
  phase: RootHsmPhase;
  projects: readonly ProjectRecord[];
  activeProjectId: string | null;
  pages: readonly PageRecord[];
  activePageId: string | null;
  pageVersion: number | null;
  selectedPanelId: string | null;
  tool: InteractionTool;
  sseConnected: boolean;
  pendingSseCount: number;
  notice: UiNotice | null;
}

const TOOLS: ReadonlyArray<{ id: InteractionTool; label: string }> = [
  { id: "select", label: "Vertex / Select" },
  { id: "split", label: "Split Line" },
  { id: "gutter", label: "Gutter Slide" },
  { id: "pawn", label: "2D Pawn" },
  { id: "pin", label: "Critique Pin" },
  { id: "mask", label: "SAM3 Rescue Mask" },
];

export class ToolbarView implements PassiveView<ToolbarViewParams> {
  readonly el: HTMLElement;
  private readonly projectSelect: HTMLSelectElement;
  private readonly pageSelect: HTMLSelectElement;
  private readonly toolButtons = new Map<InteractionTool, HTMLButtonElement>();
  private readonly statusBadge: HTMLSpanElement;
  private readonly noticeBar: HTMLDivElement;
  private readonly exportLinks: HTMLDivElement;
  private readonly genBtn: HTMLButtonElement;
  private readonly genCompareBtn: HTMLButtonElement;

  constructor(private readonly emit: CorHandler<ToolbarEvent>) {
    this.el = createHtmlEl("header", { class: "gm-toolbar" });

    const leftRow = createHtmlEl("div", { class: "gm-toolbar-group" });
    leftRow.appendChild(
      createHtmlEl("strong", { class: "gm-brand" }, "guruguru-manga"),
    );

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
    leftRow.appendChild(this.projectSelect);

    const newProjBtn = createHtmlEl(
      "button",
      { class: "gm-btn", type: "button" },
      "+ Project",
    );
    newProjBtn.addEventListener("click", () => {
      const title =
        window.prompt("New manga project title:", "Untitled Manga")?.trim() ??
        "";
      if (title) this.emit({ kind: "create-project", title });
    });
    leftRow.appendChild(newProjBtn);

    this.pageSelect = createHtmlEl("select", {
      class: "gm-select",
      "aria-label": "Page",
    });
    this.pageSelect.addEventListener("change", () => {
      if (this.pageSelect.value) {
        this.emit({ kind: "select-page", pageId: this.pageSelect.value });
      }
    });
    leftRow.appendChild(this.pageSelect);

    const newPageBtn = createHtmlEl(
      "button",
      { class: "gm-btn", type: "button" },
      "+ Page",
    );
    newPageBtn.addEventListener("click", () => {
      this.emit({ kind: "create-page", presetId: "builtin:three-hero-top" });
    });
    leftRow.appendChild(newPageBtn);

    const toolRow = createHtmlEl("div", { class: "gm-toolbar-group" });
    for (const t of TOOLS) {
      const btn = createHtmlEl(
        "button",
        { class: "gm-btn gm-tool-btn", type: "button", "data-tool": t.id },
        t.label,
      );
      btn.addEventListener("click", () => {
        this.emit({ kind: "select-tool", tool: t.id });
      });
      this.toolButtons.set(t.id, btn);
      toolRow.appendChild(btn);
    }

    const actionRow = createHtmlEl("div", { class: "gm-toolbar-group" });
    this.genBtn = createHtmlEl(
      "button",
      { class: "gm-btn gm-btn-primary", type: "button" },
      "Generate + Audit",
    );
    this.genBtn.addEventListener("click", () => {
      this.emit({ kind: "generate-selected-panel", compare: false });
    });
    actionRow.appendChild(this.genBtn);

    this.genCompareBtn = createHtmlEl(
      "button",
      { class: "gm-btn", type: "button" },
      "Audit --compare",
    );
    this.genCompareBtn.addEventListener("click", () => {
      this.emit({ kind: "generate-selected-panel", compare: true });
    });
    actionRow.appendChild(this.genCompareBtn);

    this.exportLinks = createHtmlEl("div", { class: "gm-export-links" });
    actionRow.appendChild(this.exportLinks);

    this.statusBadge = createHtmlEl("span", { class: "gm-status-badge" });
    actionRow.appendChild(this.statusBadge);

    this.noticeBar = createHtmlEl("div", { class: "gm-notice" });

    this.el.append(leftRow, toolRow, actionRow, this.noticeBar);
  }

  update(params: ToolbarViewParams): void {
    this.projectSelect.innerHTML = "";
    for (const proj of params.projects) {
      const opt = createHtmlEl("option", { value: proj.id }, proj.title);
      opt.selected = proj.id === params.activeProjectId;
      this.projectSelect.appendChild(opt);
    }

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

    for (const [id, btn] of this.toolButtons) {
      btn.classList.toggle("active", id === params.tool);
      btn.disabled = params.phase !== "Ready.Idle";
    }

    const canGenerate =
      params.phase === "Ready.Idle" && Boolean(params.selectedPanelId);
    this.genBtn.disabled = !canGenerate;
    this.genCompareBtn.disabled = !canGenerate;

    const sseLabel = params.sseConnected ? "SSE ON" : "SSE OFF";
    const queueLabel =
      params.pendingSseCount > 0 ? ` [queued:${params.pendingSseCount}]` : "";
    const verLabel =
      params.pageVersion !== null ? ` v${params.pageVersion}` : "";
    this.statusBadge.textContent = `${params.phase}${verLabel} · ${sseLabel}${queueLabel}`;

    this.exportLinks.innerHTML = "";
    if (params.activeProjectId && params.activePageId) {
      const p = encodeURIComponent(params.activeProjectId);
      const pg = encodeURIComponent(params.activePageId);
      const links: Array<[string, string]> = [
        ["PSD 350dpi", `/api/projects/${p}/pages/${pg}/export.psd?dpi=350`],
        ["PSD 600dpi", `/api/projects/${p}/pages/${pg}/export.psd?dpi=600`],
        ["PNG", `/api/projects/${p}/pages/${pg}/export.png`],
        ["PDF", `/api/projects/${p}/export.pdf`],
        ["Dialogue TXT", `/api/projects/${p}/export/dialogue.txt`],
        ["Dialogue JSON", `/api/projects/${p}/export/dialogue.json`],
        ["ZIP", `/api/projects/${p}/archive.zip`],
      ];
      for (const [label, href] of links) {
        const a = createHtmlEl(
          "a",
          { class: "gm-link-btn", href, target: "_blank", rel: "noopener" },
          label,
        );
        this.exportLinks.appendChild(a);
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
