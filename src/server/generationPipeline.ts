/**
 * ADR-005 / ADR-006: キャスト Tier ゲート・視点付き `StorySection` 10 枚参照コンパイラ・
 * 64px スナップキャンバス正規化・2D ポーン再投影を統合した本編コマ生成プランナー。
 */
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { PageRecord, ProjectRecord } from "../shared/commands";
import {
  compileStorySectionReferences,
  resolveEffectiveCastArchetype,
  validateCastTierGate,
  type ActiveReferenceAsset,
  type CastDefinition,
  type CastGateIssue,
  type CompiledReferenceEntry,
  type ReferenceSlot,
  type StorySectionMemory,
} from "../shared/domain";
import {
  panelGenerationBounds,
  projectPawnToCanvas,
  snapPanelCanvasDimensions,
  type ProjectedCanvasPawn,
  type SnappedCanvasSize,
  type SpecPanelV04,
} from "../shared/specV04";
import { NotFoundError } from "./commandEngine";
import type { MangaStore } from "./db";

export function formatCastGateIssueRecovery(
  issue: CastGateIssue,
  projectId?: string,
): { hint: string; recoveryCommand: string } {
  const pid = projectId ?? "<projectId>";
  if (issue.tier === "mob") {
    const recoveryCommand = `bun run cli upsert-cast --project ${pid} --id ${issue.castId} --name "${issue.castId}" --tier mob --prompt "<appearance description>"`;
    return {
      hint: `Mob cast "${issue.castId}" requires a non-empty appearancePrompt before generation. Register or update it with upsert-cast, then retry generate-panel.`,
      recoveryCommand,
    };
  }
  const recoveryCommand = `bun run cli prepare-references --project ${pid} --cast ${issue.castId} --variant ${issue.variantId}`;
  return {
    hint: `Cast "${issue.castId}" (tier=${issue.tier}, variant=${issue.variantId}) is missing required reference roles: ${issue.missingRoles.join(", ")}. Run prepare-references before generate-panel.`,
    recoveryCommand,
  };
}

export class CastTierGateError extends Error {
  readonly statusCode = 422;
  readonly projectId?: string;
  readonly issues: CastGateIssue[];
  readonly hint: string;
  readonly recoveryCommands: string[];

  constructor(issues: CastGateIssue[], projectId?: string) {
    super(
      `Cast tier reference gate blocked generation: ${issues.map((i) => i.message).join("; ")}`,
    );
    this.name = "CastTierGateError";
    this.projectId = projectId;
    this.issues = issues;
    const seen = new Set<string>();
    const commands: string[] = [];
    for (const issue of issues) {
      const { recoveryCommand } = formatCastGateIssueRecovery(issue, projectId);
      if (!seen.has(recoveryCommand)) {
        seen.add(recoveryCommand);
        commands.push(recoveryCommand);
      }
    }
    this.recoveryCommands = commands;
    this.hint =
      commands.length > 0
        ? `Prepare missing cast references before calling generate-panel. Run each command in recoveryCommands (first: "${commands[0]}"), then retry generate-panel.`
        : 'Prepare required cast references via "bun run cli prepare-references", then retry generate-panel.';
  }
}

export interface CompiledPanelGenerationPlan {
  project: ProjectRecord;
  page: PageRecord;
  panel: SpecPanelV04;
  slotId: string;
  section: StorySectionMemory;
  generationBounds: [number, number, number, number];
  canvas: SnappedCanvasSize;
  projectedPawns: ProjectedCanvasPawn[];
  references: CompiledReferenceEntry[];
  prompt: string;
  mustNotChange: Array<{ label: string; repairTargetNoun: string }>;
}

/**
 * `appearancePrompt` に `; variant_id: ...` または `; variant_id wears ...` 形式で複数衣装が併記されている場合、
 * 共通ベース特徴と対象 `variantId` の記述のみを抽出し、他バリアントの衣装混在を防ぐ。
 */
export function resolveCastAppearanceForVariant(
  appearancePrompt: string,
  variantId?: string | null,
): string {
  const trimmed = appearancePrompt.trim();
  if (!trimmed) return "";
  const active = (variantId ?? "base").trim().toLowerCase();
  const segments = trimmed
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length <= 1) return trimmed;

  const variantClauseRe = /^([a-zA-Z0-9_-]+)\s*(?::|\bwears\b)\s*(.+)$/i;
  const kept: string[] = [];
  for (const seg of segments) {
    const m = seg.match(variantClauseRe);
    if (!m) {
      kept.push(seg);
      continue;
    }
    const key = m[1]!.toLowerCase();
    const rest = m[2]!.trim();
    if (key === active) {
      kept.push(rest);
    }
  }
  return kept.length > 0 ? kept.join("; ") : trimmed;
}

/** プロジェクト内のアクティブな `ReferenceSlot` とそのアクティブ `Revision` 一覧を集める。 */
export function listActiveReferenceAssets(
  store: MangaStore,
  projectId: string,
): ActiveReferenceAsset[] {
  const slots = store.listSlots(projectId);
  const assets: ActiveReferenceAsset[] = [];
  for (const slot of slots) {
    if (slot.kind !== "reference") continue;
    const active = store
      .listRevisionsForSlot(slot.id)
      .find((rev) => rev.isActive);
    if (active && active.imagePath) {
      assets.push({ slot: slot as ReferenceSlot, activeRevision: active });
    }
  }
  return assets;
}

/**
 * ADR-006: 本編コマを ComfyUI へ投入する直前にのみキャスト Tier ゲートを検証し、
 * 最大 10 枚の参照画像枠とスナップ済みキャンバス・再投影ポーン BBox を決定論的にコンパイルする。
 */
export function compilePanelGenerationPlan(
  store: MangaStore,
  projectId: string,
  pageId: string,
  panelId: string,
): CompiledPanelGenerationPlan {
  const project = store.getProject(projectId);
  if (!project) {
    throw new NotFoundError(`Project "${projectId}" was not found`);
  }
  const page = store.getPage(projectId, pageId);
  if (!page) {
    throw new NotFoundError(`Page "${pageId}" was not found`);
  }
  const panel = page.spec.panels.find((p) => p.id === panelId);
  if (!panel) {
    throw new NotFoundError(`Panel "${panelId}" was not found`);
  }
  if (!panel.slotId) {
    throw new NotFoundError(`Panel "${panelId}" has no assigned PanelSlot`);
  }

  const sectionId = page.storySectionId ?? page.spec.storySectionId ?? null;
  const storedSection = sectionId
    ? store.getStorySection(projectId, sectionId)
    : null;
  const section: StorySectionMemory = storedSection ?? {
    id: "default_section",
    projectId,
    title: project.title,
    locationTag: "",
    timeOfDayTag: "",
    castVariants: {},
    backgroundAnchors: {},
    propSlotIds: [],
    styleSlotId: null,
  };

  const castById = new Map<string, CastDefinition>(
    project.casts.map((c) => [c.id, c]),
  );
  const availableReferences = listActiveReferenceAssets(store, projectId);

  // 1. ADR-006 Cast Tier Gate (only invoked immediately prior to image generation!)
  const appearingCasts: Array<{ cast: CastDefinition; variantId?: string }> =
    [];
  for (const pawn of panel.subjects) {
    const cast = castById.get(pawn.castId);
    if (!cast) continue;
    const variantId =
      pawn.variantId || section.castVariants[pawn.castId] || "base";
    appearingCasts.push({ cast, variantId });
  }
  const gate = validateCastTierGate(appearingCasts, availableReferences);
  if (!gate.ok) {
    throw new CastTierGateError(gate.issues, projectId);
  }

  // 2. ADR-006 Deterministic max-10 reference compiler (per-panel prop scoping via activePropIds / heldPropId)
  const heldPropIds = panel.subjects
    .map((s) => s.heldPropId)
    .filter((id): id is string => Boolean(id));
  const scopedPropIds =
    panel.activePropIds !== undefined || heldPropIds.length > 0
      ? Array.from(new Set([...(panel.activePropIds ?? []), ...heldPropIds]))
      : undefined;

  const references = compileStorySectionReferences({
    section,
    pawns: panel.subjects,
    castById,
    backgroundMode: panel.backgroundMode,
    ...(panel.viewTag ? { viewTag: panel.viewTag } : {}),
    ...(scopedPropIds !== undefined ? { activePropIds: scopedPropIds } : {}),
    availableReferences,
  });

  // 3. ADR-005 / ADR-008 Generation bounds (with protrusion overscan) & 1MP 64px canvas snapping
  const generationBounds = panelGenerationBounds(panel);
  const canvas = snapPanelCanvasDimensions(
    generationBounds[2] - generationBounds[0],
    generationBounds[3] - generationBounds[1],
  );

  const projectedPawns: ProjectedCanvasPawn[] = [];
  for (const pawn of panel.subjects) {
    const projected = projectPawnToCanvas(pawn, generationBounds, canvas);
    if (projected) projectedPawns.push(projected);
  }

  // 4. Deterministic spatial prompt & mustNotChange invariants
  const promptParts: string[] = [
    "Japanese seinen sci-fi manga panel illustration, crisp ink lineart, dramatic framing",
  ];
  if (panel.backgroundMode === "scene" && section.locationTag) {
    promptParts.push(`location: ${section.locationTag}`);
  }
  if (section.timeOfDayTag) {
    promptParts.push(`lighting/time: ${section.timeOfDayTag}`);
  }
  if (panel.shotScale) promptParts.push(`shot: ${panel.shotScale}`);
  if (panel.viewTag) promptParts.push(`scene action: ${panel.viewTag}`);
  if (panel.sceneNote) promptParts.push(`scene focus: ${panel.sceneNote}`);
  if (panel.backgroundMode === "effect") {
    promptParts.push(
      "dramatic speedline and emotion effect background, no room",
    );
  } else if (panel.backgroundMode === "blank") {
    promptParts.push("clean minimal white background");
  }

  const mustNotChange: Array<{ label: string; repairTargetNoun: string }> = [];
  for (const pawn of panel.subjects) {
    const cast = castById.get(pawn.castId);
    const activeVariant =
      pawn.variantId || section.castVariants[pawn.castId] || "base";
    const resolvedAppearance = cast?.appearancePrompt?.trim()
      ? resolveCastAppearanceForVariant(cast.appearancePrompt, activeVariant)
      : "";
    const desc = resolvedAppearance
      ? `${pawn.castId} (${resolvedAppearance})`
      : cast
        ? `${cast.name} (${cast.appearancePrompt})`
        : pawn.castId;
    const elev = pawn.cameraElevation ? `, camera=${pawn.cameraElevation}` : "";
    const pose = pawn.poseNote ? `, pose: ${pawn.poseNote}` : "";
    const condition = [
      section.castConditions?.[pawn.castId]?.trim(),
      pawn.conditionNote?.trim(),
    ]
      .filter((s): s is string => Boolean(s))
      .join(", ");
    const condClause = condition ? `, condition: ${condition}` : "";
    const heldClause = pawn.heldPropId ? `, holding ${pawn.heldPropId}` : "";
    promptParts.push(
      `subject ${desc}, facing ${pawn.facing}${pose}${condClause}${heldClause}${elev}`,
    );
    if (resolvedAppearance && cast?.tier === "mob") {
      const archetype = resolveEffectiveCastArchetype(cast);
      mustNotChange.push({
        label: `${cast.name} signature appearance (${resolvedAppearance})`,
        repairTargetNoun:
          archetype === "mecha"
            ? "robot"
            : archetype === "human"
              ? "person"
              : "subject",
      });
    }
    if (condition) {
      mustNotChange.push({
        label: `${cast?.name ?? pawn.castId} persistent condition (${condition})`,
        repairTargetNoun: "clothing",
      });
    }
  }

  // 重要小道具の物理サイズ基準・単一性（増殖禁止）プロンプトと不変条件を注入
  for (const ref of references) {
    if (ref.category !== "prop") continue;
    const spec =
      (ref.tag ? section.propSpecs?.[ref.tag] : undefined) ??
      section.propSpecs?.[ref.slotId];
    const propName = spec?.name ?? ref.tag ?? ref.slotId;
    const scalePart = spec?.scaleNote
      ? ` (fixed scale: ${spec.scaleNote})`
      : "";
    const uniquePart =
      spec?.unique !== false
        ? ", single unique instance only — never duplicate or spawn multiple copies"
        : "";
    promptParts.push(`key prop ${propName}${scalePart}${uniquePart}`);
    mustNotChange.push({
      label: `key prop ${propName}${scalePart} consistent design and single instance`,
      repairTargetNoun: "prop",
    });
  }

  // 地上シーン・車両/立位ポーズでの宙浮き防止（無重力・跳躍・宇宙戦は除外）
  if (panel.backgroundMode === "scene") {
    const contextText = [
      section.locationTag,
      panel.viewTag ?? "",
      panel.sceneNote ?? "",
      ...panel.subjects.map((s) => s.poseNote ?? ""),
    ].join(" ");
    const isAirborneOrSpace =
      /\b(jump|jumping|leap|leaping|orbit|orbital|zero-g|space|float|floating|fly|flying|mid-air|airborne)\b/i.test(
        contextText,
      );
    const needsGrounding =
      panel.shotScale === "wide" ||
      panel.shotScale === "establishing" ||
      /\b(bike|motorcycle|vehicle|car|mech|stand|standing|walk|walking|run|running|ride|riding)\b/i.test(
        contextText,
      );
    if (needsGrounding && !isAirborneOrSpace) {
      promptParts.push(
        "grounded contact with floor/road surface and coherent perspective shadow, never floating in mid-air",
      );
    }
  }

  promptParts.push(
    "Absolutely no text, no speech bubbles, no letters, no words, no numbers, no watermark, pure manga artwork only",
  );

  return {
    project,
    page,
    panel,
    slotId: panel.slotId,
    section,
    generationBounds,
    canvas,
    projectedPawns,
    references,
    prompt: promptParts.join("; "),
    mustNotChange,
  };
}

/** プロジェクト配下の管理アセットディレクトリ (`<dataDir>/projects/<projectId>/assets/`) へ安全に保存する。 */
export async function saveProjectAssetBytes(
  store: MangaStore,
  projectId: string,
  relativePath: string,
  bytes: Uint8Array,
): Promise<string> {
  const safeRel = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (safeRel.includes("..")) {
    throw new Error(`Invalid asset relative path: "${relativePath}"`);
  }
  const assetsRoot = resolve(store.dataDir, "projects", projectId, "assets");
  const fullPath = resolve(assetsRoot, safeRel);
  if (!fullPath.startsWith(assetsRoot)) {
    throw new Error("Asset path escaped project assets directory");
  }
  const parent = dirname(fullPath);
  if (!existsSync(parent)) {
    mkdirSync(parent, { recursive: true });
  }
  await Bun.write(fullPath, bytes);
  return fullPath;
}

/** プロジェクト内アセットパスの安全な解決 (`GET /api/projects/:id/assets/*` 用)。 */
export function resolveProjectAssetPath(
  store: MangaStore,
  projectId: string,
  relativePath: string,
): string | null {
  const safeRel = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!safeRel || safeRel.includes("..") || safeRel.includes("\0")) return null;
  const assetsRoot = resolve(store.dataDir, "projects", projectId, "assets");
  const target = resolve(assetsRoot, safeRel);
  if (!target.startsWith(assetsRoot)) return null;
  return existsSync(target) ? target : null;
}

export function getProjectAssetsRoot(
  store: MangaStore,
  projectId: string,
): string {
  return join(resolve(store.dataDir), "projects", projectId, "assets");
}
