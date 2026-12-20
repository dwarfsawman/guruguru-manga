/**
 * ADR-003 Passive View: Inspector Sidebar (Panel details, 2D Pawns, Rescue Mask commit,
 * and Slot Revision parent-child rollback / comparison list).
 */
import type { CorHandler } from "../core/cor";
import { createHtmlEl, type PassiveView } from "../core/passiveView";
import type { InteractionTool, RootHsmEvent } from "../hsm/rootMachine";
import type { PageRecord, ProjectSnapshot } from "../../shared/commands";
import type { Revision } from "../../shared/domain";

export interface InspectorViewParams {
  snapshot: ProjectSnapshot | null;
  page: PageRecord | null;
  selectedPanelId: string | null;
  selectedPawnId: string | null;
  tool: InteractionTool;
  rescueStrokeCount: number;
  getRescueMaskBase64: () => string;
}

export class InspectorView implements PassiveView<InspectorViewParams> {
  readonly el: HTMLElement;

  constructor(private readonly emitRoot: CorHandler<RootHsmEvent>) {
    this.el = createHtmlEl("aside", { class: "gm-inspector" });
  }

  update(params: InspectorViewParams): void {
    this.el.innerHTML = "";
    const { snapshot, page } = params;
    if (!snapshot || !page) {
      this.el.appendChild(
        createHtmlEl(
          "p",
          { class: "gm-muted" },
          "Select or create a project and page to inspect panels, pawns, and revisions.",
        ),
      );
      return;
    }

    const panel = page.spec.panels.find((p) => p.id === params.selectedPanelId);
    if (!panel) {
      this.el.appendChild(
        createHtmlEl(
          "p",
          { class: "gm-muted" },
          "Select a panel on the stage.",
        ),
      );
      return;
    }

    // 1. Panel Header & Protrusion Toggle
    const panelSec = createHtmlEl("section", { class: "gm-card" });
    panelSec.appendChild(
      createHtmlEl("h3", {}, `Panel #${panel.order}: ${panel.id}`),
    );
    panelSec.appendChild(
      createHtmlEl(
        "div",
        { class: "gm-kv" },
        `slotId: ${panel.slotId ?? "(unassigned)"} · bg: ${panel.backgroundMode} · scale: ${panel.shotScale ?? "auto"}`,
      ),
    );

    const protBtn = createHtmlEl(
      "button",
      { class: "gm-btn", type: "button" },
      panel.protrusion
        ? "Disable Protrusion"
        : "Enable Top Breakout (protrusion)",
    );
    protBtn.addEventListener("click", () => {
      this.emitRoot({
        type: "SET_PANEL_PROTRUSION",
        pageId: page.id,
        panelId: panel.id,
        protrusion: panel.protrusion
          ? null
          : {
              allowedEdges: ["top"],
              overscanMargin: 0.08,
              frameKnockoutHalo: 0.008,
            },
      });
    });
    panelSec.appendChild(protBtn);
    this.el.appendChild(panelSec);

    // 2. SAM3 Rescue Mask Controls
    if (params.tool === "mask" || params.rescueStrokeCount > 0) {
      const maskSec = createHtmlEl("section", { class: "gm-card" });
      maskSec.appendChild(
        createHtmlEl(
          "h3",
          {},
          `SAM3 Rescue Mask (${params.rescueStrokeCount} strokes)`,
        ),
      );
      const row = createHtmlEl("div", { class: "gm-btn-row" });
      const clearBtn = createHtmlEl(
        "button",
        { class: "gm-btn", type: "button" },
        "Clear Mask",
      );
      clearBtn.addEventListener("click", () => {
        this.emitRoot({ type: "CLEAR_RESCUE_MASK" });
      });
      const submitBtn = createHtmlEl(
        "button",
        { class: "gm-btn gm-btn-primary", type: "button" },
        "Run Rescue Inpaint",
      );
      submitBtn.addEventListener("click", () => {
        const instruction =
          window
            .prompt("Inpaint prompt for rescue mask:", "Fix anatomical detail")
            ?.trim() ?? "";
        if (!instruction) return;
        this.emitRoot({
          type: "COMMIT_RESCUE_MASK",
          panelId: panel.id,
          instruction,
          maskPngBase64: params.getRescueMaskBase64(),
        });
      });
      row.append(clearBtn, submitBtn);
      maskSec.appendChild(row);
      this.el.appendChild(maskSec);
    }

    // 3. 2D Stage Pawns
    const pawnSec = createHtmlEl("section", { class: "gm-card" });
    pawnSec.appendChild(
      createHtmlEl("h3", {}, `2D Stage Pawns (${panel.subjects.length})`),
    );
    for (const pawn of panel.subjects) {
      const item = createHtmlEl("div", { class: "gm-list-item" });
      item.textContent = `${pawn.id}: ${pawn.castId} (${pawn.variantId}) · facing=${pawn.facing}${pawn.allowBreakout ? " · breakout" : ""}`;
      item.addEventListener("click", () => {
        this.emitRoot({
          type: "SELECT_PAWN",
          panelId: panel.id,
          pawnId: pawn.id,
        });
      });
      pawnSec.appendChild(item);
    }
    this.el.appendChild(pawnSec);

    // 4. Slot Revisions (lightweight parent-child rollback / comparison)
    const revSec = createHtmlEl("section", { class: "gm-card" });
    const slot = snapshot.slots.find((s) => s.id === panel.slotId);
    const revisions: Revision[] = panel.slotId
      ? snapshot.revisions.filter((r) => r.slotId === panel.slotId)
      : [];
    revSec.appendChild(
      createHtmlEl(
        "h3",
        {},
        `Slot Revisions (${revisions.length}) · ${slot?.status ?? "draft"}`,
      ),
    );
    if (revisions.length === 0) {
      revSec.appendChild(
        createHtmlEl("p", { class: "gm-muted" }, "No revisions generated yet."),
      );
    } else {
      for (const rev of revisions) {
        const row = createHtmlEl("div", {
          class: `gm-list-item ${rev.isActive ? "active" : ""}`,
        });
        const scoreText =
          rev.auditScore !== null
            ? `score=${rev.auditScore.toFixed(2)}`
            : "unscored";
        const parentText = rev.parentId ? ` ← ${rev.parentId}` : "";
        row.appendChild(
          createHtmlEl(
            "span",
            {},
            `${rev.isActive ? "★ " : ""}${rev.id} (${rev.kind}, ${scoreText})${parentText}`,
          ),
        );
        if (!rev.isActive && panel.slotId) {
          const btn = createHtmlEl(
            "button",
            { class: "gm-btn gm-btn-xs", type: "button" },
            "Activate",
          );
          btn.addEventListener("click", () => {
            this.emitRoot({
              type: "ACTIVATE_REVISION",
              slotId: panel.slotId!,
              revisionId: rev.id,
            });
          });
          row.appendChild(btn);
        }
        revSec.appendChild(row);
      }
    }
    this.el.appendChild(revSec);
  }

  destroy(): void {
    this.el.remove();
  }
}
