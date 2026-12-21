/**
 * ADR-007: プラガブル `DecisionProvider`（`gemini-decision-2` / `jev-1.16.0` / `--compare`）と
 * `SAM3` 直結自動修復ループ・非劣化ロールバック・有限停止・顔 BBox 吹き出し回避フィードバック。
 */
import type { Revision, RetryBudgetLimits, SlotStatus } from "../shared/domain";
import {
  DEFAULT_RETRY_BUDGET,
  resolveEffectiveCastArchetype,
  selectBestRevisionOnBudgetExhausted,
} from "../shared/domain";
import type { FeedbackPinV04 } from "../shared/specV04";
import type { CommandEngine } from "./commandEngine";
import type { MangaStore } from "./db";
import {
  compilePanelGenerationPlan,
  saveProjectAssetBytes,
  type CompiledPanelGenerationPlan,
} from "./generationPipeline";
import { compareDecisionProviders } from "./providers/registry";
import {
  DEFAULT_DECISION_THRESHOLDS,
  isSam3MaskAreaAcceptable,
  type DecisionBatchResponse,
  type DecisionCompareResult,
  type DecisionImageInput,
  type DecisionModelId,
  type DecisionProvider,
  type DecisionQuestion,
  type DecisionThresholdProfile,
  type ImageGenerationProvider,
} from "./providers/types";

export interface PageAvoidZone {
  x: number;
  y: number;
  width: number;
  height: number;
  label?: string;
}

export interface BeatClassificationResult {
  shotScale: "closeup" | "medium" | "wide" | "establishing";
  backgroundMode: "scene" | "effect" | "blank";
  viewTag: string;
  balloonShape: "ellipse" | "rounded" | "cloud" | "jagged" | "thought";
  raw: DecisionBatchResponse;
  comparison?: DecisionCompareResult;
}

export interface FeedbackPinRouteResult {
  route: "inpaint" | "txt2img";
  repairTargetNoun: string;
  raw: DecisionBatchResponse;
  comparison?: DecisionCompareResult;
}

export interface PanelAuditEvaluation {
  overallScore: number;
  compositionPassed: boolean;
  passed: boolean;
  faceVisible: boolean;
  failedRepairTargets: Array<{
    questionId: string;
    repairTargetNoun: string;
    probability: number;
  }>;
  response: DecisionBatchResponse;
  comparison?: DecisionCompareResult;
}

export interface PanelGenerationLoopDependencies {
  store: MangaStore;
  engine: CommandEngine;
  imageProvider: ImageGenerationProvider;
  primaryDecisionProvider: DecisionProvider;
  secondaryDecisionProvider?: DecisionProvider;
}

export interface PanelGenerationLoopOptions {
  projectId: string;
  pageId: string;
  panelId: string;
  decisionModel?: DecisionModelId;
  secondaryDecisionModel?: DecisionModelId;
  compare?: boolean;
  candidates?: number;
  baseSeed?: number;
  retryBudget?: RetryBudgetLimits;
  maskAreaBounds?: { minRatio?: number; maxRatio?: number };
}

export interface PanelGenerationLoopReport {
  slotId: string;
  finalStatus: SlotStatus;
  activeRevision: Revision;
  revisionsCreated: number;
  rerollsUsed: number;
  inpaintsUsed: number;
  rollbacksTriggered: number;
  detectedFaceAvoidZones: PageAvoidZone[];
  lastAudit: PanelAuditEvaluation;
}

function getThresholdProfile(
  store: MangaStore,
  model: DecisionModelId,
): DecisionThresholdProfile {
  const custom = store.getSetting<Record<string, DecisionThresholdProfile>>(
    "decisionThresholdsV1",
  );
  if (custom?.[model]) return custom[model]!;
  return (
    DEFAULT_DECISION_THRESHOLDS[model] ??
    DEFAULT_DECISION_THRESHOLDS["gemini-decision-2"]!
  );
}

/**
 * ADR-007 判定タスク 1: Fountain ビートの属性分類（`shotScale`, `backgroundMode`, `viewTag`, `balloonShape`）。
 */
export async function classifyBeatAttributes(
  primary: DecisionProvider,
  beatText: string,
  options: {
    model?: DecisionModelId;
    compare?: boolean;
    secondary?: DecisionProvider;
    secondaryModel?: DecisionModelId;
    store?: MangaStore;
    projectId?: string;
  } = {},
): Promise<BeatClassificationResult> {
  const questions: Record<string, DecisionQuestion> = {
    shot_scale: {
      type: "choice",
      instructions:
        "Select the best manga camera shot scale for this story beat.",
      options: {
        closeup: "Emotional reaction or single-character face close-up.",
        medium: "Dialogue or upper-body interaction.",
        wide: "Action sequence showing full body and surroundings.",
        establishing: "Scene introduction showing location and geography.",
      },
    },
    background_mode: {
      type: "choice",
      instructions:
        "Should this beat show a grounded room/scene background or an effect/blank background?",
      options: {
        scene: "Concrete location/interior/exterior background.",
        effect: "Speedlines, emotional abstract effect, or impact burst.",
        blank: "Minimal white/negative space background.",
      },
    },
    view_tag: {
      type: "choice",
      instructions: "Select the camera perspective tag for this beat.",
      options: {
        establishing: "Primary establishing perspective.",
        reverse: "Reverse-angle shot/counter-shot during conversation.",
        detail: "Focused insert view.",
      },
    },
    balloon_shape: {
      type: "choice",
      instructions:
        "Select the manga speech balloon shape matching the tone of this beat.",
      options: {
        ellipse: "Normal spoken dialogue.",
        rounded: "Calm or soft speech.",
        jagged: "Shouting, alarm, or shocked exclamation.",
        thought: "Internal monologue or unspoken thought.",
        cloud: "Dreamy, hesitant, or whispered line.",
      },
    },
  };

  const model = options.model ?? primary.defaultModel;
  let primaryRes: DecisionBatchResponse;
  let comparison: DecisionCompareResult | undefined;

  if (options.compare && options.secondary) {
    comparison = await compareDecisionProviders(
      { textContext: beatText, questions },
      { provider: primary, model },
      {
        provider: options.secondary,
        model: options.secondaryModel ?? options.secondary.defaultModel,
      },
    );
    primaryRes = comparison.primary;
    if (options.store && options.projectId) {
      options.store.insertDecisionComparison({
        projectId: options.projectId,
        taskKind: "beat-classification",
        primaryModel: comparison.primary.model,
        secondaryModel: comparison.secondary.model,
        result: comparison,
      });
    }
  } else {
    primaryRes = await primary.evaluate({
      model,
      textContext: beatText,
      questions,
    });
  }

  const pickChoice = <T extends string>(key: string, fallback: T): T => {
    const ans = primaryRes.answers[key];
    return ans?.type === "choice" ? (ans.choice as T) : fallback;
  };

  return {
    shotScale: pickChoice("shot_scale", "medium"),
    backgroundMode: pickChoice("background_mode", "scene"),
    viewTag: pickChoice("view_tag", "establishing"),
    balloonShape: pickChoice("balloon_shape", "ellipse"),
    raw: primaryRes,
    ...(comparison ? { comparison } : {}),
  };
}

/**
 * ADR-007 判定タスク 2: ダメ出しピンからの修復分岐 (`inpaint` vs `txt2img` & SAM3 ターゲット名詞)。
 */
export async function classifyFeedbackPinAction(
  primary: DecisionProvider,
  pin: FeedbackPinV04,
  panelContext: string,
  options: {
    model?: DecisionModelId;
    compare?: boolean;
    secondary?: DecisionProvider;
    secondaryModel?: DecisionModelId;
    store?: MangaStore;
    projectId?: string;
    slotId?: string;
  } = {},
): Promise<FeedbackPinRouteResult> {
  const questions: Record<string, DecisionQuestion> = {
    repair_route: {
      type: "choice",
      instructions:
        "Decide whether this critique pin requires a localized inpaint or a full txt2img panel regeneration.",
      options: {
        inpaint:
          "Localized anatomical, facial, prop, or artifact fix while keeping composition.",
        txt2img: "Major camera, layout, or full-body staging change.",
      },
    },
    repair_target_noun: {
      type: "choice",
      instructions:
        "Choose the SAM3 open-vocabulary target noun matching the critique pin.",
      options: {
        hand: "Hands, fingers, or grip issues.",
        face: "Eyes, mouth, expression, or facial consistency.",
        clothing: "Outfit, uniform, or costume detail.",
        text: "Unwanted garbled or fake text artifacts.",
        prop: "Held object or key prop.",
        person: "Whole character region.",
      },
    },
  };

  const textContext = `Panel: ${panelContext}\nPin instruction: ${pin.instruction}\nExplicit noun hint: ${pin.targetNoun ?? "none"}`;
  const model = options.model ?? primary.defaultModel;
  let primaryRes: DecisionBatchResponse;
  let comparison: DecisionCompareResult | undefined;

  if (options.compare && options.secondary) {
    comparison = await compareDecisionProviders(
      { textContext, questions },
      { provider: primary, model },
      {
        provider: options.secondary,
        model: options.secondaryModel ?? options.secondary.defaultModel,
      },
    );
    primaryRes = comparison.primary;
    if (options.store && options.projectId) {
      options.store.insertDecisionComparison({
        projectId: options.projectId,
        slotId: options.slotId ?? null,
        taskKind: "feedback-pin-routing",
        primaryModel: comparison.primary.model,
        secondaryModel: comparison.secondary.model,
        result: comparison,
      });
    }
  } else {
    primaryRes = await primary.evaluate({
      model,
      textContext,
      questions,
    });
  }

  const routeAns = primaryRes.answers.repair_route;
  const nounAns = primaryRes.answers.repair_target_noun;
  const route =
    routeAns?.type === "choice" && routeAns.choice === "txt2img"
      ? "txt2img"
      : "inpaint";
  const repairTargetNoun =
    pin.targetNoun?.trim() ||
    (nounAns?.type === "choice" ? nounAns.choice : "person");

  return {
    route,
    repairTargetNoun,
    raw: primaryRes,
    ...(comparison ? { comparison } : {}),
  };
}

/**
 * ADR-007 判定タスク 3: コマ視覚監査（1 リクエスト並列バッチ採点）。
 * - `face_visible` が低い後ろ姿ショットでは `hair_and_face_match` を自動除外する。
 * - 各質問メタデータの `repairTargetNoun` から修復対象名詞リストを直接返す。
 */
export async function auditPanelImage(
  deps: {
    store: MangaStore;
    primary: DecisionProvider;
    secondary?: DecisionProvider;
  },
  plan: CompiledPanelGenerationPlan,
  imageBytes: Uint8Array,
  options: {
    model?: DecisionModelId;
    secondaryModel?: DecisionModelId;
    compare?: boolean;
  } = {},
): Promise<PanelAuditEvaluation> {
  const model = options.model ?? deps.primary.defaultModel;
  const thresholds = getThresholdProfile(deps.store, model);

  const castById = new Map(plan.project.casts.map((c) => [c.id, c]));
  const hasSubjects = plan.panel.subjects.length > 0;
  const subjectArchetypes = plan.panel.subjects.map((pawn) =>
    resolveEffectiveCastArchetype(castById.get(pawn.castId)),
  );
  const hasHumanSubject = subjectArchetypes.includes("human");
  const hasMechaSubject = subjectArchetypes.includes("mecha");

  const questions: Record<string, DecisionQuestion> = {
    composition_ok: hasSubjects
      ? {
          type: "score",
          instructions:
            "Rate overall panel composition, framing, and alignment with the requested 2D stage pawns.",
          rubricLevels: [
            "Broken layout or missing primary subject",
            "Partial match with notable framing issues",
            "Good composition matching pawn placement",
            "Strong manga framing fully faithful to stage pawns",
          ],
        }
      : {
          type: "score",
          instructions:
            "Rate overall scenery, environment, or insert panel composition, framing, and visual clarity.",
          rubricLevels: [
            "Broken or incoherent scenery/composition",
            "Partial match with notable perspective or framing issues",
            "Good scenery/insert composition matching the requested prompt",
            "Strong atmospheric manga framing fully faithful to the scene prompt",
          ],
        },
  };

  if (hasSubjects && hasHumanSubject) {
    questions.face_visible = {
      type: "noul",
      instructions:
        "Is at least one character's face clearly visible in the panel (not seen strictly from behind)?",
    };
    questions.hair_and_face_match = {
      type: "noul",
      instructions:
        "Do the characters' hair silhouette and facial features match the reference cast definitions?",
      repairTargetNoun: "face",
    };
    questions.outfit_match = {
      type: "noul",
      instructions:
        "Do the characters' outfits match the active StorySection costume variants?",
      repairTargetNoun: "clothing",
    };
    questions.hands_visible = {
      type: "noul",
      instructions:
        "Are any character hands or fingers clearly visible in the panel (not cropped out, hidden behind objects, or tiny in a distant wide shot)?",
    };
    questions.hands_ok = {
      type: "noul",
      instructions:
        "Are all visible hands and fingers anatomically sound without extra or fused digits?",
      repairTargetNoun: "hand",
    };
  } else if (hasSubjects) {
    questions.design_silhouette_match = {
      type: "noul",
      instructions:
        "Does the non-human subject's silhouette, structural form, and visual design match the reference cast definitions?",
      repairTargetNoun: hasMechaSubject ? "robot" : "subject",
    };
  }

  questions.no_fake_text = {
    type: "noul",
    instructions:
      "Is the artwork completely free of unwanted garbled or fake speech-bubble text?",
    repairTargetNoun: "text",
  };

  if (plan.references.some((r) => r.category === "prop")) {
    questions.prop_consistency_ok = {
      type: "noul",
      instructions:
        "Do any key props or vehicles match their reference design and physical scale without unintended duplicate copies?",
      repairTargetNoun: "prop",
    };
  }

  plan.mustNotChange.forEach((item, idx) => {
    questions[`must_not_change_${idx}`] = {
      type: "noul",
      instructions: `Does the panel preserve this invariant: ${item.label}?`,
      repairTargetNoun: item.repairTargetNoun,
    };
  });

  const images: DecisionImageInput[] = [
    {
      label: `candidate_${plan.panel.id}`,
      mimeType: "image/png",
      bytes: imageBytes,
    },
  ];

  let response: DecisionBatchResponse;
  let comparison: DecisionCompareResult | undefined;

  if (options.compare && deps.secondary) {
    comparison = await compareDecisionProviders(
      { textContext: plan.prompt, images, questions },
      { provider: deps.primary, model },
      {
        provider: deps.secondary,
        model: options.secondaryModel ?? deps.secondary.defaultModel,
      },
    );
    response = comparison.primary;
    deps.store.insertDecisionComparison({
      projectId: plan.project.id,
      slotId: plan.slotId,
      taskKind: "panel-visual-audit",
      primaryModel: comparison.primary.model,
      secondaryModel: comparison.secondary.model,
      result: comparison,
    });
  } else {
    response = await deps.primary.evaluate({
      model,
      textContext: plan.prompt,
      images,
      questions,
    });
  }

  const compAns = response.answers.composition_ok;
  const compScore = compAns?.type === "score" ? compAns.normalizedScore : 0.85;
  const compositionPassed = compScore >= thresholds.minOverallAuditScore * 0.9;

  const faceVisAns = response.answers.face_visible;
  const faceVisible = hasHumanSubject
    ? faceVisAns?.type === "noul"
      ? faceVisAns.yesProbability >= 0.35
      : true
    : false;

  const handsVisAns = response.answers.hands_visible;
  const handsVisible = hasHumanSubject
    ? handsVisAns?.type === "noul"
      ? handsVisAns.yesProbability >= 0.45
      : true
    : false;

  const atomicScores: number[] = [];
  const failedRepairTargets: PanelAuditEvaluation["failedRepairTargets"] = [];

  for (const [qId, q] of Object.entries(questions)) {
    if (
      qId === "composition_ok" ||
      qId === "face_visible" ||
      qId === "hands_visible"
    ) {
      continue;
    }
    if (qId === "hair_and_face_match" && !faceVisible) {
      // ADR-007: 後ろ姿ショット時は顔採点を除外
      continue;
    }
    if (qId === "hands_ok" && !handsVisible) {
      // 手が映っていないクロースアップ・バストアップ・遠景ショット時は手採点を除外
      continue;
    }
    const ans = response.answers[qId];
    if (ans?.type === "noul") {
      atomicScores.push(ans.yesProbability);
      if (
        ans.yesProbability < thresholds.minNoulPassProbability &&
        q.type === "noul" &&
        q.repairTargetNoun
      ) {
        failedRepairTargets.push({
          questionId: qId,
          repairTargetNoun: q.repairTargetNoun,
          probability: ans.yesProbability,
        });
      }
    }
  }

  failedRepairTargets.sort((a, b) => a.probability - b.probability);

  const atomicMean =
    atomicScores.length > 0
      ? atomicScores.reduce((s, v) => s + v, 0) / atomicScores.length
      : compScore;
  const overallScore = Number((compScore * 0.4 + atomicMean * 0.6).toFixed(4));
  const passed =
    compositionPassed &&
    failedRepairTargets.length === 0 &&
    overallScore >= thresholds.minOverallAuditScore;

  return {
    overallScore,
    compositionPassed,
    passed,
    faceVisible,
    failedRepairTargets,
    response,
    ...(comparison ? { comparison } : {}),
  };
}

/** 生成キャンバス正規化 BBox `[x1,y1,x2,y2]` をページ座標系の回避ゾーンへ変換する。 */
export function canvasNormalizedBBoxToPageAvoidZone(
  normBBox: readonly [number, number, number, number],
  generationBounds: readonly [number, number, number, number],
  label?: string,
): PageAvoidZone {
  const [gx1, gy1, gx2, gy2] = generationBounds;
  const gw = gx2 - gx1;
  const gh = gy2 - gy1;
  const x = gx1 + normBBox[0] * gw;
  const y = gy1 + normBBox[1] * gh;
  const width = Math.max(0.01, (normBBox[2] - normBBox[0]) * gw);
  const height = Math.max(0.01, (normBBox[3] - normBBox[1]) * gh);
  return { x, y, width, height, ...(label ? { label } : {}) };
}

/**
 * ADR-007: `sam3_detect` ("face") で検出した実際の顔 BBox をページ座標系へ変換し、
 * `dialogueAutoLayout` の吹き出し顔回避ゾーン (`avoidZones`) として返す。
 */
export async function detectPanelFaceAvoidZones(
  imageProvider: ImageGenerationProvider,
  plan: CompiledPanelGenerationPlan,
  activeImagePath: string,
): Promise<PageAvoidZone[]> {
  if (plan.projectedPawns.length === 0) {
    return [];
  }
  const castById = new Map(plan.project.casts.map((c) => [c.id, c]));
  const zones: PageAvoidZone[] = [];

  for (const pawn of plan.projectedPawns) {
    const cast = castById.get(pawn.castId);
    if (resolveEffectiveCastArchetype(cast) === "object") {
      continue;
    }
    const sam3 = await imageProvider.detectSam3({
      slotId: plan.slotId,
      sourceImagePath: activeImagePath,
      targetNoun: "face",
      restrictPixelBBox: pawn.pixelBBox,
    });
    if (sam3.detectedNormalizedBBox && sam3.maskAreaRatio > 0) {
      const [fx0, fy0, fx1, fy1] = sam3.detectedNormalizedBBox;
      const pawnNormH = Math.max(
        0.02,
        pawn.normalizedBBox[3] - pawn.normalizedBBox[1],
      );
      const detectedH = fy1 - fy0;
      const clampedBBox: [number, number, number, number] =
        detectedH > pawnNormH * 0.42 || sam3.maskAreaRatio > 0.38
          ? [
              fx0,
              fy0,
              fx1,
              Math.max(fy0 + 0.02, Math.min(fy1, fy0 + pawnNormH * 0.35)),
            ]
          : [fx0, fy0, fx1, fy1];
      zones.push(
        canvasNormalizedBBoxToPageAvoidZone(
          clampedBBox,
          plan.generationBounds,
          `face:${pawn.castId}`,
        ),
      );
    }
  }
  return zones;
}

/**
 * ADR-005 / ADR-006 / ADR-007 本編コマ生成 → Best-of-N 並列監査 → SAM3 直結局所修復 →
 * 非劣化ロールバック → 有限停止 (`awaiting_review`) の完全オーケストレーション。
 */
export async function runPanelGenerationAndRepairLoop(
  deps: PanelGenerationLoopDependencies,
  opts: PanelGenerationLoopOptions,
): Promise<PanelGenerationLoopReport> {
  const plan = compilePanelGenerationPlan(
    deps.store,
    opts.projectId,
    opts.pageId,
    opts.panelId,
  );
  const budget = opts.retryBudget ?? DEFAULT_RETRY_BUDGET;
  const candidateCount = Math.max(1, opts.candidates ?? 1);
  let seedCursor = opts.baseSeed ?? 1000;
  let revisionsCreated = 0;
  let rerollsUsed = 0;
  let inpaintsUsed = 0;
  let rollbacksTriggered = 0;

  deps.engine.execute({
    actor: "agent",
    command: {
      type: "update-slot-status",
      projectId: opts.projectId,
      slotId: plan.slotId,
      status: "generating",
    },
  });

  const generateBestCandidate = async (roundIndex: number) => {
    let best: {
      bytes: Uint8Array;
      seed: number;
      audit: PanelAuditEvaluation;
    } | null = null;

    for (let c = 0; c < candidateCount; c += 1) {
      const seed = seedCursor;
      seedCursor += 1;
      const artifact = await deps.imageProvider.generatePanelBBox({
        slotId: plan.slotId,
        prompt: plan.prompt,
        canvas: plan.canvas,
        references: plan.references,
        pawns: plan.projectedPawns,
        seed,
      });
      const audit = await auditPanelImage(
        {
          store: deps.store,
          primary: deps.primaryDecisionProvider,
          secondary: deps.secondaryDecisionProvider,
        },
        plan,
        artifact.pngBytes,
        {
          model: opts.decisionModel,
          secondaryModel: opts.secondaryDecisionModel,
          compare: opts.compare && roundIndex === 0 && c === 0,
        },
      );
      if (!best || audit.overallScore > best.audit.overallScore) {
        best = { bytes: artifact.pngBytes, seed, audit };
      }
    }
    return best!;
  };

  const runTag = Date.now().toString(36);
  const runRevisionIds = new Set<string>();
  const currentBest = await generateBestCandidate(0);
  let currentPath = await saveProjectAssetBytes(
    deps.store,
    opts.projectId,
    `panels/${plan.slotId}_txt2img_${runTag}_${currentBest.seed}.png`,
    currentBest.bytes,
  );
  const recOut = deps.engine.execute({
    actor: "agent",
    command: {
      type: "record-revision",
      projectId: opts.projectId,
      slotId: plan.slotId,
      parentId: null,
      kind: "txt2img",
      imagePath: currentPath,
      maskPath: null,
      auditScore: currentBest.audit.overallScore,
    },
  });
  revisionsCreated += 1;
  let activeRev = recOut.revision!;
  runRevisionIds.add(activeRev.id);
  let lastAudit = currentBest.audit;

  // Reroll loop if overall composition fails
  while (!lastAudit.compositionPassed && rerollsUsed < budget.maxRerolls) {
    rerollsUsed += 1;
    const nextCandidate = await generateBestCandidate(rerollsUsed);
    const nextPath = await saveProjectAssetBytes(
      deps.store,
      opts.projectId,
      `panels/${plan.slotId}_reroll_${runTag}_${nextCandidate.seed}.png`,
      nextCandidate.bytes,
    );
    const nextRec = deps.engine.execute({
      actor: "agent",
      command: {
        type: "record-revision",
        projectId: opts.projectId,
        slotId: plan.slotId,
        parentId: activeRev.id,
        kind: "txt2img",
        imagePath: nextPath,
        maskPath: null,
        auditScore: nextCandidate.audit.overallScore,
      },
    });
    revisionsCreated += 1;
    if (nextRec.revision) {
      runRevisionIds.add(nextRec.revision.id);
    }
    if (nextRec.rolledBackToParent) {
      rollbacksTriggered += 1;
    } else {
      activeRev = nextRec.revision!;
      currentPath = nextPath;
      lastAudit = nextCandidate.audit;
    }
  }

  // Direct SAM3 local repair loop when overall composition passes but atomic checks fail (zero generative LLM!)
  while (
    lastAudit.compositionPassed &&
    !lastAudit.passed &&
    lastAudit.failedRepairTargets.length > 0 &&
    inpaintsUsed < budget.maxInpaints
  ) {
    const target = lastAudit.failedRepairTargets[0]!;
    const restrictPixelBBox = plan.projectedPawns[0]?.pixelBBox;
    const sam3 = await deps.imageProvider.detectSam3({
      slotId: plan.slotId,
      sourceImagePath: currentPath,
      targetNoun: target.repairTargetNoun,
      ...(restrictPixelBBox ? { restrictPixelBBox } : {}),
    });

    if (!isSam3MaskAreaAcceptable(sam3.maskAreaRatio, opts.maskAreaBounds)) {
      // Mask area outside acceptable [1%..45%] gate -> halt repair and escalate to awaiting_review
      break;
    }

    inpaintsUsed += 1;
    const maskPath = await saveProjectAssetBytes(
      deps.store,
      opts.projectId,
      `masks/${plan.slotId}_sam3_${target.repairTargetNoun}_${inpaintsUsed}.png`,
      sam3.maskPngBytes,
    );
    const inpaintSeed = seedCursor;
    seedCursor += 1;
    const inpainted = await deps.imageProvider.inpaintRegion({
      slotId: plan.slotId,
      sourceImagePath: currentPath,
      maskImagePath: maskPath,
      prompt: `${plan.prompt}; fix ${target.repairTargetNoun} cleanly`,
      seed: inpaintSeed,
      denoise: 0.72,
    });
    const inpaintPath = await saveProjectAssetBytes(
      deps.store,
      opts.projectId,
      `panels/${plan.slotId}_inpaint_${runTag}_${inpaintSeed}.png`,
      inpainted.pngBytes,
    );

    const reAudit = await auditPanelImage(
      {
        store: deps.store,
        primary: deps.primaryDecisionProvider,
        secondary: deps.secondaryDecisionProvider,
      },
      plan,
      inpainted.pngBytes,
      {
        model: opts.decisionModel,
        secondaryModel: opts.secondaryDecisionModel,
        compare: false,
      },
    );

    const inpaintRec = deps.engine.execute({
      actor: "agent",
      command: {
        type: "record-revision",
        projectId: opts.projectId,
        slotId: plan.slotId,
        parentId: activeRev.id,
        kind: "inpaint",
        imagePath: inpaintPath,
        maskPath,
        auditScore: reAudit.overallScore,
      },
    });
    revisionsCreated += 1;
    if (inpaintRec.revision) {
      runRevisionIds.add(inpaintRec.revision.id);
    }

    if (inpaintRec.rolledBackToParent) {
      rollbacksTriggered += 1;
      // Keep activeRev at parent, do not overwrite currentPath
    } else {
      activeRev = inpaintRec.revision!;
      currentPath = inpaintPath;
      lastAudit = reAudit;
    }
  }

  // Final status: approved/ready if passed; otherwise select best revision from THIS generation run and stop in awaiting_review (ADR-007)
  let finalStatus: SlotStatus;
  if (lastAudit.passed) {
    finalStatus = "approved";
  } else {
    const allRevs = deps.store.listRevisionsForSlot(plan.slotId);
    const currentRunRevs = allRevs.filter((r) => runRevisionIds.has(r.id));
    const bestRev = selectBestRevisionOnBudgetExhausted(
      currentRunRevs.length > 0 ? currentRunRevs : allRevs,
    );
    if (bestRev && bestRev.id !== activeRev.id) {
      deps.engine.execute({
        actor: "agent",
        command: {
          type: "activate-revision",
          projectId: opts.projectId,
          slotId: plan.slotId,
          revisionId: bestRev.id,
        },
      });
      activeRev = { ...bestRev, isActive: true };
      currentPath = bestRev.imagePath;
    }
    finalStatus = "awaiting_review";
  }

  deps.engine.execute({
    actor: "agent",
    command: {
      type: "update-slot-status",
      projectId: opts.projectId,
      slotId: plan.slotId,
      status: finalStatus,
    },
  });

  // Feedback detected actual face BBoxes into page avoidZones for dialogueAutoLayout (ADR-007)
  const detectedFaceAvoidZones = await detectPanelFaceAvoidZones(
    deps.imageProvider,
    plan,
    currentPath,
  );
  // Persist detected face zones so resumed / subsequent auto-balloons calls inherit them automatically
  deps.store.setSetting(
    `panelFaceAvoidZones:${plan.slotId}`,
    detectedFaceAvoidZones,
  );

  return {
    slotId: plan.slotId,
    finalStatus,
    activeRevision: activeRev,
    revisionsCreated,
    rerollsUsed,
    inpaintsUsed,
    rollbacksTriggered,
    detectedFaceAvoidZones,
    lastAudit,
  };
}

/**
 * ADR-001 / ADR-007: 人間の軽量 `maskCanvas` 救済マスクによる局所 `flux3_inpaint` 実行＋再監査＋非劣化判定。
 */
export async function runHumanRescueMaskInpaint(
  deps: PanelGenerationLoopDependencies,
  opts: {
    projectId: string;
    pageId: string;
    panelId: string;
    maskPngBytes: Uint8Array;
    instruction: string;
    decisionModel?: DecisionModelId;
    seed?: number;
  },
): Promise<{
  slotId: string;
  revision: Revision;
  rolledBackToParent: boolean;
  audit: PanelAuditEvaluation;
  status: SlotStatus;
}> {
  const plan = compilePanelGenerationPlan(
    deps.store,
    opts.projectId,
    opts.pageId,
    opts.panelId,
  );
  const revs = deps.store.listRevisionsForSlot(plan.slotId);
  const activeParent = revs.find((r) => r.isActive) ?? revs[revs.length - 1];
  if (!activeParent) {
    throw new Error(
      `Slot "${plan.slotId}" has no existing revision to rescue-inpaint`,
    );
  }

  const maskPath = await saveProjectAssetBytes(
    deps.store,
    opts.projectId,
    `masks/${plan.slotId}_human_rescue_${Date.now()}.png`,
    opts.maskPngBytes,
  );
  const seed = opts.seed ?? 7777;
  const inpainted = await deps.imageProvider.inpaintRegion({
    slotId: plan.slotId,
    sourceImagePath: activeParent.imagePath,
    maskImagePath: maskPath,
    prompt: `${plan.prompt}; ${opts.instruction}`,
    seed,
    denoise: 0.78,
  });
  const outPath = await saveProjectAssetBytes(
    deps.store,
    opts.projectId,
    `panels/${plan.slotId}_rescue_${seed}.png`,
    inpainted.pngBytes,
  );

  const audit = await auditPanelImage(
    {
      store: deps.store,
      primary: deps.primaryDecisionProvider,
      secondary: deps.secondaryDecisionProvider,
    },
    plan,
    inpainted.pngBytes,
    { model: opts.decisionModel },
  );

  const rec = deps.engine.execute({
    actor: "human",
    command: {
      type: "record-revision",
      projectId: opts.projectId,
      slotId: plan.slotId,
      parentId: activeParent.id,
      kind: "inpaint",
      imagePath: outPath,
      maskPath,
      auditScore: audit.overallScore,
    },
  });

  const status: SlotStatus = audit.passed ? "approved" : "awaiting_review";
  deps.engine.execute({
    actor: "human",
    command: {
      type: "update-slot-status",
      projectId: opts.projectId,
      slotId: plan.slotId,
      status,
    },
  });

  return {
    slotId: plan.slotId,
    revision: rec.revision!,
    rolledBackToParent: Boolean(rec.rolledBackToParent),
    audit,
    status,
  };
}
