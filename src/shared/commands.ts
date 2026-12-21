/**
 * ADR-004 共通 Command API プロトコル定義（Zod スキーマ）。
 *
 * 人間の GUI ドロップ確定（`actor: "human"`）も、外部エージェントの AOT CLI 操作（`actor: "agent"`）も、
 * すべて同一の `CommandEnvelope` としてサーバーへ送信し、楽観ロック `expectedVersion`・幾何検証・
 * `Bun.diff` 構造差分ログ記録を強制する。
 */
import { z } from "zod";
import {
  CAST_ARCHETYPES,
  type CastArchetype,
  type CastDefinition,
  type CastTier,
  type PanelSlot,
  type ReferenceRole,
  type ReferenceSlot,
  type Revision,
  type RevisionKind,
  type Slot,
  type SlotStatus,
  type StorySectionMemory,
} from "./domain";
import {
  FeedbackPinV04Schema,
  PanelCropV04Schema,
  ProtrusionSpecV04Schema,
  SpecBalloonV04Schema,
  SpecPageV04Schema,
  SpecSfxV04Schema,
  StagePawnV04Schema,
  type SpecPageV04,
  type SpecPreflightDiagnostic,
} from "./specV04";

export const COMMAND_ACTORS = ["human", "agent"] as const;
export type CommandActor = (typeof COMMAND_ACTORS)[number];

const FiniteNum = z.number().finite();
const PointPair = z.tuple([FiniteNum, FiniteNum]);
const BoundsTuple = z
  .tuple([FiniteNum, FiniteNum, FiniteNum, FiniteNum])
  .refine(([x1, y1, x2, y2]) => x2 > x1 && y2 > y1, {
    message: "bounds must satisfy x2 > x1 and y2 > y1",
  });

const CastTierSchema: z.ZodType<CastTier> = z.enum([
  "principal",
  "supporting",
  "mob",
]);

const CastArchetypeSchema: z.ZodType<CastArchetype> = z.enum(CAST_ARCHETYPES);

const CastVoiceProfileSchema = z.object({
  balloonStyle: z
    .enum([
      "normal",
      "thought",
      "shout",
      "telecom",
      "machine",
      "vo",
      "caption",
      "monitor",
    ])
    .optional(),
  telecomStyle: z.enum(["telecom", "machine", "normal"]).optional(),
  writingMode: z.enum(["vertical-rl", "horizontal-tb"]).optional(),
});

export const CastDefinitionSchema: z.ZodType<CastDefinition> = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  tier: CastTierSchema,
  archetype: CastArchetypeSchema.optional(),
  appearancePrompt: z.string(),
  voiceProfile: CastVoiceProfileSchema.optional(),
});

export const ReferenceRoleSchema: z.ZodType<ReferenceRole> = z.enum([
  "front_face",
  "full_body",
  "turnaround_front",
  "turnaround_side",
  "turnaround_back",
  "expressions",
  "background_anchor",
  "prop",
  "style",
]);

export const RevisionKindSchema: z.ZodType<RevisionKind> = z.enum([
  "txt2img",
  "inpaint",
  "cutout",
]);

export const SlotStatusSchema: z.ZodType<SlotStatus> = z.enum([
  "draft",
  "ready",
  "generating",
  "auditing",
  "awaiting_review",
  "approved",
]);

export const CreateProjectCommandSchema = z.object({
  type: z.literal("create-project"),
  projectId: z.string().min(1).optional(),
  title: z.string().min(1),
  readingDirection: z.enum(["rtl", "ltr"]).default("rtl"),
  aspectRatio: z
    .tuple([FiniteNum.positive(), FiniteNum.positive()])
    .default([182, 257]),
  fountainSource: z.string().default(""),
  casts: z.array(CastDefinitionSchema).default([]),
});

export const UpdateScriptCommandSchema = z.object({
  type: z.literal("update-script"),
  projectId: z.string().min(1),
  fountainSource: z.string(),
});

export const UpsertCastCommandSchema = z.object({
  type: z.literal("upsert-cast"),
  projectId: z.string().min(1),
  cast: CastDefinitionSchema,
});

export const PropSpecSchema = z.object({
  name: z.string().min(1).optional(),
  scaleNote: z.string().max(200).optional(),
  unique: z.boolean().optional(),
});

export const UpsertStorySectionCommandSchema = z.object({
  type: z.literal("upsert-story-section"),
  projectId: z.string().min(1),
  orderIndex: z.number().int().min(0).default(0),
  section: z.object({
    id: z.string().min(1),
    title: z.string().min(1),
    locationTag: z.string().default(""),
    timeOfDayTag: z.string().default(""),
    castVariants: z.record(z.string(), z.string()).default({}),
    backgroundAnchors: z.record(z.string(), z.string()).default({}),
    propSlotIds: z.array(z.string().min(1)).max(12).default([]),
    propSpecs: z.record(z.string(), PropSpecSchema).default({}),
    castConditions: z.record(z.string(), z.string()).default({}),
    styleSlotId: z.string().min(1).nullable().default(null),
  }),
});

export const CreatePageCommandSchema = z.object({
  type: z.literal("create-page"),
  projectId: z.string().min(1),
  pageId: z.string().min(1).optional(),
  pageNumber: z.number().int().min(1).optional(),
  storySectionId: z.string().min(1).nullable().optional(),
  /** 内蔵レイアウトテンプレート ID（例: "builtin:three-hero-top"）。 */
  presetId: z.string().min(1).optional(),
  /** 外部 JSON5 レイアウトテンプレート文字列（`Bun.JSON5.parse` で取り込み）。 */
  externalTemplateJson5: z.string().min(1).optional(),
  /** 直接 SPEC v0.4 標準オブジェクトを指定する場合。 */
  spec: SpecPageV04Schema.optional(),
});

export const ReorderPagesCommandSchema = z.object({
  type: z.literal("reorder-pages"),
  projectId: z.string().min(1),
  orderedPageIds: z.array(z.string().min(1)).min(1),
});

export const DeletePageCommandSchema = z.object({
  type: z.literal("delete-page"),
  projectId: z.string().min(1),
  pageId: z.string().min(1),
});

export const ReplacePageSpecCommandSchema = z.object({
  type: z.literal("replace-page-spec"),
  projectId: z.string().min(1),
  pageId: z.string().min(1),
  expectedVersion: z.number().int().min(1),
  spec: SpecPageV04Schema,
});

export const MovePanelVertexCommandSchema = z.object({
  type: z.literal("move-panel-vertex"),
  projectId: z.string().min(1),
  pageId: z.string().min(1),
  expectedVersion: z.number().int().min(1),
  panelId: z.string().min(1),
  vertexIndex: z.number().int().min(0),
  position: PointPair,
});

export const SplitPanelCommandSchema = z.object({
  type: z.literal("split-panel"),
  projectId: z.string().min(1),
  pageId: z.string().min(1),
  expectedVersion: z.number().int().min(1),
  panelId: z.string().min(1),
  newPanelId: z.string().min(1).optional(),
  lineStart: PointPair,
  lineEnd: PointPair,
  gutter: FiniteNum.min(0).max(0.2).default(0.02),
});

export const SlideSharedBoundaryCommandSchema = z.object({
  type: z.literal("slide-shared-boundary"),
  projectId: z.string().min(1),
  pageId: z.string().min(1),
  expectedVersion: z.number().int().min(1),
  boundaryId: z.string().min(1),
  delta: FiniteNum,
});

export const SlantSharedBoundaryCommandSchema = z.object({
  type: z.literal("slant-shared-boundary"),
  projectId: z.string().min(1),
  pageId: z.string().min(1),
  expectedVersion: z.number().int().min(1),
  boundaryId: z.string().min(1),
  angleDeg: FiniteNum.min(-40).max(40),
});

export const UpsertStagePawnCommandSchema = z.object({
  type: z.literal("upsert-stage-pawn"),
  projectId: z.string().min(1),
  pageId: z.string().min(1),
  expectedVersion: z.number().int().min(1),
  panelId: z.string().min(1),
  pawn: StagePawnV04Schema,
});

export const RemoveStagePawnCommandSchema = z.object({
  type: z.literal("remove-stage-pawn"),
  projectId: z.string().min(1),
  pageId: z.string().min(1),
  expectedVersion: z.number().int().min(1),
  panelId: z.string().min(1),
  pawnId: z.string().min(1),
});

export const AddFeedbackPinCommandSchema = z.object({
  type: z.literal("add-feedback-pin"),
  projectId: z.string().min(1),
  pageId: z.string().min(1),
  expectedVersion: z.number().int().min(1),
  panelId: z.string().min(1),
  pin: FeedbackPinV04Schema,
});

export const ResolveFeedbackPinCommandSchema = z.object({
  type: z.literal("resolve-feedback-pin"),
  projectId: z.string().min(1),
  pageId: z.string().min(1),
  expectedVersion: z.number().int().min(1),
  panelId: z.string().min(1),
  pinId: z.string().min(1),
  resolved: z.boolean().default(true),
});

export const UpdateFeedbackPinCommandSchema = z.object({
  type: z.literal("update-feedback-pin"),
  projectId: z.string().min(1),
  pageId: z.string().min(1),
  expectedVersion: z.number().int().min(1),
  panelId: z.string().min(1),
  pinId: z.string().min(1),
  instruction: z.string().min(1).optional(),
  targetNoun: z.string().min(1).nullable().optional(),
  position: PointPair.optional(),
  region: BoundsTuple.nullable().optional(),
  resolved: z.boolean().optional(),
});

export const RemoveFeedbackPinCommandSchema = z.object({
  type: z.literal("remove-feedback-pin"),
  projectId: z.string().min(1),
  pageId: z.string().min(1),
  expectedVersion: z.number().int().min(1),
  panelId: z.string().min(1),
  pinId: z.string().min(1),
});

export const SetPanelProtrusionCommandSchema = z.object({
  type: z.literal("set-panel-protrusion"),
  projectId: z.string().min(1),
  pageId: z.string().min(1),
  expectedVersion: z.number().int().min(1),
  panelId: z.string().min(1),
  protrusion: ProtrusionSpecV04Schema.nullable(),
});

export const UpdatePanelAttributesCommandSchema = z.object({
  type: z.literal("update-panel-attributes"),
  projectId: z.string().min(1),
  pageId: z.string().min(1),
  expectedVersion: z.number().int().min(1),
  panelId: z.string().min(1),
  backgroundMode: z.enum(["scene", "effect", "blank"]).optional(),
  shotScale: z
    .enum(["closeup", "medium", "wide", "establishing"])
    .nullable()
    .optional(),
  viewTag: z.string().min(1).nullable().optional(),
  sceneNote: z.string().min(1).max(400).nullable().optional(),
  crop: PanelCropV04Schema.nullable().optional(),
  activePropIds: z.array(z.string().min(1)).max(4).nullable().optional(),
});

export const AutoLayoutBalloonsCommandSchema = z.object({
  type: z.literal("auto-layout-balloons"),
  projectId: z.string().min(1),
  pageId: z.string().min(1),
  expectedVersion: z.number().int().min(1),
  seed: z.number().int().default(1),
  /** コマ外接面積に対する吹き出し合計面積の推奨上限（0.15..0.95、既定 0.46）。 */
  maxPanelCoverageRatio: FiniteNum.min(0.15).max(0.95).optional(),
  avoidZones: z
    .array(
      z.object({
        x: FiniteNum,
        y: FiniteNum,
        width: FiniteNum.positive(),
        height: FiniteNum.positive(),
        label: z.string().optional(),
      }),
    )
    .default([]),
  items: z.array(
    z.object({
      id: z.string().min(1),
      text: z.string().min(1),
      speakerCastId: z.string().min(1).nullable().optional(),
      speakerLabel: z.string().default(""),
      semanticKind: z
        .enum(["dialogue", "monologue", "narration", "sfx"])
        .default("dialogue"),
      balloonStyle: z
        .enum([
          "normal",
          "thought",
          "shout",
          "telecom",
          "machine",
          "vo",
          "caption",
          "monitor",
        ])
        .optional(),
      shape: SpecBalloonV04Schema.shape.shape.optional(),
      writingMode: z.enum(["vertical-rl", "horizontal-tb"]).optional(),
      fontSize: FiniteNum.min(0.012).max(0.2).optional(),
      preferredPanelId: z.string().min(1).nullable().optional(),
      /** `preferredPanelId` のエイリアス（SpecBalloonV04 と統一）。両方指定時は `preferredPanelId` を優先。 */
      panelId: z.string().min(1).nullable().optional(),
      /** 任意の中心座標ヒント [x, y]（例: ページ左下「END OF EPISODE」配置）。 */
      preferredCenter: PointPair.nullable().optional(),
    }),
  ),
});

export const EnsureReferenceSlotCommandSchema = z.object({
  type: z.literal("ensure-reference-slot"),
  projectId: z.string().min(1),
  slotId: z.string().min(1).optional(),
  role: ReferenceRoleSchema,
  castId: z.string().min(1).nullable().default(null),
  variantId: z.string().min(1).default("base"),
  tag: z.string().min(1).nullable().default(null),
});

export const RecordRevisionCommandSchema = z.object({
  type: z.literal("record-revision"),
  projectId: z.string().min(1),
  slotId: z.string().min(1),
  revisionId: z.string().min(1).optional(),
  parentId: z.string().min(1).nullable().default(null),
  kind: RevisionKindSchema,
  imagePath: z.string().min(1),
  maskPath: z.string().min(1).nullable().default(null),
  auditScore: FiniteNum.min(0).max(1).nullable().default(null),
});

export const ActivateRevisionCommandSchema = z.object({
  type: z.literal("activate-revision"),
  projectId: z.string().min(1),
  slotId: z.string().min(1),
  revisionId: z.string().min(1),
});

export const UpsertSfxCommandSchema = z.object({
  type: z.literal("upsert-sfx"),
  projectId: z.string().min(1),
  pageId: z.string().min(1),
  expectedVersion: z.number().int().min(1),
  sfx: SpecSfxV04Schema,
});

export const RemoveSfxCommandSchema = z.object({
  type: z.literal("remove-sfx"),
  projectId: z.string().min(1),
  pageId: z.string().min(1),
  expectedVersion: z.number().int().min(1),
  sfxId: z.string().min(1),
});

export const UpdateSlotStatusCommandSchema = z.object({
  type: z.literal("update-slot-status"),
  projectId: z.string().min(1),
  slotId: z.string().min(1),
  status: SlotStatusSchema,
});

export const MangaCommandSchema = z.discriminatedUnion("type", [
  CreateProjectCommandSchema,
  UpdateScriptCommandSchema,
  UpsertCastCommandSchema,
  UpsertStorySectionCommandSchema,
  CreatePageCommandSchema,
  ReorderPagesCommandSchema,
  DeletePageCommandSchema,
  ReplacePageSpecCommandSchema,
  MovePanelVertexCommandSchema,
  SplitPanelCommandSchema,
  SlideSharedBoundaryCommandSchema,
  SlantSharedBoundaryCommandSchema,
  UpsertStagePawnCommandSchema,
  RemoveStagePawnCommandSchema,
  AddFeedbackPinCommandSchema,
  UpdateFeedbackPinCommandSchema,
  ResolveFeedbackPinCommandSchema,
  RemoveFeedbackPinCommandSchema,
  SetPanelProtrusionCommandSchema,
  UpdatePanelAttributesCommandSchema,
  AutoLayoutBalloonsCommandSchema,
  EnsureReferenceSlotCommandSchema,
  RecordRevisionCommandSchema,
  ActivateRevisionCommandSchema,
  UpsertSfxCommandSchema,
  RemoveSfxCommandSchema,
  UpdateSlotStatusCommandSchema,
]);

export type MangaCommand = z.infer<typeof MangaCommandSchema>;

export const CommandEnvelopeSchema = z.object({
  actor: z.enum(COMMAND_ACTORS),
  command: MangaCommandSchema,
});

export type CommandEnvelope = z.infer<typeof CommandEnvelopeSchema>;

// --- 永続化エンティティ & レスポンス型 ---

export interface ProjectRecord {
  id: string;
  title: string;
  readingDirection: "rtl" | "ltr";
  aspectRatio: [number, number];
  fountainSource: string;
  casts: CastDefinition[];
  createdAt: string;
  updatedAt: string;
}

export interface PageRecord {
  id: string;
  projectId: string;
  pageNumber: number;
  storySectionId: string | null;
  version: number;
  spec: SpecPageV04;
  createdAt: string;
  updatedAt: string;
}

export interface StorySectionRecord extends StorySectionMemory {
  orderIndex: number;
  createdAt: string;
  updatedAt: string;
}

export interface CommandLogRecord {
  id: string;
  projectId: string;
  pageId: string | null;
  actor: CommandActor;
  commandType: MangaCommand["type"];
  expectedVersion: number | null;
  resultingVersion: number | null;
  payloadJson: string;
  /** `Bun.diff.createPatch` による変更前後の unified diff（初回作成や差分なしは null）。 */
  diffPatch: string | null;
  createdAt: string;
}

export interface ProjectSnapshot {
  project: ProjectRecord;
  storySections: StorySectionRecord[];
  pages: PageRecord[];
  slots: Slot[];
  revisions: Revision[];
}

export interface CommandExecutionOutcome {
  commandType: MangaCommand["type"];
  projectId: string;
  page?: PageRecord;
  pages?: PageRecord[];
  project?: ProjectRecord;
  storySection?: StorySectionRecord;
  slot?: PanelSlot | ReferenceSlot;
  revision?: Revision;
  rolledBackToParent?: boolean;
  regenerationRoute?: "txt2img" | "inpaint" | "noop";
  unplacedBalloonIds?: string[];
  balloonWarnings?: string[];
  diagnostics: SpecPreflightDiagnostic[];
  logEntry: CommandLogRecord;
}

export interface ProjectSseEvent {
  eventId: string;
  projectId: string;
  pageId: string | null;
  version: number | null;
  actor: CommandActor;
  commandType: MangaCommand["type"];
  timestamp: string;
}
