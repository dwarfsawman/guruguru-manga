/**
 * ADR-001 / ADR-006 / ADR-007 ドメインモデル（純粋関数・DB非依存）。
 *
 * - 旧 `Round` / `IterationTree` を廃止し、生成単位を `Slot`（`PanelSlot` / `ReferenceSlot`）へ統一。
 * - 各 Slot 内部の軽量親子履歴 `Revision` と非劣化ロールバック・リトライ上限判定を提供。
 * - キャスト Tier 別リファレンスゲートと、`StorySection` メモリからの最大 10 枚決定論的参照コンパイラを提供。
 */

export type SlotKind = "panel" | "reference";

export type SlotStatus =
  | "draft"
  | "ready"
  | "generating"
  | "auditing"
  | "awaiting_review"
  | "approved";

export type RevisionKind = "txt2img" | "inpaint" | "cutout";

export type CastTier = "principal" | "supporting" | "mob";

export const CAST_ARCHETYPES = [
  "human",
  "mecha",
  "creature",
  "object",
] as const;
export type CastArchetype = (typeof CAST_ARCHETYPES)[number];

/**
 * 事前準備および一貫性メモリで扱う参照スロットの役割（ADR-006）。
 * 三面図は複数立ち姿の混入を防ぐため `turnaround_front` / `turnaround_side` / `turnaround_back` に個別スライスして保持する。
 */
export type ReferenceRole =
  | "front_face"
  | "full_body"
  | "turnaround_front"
  | "turnaround_side"
  | "turnaround_back"
  | "expressions"
  | "background_anchor"
  | "prop"
  | "style";

export const PRINCIPAL_REQUIRED_REFERENCE_ROLES: readonly ReferenceRole[] = [
  "front_face",
  "full_body",
  "turnaround_front",
  "turnaround_side",
  "turnaround_back",
  "expressions",
] as const;

export const SUPPORTING_REQUIRED_REFERENCE_ROLES: readonly ReferenceRole[] = [
  "full_body",
] as const;

/** 2D ステージポーンの 8 方向向きリング（S = カメラ正面、N = 背面、E/W = 真横）。 */
export const BODY_FACING_8 = [
  "N",
  "NE",
  "E",
  "SE",
  "S",
  "SW",
  "W",
  "NW",
] as const;
export type BodyFacing8 = (typeof BODY_FACING_8)[number];

/**
 * 8 方向向きリングから最も近い単体クロップ三面図ロールを決定論的に選択する（ADR-006）。
 * - 正面・斜め前（S, SE, SW）: 顔と前面衣装が主体のため `turnaround_front`
 * - 真横（E, W）: 横顔・側面シルエットのため `turnaround_side`
 * - 背面・斜め後ろ（N, NE, NW）: 後頭部・背面衣装が主体のため `turnaround_back`
 */
export function facingToTurnaroundRole(
  facing: BodyFacing8,
): "turnaround_front" | "turnaround_side" | "turnaround_back" {
  switch (facing) {
    case "S":
    case "SE":
    case "SW":
      return "turnaround_front";
    case "E":
    case "W":
      return "turnaround_side";
    case "N":
    case "NE":
    case "NW":
      return "turnaround_back";
  }
}

export interface PanelSlot {
  id: string;
  projectId: string;
  kind: "panel";
  pageId: string;
  panelId: string;
  status: SlotStatus;
  rerollCount: number;
  inpaintCount: number;
}

export interface ReferenceSlot {
  id: string;
  projectId: string;
  kind: "reference";
  role: ReferenceRole;
  /** キャスト系シートの場合は対象 castId。背景・小道具・画風基準の場合は null。 */
  castId: string | null;
  /** 衣装・状態バリアント ID（既定: "base"）。 */
  variantId: string;
  /** 視点別背景アンカーの場合の視点タグ（"establishing" | "reverse" 等）または小道具 ID。 */
  tag: string | null;
  status: SlotStatus;
}

export type Slot = PanelSlot | ReferenceSlot;

/**
 * Slot 内部の軽量親子履歴（ADR-001）。
 */
export interface Revision {
  id: string;
  slotId: string;
  parentId: string | null;
  kind: RevisionKind;
  imagePath: string;
  maskPath: string | null;
  auditScore: number | null;
  isActive: boolean;
  createdAt: string;
}

/** 指定した revisionId のみを `isActive: true` にした新しい配列を返す（不変更新）。 */
export function activateRevision(
  revisions: readonly Revision[],
  targetRevisionId: string,
): Revision[] {
  if (!revisions.some((rev) => rev.id === targetRevisionId)) {
    throw new Error(
      `Revision "${targetRevisionId}" was not found in slot revisions`,
    );
  }
  return revisions.map((rev) => ({
    ...rev,
    isActive: rev.id === targetRevisionId,
  }));
}

export interface NonDegradationEvaluation {
  revisions: Revision[];
  activeRevisionId: string;
  rolledBack: boolean;
}

/**
 * ADR-007 非劣化ロールバック:
 * Inpaint 後の再監査スコアが親 `Revision` の `auditScore` を下回った場合は親へ自動ロールバックし、
 * 以上であれば新しい `Revision` をアクティブにする。
 */
export function applyNonDegradationRule(
  revisions: readonly Revision[],
  candidateRevisionId: string,
): NonDegradationEvaluation {
  const candidate = revisions.find((rev) => rev.id === candidateRevisionId);
  if (!candidate) {
    throw new Error(
      `Candidate revision "${candidateRevisionId}" was not found`,
    );
  }
  if (candidate.parentId) {
    const parent = revisions.find((rev) => rev.id === candidate.parentId);
    if (
      parent &&
      parent.auditScore !== null &&
      candidate.auditScore !== null &&
      candidate.auditScore < parent.auditScore
    ) {
      return {
        revisions: activateRevision(revisions, parent.id),
        activeRevisionId: parent.id,
        rolledBack: true,
      };
    }
  }
  return {
    revisions: activateRevision(revisions, candidate.id),
    activeRevisionId: candidate.id,
    rolledBack: false,
  };
}

export interface RetryBudgetLimits {
  maxRerolls: number;
  maxInpaints: number;
}

export const DEFAULT_RETRY_BUDGET: RetryBudgetLimits = {
  maxRerolls: 2,
  maxInpaints: 2,
};

/**
 * ADR-007 有限停止:
 * リトライ上限に達して合格基準へ届かない場合、最良スコアの `Revision` をアクティブに維持したまま
 * `awaiting_review` ステート用の判定結果を返す。
 */
export function selectBestRevisionOnBudgetExhausted(
  revisions: readonly Revision[],
): Revision | null {
  if (revisions.length === 0) return null;
  let best = revisions[0]!;
  for (let i = 1; i < revisions.length; i += 1) {
    const current = revisions[i]!;
    const bestScore = best.auditScore ?? Number.NEGATIVE_INFINITY;
    const currentScore = current.auditScore ?? Number.NEGATIVE_INFINITY;
    if (currentScore > bestScore) {
      best = current;
    }
  }
  return best;
}

// --- ADR-006 キャスト Tier 別ゲート & StorySection 10枚参照コンパイラ ---

export type CastBalloonStylePreference =
  | "normal"
  | "thought"
  | "shout"
  | "telecom"
  | "machine"
  | "vo"
  | "caption"
  | "monitor";

export interface CastVoiceProfile {
  /** 通常発話時に既定適用する吹き出しスタイル（例: AI は "machine"、人間は "normal"）。 */
  balloonStyle?: CastBalloonStylePreference;
  /** 無線・通信発話時に適用するスタイル。 */
  telecomStyle?: "telecom" | "machine" | "normal";
  /** 既定の書字方向（システム/HUD 系キャスト等）。 */
  writingMode?: "vertical-rl" | "horizontal-tb";
}

export interface CastDefinition {
  id: string;
  name: string;
  tier: CastTier;
  /** 被写体の種別（省略時は appearancePrompt から推論、既定 "human"）。 */
  archetype?: CastArchetype;
  /** mob を含む全キャストの構造化外見テキスト記述。 */
  appearancePrompt: string;
  /** 話者ごとの吹き出しスタイル・書字方向の一貫性プロファイル（任意）。 */
  voiceProfile?: CastVoiceProfile;
}

const MECHA_ARCHETYPE_HINT_RE =
  /\b(mecha|robot|mech|android|drone|spaceship|airship|monolith)\b/i;

/**
 * キャストの実効種別（human / mecha / creature / object）を決定する。
 * 明示 `archetype` を最優先し、未指定時のみ汎用キーワードで `"mecha"` を補助推論する。
 */
export function resolveEffectiveCastArchetype(
  cast:
    Pick<CastDefinition, "archetype" | "appearancePrompt"> | null | undefined,
): CastArchetype {
  if (cast?.archetype) return cast.archetype;
  if (
    cast?.appearancePrompt &&
    MECHA_ARCHETYPE_HINT_RE.test(cast.appearancePrompt)
  ) {
    return "mecha";
  }
  return "human";
}

export interface CastGateIssue {
  castId: string;
  variantId: string;
  tier: CastTier;
  missingRoles: ReferenceRole[];
  message: string;
}

export interface ActiveReferenceAsset {
  slot: ReferenceSlot;
  activeRevision: Revision;
}

/**
 * 本編コマの ComfyUI 投入直前に適用するキャスト Tier 別リファレンスゲート（ADR-006）。
 * ネーム・2Dポーン配置段階では呼ばず、画像生成ジョブ投入直前にのみ検証する。
 */
export function validateCastTierGate(
  appearingCasts: readonly { cast: CastDefinition; variantId?: string }[],
  availableReferences: readonly ActiveReferenceAsset[],
): { ok: boolean; issues: CastGateIssue[] } {
  const issues: CastGateIssue[] = [];
  const seenKeys = new Set<string>();

  for (const entry of appearingCasts) {
    const variantId = entry.variantId?.trim() || "base";
    const dedupKey = `${entry.cast.id}::${variantId}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    if (entry.cast.tier === "mob") {
      if (!entry.cast.appearancePrompt.trim()) {
        issues.push({
          castId: entry.cast.id,
          variantId,
          tier: "mob",
          missingRoles: [],
          message: `端役キャスト "${entry.cast.id}" に構造化外見テキスト記述 (appearancePrompt) がありません。`,
        });
      }
      continue;
    }

    const requiredRoles =
      entry.cast.tier === "principal"
        ? PRINCIPAL_REQUIRED_REFERENCE_ROLES
        : SUPPORTING_REQUIRED_REFERENCE_ROLES;

    const matchingRoles = new Set(
      availableReferences
        .filter(
          (ref) =>
            ref.slot.castId === entry.cast.id &&
            ref.slot.variantId === variantId &&
            Boolean(ref.activeRevision.imagePath),
        )
        .map((ref) => ref.slot.role),
    );

    const missingRoles = requiredRoles.filter(
      (role) => !matchingRoles.has(role),
    );
    if (missingRoles.length > 0) {
      issues.push({
        castId: entry.cast.id,
        variantId,
        tier: entry.cast.tier,
        missingRoles,
        message: `キャスト "${entry.cast.id}" (tier=${entry.cast.tier}, variant=${variantId}) の必須リファレンスが不足しています: ${missingRoles.join(", ")}`,
      });
    }
  }

  return { ok: issues.length === 0, issues };
}

export type PanelBackgroundMode = "scene" | "effect" | "blank";

export interface PropSpec {
  name?: string;
  /** 物理サイズ基準（例: "palm-sized 8cm cube", "2m sport motorcycle"）。 */
  scaleNote?: string;
  /** 同一コマ内での増殖を禁止する単一オブジェクトか（既定 true）。 */
  unique?: boolean;
}

export interface StorySectionMemory {
  id: string;
  projectId: string;
  title: string;
  locationTag: string;
  timeOfDayTag: string;
  /** castId -> 現在アクティブな variantId（省略時は "base"）。 */
  castVariants: Record<string, string>;
  /** viewTag ("establishing" | "reverse" 等) -> ReferenceSlot.id。 */
  backgroundAnchors: Record<string, string>;
  /** 重要小道具の ReferenceSlot.id（最大 2 点）。 */
  propSlotIds: string[];
  /** slotId または tag -> 小道具の物理サイズ基準・単一性制約。 */
  propSpecs?: Record<string, PropSpec>;
  /** castId -> セクション全体で維持するダメージ・衣装破損・状態メモ。 */
  castConditions?: Record<string, string>;
  /** 画風基準の ReferenceSlot.id（最大 1 点）。 */
  styleSlotId: string | null;
}

export interface CompiledReferenceEntry {
  slotId: string;
  revisionId: string;
  imagePath: string;
  category: "cast" | "background" | "prop" | "style";
  castId?: string;
  tag?: string | null;
  role: ReferenceRole;
}

export const FLUX3_KLEIN_MAX_REFERENCES = 10;
export const MAX_CAST_REFERENCES_PER_PANEL = 4;
export const MAX_PROP_REFERENCES_PER_PANEL = 2;

/**
 * ADR-006 決定論的 10 枚参照枠コンパイラ:
 * 優先順:
 *   1. 登場キャスト（各 1 枚・最大 4 名: principal はポーンの 8 方向向きに最も近いスライス三面図、supporting は全身）
 *   2. 該当視点の背景（1 枚、`backgroundMode` が `'effect'` または `'blank'` の時は自動除外）
 *   3. 重要小道具（最大 2 枚）
 *   4. 画風基準（1 枚）
 */
export function compileStorySectionReferences(input: {
  section: StorySectionMemory;
  pawns: readonly { castId: string; variantId?: string; facing: BodyFacing8 }[];
  castById: ReadonlyMap<string, CastDefinition>;
  backgroundMode: PanelBackgroundMode;
  viewTag?: string;
  /** コマ単位の明示小道具スコープ（slotId または tag）。空配列で小道具参照を明示除外、undefined で section.propSlotIds へフォールバック。 */
  activePropIds?: readonly string[];
  availableReferences: readonly ActiveReferenceAsset[];
}): CompiledReferenceEntry[] {
  const compiled: CompiledReferenceEntry[] = [];
  const bySlotId = new Map<string, ActiveReferenceAsset>();
  for (const ref of input.availableReferences) {
    bySlotId.set(ref.slot.id, ref);
  }

  // 1. 登場キャスト（最大4名、各1枚）
  const seenCasts = new Set<string>();
  for (const pawn of input.pawns) {
    if (seenCasts.size >= MAX_CAST_REFERENCES_PER_PANEL) break;
    if (seenCasts.has(pawn.castId)) continue;
    const cast = input.castById.get(pawn.castId);
    if (!cast || cast.tier === "mob") continue;

    const variantId =
      pawn.variantId?.trim() ||
      input.section.castVariants[pawn.castId] ||
      "base";
    const preferredRole: ReferenceRole =
      cast.tier === "principal"
        ? facingToTurnaroundRole(pawn.facing)
        : "full_body";

    const chosen =
      input.availableReferences.find(
        (ref) =>
          ref.slot.castId === pawn.castId &&
          ref.slot.variantId === variantId &&
          ref.slot.role === preferredRole,
      ) ??
      input.availableReferences.find(
        (ref) =>
          ref.slot.castId === pawn.castId &&
          ref.slot.variantId === variantId &&
          ref.slot.role === "full_body",
      );

    if (chosen) {
      seenCasts.add(pawn.castId);
      compiled.push({
        slotId: chosen.slot.id,
        revisionId: chosen.activeRevision.id,
        imagePath: chosen.activeRevision.imagePath,
        category: "cast",
        castId: pawn.castId,
        role: chosen.slot.role,
      });
    }
  }

  // 2. 視点別背景アンカー（1枚、effect / blank 時は自動除外）
  if (input.backgroundMode === "scene") {
    const viewKey = input.viewTag?.trim() || "establishing";
    const bgSlotId =
      input.section.backgroundAnchors[viewKey] ??
      input.section.backgroundAnchors.establishing;
    if (bgSlotId) {
      const bgRef = bySlotId.get(bgSlotId);
      if (bgRef) {
        compiled.push({
          slotId: bgRef.slot.id,
          revisionId: bgRef.activeRevision.id,
          imagePath: bgRef.activeRevision.imagePath,
          category: "background",
          role: bgRef.slot.role,
        });
      }
    }
  }

  // 3. 重要小道具（最大2枚: コマ明示スコープがあればそれを優先、無ければ section.propSlotIds）
  if (input.activePropIds !== undefined) {
    const seenPropSlots = new Set<string>();
    for (const idOrTag of input.activePropIds) {
      if (seenPropSlots.size >= MAX_PROP_REFERENCES_PER_PANEL) break;
      const direct = bySlotId.get(idOrTag);
      const propRef =
        direct && direct.slot.role === "prop"
          ? direct
          : input.availableReferences.find(
              (ref) => ref.slot.role === "prop" && ref.slot.tag === idOrTag,
            );
      if (propRef && !seenPropSlots.has(propRef.slot.id)) {
        seenPropSlots.add(propRef.slot.id);
        compiled.push({
          slotId: propRef.slot.id,
          revisionId: propRef.activeRevision.id,
          imagePath: propRef.activeRevision.imagePath,
          category: "prop",
          tag: propRef.slot.tag,
          role: propRef.slot.role,
        });
      }
    }
  } else {
    for (const propSlotId of input.section.propSlotIds.slice(
      0,
      MAX_PROP_REFERENCES_PER_PANEL,
    )) {
      const propRef = bySlotId.get(propSlotId);
      if (propRef) {
        compiled.push({
          slotId: propRef.slot.id,
          revisionId: propRef.activeRevision.id,
          imagePath: propRef.activeRevision.imagePath,
          category: "prop",
          tag: propRef.slot.tag,
          role: propRef.slot.role,
        });
      }
    }
  }

  // 4. 画風基準（1枚）
  if (input.section.styleSlotId) {
    const styleRef = bySlotId.get(input.section.styleSlotId);
    if (styleRef) {
      compiled.push({
        slotId: styleRef.slot.id,
        revisionId: styleRef.activeRevision.id,
        imagePath: styleRef.activeRevision.imagePath,
        category: "style",
        role: styleRef.slot.role,
      });
    }
  }

  return compiled.slice(0, FLUX3_KLEIN_MAX_REFERENCES);
}
