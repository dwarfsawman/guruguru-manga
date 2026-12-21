/**
 * Phase 7 写植・吹き出し配置のハイブリッド監査（決定論的 3 ゾーン幾何ゲート → JEV Before/After 2 枚比較）:
 *
 * 1. 全コマに対し 0 円の決定論的幾何チェック（`evaluatePageLetteringGeometry`）を実行する。
 *    - 読み順逆流・SFX 重複・過密占有率（`red` >= 48%）を即時レポート。
 * 2. 緩やかな 3 ゾーン判定（`red` / `yellow` / `green`）により、`mode: "gated"`（既定）時は
 *    明白に余裕のある `green` コマへの API 呼び出しをスキップし、グレーゾーンや警告付きコマ・
 *    複数キャラ話者誤認リスクコマだけを JEV / DecisionProvider へ送る。
 * 3. 視覚監査は「吹き出し前の元原画（Image 1）」＋「吹き出し後の完成コマ（Image 2）」の 2 枚比較で行い、
 *    SAM3 検出漏れやメカ頭部・ポーン位置ズレによる顔/頭部隠蔽、絵の過密埋没、複数キャラ話者誤認、
 *    脚本順ベースの読み順逆流セーフティネットを 1 リクエストバッチで一括判定する。
 */
import { existsSync } from "node:fs";
import {
  evaluatePageLetteringGeometry,
  type PanelLetteringGeometryReport,
  type PanelLetteringThresholds,
} from "../shared/letteringQuality";
import { panelBounds } from "../shared/pageLayout";
import type {
  SpecBalloonV04,
  SpecPanelV04,
  SpecPreflightDiagnostic,
} from "../shared/specV04";
import { NotFoundError } from "./commandEngine";
import type { MangaStore } from "./db";
import { exportPagePngBytes } from "./exportService";
import { resolveProjectAssetPath } from "./generationPipeline";
import { cropPngRect } from "./pngMaskStats";
import { compareDecisionProviders } from "./providers/registry";
import type {
  DecisionBatchResponse,
  DecisionCompareResult,
  DecisionImageInput,
  DecisionModelId,
  DecisionProvider,
  DecisionQuestion,
  ImageGenerationProvider,
} from "./providers/types";

export type LetteringAuditMode = "gated" | "all";

export interface LetteringVisualIssue {
  code:
    | "visual-face-occlusion"
    | "visual-art-over-occluded"
    | "visual-reading-order-reversal"
    | "visual-speaker-misattribution";
  severity: "warning" | "error";
  panelId: string;
  probability: number;
  message: string;
  hint: string;
}

export interface PanelLetteringVisualAudit {
  evaluated: boolean;
  skippedReason?: string;
  usedBeforeAfterComparison: boolean;
  model?: DecisionModelId;
  latencyMs?: number;
  scores?: {
    hidesFaceOrHead: number;
    artOverOccluded: number;
    balanceScore: number;
    readingOrderReversesUpward?: number;
    wrongSpeakerVisual?: number;
  };
  issues: LetteringVisualIssue[];
  comparison?: DecisionCompareResult;
}

export interface PanelLetteringAuditEntry {
  panelId: string;
  panelOrder: number;
  geometry: PanelLetteringGeometryReport;
  visual: PanelLetteringVisualAudit;
  passed: boolean;
}

export interface PageLetteringAuditDependencies {
  store: MangaStore;
  imageProvider: ImageGenerationProvider;
  primaryDecisionProvider: DecisionProvider;
  secondaryDecisionProvider?: DecisionProvider;
  compositorBinPath?: string | null;
}

export interface PageLetteringAuditOptions {
  projectId: string;
  pageId: string;
  /** 単一コマのみ監査したい場合に指定。 */
  panelId?: string;
  /** `"gated"`（既定: 3 ゾーン幾何ゲート通過コマのみ JEV 実行）または `"all"`（吹き出しあり全コマ）。 */
  mode?: LetteringAuditMode;
  /** クリーン合成ページ PNG の横幅（既定 1200px）。 */
  widthPx?: number;
  decisionModel?: DecisionModelId;
  secondaryDecisionModel?: DecisionModelId;
  compare?: boolean;
  geometryThresholds?: Partial<PanelLetteringThresholds>;
  /** テスト用: レンダリング済みページ PNG を直接注入し合成を省略する。 */
  renderedPagePngBytes?: Uint8Array;
}

export interface PageLetteringAuditReport {
  projectId: string;
  pageId: string;
  mode: LetteringAuditMode;
  passed: boolean;
  summary: {
    panelsInspected: number;
    panelsWithBalloons: number;
    visualAuditsRun: number;
    visualAuditsSkipped: number;
    geometryReversalPanels: number;
    geometryOvercrowdedPanels: number;
    visualIssuePanels: number;
    redZonePanels: number;
    yellowZonePanels: number;
    greenZonePanels: number;
  };
  geometryDiagnostics: SpecPreflightDiagnostic[];
  visualIssues: LetteringVisualIssue[];
  panels: PanelLetteringAuditEntry[];
}

function describeHorizontalPosition(relX: number): string {
  if (relX < 0.36) return "left";
  if (relX > 0.64) return "right";
  return "center";
}

function buildPanelLetteringPromptContext(
  panel: SpecPanelV04,
  sortedBalloons: readonly SpecBalloonV04[],
  castNames: ReadonlyMap<string, string>,
  readingDirection: "rtl" | "ltr",
  hasBeforeImage: boolean,
): {
  textContext: string;
  includeReadingOrderCheck: boolean;
  includeSpeakerCheck: boolean;
} {
  const [px0, , px1] = panelBounds(panel.shape);
  const pw = Math.max(1e-4, px1 - px0);
  const dirLabel =
    readingDirection === "rtl"
      ? "Japanese right-to-left, top-to-bottom"
      : "left-to-right, top-to-bottom";

  const lines: string[] = [];
  if (hasBeforeImage) {
    lines.push(
      `Compare two versions of the same manga panel (reading order: ${dirLabel}):`,
      "- Image 1 (BEFORE): Raw artwork without speech bubbles or SFX.",
      "- Image 2 (AFTER): Final rendered panel with speech bubbles and SFX overlaid.",
    );
  } else {
    lines.push(
      `Inspect this rendered manga panel (reading order: ${dirLabel}) with speech bubbles and SFX overlaid.`,
    );
  }

  if (panel.subjects.length > 0) {
    lines.push("\nCharacters/subjects staged in this panel:");
    for (const s of panel.subjects) {
      const cx = ((s.bbox[0] + s.bbox[2]) * 0.5 - px0) / pw;
      const side = describeHorizontalPosition(cx);
      const displayName = castNames.get(s.castId) ?? s.castId;
      lines.push(
        `- ${displayName} (castId=${s.castId}) on the ${side.toUpperCase()} side (pose: ${s.poseNote || s.facing})`,
      );
    }
  }

  lines.push("\nIntended chronological dialogue order in this panel:");
  sortedBalloons.forEach((b, idx) => {
    const speakerName =
      b.speakerLabel ??
      (b.speakerCastId
        ? (castNames.get(b.speakerCastId) ?? b.speakerCastId)
        : "narration/off-screen");
    lines.push(`${idx + 1}. (${speakerName}) 「${b.text}」`);
  });

  const includeReadingOrderCheck = sortedBalloons.length >= 2;
  const includeSpeakerCheck =
    panel.subjects.length >= 2 &&
    sortedBalloons.some(
      (b) =>
        Boolean(b.speakerCastId) &&
        b.shape !== "caption" &&
        b.shape !== "roundRect",
    );

  return {
    textContext: lines.join("\n"),
    includeReadingOrderCheck,
    includeSpeakerCheck,
  };
}

function resolveBeforeArtBytes(
  store: MangaStore,
  projectId: string,
  slotId: string | null | undefined,
): Promise<Uint8Array | null> {
  if (!slotId) return Promise.resolve(null);
  const active = store.listRevisionsForSlot(slotId).find((r) => r.isActive);
  if (!active?.imagePath) return Promise.resolve(null);
  const fullPath = resolveProjectAssetPath(store, projectId, active.imagePath);
  if (!fullPath || !existsSync(fullPath)) return Promise.resolve(null);
  return Bun.file(fullPath)
    .bytes()
    .catch(() => null);
}

/**
 * Phase 7 写植・吹き出し配置ハイブリッド監査を実行する。
 * - `mode: "gated"`（既定）: 緩やかな幾何 3 ゾーンゲートを通過した `green` コマは API 呼び出しゼロでスキップし、
 *   `yellow` / `red` / 幾何警告あり / 複数キャラ話者誤認リスクコマのみ JEV 2 枚比較へ送る。
 * - `mode: "all"`: 吹き出しのある全コマを JEV 2 枚比較へ送る。
 */
export async function auditPageLettering(
  deps: PageLetteringAuditDependencies,
  opts: PageLetteringAuditOptions,
): Promise<PageLetteringAuditReport> {
  const project = deps.store.getProject(opts.projectId);
  if (!project) {
    throw new NotFoundError(`Project "${opts.projectId}" was not found`);
  }
  const page = deps.store.getPage(opts.projectId, opts.pageId);
  if (!page) {
    throw new NotFoundError(`Page "${opts.pageId}" was not found`);
  }
  const mode: LetteringAuditMode = opts.mode ?? "gated";
  const model = opts.decisionModel ?? deps.primaryDecisionProvider.defaultModel;
  const secondaryModel =
    opts.secondaryDecisionModel ?? deps.secondaryDecisionProvider?.defaultModel;

  const castNames = new Map(project.casts.map((c) => [c.id, c.name]));
  const geomPage = evaluatePageLetteringGeometry(
    page.spec,
    opts.geometryThresholds,
  );

  const targetPanels = opts.panelId
    ? page.spec.panels.filter((p) => p.id === opts.panelId)
    : page.spec.panels;
  if (opts.panelId && targetPanels.length === 0) {
    throw new NotFoundError(
      `Panel "${opts.panelId}" was not found on page "${opts.pageId}"`,
    );
  }

  const geomByPanelId = new Map(geomPage.panels.map((g) => [g.panelId, g]));

  const panelsNeedingVisual = targetPanels.filter((panel) => {
    const g = geomByPanelId.get(panel.id);
    if (!g || g.balloonCount === 0) return false;
    return mode === "all" ? true : g.needsVisualAudit;
  });

  // 視覚監査が必要なコマが 1 件以上ある場合のみ、クリーンページ PNG を 1 回レンダリングする
  let renderedPagePng: Uint8Array | null = null;
  let pageW = 0;
  let pageH = 0;
  if (panelsNeedingVisual.length > 0) {
    renderedPagePng =
      opts.renderedPagePngBytes ??
      (await exportPagePngBytes(
        {
          store: deps.store,
          imageProvider: deps.imageProvider,
          compositorBinPath: deps.compositorBinPath,
        },
        {
          projectId: opts.projectId,
          pageId: opts.pageId,
          widthPx: opts.widthPx ?? 1200,
          toneMode: "color",
        },
      ));
    const meta = await new Bun.Image(renderedPagePng).metadata();
    pageW = meta.width ?? 0;
    pageH = meta.height ?? 0;
  }

  const specH = Math.max(0.1, page.spec.page.height);
  const panelEntries: PanelLetteringAuditEntry[] = [];
  const allVisualIssues: LetteringVisualIssue[] = [];

  for (const panel of targetPanels) {
    const geom = geomByPanelId.get(panel.id)!;
    const panelBalloons = page.spec.balloons
      .filter((b) => b.panelId === panel.id)
      .sort((a, b) => a.order - b.order);

    const runVisual =
      geom.balloonCount > 0 && (mode === "all" || geom.needsVisualAudit);
    if (!runVisual || !renderedPagePng || pageW <= 0 || pageH <= 0) {
      const skippedReason =
        geom.balloonCount === 0 ? "no-balloons" : "passed-geometric-green-gate";
      const geomClean =
        geom.reversals.length === 0 &&
        !geom.overcrowded &&
        !geom.hasSfxOverlap &&
        !geom.hasBalloonOverlap &&
        !geom.hasTailSpeakerMismatch;
      panelEntries.push({
        panelId: panel.id,
        panelOrder: panel.order,
        geometry: geom,
        visual: {
          evaluated: false,
          skippedReason,
          usedBeforeAfterComparison: false,
          issues: [],
        },
        passed: geomClean,
      });
      continue;
    }

    // コマ矩形を切り出し（枠線やわずかな張り出しを含める 1.5% パディング）
    const [x0, y0, x1, y1] = panelBounds(panel.shape);
    const pad = 0.015;
    const px0 = Math.max(0, Math.floor((x0 - pad) * pageW));
    const py0 = Math.max(0, Math.floor(((y0 - pad) / specH) * pageH));
    const px1 = Math.min(pageW, Math.ceil((x1 + pad) * pageW));
    const py1 = Math.min(pageH, Math.ceil(((y1 + pad) / specH) * pageH));
    const afterPng = await cropPngRect(renderedPagePng, [
      px0,
      py0,
      Math.max(1, px1 - px0),
      Math.max(1, py1 - py0),
    ]);

    const beforeBytes = await resolveBeforeArtBytes(
      deps.store,
      opts.projectId,
      panel.slotId,
    );
    const hasBeforeImage = Boolean(beforeBytes && beforeBytes.byteLength > 0);
    const images: DecisionImageInput[] = [];
    if (hasBeforeImage && beforeBytes) {
      images.push({
        label: `before_raw_${panel.id}`,
        mimeType: "image/png",
        bytes: beforeBytes,
      });
    }
    images.push({
      label: `after_lettered_${panel.id}`,
      mimeType: "image/png",
      bytes: afterPng,
    });

    const { textContext, includeReadingOrderCheck, includeSpeakerCheck } =
      buildPanelLetteringPromptContext(
        panel,
        panelBalloons,
        castNames,
        page.spec.page.readingDirection,
        hasBeforeImage,
      );

    const questions: Record<string, DecisionQuestion> = {
      hides_face_or_head: {
        type: "noul",
        instructions: hasBeforeImage
          ? "Comparing Image 1 (before) and Image 2 (after), does any speech bubble or text box in Image 2 cover or hide a character's (or robot's) face or head that was visible in Image 1?"
          : "Does any speech bubble or text box noticeably cover or obscure a character's (or robot's) face or head?",
      },
      art_over_occluded: {
        type: "noul",
        instructions: hasBeforeImage
          ? "Comparing Image 1 (before) and Image 2 (after), do the speech bubbles and text boxes cover too much of the artwork or obscure key parts of the main subject?"
          : "Are the speech bubbles and text boxes excessively large or overcrowded in this panel, hiding too much of the artwork or main subject?",
      },
      balance_score: {
        type: "score",
        instructions: hasBeforeImage
          ? "Comparing Image 1 (before) and Image 2 (after), rate how well the speech bubble layout preserves the original artwork and focal subject."
          : "Rate the visual balance between speech bubbles/text and the underlying manga artwork in this panel.",
        rubricLevels: [
          "Severely buried: bubbles dominate the panel or cover the subject's head/focal area",
          "Over-occluded: noticeably too much artwork/subject is hidden by bubbles",
          "Acceptable: some artwork covered but focal subject and composition remain clear",
          "Well-preserved: bubbles sit cleanly in negative space without hurting the art",
        ],
      },
    };

    if (includeReadingOrderCheck) {
      questions.reading_order_reverses_upward = {
        type: "noul",
        instructions:
          "Following the intended chronological dialogue order (1 -> 2 -> ...), does the reader's gaze have to jump significantly UPWARD (bottom-to-top reversal) instead of flowing naturally? (Ignore minor height differences between side-by-side horizontal bubbles and normal vertical column wraps.)",
      };
    }

    if (includeSpeakerCheck) {
      questions.wrong_speaker_visual = {
        type: "noul",
        instructions:
          "Based on the characters' positions (left/right) and the intended speaker for each line, does any speech bubble visually look like it is spoken by the WRONG character (for example, sitting directly over another character without a tail toward the true speaker)?",
      };
    }

    let response: DecisionBatchResponse;
    let comparison: DecisionCompareResult | undefined;
    if (opts.compare && deps.secondaryDecisionProvider) {
      comparison = await compareDecisionProviders(
        { textContext, images, questions },
        { provider: deps.primaryDecisionProvider, model },
        {
          provider: deps.secondaryDecisionProvider,
          model: secondaryModel ?? deps.secondaryDecisionProvider.defaultModel,
        },
      );
      response = comparison.primary;
      deps.store.insertDecisionComparison({
        projectId: opts.projectId,
        slotId: panel.slotId ?? null,
        taskKind: "lettering-visual-audit",
        primaryModel: comparison.primary.model,
        secondaryModel: comparison.secondary.model,
        result: comparison,
      });
    } else {
      response = await deps.primaryDecisionProvider.evaluate({
        model,
        textContext,
        images,
        questions,
      });
    }

    const hidesFace =
      response.answers.hides_face_or_head?.type === "noul"
        ? response.answers.hides_face_or_head.yesProbability
        : 0;
    const artOverOccluded =
      response.answers.art_over_occluded?.type === "noul"
        ? response.answers.art_over_occluded.yesProbability
        : 0;
    const balanceScore =
      response.answers.balance_score?.type === "score"
        ? response.answers.balance_score.normalizedScore
        : 0.7;
    const readingUpward =
      response.answers.reading_order_reverses_upward?.type === "noul"
        ? response.answers.reading_order_reverses_upward.yesProbability
        : undefined;
    const wrongSpeaker =
      response.answers.wrong_speaker_visual?.type === "noul"
        ? response.answers.wrong_speaker_visual.yesProbability
        : undefined;

    const panelVisualIssues: LetteringVisualIssue[] = [];
    if (hidesFace >= 0.58) {
      panelVisualIssues.push({
        code: "visual-face-occlusion",
        severity: "warning",
        panelId: panel.id,
        probability: Number(hidesFace.toFixed(3)),
        message: `Panel "${panel.id}" speech bubbles appear to cover a character/mecha face or head (p=${hidesFace.toFixed(2)})`,
        hint: "Add or refine avoidZones around the actual face/head position, shrink fontSize, or move the balloon with preferredCenter.",
      });
    }
    if (artOverOccluded >= 0.6 || balanceScore <= 0.45) {
      panelVisualIssues.push({
        code: "visual-art-over-occluded",
        severity: "warning",
        panelId: panel.id,
        probability: Number(
          Math.max(artOverOccluded, 1 - balanceScore).toFixed(3),
        ),
        message: `Panel "${panel.id}" artwork is over-occluded by speech bubbles (occluded=${artOverOccluded.toFixed(2)}, balance=${balanceScore.toFixed(2)})`,
        hint: "Shrink fontSize (0.0165 -> 0.0145 -> 0.0125), shorten or split dialogue across panels, or select a larger panel preset.",
      });
    }
    if (readingUpward !== undefined && readingUpward >= 0.52) {
      panelVisualIssues.push({
        code: "visual-reading-order-reversal",
        severity: "warning",
        panelId: panel.id,
        probability: Number(readingUpward.toFixed(3)),
        message: `Panel "${panel.id}" visual speech bubble flow appears reversed bottom-to-top (p=${readingUpward.toFixed(2)})`,
        hint: "Re-run auto-balloons with smaller fontSize or explicit top-right to bottom-left preferredCenter hints.",
      });
    }
    if (wrongSpeaker !== undefined && wrongSpeaker >= 0.5) {
      panelVisualIssues.push({
        code: "visual-speaker-misattribution",
        severity: "warning",
        panelId: panel.id,
        probability: Number(wrongSpeaker.toFixed(3)),
        message: `Panel "${panel.id}" has a speech bubble that visually reads as belonging to the wrong speaker (p=${wrongSpeaker.toFixed(2)})`,
        hint: "Move the balloon closer to the true speaker via preferredCenter or ensure tail aiming points cleanly to the speaker.",
      });
    }

    allVisualIssues.push(...panelVisualIssues);
    const geomClean =
      geom.reversals.length === 0 &&
      !geom.overcrowded &&
      !geom.hasSfxOverlap &&
      !geom.hasBalloonOverlap &&
      !geom.hasTailSpeakerMismatch;
    const passed = geomClean && panelVisualIssues.length === 0;

    panelEntries.push({
      panelId: panel.id,
      panelOrder: panel.order,
      geometry: geom,
      visual: {
        evaluated: true,
        usedBeforeAfterComparison: hasBeforeImage,
        model: response.model,
        latencyMs: response.latencyMs,
        scores: {
          hidesFaceOrHead: Number(hidesFace.toFixed(3)),
          artOverOccluded: Number(artOverOccluded.toFixed(3)),
          balanceScore: Number(balanceScore.toFixed(3)),
          ...(readingUpward !== undefined
            ? { readingOrderReversesUpward: Number(readingUpward.toFixed(3)) }
            : {}),
          ...(wrongSpeaker !== undefined
            ? { wrongSpeakerVisual: Number(wrongSpeaker.toFixed(3)) }
            : {}),
        },
        issues: panelVisualIssues,
        ...(comparison ? { comparison } : {}),
      },
      passed,
    });
  }

  const targetPanelIds = new Set(targetPanels.map((p) => p.id));
  const filteredGeomDiagnostics = geomPage.diagnostics.filter((d) =>
    targetPanelIds.has(d.panelId),
  );
  const withBalloons = panelEntries.filter((p) => p.geometry.balloonCount > 0);

  return {
    projectId: opts.projectId,
    pageId: opts.pageId,
    mode,
    passed: panelEntries.every((p) => p.passed),
    summary: {
      panelsInspected: panelEntries.length,
      panelsWithBalloons: withBalloons.length,
      visualAuditsRun: panelEntries.filter((p) => p.visual.evaluated).length,
      visualAuditsSkipped: panelEntries.filter((p) => !p.visual.evaluated)
        .length,
      geometryReversalPanels: withBalloons.filter(
        (p) => p.geometry.reversals.length > 0,
      ).length,
      geometryOvercrowdedPanels: withBalloons.filter(
        (p) => p.geometry.overcrowded,
      ).length,
      visualIssuePanels: panelEntries.filter((p) => p.visual.issues.length > 0)
        .length,
      redZonePanels: withBalloons.filter(
        (p) => p.geometry.coverageZone === "red",
      ).length,
      yellowZonePanels: withBalloons.filter(
        (p) => p.geometry.coverageZone === "yellow",
      ).length,
      greenZonePanels: withBalloons.filter(
        (p) => p.geometry.coverageZone === "green",
      ).length,
    },
    geometryDiagnostics: filteredGeomDiagnostics,
    visualIssues: allVisualIssues,
    panels: panelEntries,
  };
}
