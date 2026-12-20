/**
 * ADR-002 / ADR-004 / ADR-006 / ADR-007 共通 Command API 実行エンジン。
 *
 * - すべての状態変更（人間の GUI 確定・エージェントの AOT CLI 操作）を単一のトランザクション経路へ集約する。
 * - ページ空間更新時は楽観ロック `expectedVersion` を CAS で強制し、競合時は `VersionConflictError` (HTTP 409) を送出する。
 * - 幾何健全性・RTL/LTR 読み順単調性・エージェント/人間の非対称プリフライト規則（ADR-006）を検証し、違反時は `CommandValidationError` (HTTP 422) を送出する。
 * - 脚本改稿および `pages.spec_json` の構造差分を `Bun.diff.createPatch` で記録する（ADR-002）。
 */
import { z } from "zod";
import {
  balloonInscribedFactor,
  ellipseBoundaryPoint,
} from "../shared/balloonShape";
import {
  constrainBalloonTailTipToBounds,
  initialBalloonTailTip,
} from "../shared/balloonTailAim";
import {
  CommandEnvelopeSchema,
  type CommandActor,
  type CommandEnvelope,
  type CommandExecutionOutcome,
  type CommandLogRecord,
  type MangaCommand,
  type PageRecord,
  type ProjectRecord,
  type ProjectSseEvent,
  type StorySectionRecord,
} from "../shared/commands";
import {
  orderPanelsByReadingDirection,
  runDialogueAutoLayout,
  type DialogueAutoLayoutItem,
} from "../shared/dialogueAutoLayout";
import {
  applyNonDegradationRule,
  type PanelSlot,
  type ReferenceSlot,
  type Revision,
} from "../shared/domain";
import { findLayoutPreset, LAYOUT_PRESETS } from "../shared/layoutPresets";
import {
  detectSharedBoundaries,
  moveBoundaryAlongNormal,
  toEditableNameLayout,
  validateEditedNameLayout,
} from "../shared/nameLayoutEdit";
import { panelBounds } from "../shared/pageLayout";
import {
  panelShapeToPolygon,
  splitPanelByLine,
} from "../shared/panelShapeEdit";
import {
  classifyPanelRegenerationRoute,
  pageLayoutToSpecV04,
  parseExternalTemplateJson5,
  parseSpecV04,
  serializeSpecV04,
  specV04ToPageLayout,
  validateSpecV04Preflight,
  type SpecBalloonV04,
  type SpecPageV04,
  type SpecPanelV04,
  type SpecPreflightDiagnostic,
} from "../shared/specV04";
import { stripRubyAnnotations } from "../shared/textLayout";
import { createEntityId, type MangaStore } from "./db";

export class NotFoundError extends Error {
  readonly statusCode = 404;
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

export class VersionConflictError extends Error {
  readonly statusCode = 409;
  readonly pageId: string;
  readonly expectedVersion: number;
  readonly currentVersion: number;
  readonly latestPage: PageRecord | null;

  constructor(
    pageId: string,
    expectedVersion: number,
    currentVersion: number,
    latestPage: PageRecord | null = null,
  ) {
    super(
      `Optimistic lock conflict on page "${pageId}": expected version ${expectedVersion}, actual version ${currentVersion}`,
    );
    this.name = "VersionConflictError";
    this.pageId = pageId;
    this.expectedVersion = expectedVersion;
    this.currentVersion = currentVersion;
    this.latestPage = latestPage;
  }
}

export interface CommandValidationIssue {
  code: string;
  message: string;
  panelId?: string;
  balloonId?: string;
  path?: string;
  expected?: string | string[];
  received?: unknown;
  hint?: string;
  recoveryCommand?: string;
}

export class CommandValidationError extends Error {
  readonly statusCode = 422;
  readonly issues: CommandValidationIssue[];

  constructor(message: string, issues: CommandValidationIssue[] = []) {
    super(message);
    this.name = "CommandValidationError";
    this.issues = issues;
  }
}

function formatZodValidationIssues(
  zodIssues: readonly z.ZodIssue[],
  issueCode = "invalid-command-schema",
): CommandValidationIssue[] {
  return zodIssues.map((issue): CommandValidationIssue => {
    const path = issue.path.join(".");
    const pathLabel = path || "(root)";
    const message = path ? `${path}: ${issue.message}` : issue.message;

    if (issue.code === "invalid_enum_value") {
      const allowed = issue.options.map(String);
      return {
        code: issueCode,
        path,
        message,
        expected: allowed,
        received: issue.received,
        hint: `Allowed values for "${pathLabel}": ${allowed.join(", ")}. See "bun run cli workflow --json" (.enums) or "bun run cli schema".`,
      };
    }

    if (issue.code === "invalid_union_discriminator") {
      const allowed = issue.options.map(String);
      return {
        code: issueCode,
        path,
        message,
        expected: allowed,
        hint: `Unsupported discriminator at "${pathLabel}". Allowed values: ${allowed.join(", ")}. See "bun run cli schema".`,
      };
    }

    if (issue.code === "invalid_union") {
      const nestedOptions = new Set<string>();
      for (const unionErr of issue.unionErrors) {
        for (const sub of unionErr.issues) {
          if (
            sub.code === "invalid_enum_value" ||
            sub.code === "invalid_union_discriminator"
          ) {
            for (const opt of sub.options) nestedOptions.add(String(opt));
          } else if (sub.code === "invalid_literal") {
            nestedOptions.add(String(sub.expected));
          }
        }
      }
      const expected =
        nestedOptions.size > 0 ? Array.from(nestedOptions) : undefined;
      return {
        code: issueCode,
        path,
        message,
        ...(expected ? { expected } : {}),
        hint: expected
          ? `Field "${pathLabel}" did not match any supported variant. Candidate values: ${expected.join(", ")}. See "bun run cli schema" or "bun run cli workflow --json".`
          : `Field "${pathLabel}" did not match any supported schema variant. Inspect command contracts with "bun run cli schema" or "bun run cli workflow --json".`,
      };
    }

    if (issue.code === "invalid_literal") {
      return {
        code: issueCode,
        path,
        message,
        expected: String(issue.expected),
        received: issue.received,
        hint: `Field "${pathLabel}" must equal ${JSON.stringify(issue.expected)}.`,
      };
    }

    if (issue.code === "invalid_type") {
      return {
        code: issueCode,
        path,
        message,
        expected: issue.expected,
        received: issue.received,
        hint: `Field "${pathLabel}" expects ${issue.expected} (received ${issue.received}). See "bun run cli workflow --json" or "bun run cli schema".`,
      };
    }

    if (issue.code === "too_small") {
      const cmp = issue.inclusive ? ">=" : ">";
      return {
        code: issueCode,
        path,
        message,
        expected: `${cmp} ${String(issue.minimum)} (${issue.type})`,
        hint: `Field "${pathLabel}" is below the allowed minimum (${cmp} ${String(issue.minimum)}). See "bun run cli workflow --json" for sizing bounds.`,
      };
    }

    if (issue.code === "too_big") {
      const cmp = issue.inclusive ? "<=" : "<";
      return {
        code: issueCode,
        path,
        message,
        expected: `${cmp} ${String(issue.maximum)} (${issue.type})`,
        hint: `Field "${pathLabel}" exceeds the allowed maximum (${cmp} ${String(issue.maximum)}). See "bun run cli workflow --json" for sizing bounds.`,
      };
    }

    return {
      code: issueCode,
      path,
      message,
      hint: `Check payload field "${pathLabel}" against "bun run cli schema" or "bun run cli workflow --json".`,
    };
  });
}

function createUnifiedDiff(
  label: string,
  oldText: string,
  newText: string,
): string | null {
  if (oldText === newText) return null;
  const patch = Bun.diff.createPatch(oldText, newText, {
    oldFileName: `a/${label}`,
    newFileName: `b/${label}`,
    context: 3,
  });
  return patch || null;
}

const DEFAULT_AUTO_BALLOON_FONT_SIZE = 0.022;

/** 台詞文字量（ルビ除去後）と形状内接率・書字方向から吹き出しのサイズバリアント候補を決定的に見積もる。 */
function buildBalloonSizeVariants(
  text: string,
  options: {
    writingMode?: "vertical-rl" | "horizontal-tb";
    fontSize?: number;
    shape?: SpecBalloonV04["shape"];
  } = {},
): Array<{ x: number; y: number }> {
  const plain = stripRubyAnnotations(text).trim();
  const hasRuby = text.includes("《");
  const lines = plain
    .split(/\r?\n/)
    .map((line) => Array.from(line.trim()).length)
    .filter((len) => len > 0);
  const charCount = Math.max(
    1,
    lines.reduce((sum, len) => sum + len, 0),
  );
  const fontSize = options.fontSize ?? DEFAULT_AUTO_BALLOON_FONT_SIZE;
  const inscribed = Math.max(
    0.55,
    balloonInscribedFactor(options.shape ?? "ellipse"),
  );
  const linePitch = fontSize * 1.58 + (hasRuby ? fontSize * 0.45 : 0);
  const charPitch = fontSize * 1.08;

  if (options.writingMode === "horizontal-tb") {
    const longestLine = Math.max(1, ...lines, Math.min(charCount, 12));
    const calcHoriz = (maxCharsPerRow: number, scale = 1) => {
      const rows = Math.max(
        lines.length,
        lines.reduce(
          (sum, len) => sum + Math.max(1, Math.ceil(len / maxCharsPerRow)),
          0,
        ),
      );
      const cols = Math.min(longestLine, maxCharsPerRow);
      const innerW = cols * charPitch * scale;
      const innerH = rows * linePitch * scale;
      return {
        x: Math.min(0.46, Math.max(0.11, innerW / inscribed + 0.022)),
        y: Math.min(0.28, Math.max(0.06, innerH / inscribed + 0.02)),
      };
    };
    return [
      calcHoriz(14, 1),
      calcHoriz(11, 0.94),
      calcHoriz(9, 0.85),
      calcHoriz(7, 0.76),
    ];
  }

  const calcVertical = (maxCharsPerCol: number, scale = 1) => {
    const cols = Math.max(
      lines.length,
      lines.reduce(
        (sum, len) => sum + Math.max(1, Math.ceil(len / maxCharsPerCol)),
        0,
      ),
    );
    const maxColChars = Math.min(
      maxCharsPerCol,
      Math.max(1, ...lines, Math.ceil(charCount / cols)),
    );
    const innerW = cols * linePitch * scale;
    const innerH = maxColChars * charPitch * scale;
    return {
      x: Math.min(0.4, Math.max(0.075, innerW / inscribed + 0.018)),
      y: Math.min(0.46, Math.max(0.095, innerH / inscribed + 0.024)),
    };
  };

  return [
    calcVertical(10, 1),
    calcVertical(7, 1),
    calcVertical(6, 0.86),
    calcVertical(5, 0.75),
  ];
}

function resolveBalloonShapeForItem(
  obj: { kind: "balloon"; shape: SpecBalloonV04["shape"] } | { kind: "box" },
  explicitShape?: SpecBalloonV04["shape"],
  balloonStyle?: string,
): SpecBalloonV04["shape"] {
  if (explicitShape) return explicitShape;
  if (balloonStyle === "caption") return "caption";
  if (balloonStyle === "monitor" || balloonStyle === "machine") {
    return "roundRect";
  }
  if (balloonStyle === "vo") return "cloud";
  if (balloonStyle === "shout") return "jagged";
  if (balloonStyle === "telecom") return "spike";
  if (balloonStyle === "thought") return "thought";
  return obj.kind === "balloon" ? obj.shape : "caption";
}

function shouldSuppressBalloonTail(params: {
  objKind: "balloon" | "box";
  shape: SpecBalloonV04["shape"];
  semanticKind: "dialogue" | "monologue" | "narration" | "sfx";
  balloonStyle?: string;
}): boolean {
  if (params.objKind === "box") return true;
  if (params.semanticKind === "narration") return true;
  if (params.shape === "caption" || params.shape === "roundRect") return true;
  if (
    params.balloonStyle === "vo" ||
    params.balloonStyle === "caption" ||
    params.balloonStyle === "monitor" ||
    params.balloonStyle === "machine"
  ) {
    return true;
  }
  return false;
}

interface SiblingBalloonRect {
  id: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function pointHitsSiblingRect(
  x: number,
  y: number,
  siblings: readonly SiblingBalloonRect[],
  selfId: string,
  margin = 0.008,
): boolean {
  for (const s of siblings) {
    if (s.id === selfId) continue;
    if (
      x >= s.x0 - margin &&
      x <= s.x1 + margin &&
      y >= s.y0 - margin &&
      y <= s.y1 + margin
    ) {
      return true;
    }
  }
  return false;
}

function computeAimedBalloonTail(params: {
  balloonId: string;
  balloonCenter: { x: number; y: number };
  balloonSize: { x: number; y: number };
  orderIndex: number;
  speakerCastId?: string | null;
  balloonStyle?: string;
  panel: SpecPanelV04 | null;
  siblingRects: readonly SiblingBalloonRect[];
  tailWidth: number;
}): { tip: [number, number]; width: number } | null {
  const {
    balloonId,
    balloonCenter,
    balloonSize,
    orderIndex,
    speakerCastId,
    balloonStyle,
    panel,
    siblingRects,
  } = params;

  const speakerPawn =
    panel && speakerCastId
      ? (panel.subjects.find((subj) => subj.castId === speakerCastId) ?? null)
      : null;

  // Off-panel radio/comms or off-screen named speakers must not point a random tail at another character.
  if (balloonStyle === "telecom" && !speakerPawn) {
    return null;
  }
  if (speakerCastId && !speakerPawn) {
    return null;
  }
  if (!speakerCastId && (!panel || panel.subjects.length !== 1)) {
    return null;
  }

  const targetPawn = speakerPawn ?? panel?.subjects[0] ?? null;
  let localTip = initialBalloonTailTip(balloonCenter, balloonSize, orderIndex);

  if (targetPawn) {
    const headX = (targetPawn.bbox[0] + targetPawn.bbox[2]) * 0.5;
    const headY =
      targetPawn.bbox[1] + (targetPawn.bbox[3] - targetPawn.bbox[1]) * 0.25;
    const dx = headX - balloonCenter.x;
    const dy = headY - balloonCenter.y;
    const dist = Math.hypot(dx, dy);
    if (dist > 1e-4) {
      const rx = Math.max(1e-4, balloonSize.x / 2);
      const ry = Math.max(1e-4, balloonSize.y / 2);
      const boundary = ellipseBoundaryPoint(rx, ry, dx / dist, dy / dist);
      const boundaryDist = Math.hypot(boundary.x, boundary.y);
      const minReach = boundaryDist + 0.022;
      const maxReach = Math.min(
        boundaryDist + 0.085,
        Math.max(balloonSize.x, balloonSize.y) * 0.85,
      );
      const reach = Math.min(maxReach, Math.max(minReach, dist * 0.6));
      localTip = {
        x: (dx / dist) * reach,
        y: (dy / dist) * reach,
      };
    }
  }

  if (panel) {
    localTip = constrainBalloonTailTipToBounds(
      balloonCenter,
      localTip,
      panelBounds(panel.shape),
      0.015,
    );
  }

  const rx = Math.max(1e-4, balloonSize.x / 2);
  const ry = Math.max(1e-4, balloonSize.y / 2);
  let tipLen = Math.hypot(localTip.x, localTip.y);
  if (!(tipLen > 1e-4)) return null;

  const dirX = localTip.x / tipLen;
  const dirY = localTip.y / tipLen;
  const boundary = ellipseBoundaryPoint(rx, ry, dirX, dirY);
  const boundaryDist = Math.hypot(boundary.x, boundary.y);

  // Guard against tail piercing any sibling balloon's text/body
  if (siblingRects.length > 1) {
    let safeT = 1;
    const steps = 8;
    for (let s = 1; s <= steps; s += 1) {
      const t = 0.35 + (0.65 * s) / steps;
      const px = balloonCenter.x + localTip.x * t;
      const py = balloonCenter.y + localTip.y * t;
      if (pointHitsSiblingRect(px, py, siblingRects, balloonId, 0.008)) {
        safeT = Math.max(0, 0.35 + (0.65 * (s - 1)) / steps - 0.05);
        break;
      }
    }
    if (safeT < 1) {
      localTip = { x: localTip.x * safeT, y: localTip.y * safeT };
      tipLen = Math.hypot(localTip.x, localTip.y);
    }
  }

  // Reject degenerate stubby tails that don't clearly extend past the balloon body
  if (tipLen < boundaryDist + 0.016) {
    return null;
  }

  const cappedWidth = Math.min(
    0.026,
    params.tailWidth,
    Math.min(balloonSize.x, balloonSize.y) * 0.22,
  );
  return {
    tip: [localTip.x, localTip.y],
    width: Math.max(0.008, cappedWidth),
  };
}

/**
 * 読み順（`readingDirection`）に従ってパネルの `order` を 1..N の単調昇順に正規化する。
 */
function normalizePanelReadingOrder(spec: SpecPageV04): SpecPageV04 {
  const layout = specV04ToPageLayout(spec);
  const orderedLayoutPanels = orderPanelsByReadingDirection(
    layout.panels,
    spec.page.readingDirection,
  );
  const rankById = new Map<string, number>();
  orderedLayoutPanels.forEach((panel, idx) => {
    rankById.set(panel.id, idx + 1);
  });

  const reorderedPanels: SpecPanelV04[] = [...spec.panels]
    .map((panel) => ({
      ...panel,
      order: rankById.get(panel.id) ?? panel.order,
    }))
    .sort((a, b) => a.order - b.order);

  return {
    ...spec,
    panels: reorderedPanels,
  };
}

export type SseSubscriber = (event: ProjectSseEvent) => void;

export class CommandEngine {
  private readonly subscribers = new Map<string, Set<SseSubscriber>>();

  constructor(readonly store: MangaStore) {}

  subscribeProjectEvents(
    projectId: string,
    listener: SseSubscriber,
  ): () => void {
    let set = this.subscribers.get(projectId);
    if (!set) {
      set = new Set();
      this.subscribers.set(projectId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.subscribers.delete(projectId);
      }
    };
  }

  private emitSse(event: ProjectSseEvent): void {
    const listeners = this.subscribers.get(event.projectId);
    if (!listeners) return;
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // 個別クライアントの切断エラーは他購読者へ伝播させない。
      }
    }
  }

  /**
   * 任意の入力を `CommandEnvelopeSchema` で検証し、単一トランザクションで実行する。
   */
  execute(rawEnvelope: unknown): CommandExecutionOutcome {
    const parsed = CommandEnvelopeSchema.safeParse(rawEnvelope);
    if (!parsed.success) {
      throw new CommandValidationError(
        `Invalid command payload: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
        formatZodValidationIssues(
          parsed.error.issues,
          "invalid-command-schema",
        ),
      );
    }
    const envelope: CommandEnvelope = parsed.data;
    const outcome = this.store.transaction(() =>
      this.executeInTransaction(envelope.actor, envelope.command),
    );

    this.emitSse({
      eventId: outcome.logEntry.id,
      projectId: outcome.projectId,
      pageId: outcome.logEntry.pageId,
      version: outcome.logEntry.resultingVersion,
      actor: envelope.actor,
      commandType: outcome.commandType,
      timestamp: outcome.logEntry.createdAt,
    });

    return outcome;
  }

  private ensureProject(projectId: string): ProjectRecord {
    const project = this.store.getProject(projectId);
    if (!project) {
      throw new NotFoundError(`Project "${projectId}" was not found`);
    }
    return project;
  }

  private ensurePageForMutation(
    projectId: string,
    pageId: string,
    expectedVersion: number,
  ): PageRecord {
    this.ensureProject(projectId);
    const page = this.store.getPage(projectId, pageId);
    if (!page) {
      throw new NotFoundError(
        `Page "${pageId}" in project "${projectId}" was not found`,
      );
    }
    if (page.version !== expectedVersion) {
      throw new VersionConflictError(
        pageId,
        expectedVersion,
        page.version,
        page,
      );
    }
    return page;
  }

  /**
   * ページ内の各 `SpecPanelV04` に対応する `PanelSlot` を保証し、`panel.slotId` を同期する。
   */
  private syncPanelSlots(
    projectId: string,
    pageId: string,
    spec: SpecPageV04,
    now: string,
  ): SpecPageV04 {
    const panels = spec.panels.map((panel) => {
      let existing = panel.slotId
        ? this.store.getSlot(projectId, panel.slotId)
        : this.store.findPanelSlot(projectId, pageId, panel.id);
      if (!existing || existing.kind !== "panel") {
        const newSlot: PanelSlot = {
          id: createEntityId("pslot"),
          projectId,
          kind: "panel",
          pageId,
          panelId: panel.id,
          status: "draft",
          rerollCount: 0,
          inpaintCount: 0,
        };
        this.store.insertSlot(newSlot, now);
        existing = newSlot;
      }
      return {
        ...panel,
        slotId: existing.id,
      };
    });
    return { ...spec, panels };
  }

  private validateAndPersistPageMutation(params: {
    actor: CommandActor;
    command: MangaCommand;
    currentPage: PageRecord;
    candidateSpec: SpecPageV04;
    now: string;
  }): {
    updatedPage: PageRecord;
    diagnostics: SpecPreflightDiagnostic[];
    logEntry: CommandLogRecord;
  } {
    const { actor, command, currentPage, now } = params;
    let parsedSpec: SpecPageV04;
    try {
      parsedSpec = parseSpecV04(params.candidateSpec);
    } catch (err) {
      if (err instanceof z.ZodError) {
        const formatted = formatZodValidationIssues(
          err.issues,
          "spec-v04-invalid",
        );
        throw new CommandValidationError(
          `SPEC v0.4 validation failed: ${formatted.map((i) => i.message).join("; ")}`,
          formatted,
        );
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new CommandValidationError(`SPEC v0.4 validation failed: ${msg}`, [
        {
          code: "spec-v04-invalid",
          message: msg,
          hint: 'Check SPEC v0.4 field bounds and enums via "bun run cli workflow --json".',
        },
      ]);
    }

    const preflight = validateSpecV04Preflight(parsedSpec, actor);
    if (!preflight.ok) {
      throw new CommandValidationError(
        `Preflight check rejected page mutation: ${preflight.diagnostics.map((d) => d.message).join("; ")}`,
        preflight.diagnostics.map((d) => ({
          code: d.code,
          message: d.message,
          panelId: d.panelId,
          ...(d.balloonId ? { balloonId: d.balloonId } : {}),
          ...(d.hint ? { hint: d.hint } : {}),
        })),
      );
    }

    const syncedSpec = this.syncPanelSlots(
      currentPage.projectId,
      currentPage.id,
      parsedSpec,
      now,
    );

    const prevJson = serializeSpecV04(currentPage.spec);
    const nextJson = serializeSpecV04(syncedSpec);

    const ok = this.store.casUpdatePageSpec(
      currentPage.projectId,
      currentPage.id,
      currentPage.version,
      syncedSpec,
      now,
    );
    if (!ok) {
      const latest = this.store.getPage(currentPage.projectId, currentPage.id);
      throw new VersionConflictError(
        currentPage.id,
        currentPage.version,
        latest?.version ?? -1,
        latest,
      );
    }

    const nextVersion = currentPage.version + 1;
    const logEntry: CommandLogRecord = {
      id: createEntityId("cmd"),
      projectId: currentPage.projectId,
      pageId: currentPage.id,
      actor,
      commandType: command.type,
      expectedVersion: currentPage.version,
      resultingVersion: nextVersion,
      payloadJson: JSON.stringify(command),
      diffPatch: createUnifiedDiff(
        `pages/${currentPage.id}.spec.json`,
        prevJson,
        nextJson,
      ),
      createdAt: now,
    };
    this.store.insertCommandLog(logEntry);

    const updatedPage: PageRecord = {
      ...currentPage,
      version: nextVersion,
      spec: syncedSpec,
      updatedAt: now,
    };
    return {
      updatedPage,
      diagnostics: preflight.diagnostics,
      logEntry,
    };
  }

  private recordNonPageLog(params: {
    actor: CommandActor;
    projectId: string;
    pageId?: string | null;
    resultingVersion?: number | null;
    command: MangaCommand;
    diffPatch?: string | null;
    now: string;
  }): CommandLogRecord {
    const entry: CommandLogRecord = {
      id: createEntityId("cmd"),
      projectId: params.projectId,
      pageId: params.pageId ?? null,
      actor: params.actor,
      commandType: params.command.type,
      expectedVersion: null,
      resultingVersion: params.resultingVersion ?? null,
      payloadJson: JSON.stringify(params.command),
      diffPatch: params.diffPatch ?? null,
      createdAt: params.now,
    };
    this.store.insertCommandLog(entry);
    return entry;
  }

  private executeInTransaction(
    actor: CommandActor,
    command: MangaCommand,
  ): CommandExecutionOutcome {
    const now = new Date().toISOString();

    switch (command.type) {
      case "create-project": {
        const projectId = command.projectId ?? createEntityId("proj");
        if (this.store.getProject(projectId)) {
          throw new CommandValidationError(
            `Project "${projectId}" already exists`,
            [
              {
                code: "duplicate-project-id",
                message: `Project "${projectId}" already exists`,
                hint: 'Choose a unique --id or inspect existing projects with "bun run cli projects".',
              },
            ],
          );
        }
        const project: ProjectRecord = {
          id: projectId,
          title: command.title,
          readingDirection: command.readingDirection,
          aspectRatio: command.aspectRatio,
          fountainSource: command.fountainSource,
          casts: command.casts,
          createdAt: now,
          updatedAt: now,
        };
        this.store.insertProject(project);
        const logEntry = this.recordNonPageLog({
          actor,
          projectId,
          command,
          diffPatch: command.fountainSource
            ? createUnifiedDiff("script.fountain", "", command.fountainSource)
            : null,
          now,
        });
        return {
          commandType: command.type,
          projectId,
          project,
          diagnostics: [],
          logEntry,
        };
      }

      case "update-script": {
        const prev = this.ensureProject(command.projectId);
        const diffPatch = createUnifiedDiff(
          "script.fountain",
          prev.fountainSource,
          command.fountainSource,
        );
        this.store.updateProjectScript(prev.id, command.fountainSource, now);
        const updated = this.store.getProject(prev.id)!;
        const logEntry = this.recordNonPageLog({
          actor,
          projectId: prev.id,
          command,
          diffPatch,
          now,
        });
        return {
          commandType: command.type,
          projectId: prev.id,
          project: updated,
          diagnostics: [],
          logEntry,
        };
      }

      case "upsert-cast": {
        const prev = this.ensureProject(command.projectId);
        const nextCasts = [...prev.casts];
        const existingIndex = nextCasts.findIndex(
          (c) => c.id === command.cast.id,
        );
        if (existingIndex >= 0) {
          nextCasts[existingIndex] = command.cast;
        } else {
          nextCasts.push(command.cast);
        }
        this.store.updateProjectCasts(prev.id, nextCasts, now);
        const updated = this.store.getProject(prev.id)!;
        const logEntry = this.recordNonPageLog({
          actor,
          projectId: prev.id,
          command,
          diffPatch: createUnifiedDiff(
            "casts.json",
            JSON.stringify(prev.casts, null, 2),
            JSON.stringify(nextCasts, null, 2),
          ),
          now,
        });
        return {
          commandType: command.type,
          projectId: prev.id,
          project: updated,
          diagnostics: [],
          logEntry,
        };
      }

      case "upsert-story-section": {
        this.ensureProject(command.projectId);
        const existing = this.store.getStorySection(command.section.id);
        const sectionRecord: StorySectionRecord = {
          ...command.section,
          projectId: command.projectId,
          orderIndex: command.orderIndex,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        this.store.upsertStorySectionRow(sectionRecord);
        const logEntry = this.recordNonPageLog({
          actor,
          projectId: command.projectId,
          command,
          now,
        });
        return {
          commandType: command.type,
          projectId: command.projectId,
          storySection: sectionRecord,
          diagnostics: [],
          logEntry,
        };
      }

      case "create-page": {
        const project = this.ensureProject(command.projectId);
        const pageId = command.pageId ?? createEntityId("page");
        if (this.store.getPage(project.id, pageId)) {
          throw new CommandValidationError(`Page "${pageId}" already exists`, [
            {
              code: "duplicate-page-id",
              message: `Page "${pageId}" already exists`,
              hint: `Choose a unique --page-id or inspect existing pages with "bun run cli get-project --project ${project.id}".`,
            },
          ]);
        }
        const existingPages = this.store.listPages(project.id);
        const pageNumber = command.pageNumber ?? existingPages.length + 1;

        let initialSpec: SpecPageV04;
        if (command.spec) {
          initialSpec = parseSpecV04({
            ...command.spec,
            storySectionId:
              command.storySectionId ?? command.spec.storySectionId ?? null,
            page: { ...command.spec.page, id: pageId },
          });
        } else if (command.externalTemplateJson5) {
          const parsed = parseExternalTemplateJson5(
            command.externalTemplateJson5,
          );
          initialSpec = {
            ...parsed,
            storySectionId: command.storySectionId ?? null,
            page: {
              ...parsed.page,
              id: pageId,
              readingDirection: project.readingDirection,
            },
          };
        } else {
          const presetId = command.presetId ?? "builtin:three-hero-top";
          const preset = findLayoutPreset(presetId);
          if (!preset) {
            throw new CommandValidationError(
              `Unknown layout preset "${presetId}"`,
              [
                {
                  code: "unknown-preset",
                  path: "command.presetId",
                  message: `Unknown layout preset "${presetId}"`,
                  expected: LAYOUT_PRESETS.map((p) => p.id),
                  received: presetId,
                  hint: 'Run "bun run cli presets" or "bun run cli presets --panel-count <1..6>" to inspect valid preset IDs.',
                },
              ],
            );
          }
          initialSpec = pageLayoutToSpecV04(
            { ...preset.layout, readingDirection: project.readingDirection },
            {
              pageId,
              storySectionId: command.storySectionId ?? null,
              title: preset.name,
            },
          );
        }

        const orderedSpec = normalizePanelReadingOrder(initialSpec);
        const preflight = validateSpecV04Preflight(orderedSpec, actor);
        if (!preflight.ok) {
          throw new CommandValidationError(
            `Preflight rejected create-page: ${preflight.diagnostics.map((d) => d.message).join("; ")}`,
            preflight.diagnostics,
          );
        }

        // 先に pages 行を作成し、直後に外部キー整合を保って PanelSlot を採番・紐づける。
        const initialPage: PageRecord = {
          id: pageId,
          projectId: project.id,
          pageNumber,
          storySectionId:
            command.storySectionId ?? orderedSpec.storySectionId ?? null,
          version: 1,
          spec: orderedSpec,
          createdAt: now,
          updatedAt: now,
        };
        this.store.insertPage(initialPage);

        const syncedSpec = this.syncPanelSlots(
          project.id,
          pageId,
          orderedSpec,
          now,
        );
        this.store.db
          .query("UPDATE pages SET spec_json = ? WHERE id = ?")
          .run(serializeSpecV04(syncedSpec), pageId);

        const finalPage: PageRecord = { ...initialPage, spec: syncedSpec };
        const logEntry = this.recordNonPageLog({
          actor,
          projectId: project.id,
          pageId,
          resultingVersion: 1,
          command,
          diffPatch: createUnifiedDiff(
            `pages/${pageId}.spec.json`,
            "",
            serializeSpecV04(syncedSpec),
          ),
          now,
        });

        return {
          commandType: command.type,
          projectId: project.id,
          page: finalPage,
          diagnostics: preflight.diagnostics,
          logEntry,
        };
      }

      case "replace-page-spec": {
        const currentPage = this.ensurePageForMutation(
          command.projectId,
          command.pageId,
          command.expectedVersion,
        );
        const nextSpec = normalizePanelReadingOrder({
          ...command.spec,
          page: { ...command.spec.page, id: currentPage.id },
        });
        const { updatedPage, diagnostics, logEntry } =
          this.validateAndPersistPageMutation({
            actor,
            command,
            currentPage,
            candidateSpec: nextSpec,
            now,
          });
        return {
          commandType: command.type,
          projectId: command.projectId,
          page: updatedPage,
          diagnostics,
          logEntry,
        };
      }

      case "move-panel-vertex": {
        const currentPage = this.ensurePageForMutation(
          command.projectId,
          command.pageId,
          command.expectedVersion,
        );
        const panelIdx = currentPage.spec.panels.findIndex(
          (p) => p.id === command.panelId,
        );
        if (panelIdx < 0) {
          throw new NotFoundError(`Panel "${command.panelId}" was not found`);
        }
        const panel = currentPage.spec.panels[panelIdx]!;
        const polygon = panelShapeToPolygon(panel.shape);
        if (!polygon) {
          throw new CommandValidationError(
            `Panel "${panel.id}" shape "${panel.shape.type}" does not support polygon vertex move`,
            [
              {
                code: "unsupported-shape",
                panelId: panel.id,
                message: "Path panel cannot move polygon vertices directly",
              },
            ],
          );
        }
        if (command.vertexIndex >= polygon.length) {
          throw new CommandValidationError(
            `Vertex index ${command.vertexIndex} is out of range (0..${polygon.length - 1})`,
            [
              {
                code: "vertex-out-of-range",
                panelId: panel.id,
                message: "vertexIndex out of bounds",
              },
            ],
          );
        }
        const bleed = currentPage.spec.page.bleedOvershoot;
        const clampedX = Math.min(
          1 + bleed,
          Math.max(-bleed, command.position[0]),
        );
        const clampedY = Math.min(
          currentPage.spec.page.height + bleed,
          Math.max(-bleed, command.position[1]),
        );
        const nextPoints = polygon.map((pt, idx) =>
          idx === command.vertexIndex
            ? ([clampedX, clampedY] as [number, number])
            : ([pt[0], pt[1]] as [number, number]),
        );

        const nextPanels = currentPage.spec.panels.map((p, idx) =>
          idx === panelIdx
            ? { ...p, shape: { type: "polygon" as const, points: nextPoints } }
            : p,
        );
        const candidateSpec = normalizePanelReadingOrder({
          ...currentPage.spec,
          panels: nextPanels,
        });

        const { updatedPage, diagnostics, logEntry } =
          this.validateAndPersistPageMutation({
            actor,
            command,
            currentPage,
            candidateSpec,
            now,
          });
        return {
          commandType: command.type,
          projectId: command.projectId,
          page: updatedPage,
          diagnostics,
          logEntry,
        };
      }

      case "split-panel": {
        const currentPage = this.ensurePageForMutation(
          command.projectId,
          command.pageId,
          command.expectedVersion,
        );
        const target = currentPage.spec.panels.find(
          (p) => p.id === command.panelId,
        );
        if (!target) {
          throw new NotFoundError(`Panel "${command.panelId}" was not found`);
        }
        const polygon = panelShapeToPolygon(target.shape);
        if (!polygon) {
          throw new CommandValidationError(
            `Panel "${target.id}" cannot be split by line`,
          );
        }
        const split = splitPanelByLine(
          polygon,
          command.lineStart,
          command.lineEnd,
          command.gutter,
        );
        if (!split) {
          throw new CommandValidationError(
            `Line [${command.lineStart}] -> [${command.lineEnd}] does not cleanly bisect panel "${target.id}"`,
            [
              {
                code: "invalid-split-line",
                panelId: target.id,
                message: "Line did not produce two valid sub-polygons",
              },
            ],
          );
        }

        const newPanelId =
          command.newPanelId ?? createEntityId(`${target.id}_sub`);
        if (currentPage.spec.panels.some((p) => p.id === newPanelId)) {
          throw new CommandValidationError(
            `Panel id "${newPanelId}" already exists`,
          );
        }

        const updatedOriginal: SpecPanelV04 = {
          ...target,
          shape: { type: "polygon", points: split.a },
        };
        const splitSibling: SpecPanelV04 = {
          id: newPanelId,
          slotId: null,
          order: target.order + 1,
          shape: { type: "polygon", points: split.b },
          ...(target.frame ? { frame: { ...target.frame } } : {}),
          backgroundMode: target.backgroundMode,
          ...(target.viewTag ? { viewTag: target.viewTag } : {}),
          ...(target.shotScale ? { shotScale: target.shotScale } : {}),
          subjects: [],
          feedbackPins: [],
          protrusion: null,
        };

        const rawPanels = currentPage.spec.panels.flatMap((p) =>
          p.id === target.id ? [updatedOriginal, splitSibling] : [p],
        );
        const candidateSpec = normalizePanelReadingOrder({
          ...currentPage.spec,
          panels: rawPanels,
        });

        const { updatedPage, diagnostics, logEntry } =
          this.validateAndPersistPageMutation({
            actor,
            command,
            currentPage,
            candidateSpec,
            now,
          });
        return {
          commandType: command.type,
          projectId: command.projectId,
          page: updatedPage,
          diagnostics,
          logEntry,
        };
      }

      case "slide-shared-boundary": {
        const currentPage = this.ensurePageForMutation(
          command.projectId,
          command.pageId,
          command.expectedVersion,
        );
        const baseEditable = toEditableNameLayout(
          specV04ToPageLayout(currentPage.spec),
        );
        const boundaries = detectSharedBoundaries(baseEditable);
        const boundary = boundaries.find((b) => b.id === command.boundaryId);
        if (!boundary) {
          throw new NotFoundError(
            `Shared boundary "${command.boundaryId}" was not found (available: ${boundaries.map((b) => b.id).join(", ") || "none"})`,
          );
        }
        const movedLayout = moveBoundaryAlongNormal(
          baseEditable,
          boundary,
          command.delta,
        );
        const check = validateEditedNameLayout(movedLayout, baseEditable);
        if (!check.ok) {
          throw new CommandValidationError(
            `Shared boundary slide violated layout geometry: ${check.errors.map((e) => e.message).join("; ")}`,
            check.errors.map((e) => ({
              code: e.code,
              message: e.message,
              ...(e.panelId ? { panelId: e.panelId } : {}),
            })),
          );
        }

        const shapeById = new Map(
          movedLayout.panels.map((p) => [p.id, p.shape]),
        );
        const nextPanels = currentPage.spec.panels.map((panel) => ({
          ...panel,
          shape: shapeById.get(panel.id) ?? panel.shape,
        }));

        const { updatedPage, diagnostics, logEntry } =
          this.validateAndPersistPageMutation({
            actor,
            command,
            currentPage,
            candidateSpec: { ...currentPage.spec, panels: nextPanels },
            now,
          });
        return {
          commandType: command.type,
          projectId: command.projectId,
          page: updatedPage,
          diagnostics,
          logEntry,
        };
      }

      case "upsert-stage-pawn": {
        const currentPage = this.ensurePageForMutation(
          command.projectId,
          command.pageId,
          command.expectedVersion,
        );
        const panel = currentPage.spec.panels.find(
          (p) => p.id === command.panelId,
        );
        if (!panel) {
          throw new NotFoundError(`Panel "${command.panelId}" was not found`);
        }
        const nextSubjects = [...panel.subjects];
        const idx = nextSubjects.findIndex((s) => s.id === command.pawn.id);
        if (idx >= 0) {
          nextSubjects[idx] = command.pawn;
        } else {
          nextSubjects.push(command.pawn);
        }

        const regenerationRoute = classifyPanelRegenerationRoute({
          previousSubjects: panel.subjects,
          nextSubjects,
          feedbackPins: panel.feedbackPins,
        });

        const nextSpec: SpecPageV04 = {
          ...currentPage.spec,
          panels: currentPage.spec.panels.map((p) =>
            p.id === panel.id ? { ...p, subjects: nextSubjects } : p,
          ),
        };

        const { updatedPage, diagnostics, logEntry } =
          this.validateAndPersistPageMutation({
            actor,
            command,
            currentPage,
            candidateSpec: nextSpec,
            now,
          });
        return {
          commandType: command.type,
          projectId: command.projectId,
          page: updatedPage,
          regenerationRoute,
          diagnostics,
          logEntry,
        };
      }

      case "remove-stage-pawn": {
        const currentPage = this.ensurePageForMutation(
          command.projectId,
          command.pageId,
          command.expectedVersion,
        );
        const panel = currentPage.spec.panels.find(
          (p) => p.id === command.panelId,
        );
        if (!panel) {
          throw new NotFoundError(`Panel "${command.panelId}" was not found`);
        }
        const nextSubjects = panel.subjects.filter(
          (s) => s.id !== command.pawnId,
        );
        const nextSpec: SpecPageV04 = {
          ...currentPage.spec,
          panels: currentPage.spec.panels.map((p) =>
            p.id === panel.id ? { ...p, subjects: nextSubjects } : p,
          ),
        };

        const { updatedPage, diagnostics, logEntry } =
          this.validateAndPersistPageMutation({
            actor,
            command,
            currentPage,
            candidateSpec: nextSpec,
            now,
          });
        return {
          commandType: command.type,
          projectId: command.projectId,
          page: updatedPage,
          regenerationRoute: "txt2img",
          diagnostics,
          logEntry,
        };
      }

      case "add-feedback-pin": {
        const currentPage = this.ensurePageForMutation(
          command.projectId,
          command.pageId,
          command.expectedVersion,
        );
        const panel = currentPage.spec.panels.find(
          (p) => p.id === command.panelId,
        );
        if (!panel) {
          throw new NotFoundError(`Panel "${command.panelId}" was not found`);
        }
        const nextPins = [
          ...panel.feedbackPins.filter((pin) => pin.id !== command.pin.id),
          command.pin,
        ];
        const regenerationRoute = classifyPanelRegenerationRoute({
          previousSubjects: panel.subjects,
          nextSubjects: panel.subjects,
          feedbackPins: nextPins,
        });

        const nextSpec: SpecPageV04 = {
          ...currentPage.spec,
          panels: currentPage.spec.panels.map((p) =>
            p.id === panel.id ? { ...p, feedbackPins: nextPins } : p,
          ),
        };
        const { updatedPage, diagnostics, logEntry } =
          this.validateAndPersistPageMutation({
            actor,
            command,
            currentPage,
            candidateSpec: nextSpec,
            now,
          });
        return {
          commandType: command.type,
          projectId: command.projectId,
          page: updatedPage,
          regenerationRoute,
          diagnostics,
          logEntry,
        };
      }

      case "resolve-feedback-pin": {
        const currentPage = this.ensurePageForMutation(
          command.projectId,
          command.pageId,
          command.expectedVersion,
        );
        const panel = currentPage.spec.panels.find(
          (p) => p.id === command.panelId,
        );
        if (!panel) {
          throw new NotFoundError(`Panel "${command.panelId}" was not found`);
        }
        const nextPins = panel.feedbackPins.map((pin) =>
          pin.id === command.pinId
            ? { ...pin, resolved: command.resolved }
            : pin,
        );
        const nextSpec: SpecPageV04 = {
          ...currentPage.spec,
          panels: currentPage.spec.panels.map((p) =>
            p.id === panel.id ? { ...p, feedbackPins: nextPins } : p,
          ),
        };
        const { updatedPage, diagnostics, logEntry } =
          this.validateAndPersistPageMutation({
            actor,
            command,
            currentPage,
            candidateSpec: nextSpec,
            now,
          });
        return {
          commandType: command.type,
          projectId: command.projectId,
          page: updatedPage,
          diagnostics,
          logEntry,
        };
      }

      case "set-panel-protrusion": {
        const currentPage = this.ensurePageForMutation(
          command.projectId,
          command.pageId,
          command.expectedVersion,
        );
        if (!currentPage.spec.panels.some((p) => p.id === command.panelId)) {
          throw new NotFoundError(`Panel "${command.panelId}" was not found`);
        }
        const nextSpec: SpecPageV04 = {
          ...currentPage.spec,
          panels: currentPage.spec.panels.map((p) =>
            p.id === command.panelId
              ? { ...p, protrusion: command.protrusion }
              : p,
          ),
        };
        const { updatedPage, diagnostics, logEntry } =
          this.validateAndPersistPageMutation({
            actor,
            command,
            currentPage,
            candidateSpec: nextSpec,
            now,
          });
        return {
          commandType: command.type,
          projectId: command.projectId,
          page: updatedPage,
          diagnostics,
          logEntry,
        };
      }

      case "update-panel-attributes": {
        const currentPage = this.ensurePageForMutation(
          command.projectId,
          command.pageId,
          command.expectedVersion,
        );
        if (!currentPage.spec.panels.some((p) => p.id === command.panelId)) {
          throw new NotFoundError(`Panel "${command.panelId}" was not found`);
        }
        const nextPanels = currentPage.spec.panels.map((p) => {
          if (p.id !== command.panelId) return p;
          const updated: SpecPanelV04 = { ...p };
          if (command.backgroundMode !== undefined) {
            updated.backgroundMode = command.backgroundMode;
          }
          if (command.shotScale === null) {
            delete updated.shotScale;
          } else if (command.shotScale !== undefined) {
            updated.shotScale = command.shotScale;
          }
          if (command.viewTag === null) {
            delete updated.viewTag;
          } else if (command.viewTag !== undefined) {
            updated.viewTag = command.viewTag;
          }
          if (command.crop === null) {
            delete updated.crop;
          } else if (command.crop !== undefined) {
            updated.crop = command.crop;
          }
          return updated;
        });
        const { updatedPage, diagnostics, logEntry } =
          this.validateAndPersistPageMutation({
            actor,
            command,
            currentPage,
            candidateSpec: { ...currentPage.spec, panels: nextPanels },
            now,
          });
        return {
          commandType: command.type,
          projectId: command.projectId,
          page: updatedPage,
          diagnostics,
          logEntry,
        };
      }

      case "auto-layout-balloons": {
        const currentPage = this.ensurePageForMutation(
          command.projectId,
          command.pageId,
          command.expectedVersion,
        );
        const layout = specV04ToPageLayout(currentPage.spec);
        const solverItems: DialogueAutoLayoutItem[] = command.items.map(
          (item, index) => ({
            placementId: item.id,
            lineId: item.id,
            text: item.text,
            semanticKind: item.semanticKind,
            ...(item.balloonStyle ? { balloonStyle: item.balloonStyle } : {}),
            speakerLabel: item.speakerLabel || item.speakerCastId || "",
            orderIndex: index + 1,
            preferredPanelId: item.preferredPanelId ?? item.panelId ?? null,
            ...(item.preferredCenter
              ? {
                  preferredCenter: {
                    x: item.preferredCenter[0],
                    y: item.preferredCenter[1],
                  },
                }
              : {}),
            sizeVariants: buildBalloonSizeVariants(item.text, {
              writingMode: item.writingMode,
              fontSize: item.fontSize,
              shape: item.shape,
            }),
          }),
        );

        const sfxAvoidZones = currentPage.spec.sfx.map((sfx) => ({
          x: sfx.center[0] - sfx.size[0] * 0.5 - 0.008,
          y: sfx.center[1] - sfx.size[1] * 0.5 - 0.008,
          width: sfx.size[0] + 0.016,
          height: sfx.size[1] + 0.016,
          label: `SFX:${sfx.id}`,
        }));

        const solved = runDialogueAutoLayout({
          layout,
          existingObjects: [],
          items: solverItems,
          seed: command.seed,
          avoidZones: [...command.avoidZones, ...sfxAvoidZones],
        });

        const objectById = new Map(solved.objects.map((obj) => [obj.id, obj]));
        const itemById = new Map(command.items.map((item) => [item.id, item]));
        const panelById = new Map(
          currentPage.spec.panels.map((panel) => [panel.id, panel]),
        );

        const siblingRects: SiblingBalloonRect[] = solved.objects
          .filter((obj) => obj.kind === "balloon" || obj.kind === "box")
          .map((obj) => ({
            id: obj.id,
            x0: obj.position.x - obj.size.x * 0.5,
            y0: obj.position.y - obj.size.y * 0.5,
            x1: obj.position.x + obj.size.x * 0.5,
            y1: obj.position.y + obj.size.y * 0.5,
          }));

        const balloons: SpecBalloonV04[] = [];
        solved.assignments.forEach((assignment, idx) => {
          const obj = objectById.get(assignment.objectId);
          const item = itemById.get(assignment.placementId);
          if (!obj || !item) return;
          if (obj.kind === "balloon" || obj.kind === "box") {
            const shape = resolveBalloonShapeForItem(
              obj,
              item.shape,
              item.balloonStyle,
            );
            const suppressTail = shouldSuppressBalloonTail({
              objKind: obj.kind,
              shape,
              semanticKind: item.semanticKind,
              balloonStyle: item.balloonStyle,
            });
            const assignedPanel = assignment.panelId
              ? (panelById.get(assignment.panelId) ?? null)
              : null;
            const tail = suppressTail
              ? null
              : computeAimedBalloonTail({
                  balloonId: obj.id,
                  balloonCenter: obj.position,
                  balloonSize: obj.size,
                  orderIndex: idx + 1,
                  speakerCastId: item.speakerCastId,
                  balloonStyle: item.balloonStyle,
                  panel: assignedPanel,
                  siblingRects,
                  tailWidth:
                    obj.kind === "balloon" && obj.tail
                      ? obj.tail.width
                      : Math.min(
                          0.026,
                          Math.min(obj.size.x, obj.size.y) * 0.22,
                        ),
                });

            balloons.push({
              id: obj.id,
              panelId: assignment.panelId,
              order: idx + 1,
              shape,
              center: [obj.position.x, obj.position.y],
              size: [obj.size.x, obj.size.y],
              rotation: obj.rotation,
              tail,
              speakerCastId: item.speakerCastId ?? null,
              dialogueLineId: item.id,
              text: item.text,
              writingMode: item.writingMode,
              fontId: "default",
              fontSize: item.fontSize ?? DEFAULT_AUTO_BALLOON_FONT_SIZE,
              fill: obj.fill,
              strokeColor: obj.strokeColor,
              strokeWidth: obj.strokeWidth,
            });
          }
        });

        const nextSpec: SpecPageV04 = {
          ...currentPage.spec,
          balloons,
        };
        const { updatedPage, diagnostics, logEntry } =
          this.validateAndPersistPageMutation({
            actor,
            command,
            currentPage,
            candidateSpec: nextSpec,
            now,
          });
        const extraDiagnostics: SpecPreflightDiagnostic[] = [
          ...solved.unplacedPlacementIds.map((unplacedId) => {
            const item = itemById.get(unplacedId);
            const targetPanelId = item?.preferredPanelId ?? item?.panelId ?? "";
            const plainLength = item
              ? stripRubyAnnotations(item.text).trim().length
              : 0;
            const fontSize = item?.fontSize ?? DEFAULT_AUTO_BALLOON_FONT_SIZE;
            return {
              code: "balloon-unplaced" as const,
              severity: "warning" as const,
              panelId: targetPanelId,
              balloonId: unplacedId,
              message: `Balloon "${unplacedId}" could not be placed in the target panel`,
              details: {
                textLength: plainLength,
                fontSize,
              },
              hint: `Retry "auto-balloons" with a smaller fontSize (0.0185 -> 0.016 -> 0.014, min 0.012; current ${fontSize}), split long dialogue (${plainLength} chars) into two items, move nearby SFX out of the corner, or choose a taller preset via "bun run cli match-layouts".`,
            };
          }),
          ...solved.warnings.map((msg) => ({
            code: "balloon-layout-warning" as const,
            severity: "warning" as const,
            panelId: "",
            message: msg,
          })),
        ];
        return {
          commandType: command.type,
          projectId: command.projectId,
          page: updatedPage,
          unplacedBalloonIds: solved.unplacedPlacementIds,
          balloonWarnings: solved.warnings,
          diagnostics: [...diagnostics, ...extraDiagnostics],
          logEntry,
        };
      }

      case "ensure-reference-slot": {
        this.ensureProject(command.projectId);
        let slot = this.store.findReferenceSlot(
          command.projectId,
          command.role,
          command.castId,
          command.variantId,
          command.tag,
        );
        if (!slot) {
          const created: ReferenceSlot = {
            id: command.slotId ?? createEntityId("rslot"),
            projectId: command.projectId,
            kind: "reference",
            role: command.role,
            castId: command.castId,
            variantId: command.variantId,
            tag: command.tag,
            status: "draft",
          };
          this.store.insertSlot(created, now);
          slot = created;
        }
        const logEntry = this.recordNonPageLog({
          actor,
          projectId: command.projectId,
          command,
          now,
        });
        return {
          commandType: command.type,
          projectId: command.projectId,
          slot,
          diagnostics: [],
          logEntry,
        };
      }

      case "record-revision": {
        this.ensureProject(command.projectId);
        const slot = this.store.getSlot(command.projectId, command.slotId);
        if (!slot) {
          throw new NotFoundError(`Slot "${command.slotId}" was not found`);
        }
        const existingRevs = this.store.listRevisionsForSlot(slot.id);
        const candidate: Revision = {
          id: command.revisionId ?? createEntityId("rev"),
          slotId: slot.id,
          parentId: command.parentId,
          kind: command.kind,
          imagePath: command.imagePath,
          maskPath: command.maskPath,
          auditScore: command.auditScore,
          isActive: false,
          createdAt: now,
        };
        this.store.insertRevisionRow(candidate);

        const evaluated = applyNonDegradationRule(
          [...existingRevs, candidate],
          candidate.id,
        );
        this.store.setActiveRevisionRow(slot.id, evaluated.activeRevisionId);

        if (slot.kind === "panel") {
          this.store.updateSlotCountersAndStatus(
            slot.id,
            {
              status: "ready",
              rerollCount:
                command.kind === "txt2img"
                  ? slot.rerollCount + 1
                  : slot.rerollCount,
              inpaintCount:
                command.kind === "inpaint"
                  ? slot.inpaintCount + 1
                  : slot.inpaintCount,
            },
            now,
          );
        } else {
          this.store.updateSlotCountersAndStatus(
            slot.id,
            { status: "ready" },
            now,
          );
        }

        const activeRev =
          this.store
            .listRevisionsForSlot(slot.id)
            .find((r) => r.id === evaluated.activeRevisionId) ?? candidate;

        const logEntry = this.recordNonPageLog({
          actor,
          projectId: command.projectId,
          command,
          now,
        });
        return {
          commandType: command.type,
          projectId: command.projectId,
          slot: this.store.getSlot(command.projectId, slot.id)!,
          revision: activeRev,
          rolledBackToParent: evaluated.rolledBack,
          diagnostics: [],
          logEntry,
        };
      }

      case "activate-revision": {
        this.ensureProject(command.projectId);
        const slot = this.store.getSlot(command.projectId, command.slotId);
        if (!slot) {
          throw new NotFoundError(`Slot "${command.slotId}" was not found`);
        }
        const revs = this.store.listRevisionsForSlot(slot.id);
        const target = revs.find((r) => r.id === command.revisionId);
        if (!target) {
          throw new NotFoundError(
            `Revision "${command.revisionId}" was not found in slot "${slot.id}"`,
          );
        }
        this.store.setActiveRevisionRow(slot.id, target.id);
        const logEntry = this.recordNonPageLog({
          actor,
          projectId: command.projectId,
          command,
          now,
        });
        return {
          commandType: command.type,
          projectId: command.projectId,
          slot,
          revision: { ...target, isActive: true },
          diagnostics: [],
          logEntry,
        };
      }

      case "upsert-sfx": {
        const currentPage = this.ensurePageForMutation(
          command.projectId,
          command.pageId,
          command.expectedVersion,
        );
        const nextSfx = [...currentPage.spec.sfx];
        const idx = nextSfx.findIndex((item) => item.id === command.sfx.id);
        if (idx >= 0) {
          nextSfx[idx] = command.sfx;
        } else {
          nextSfx.push(command.sfx);
        }
        const { updatedPage, diagnostics, logEntry } =
          this.validateAndPersistPageMutation({
            actor,
            command,
            currentPage,
            candidateSpec: { ...currentPage.spec, sfx: nextSfx },
            now,
          });
        return {
          commandType: command.type,
          projectId: command.projectId,
          page: updatedPage,
          diagnostics,
          logEntry,
        };
      }

      case "remove-sfx": {
        const currentPage = this.ensurePageForMutation(
          command.projectId,
          command.pageId,
          command.expectedVersion,
        );
        const nextSfx = currentPage.spec.sfx.filter(
          (item) => item.id !== command.sfxId,
        );
        const { updatedPage, diagnostics, logEntry } =
          this.validateAndPersistPageMutation({
            actor,
            command,
            currentPage,
            candidateSpec: { ...currentPage.spec, sfx: nextSfx },
            now,
          });
        return {
          commandType: command.type,
          projectId: command.projectId,
          page: updatedPage,
          diagnostics,
          logEntry,
        };
      }

      case "update-slot-status": {
        this.ensureProject(command.projectId);
        const slot = this.store.getSlot(command.projectId, command.slotId);
        if (!slot) {
          throw new NotFoundError(`Slot "${command.slotId}" was not found`);
        }
        this.store.updateSlotCountersAndStatus(
          slot.id,
          { status: command.status },
          now,
        );
        const updatedSlot = this.store.getSlot(command.projectId, slot.id)!;
        const logEntry = this.recordNonPageLog({
          actor,
          projectId: command.projectId,
          pageId: slot.kind === "panel" ? slot.pageId : null,
          command,
          now,
        });
        return {
          commandType: command.type,
          projectId: command.projectId,
          slot: updatedSlot,
          diagnostics: [],
          logEntry,
        };
      }
    }
  }
}
