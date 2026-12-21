/**
 * ADR-003 Passive View: Right Tabbed Sidebar (`台本 · ネーム` / `注釈ピン` / `コマ検査 · 履歴`).
 *
 * - `台本 · ネーム`: このページの Fountain 原作脚本抜粋（柱・ト書き・セリフ）＋コマ別ネーム構成、
 *   および全話脚本タイムライン（クリックで該当ページへ即ジャンプ）。
 * - `注釈ピン`: 現在ページおよび全話の未解決注釈ピン一覧。クリックでページ上の注釈カードを開く。
 * - `コマ検査 · 履歴`: 選択コマ属性・ぶち抜き切替・2D ポーン・SAM3 救済マスク（インライン入力）・
 *   Slot Revisions（サムネイル付き比較・親子ロールバック）。
 */
import type { CorHandler } from "../core/cor";
import { createHtmlEl, type PassiveView } from "../core/passiveView";
import type {
  InspectorTab,
  InteractionTool,
  RootHsmEvent,
  ScriptScope,
} from "../hsm/rootMachine";
import {
  iconCheck,
  iconLayers,
  iconPin,
  iconScript,
  iconSparkle,
  iconTrash,
} from "../icons";
import type { PageRecord, ProjectSnapshot } from "../../shared/commands";
import type { Revision } from "../../shared/domain";
import type { ProjectScriptIndex } from "../../shared/pageScriptView";
import { collectIndexedPagePins } from "./miniPageSvg";

export interface InspectorViewParams {
  snapshot: ProjectSnapshot | null;
  page: PageRecord | null;
  scriptIndex: ProjectScriptIndex | null;
  revisionImageUrls: Readonly<Record<string, string>>;
  selectedPanelId: string | null;
  selectedPawnId: string | null;
  activePinId: string | null;
  tool: InteractionTool;
  inspectorTab: InspectorTab;
  scriptScope: ScriptScope;
  rescueStrokeCount: number;
  getRescueMaskBase64: () => string;
}

export function buildInspectorRenderKey(params: InspectorViewParams): string {
  const { snapshot, page } = params;
  if (!snapshot || !page) {
    return `empty|${params.inspectorTab}|${params.scriptScope}`;
  }
  const pagesSig = snapshot.pages
    .map((pg) => {
      const openPins = pg.spec.panels.reduce(
        (sum, p) => sum + p.feedbackPins.filter((pin) => !pin.resolved).length,
        0,
      );
      return `${pg.id}:${pg.pageNumber}:${pg.version}:${openPins}`;
    })
    .join(",");
  const selectedPanel = page.spec.panels.find(
    (p) => p.id === params.selectedPanelId,
  );
  const panelSig = selectedPanel
    ? `${selectedPanel.id}:${selectedPanel.slotId ?? ""}:${selectedPanel.protrusion ? "1" : "0"}:${selectedPanel.subjects
        .map((s) => `${s.id}:${s.facing}:${s.allowBreakout ? "1" : "0"}`)
        .join(",")}`
    : "";
  const slot = selectedPanel?.slotId
    ? snapshot.slots.find((s) => s.id === selectedPanel.slotId)
    : undefined;
  const revSig = selectedPanel?.slotId
    ? snapshot.revisions
        .filter((r) => r.slotId === selectedPanel.slotId)
        .map(
          (r) =>
            `${r.id}:${r.isActive ? "1" : "0"}:${r.auditScore ?? ""}:${params.revisionImageUrls[r.id] ?? ""}`,
        )
        .join(",")
    : "";
  return [
    snapshot.project.id,
    snapshot.project.updatedAt,
    page.id,
    String(page.version),
    params.inspectorTab,
    params.scriptScope,
    params.selectedPanelId ?? "",
    params.selectedPawnId ?? "",
    params.activePinId ?? "",
    params.tool,
    String(params.rescueStrokeCount),
    pagesSig,
    panelSig,
    slot?.status ?? "",
    revSig,
  ].join("|");
}

export class InspectorView implements PassiveView<InspectorViewParams> {
  readonly el: HTMLElement;
  private readonly tabButtons = new Map<InspectorTab, HTMLButtonElement>();
  private readonly scrollEl: HTMLDivElement;
  private rescuePromptDraft = "Fix anatomical detail";
  private lastRenderKey = "";
  private lastScrollContextKey = "";
  private lastPinsBadgeCount = -1;

  constructor(private readonly emitRoot: CorHandler<RootHsmEvent>) {
    this.el = createHtmlEl("aside", {
      class: "gm-inspector",
      "aria-label": "台本・注釈・インスペクタ",
    });

    const tabBar = createHtmlEl("div", {
      class: "gm-sidebar-tabs",
      role: "tablist",
    });
    const tabs: Array<{
      id: InspectorTab;
      label: string;
      icon: () => string;
    }> = [
      { id: "script", label: "台本・ネーム", icon: iconScript },
      { id: "pins", label: "注釈ピン", icon: iconPin },
      { id: "panel", label: "コマ検査", icon: iconLayers },
    ];
    for (const t of tabs) {
      const btn = createHtmlEl("button", {
        class: "gm-sidebar-tab",
        type: "button",
        role: "tab",
      });
      btn.innerHTML = `${t.icon()}<span>${t.label}</span>`;
      btn.addEventListener("click", () => {
        this.emitRoot({ type: "SET_INSPECTOR_TAB", tab: t.id });
      });
      this.tabButtons.set(t.id, btn);
      tabBar.appendChild(btn);
    }

    this.scrollEl = createHtmlEl("div", { class: "gm-sidebar-scroll" });
    this.el.append(tabBar, this.scrollEl);
  }

  private renderScriptTab(params: InspectorViewParams): void {
    const { snapshot, page, scriptIndex } = params;
    if (!snapshot || !page || !scriptIndex) {
      this.scrollEl.appendChild(
        createHtmlEl(
          "p",
          { class: "gm-muted" },
          "プロジェクトとページを選択すると台本が表示されます。",
        ),
      );
      return;
    }

    const slice = scriptIndex.byPageId[page.id];

    // Scope switcher + StorySection Banner
    const topCard = createHtmlEl("section", { class: "gm-card" });
    const head = createHtmlEl("div", { class: "gm-card-head" });
    head.appendChild(
      createHtmlEl("span", { class: "gm-section-kicker" }, "SCRIPT & NAME"),
    );
    const scopeSeg = createHtmlEl("div", { class: "gm-segment-group" });
    const pageScopeBtn = createHtmlEl(
      "button",
      {
        class: `gm-segment-btn${params.scriptScope === "page" ? " active" : ""}`,
        type: "button",
      },
      "このページ",
    );
    pageScopeBtn.addEventListener("click", () => {
      this.emitRoot({ type: "SET_SCRIPT_SCOPE", scope: "page" });
    });
    const epScopeBtn = createHtmlEl(
      "button",
      {
        class: `gm-segment-btn${params.scriptScope === "episode" ? " active" : ""}`,
        type: "button",
      },
      "全話一覧",
    );
    epScopeBtn.addEventListener("click", () => {
      this.emitRoot({ type: "SET_SCRIPT_SCOPE", scope: "episode" });
    });
    scopeSeg.append(pageScopeBtn, epScopeBtn);
    head.appendChild(scopeSeg);
    topCard.appendChild(head);

    if (slice?.storySection) {
      const banner = createHtmlEl("div", {
        class: "gm-script-section-banner",
      });
      banner.appendChild(
        createHtmlEl(
          "div",
          { class: "gm-script-section-title" },
          `#${slice.storySection.orderIndex + 1} ${slice.storySection.title}`,
        ),
      );
      banner.appendChild(
        createHtmlEl(
          "div",
          { class: "gm-script-section-sub" },
          [slice.storySection.locationTag, slice.storySection.timeOfDayTag]
            .filter(Boolean)
            .join(" · "),
        ),
      );
      topCard.appendChild(banner);
    }
    this.scrollEl.appendChild(topCard);

    if (params.scriptScope === "episode") {
      this.renderEpisodeTimeline(scriptIndex, page.id);
      return;
    }

    // 1. Fountain screenplay excerpt for THIS page
    if (slice && slice.fountainExcerpts.length > 0) {
      const fCard = createHtmlEl("section", { class: "gm-card" });
      const fHead = createHtmlEl("div", { class: "gm-card-head" });
      fHead.appendChild(
        createHtmlEl("h3", {}, `原作脚本（P${page.pageNumber} 該当区間）`),
      );
      fHead.appendChild(
        createHtmlEl("span", { class: "gm-tag gm-tag-accent" }, "Fountain"),
      );
      fCard.appendChild(fHead);

      for (const excerpt of slice.fountainExcerpts) {
        const sceneBox = createHtmlEl("div", { class: "gm-fountain-scene" });
        const headingEl = createHtmlEl("div", {
          class: "gm-fountain-heading",
        });
        headingEl.textContent =
          excerpt.heading || `SCENE ${excerpt.sceneIndex + 1}`;
        sceneBox.appendChild(headingEl);

        for (const block of excerpt.blocks) {
          const el = block.element;
          if (el.type === "dialogue") {
            const dlg = createHtmlEl("div", { class: "gm-fountain-dialogue" });
            const sp = createHtmlEl("div", { class: "gm-fountain-speaker" });
            sp.appendChild(document.createTextNode(el.speaker));
            if (el.parenthetical) {
              sp.appendChild(
                createHtmlEl(
                  "span",
                  { class: "gm-fountain-paren" },
                  `(${el.parenthetical})`,
                ),
              );
            }
            const txt = createHtmlEl(
              "div",
              { class: "gm-fountain-text" },
              el.text,
            );
            dlg.append(sp, txt);
            sceneBox.appendChild(dlg);
          } else if (el.type === "action") {
            sceneBox.appendChild(
              createHtmlEl("div", { class: "gm-fountain-action" }, el.text),
            );
          } else if (el.type === "transition") {
            sceneBox.appendChild(
              createHtmlEl("div", { class: "gm-fountain-transition" }, el.text),
            );
          } else if (el.type === "section" || el.type === "synopsis") {
            sceneBox.appendChild(
              createHtmlEl("div", { class: "gm-muted" }, el.text),
            );
          }
        }
        fCard.appendChild(sceneBox);
      }
      this.scrollEl.appendChild(fCard);
    } else if (!scriptIndex.hasFountainSource) {
      const emptyCard = createHtmlEl("section", { class: "gm-card" });
      emptyCard.appendChild(
        createHtmlEl(
          "p",
          { class: "gm-muted" },
          "このプロジェクトには .fountain 脚本ソースが未登録です。下にコマ別の演出・セリフ構成を表示しています。",
        ),
      );
      this.scrollEl.appendChild(emptyCard);
    }

    // 2. Panel-by-panel storyboard & dialogue breakdown (`#1..#N`)
    if (slice) {
      const pCard = createHtmlEl("section", { class: "gm-card" });
      const pHead = createHtmlEl("div", { class: "gm-card-head" });
      pHead.appendChild(
        createHtmlEl(
          "h3",
          {},
          `コマ別ネーム・台詞 (${slice.panels.length}コマ)`,
        ),
      );
      pHead.appendChild(
        createHtmlEl("span", { class: "gm-tag" }, slice.presetTitle),
      );
      pCard.appendChild(pHead);

      for (const panel of slice.panels) {
        const isSel = panel.panelId === params.selectedPanelId;
        const card = createHtmlEl("button", {
          class: `gm-script-panel-card${isSel ? " active" : ""}`,
          type: "button",
        });
        card.addEventListener("mousedown", (ev) => {
          if (ev.button === 0) ev.preventDefault();
        });
        card.addEventListener("click", () => {
          this.emitRoot({ type: "SELECT_PANEL", panelId: panel.panelId });
        });

        const ph = createHtmlEl("div", { class: "gm-script-panel-head" });
        ph.appendChild(
          createHtmlEl(
            "span",
            { class: "gm-script-panel-order" },
            `#${panel.order} ${panel.panelId}`,
          ),
        );
        const badges = createHtmlEl("div", { class: "gm-btn-row" });
        if (panel.shotScale) {
          badges.appendChild(
            createHtmlEl("span", { class: "gm-tag" }, panel.shotScale),
          );
        }
        badges.appendChild(
          createHtmlEl("span", { class: "gm-tag" }, panel.backgroundMode),
        );
        if (panel.protrusionEdges.length > 0) {
          badges.appendChild(
            createHtmlEl(
              "span",
              { class: "gm-tag gm-tag-accent" },
              `ぶち抜き:${panel.protrusionEdges.join("+")}`,
            ),
          );
        }
        ph.appendChild(badges);
        card.appendChild(ph);

        if (panel.viewTag) {
          card.appendChild(
            createHtmlEl(
              "div",
              { class: "gm-script-panel-dir" },
              panel.viewTag,
            ),
          );
        }
        if (panel.subjects.length > 0) {
          const castNames = panel.subjects
            .map((s) => `${s.castName}(${s.facing})`)
            .join(" / ");
          card.appendChild(
            createHtmlEl(
              "div",
              { class: "gm-muted gm-mono" },
              `登場: ${castNames}`,
            ),
          );
        }

        for (const b of panel.balloons) {
          const row = createHtmlEl("div", { class: "gm-script-dialogue-row" });
          if (b.speaker) {
            row.appendChild(createHtmlEl("strong", {}, `${b.speaker}:`));
          }
          row.appendChild(createHtmlEl("span", {}, b.plainText));
          card.appendChild(row);
        }

        if (panel.sfx.length > 0) {
          const sfxRow = createHtmlEl("div", { class: "gm-btn-row" });
          for (const s of panel.sfx) {
            sfxRow.appendChild(
              createHtmlEl(
                "span",
                { class: "gm-tag gm-tag-accent" },
                `SFX: ${s.text}`,
              ),
            );
          }
          card.appendChild(sfxRow);
        }

        pCard.appendChild(card);
      }

      if (slice.unassignedBalloons.length > 0) {
        pCard.appendChild(
          createHtmlEl(
            "span",
            { class: "gm-section-kicker" },
            "ページ共通・枠外セリフ",
          ),
        );
        for (const b of slice.unassignedBalloons) {
          const row = createHtmlEl("div", { class: "gm-script-dialogue-row" });
          if (b.speaker) {
            row.appendChild(createHtmlEl("strong", {}, `${b.speaker}:`));
          }
          row.appendChild(createHtmlEl("span", {}, b.plainText));
          pCard.appendChild(row);
        }
      }

      this.scrollEl.appendChild(pCard);
    }
  }

  private renderEpisodeTimeline(
    scriptIndex: ProjectScriptIndex,
    activePageId: string,
  ): void {
    if (scriptIndex.scenes.length === 0) {
      this.scrollEl.appendChild(
        createHtmlEl(
          "p",
          { class: "gm-muted" },
          "Fountain 脚本のシーンが見つかりません。",
        ),
      );
      return;
    }

    for (const scene of scriptIndex.scenes) {
      const containsActive = scene.pageIds.includes(activePageId);
      const wrap = createHtmlEl("section", {
        class: `gm-timeline-scene${containsActive ? " current" : ""}`,
      });
      const headBtn = createHtmlEl("button", {
        class: "gm-timeline-scene-btn",
        type: "button",
      });
      headBtn.appendChild(
        createHtmlEl(
          "span",
          {},
          `${scene.sceneIndex + 1}. ${scene.heading || "(無題シーン)"}`,
        ),
      );
      if (scene.pageRangeLabel) {
        headBtn.appendChild(
          createHtmlEl(
            "span",
            {
              class: `gm-tag${containsActive ? " gm-tag-accent" : ""}`,
            },
            scene.pageRangeLabel,
          ),
        );
      }
      headBtn.addEventListener("click", () => {
        const firstPageId = scene.pageIds[0];
        if (firstPageId) {
          this.emitRoot({ type: "SELECT_PAGE", pageId: firstPageId });
        }
      });
      wrap.appendChild(headBtn);

      const body = createHtmlEl("div", { class: "gm-timeline-scene-body" });
      for (const block of scene.blocks) {
        const isCur = block.pageId === activePageId;
        const row = createHtmlEl("button", {
          class: `gm-timeline-block${isCur ? " current" : ""}`,
          type: "button",
        });
        row.disabled = !block.pageId;
        if (block.pageNumber !== null) {
          row.appendChild(
            createHtmlEl(
              "span",
              { class: `gm-tag${isCur ? " gm-tag-accent" : ""}` },
              `P${block.pageNumber}`,
            ),
          );
        }
        const preview =
          block.element.type === "dialogue"
            ? `${block.element.speaker}: 「${block.element.text.slice(0, 38)}」`
            : block.element.text.slice(0, 44);
        row.appendChild(createHtmlEl("span", {}, preview));
        if (block.pageId) {
          const targetPageId = block.pageId;
          row.addEventListener("click", () => {
            this.emitRoot({ type: "SELECT_PAGE", pageId: targetPageId });
          });
        }
        body.appendChild(row);
      }
      wrap.appendChild(body);
      this.scrollEl.appendChild(wrap);
    }
  }

  private renderPinsTab(params: InspectorViewParams): void {
    const { snapshot, page } = params;
    if (!snapshot || !page) return;

    const guideCard = createHtmlEl("section", { class: "gm-card" });
    const head = createHtmlEl("div", { class: "gm-card-head" });
    head.appendChild(
      createHtmlEl("h3", {}, `P${page.pageNumber} のページ上注釈`),
    );
    const pinToolBtn = createHtmlEl("button", {
      class: `gm-btn gm-btn-xs${params.tool === "pin" ? " gm-btn-primary" : ""}`,
      type: "button",
    });
    pinToolBtn.innerHTML = `${iconPin()}${params.tool === "pin" ? "注釈モード中" : "注釈ピンを追加"}`;
    pinToolBtn.addEventListener("click", () => {
      this.emitRoot({ type: "SELECT_TOOL", tool: "pin" });
    });
    head.appendChild(pinToolBtn);
    guideCard.appendChild(head);
    guideCard.appendChild(
      createHtmlEl(
        "p",
        { class: "gm-muted" },
        "注釈ピンツール（または Shift+ドラッグ／クリック）で、漫画ページ上の気になる箇所に直接ポイントや範囲枠を描いてコメントを残せます。",
      ),
    );
    this.scrollEl.appendChild(guideCard);

    const pins = collectIndexedPagePins(page.spec);
    if (pins.length === 0) {
      const empty = createHtmlEl("section", { class: "gm-card" });
      empty.appendChild(
        createHtmlEl(
          "p",
          { class: "gm-muted" },
          "このページにはまだ注釈ピンがありません。",
        ),
      );
      this.scrollEl.appendChild(empty);
    } else {
      const listCard = createHtmlEl("section", { class: "gm-card" });
      for (const item of pins) {
        const { pin, panelId, panelOrder, index } = item;
        const isActive = params.activePinId === pin.id;
        const row = createHtmlEl("div", {
          class: `gm-pin-list-card${isActive ? " active" : ""}${pin.resolved ? " resolved" : ""}`,
        });
        row.addEventListener("click", () => {
          this.emitRoot({
            type: "OPEN_EXISTING_PIN",
            panelId,
            pinId: pin.id,
          });
        });

        const top = createHtmlEl("div", { class: "gm-card-head" });
        const tags = createHtmlEl("div", { class: "gm-btn-row" });
        tags.appendChild(
          createHtmlEl(
            "span",
            {
              class: `gm-tag ${pin.resolved ? "gm-tag-good" : "gm-tag-danger"}`,
            },
            pin.resolved ? `#${index} 解決済` : `#${index} 未解決`,
          ),
        );
        tags.appendChild(
          createHtmlEl("span", { class: "gm-tag" }, `コマ#${panelOrder}`),
        );
        if (pin.targetNoun) {
          tags.appendChild(
            createHtmlEl(
              "span",
              { class: "gm-tag gm-tag-accent" },
              pin.targetNoun,
            ),
          );
        }
        if (pin.region) {
          tags.appendChild(
            createHtmlEl("span", { class: "gm-tag" }, "範囲指定"),
          );
        }
        top.appendChild(tags);

        const bodyText = createHtmlEl("div", {}, pin.instruction);

        const actions = createHtmlEl("div", { class: "gm-btn-row" });
        const toggleBtn = createHtmlEl("button", {
          class: "gm-btn gm-btn-xs",
          type: "button",
        });
        toggleBtn.innerHTML = `${iconCheck()}${pin.resolved ? "未解決へ" : "解決済"}`;
        toggleBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this.emitRoot({
            type: "TOGGLE_RESOLVE_FEEDBACK_PIN",
            panelId,
            pinId: pin.id,
            resolved: !pin.resolved,
          });
        });

        const genBtn = createHtmlEl("button", {
          class: "gm-btn gm-btn-xs",
          type: "button",
          title: "このコマを再生成・SAM3 修復",
        });
        genBtn.innerHTML = `${iconSparkle()}コマ修復`;
        genBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this.emitRoot({
            type: "TRIGGER_GENERATE_PANEL",
            panelId,
            compare: false,
          });
        });

        const delBtn = createHtmlEl("button", {
          class: "gm-btn gm-btn-xs gm-btn-danger",
          type: "button",
        });
        delBtn.innerHTML = `${iconTrash()}削除`;
        delBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this.emitRoot({
            type: "DELETE_FEEDBACK_PIN",
            panelId,
            pinId: pin.id,
          });
        });
        actions.append(toggleBtn, genBtn, delBtn);

        row.append(top, bodyText, actions);
        listCard.appendChild(row);
      }
      this.scrollEl.appendChild(listCard);
    }

    // Episode-wide pages with open critique pins
    const otherPagesWithPins = snapshot.pages
      .map((pg) => ({
        page: pg,
        openCount: pg.spec.panels.reduce(
          (sum, p) =>
            sum + p.feedbackPins.filter((pin) => !pin.resolved).length,
          0,
        ),
      }))
      .filter((entry) => entry.openCount > 0 && entry.page.id !== page.id);

    if (otherPagesWithPins.length > 0) {
      const epCard = createHtmlEl("section", { class: "gm-card" });
      epCard.appendChild(
        createHtmlEl("h3", {}, "他ページの未解決注釈へジャンプ"),
      );
      const chips = createHtmlEl("div", { class: "gm-btn-row" });
      for (const entry of otherPagesWithPins) {
        const jumpBtn = createHtmlEl(
          "button",
          { class: "gm-btn gm-btn-xs", type: "button" },
          `P${entry.page.pageNumber} (${entry.openCount}件)`,
        );
        jumpBtn.addEventListener("click", () => {
          this.emitRoot({ type: "SELECT_PAGE", pageId: entry.page.id });
        });
        chips.appendChild(jumpBtn);
      }
      epCard.appendChild(chips);
      this.scrollEl.appendChild(epCard);
    }
  }

  private renderPanelTab(params: InspectorViewParams): void {
    const { snapshot, page } = params;
    if (!snapshot || !page) return;

    const panel = page.spec.panels.find((p) => p.id === params.selectedPanelId);
    if (!panel) {
      this.scrollEl.appendChild(
        createHtmlEl(
          "p",
          { class: "gm-muted" },
          "ステージ上のコマをクリックして選択してください。",
        ),
      );
      return;
    }

    // 1. Panel Header & Protrusion Toggle
    const panelSec = createHtmlEl("section", { class: "gm-card" });
    const head = createHtmlEl("div", { class: "gm-card-head" });
    head.appendChild(
      createHtmlEl("h3", {}, `Panel #${panel.order}: ${panel.id}`),
    );
    head.appendChild(
      createHtmlEl(
        "span",
        { class: "gm-tag" },
        `${panel.shotScale ?? "auto"} · ${panel.backgroundMode}`,
      ),
    );
    panelSec.appendChild(head);
    panelSec.appendChild(
      createHtmlEl(
        "div",
        { class: "gm-kv gm-mono" },
        `slotId: ${panel.slotId ?? "(unassigned)"}`,
      ),
    );

    const protBtn = createHtmlEl(
      "button",
      { class: "gm-btn gm-btn-xs", type: "button" },
      panel.protrusion
        ? "ぶち抜き (protrusion) を解除"
        : "上辺ぶち抜き (protrusion) を有効化",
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
    this.scrollEl.appendChild(panelSec);

    // 2. SAM3 Rescue Mask Controls (inline input, ZERO window.prompt!)
    if (params.tool === "mask" || params.rescueStrokeCount > 0) {
      const maskSec = createHtmlEl("section", { class: "gm-card" });
      maskSec.appendChild(
        createHtmlEl(
          "h3",
          {},
          `SAM3 救済マスク (${params.rescueStrokeCount} ストローク)`,
        ),
      );
      const promptInput = createHtmlEl("input", {
        type: "text",
        value: this.rescuePromptDraft,
        placeholder: "Inpaint 修正プロンプトを入力…",
      });
      promptInput.addEventListener("input", () => {
        this.rescuePromptDraft = promptInput.value;
      });
      const row = createHtmlEl("div", { class: "gm-btn-row" });
      const clearBtn = createHtmlEl(
        "button",
        { class: "gm-btn gm-btn-xs", type: "button" },
        "マスク消去",
      );
      clearBtn.addEventListener("click", () => {
        this.emitRoot({ type: "CLEAR_RESCUE_MASK" });
      });
      const submitBtn = createHtmlEl(
        "button",
        { class: "gm-btn gm-btn-xs gm-btn-primary", type: "button" },
        "救済 Inpaint 実行",
      );
      submitBtn.addEventListener("click", () => {
        const instruction = promptInput.value.trim();
        if (!instruction) return;
        this.emitRoot({
          type: "COMMIT_RESCUE_MASK",
          panelId: panel.id,
          instruction,
          maskPngBase64: params.getRescueMaskBase64(),
        });
      });
      row.append(clearBtn, submitBtn);
      maskSec.append(promptInput, row);
      this.scrollEl.appendChild(maskSec);
    }

    // 3. 2D Stage Pawns
    const pawnSec = createHtmlEl("section", { class: "gm-card" });
    pawnSec.appendChild(
      createHtmlEl("h3", {}, `2D ステージポーン (${panel.subjects.length})`),
    );
    if (panel.subjects.length === 0) {
      pawnSec.appendChild(
        createHtmlEl("p", { class: "gm-muted" }, "ポーン未配置"),
      );
    } else {
      for (const pawn of panel.subjects) {
        const item = createHtmlEl("div", {
          class: `gm-list-item${pawn.id === params.selectedPawnId ? " active" : ""}`,
        });
        item.textContent = `${pawn.castId} (${pawn.variantId}) · ${pawn.facing}${pawn.allowBreakout ? " · breakout" : ""}`;
        item.addEventListener("click", () => {
          this.emitRoot({
            type: "SELECT_PAWN",
            panelId: panel.id,
            pawnId: pawn.id,
          });
        });
        pawnSec.appendChild(item);
      }
    }
    this.scrollEl.appendChild(pawnSec);

    // 4. Slot Revisions (with thumbnail preview & parent-child rollback)
    const revSec = createHtmlEl("section", { class: "gm-card" });
    const slot = snapshot.slots.find((s) => s.id === panel.slotId);
    const revisions: Revision[] = panel.slotId
      ? snapshot.revisions.filter((r) => r.slotId === panel.slotId)
      : [];
    const revHead = createHtmlEl("div", { class: "gm-card-head" });
    revHead.appendChild(
      createHtmlEl("h3", {}, `Slot Revisions (${revisions.length})`),
    );
    revHead.appendChild(
      createHtmlEl("span", { class: "gm-tag" }, slot?.status ?? "draft"),
    );
    revSec.appendChild(revHead);

    if (revisions.length === 0) {
      revSec.appendChild(
        createHtmlEl("p", { class: "gm-muted" }, "まだ生成履歴がありません。"),
      );
    } else {
      for (const rev of revisions) {
        const row = createHtmlEl("div", {
          class: `gm-rev-row${rev.isActive ? " active" : ""}`,
        });
        const thumbUrl = params.revisionImageUrls[rev.id];
        if (thumbUrl) {
          row.appendChild(
            createHtmlEl("img", {
              class: "gm-rev-thumb",
              src: thumbUrl,
              alt: rev.id,
              loading: "lazy",
            }),
          );
        } else {
          row.appendChild(createHtmlEl("div", { class: "gm-rev-thumb" }));
        }

        const meta = createHtmlEl("div", { class: "gm-rev-meta" });
        const scoreText =
          rev.auditScore !== null
            ? `score=${rev.auditScore.toFixed(2)}`
            : "unscored";
        meta.appendChild(
          createHtmlEl(
            "span",
            { class: "gm-rev-id" },
            `${rev.isActive ? "★ " : ""}${rev.id}`,
          ),
        );
        meta.appendChild(
          createHtmlEl(
            "span",
            { class: "gm-rev-sub" },
            `${rev.kind} · ${scoreText}${rev.parentId ? ` ← ${rev.parentId.slice(0, 12)}` : ""}`,
          ),
        );
        row.appendChild(meta);

        if (!rev.isActive && panel.slotId) {
          const btn = createHtmlEl(
            "button",
            { class: "gm-btn gm-btn-xs", type: "button" },
            "採用",
          );
          btn.addEventListener("click", () => {
            this.emitRoot({
              type: "ACTIVATE_REVISION",
              slotId: panel.slotId!,
              revisionId: rev.id,
            });
          });
          row.appendChild(btn);
        } else {
          row.appendChild(
            createHtmlEl("span", { class: "gm-tag gm-tag-accent" }, "採用中"),
          );
        }
        revSec.appendChild(row);
      }
    }
    this.scrollEl.appendChild(revSec);
  }

  update(params: InspectorViewParams): void {
    const pinCount = params.page
      ? params.page.spec.panels.reduce(
          (sum, p) => sum + p.feedbackPins.length,
          0,
        )
      : 0;

    for (const [id, btn] of this.tabButtons) {
      const isActive = id === params.inspectorTab;
      btn.classList.toggle("active", isActive);
      btn.setAttribute("aria-selected", isActive ? "true" : "false");
      if (id === "pins" && this.lastPinsBadgeCount !== pinCount) {
        this.lastPinsBadgeCount = pinCount;
        btn.innerHTML = `${iconPin()}<span>注釈ピン${pinCount > 0 ? ` (${pinCount})` : ""}</span>`;
      }
    }

    const renderKey = buildInspectorRenderKey(params);
    if (renderKey === this.lastRenderKey) {
      return;
    }

    const scrollContextKey = `${params.snapshot?.project.id ?? ""}:${params.inspectorTab}:${
      params.inspectorTab === "script" && params.scriptScope === "episode"
        ? "episode"
        : (params.page?.id ?? "")
    }`;
    const preserveScroll = scrollContextKey === this.lastScrollContextKey;
    const prevScrollTop = this.scrollEl.scrollTop;

    this.scrollEl.innerHTML = "";
    if (!params.snapshot || !params.page) {
      this.scrollEl.appendChild(
        createHtmlEl(
          "p",
          { class: "gm-muted" },
          "プロジェクトとページを選択してください。",
        ),
      );
      this.lastRenderKey = renderKey;
      this.lastScrollContextKey = scrollContextKey;
      this.scrollEl.scrollTop = 0;
      return;
    }

    if (params.inspectorTab === "script") {
      this.renderScriptTab(params);
    } else if (params.inspectorTab === "pins") {
      this.renderPinsTab(params);
    } else {
      this.renderPanelTab(params);
    }

    this.lastRenderKey = renderKey;
    this.lastScrollContextKey = scrollContextKey;
    this.scrollEl.scrollTop = preserveScroll ? prevScrollTop : 0;
  }

  destroy(): void {
    this.el.remove();
  }
}
