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
import { constrainBalloonTailTipToBounds } from "../shared/balloonTailAim";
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
  type DialogueAvoidZone,
} from "../shared/dialogueAutoLayout";
import {
  applyNonDegradationRule,
  type CastDefinition,
  type PanelSlot,
  type ReferenceSlot,
  type Revision,
} from "../shared/domain";
import { findLayoutPreset, LAYOUT_PRESETS } from "../shared/layoutPresets";
import {
  evaluatePageLetteringGeometry,
  evaluatePanelLetteringGeometry,
} from "../shared/letteringQuality";
import {
  detectSharedBoundaries,
  moveBoundaryAlongNormal,
  slantSharedBoundary,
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
  panelGenerationBounds,
  parseExternalTemplateJson5,
  parseSpecV04,
  serializeSpecV04,
  specV04ToPageLayout,
  validateSpecV04Preflight,
  type SpecBalloonV04,
  type SpecPageV04,
  type SpecPanelV04,
  type SpecPreflightDiagnostic,
  type SpecSfxV04,
} from "../shared/specV04";
import {
  estimateLongestNaturalBunsetsuChars,
  parseRubySegments,
  stripRubyAnnotations,
} from "../shared/textLayout";
import { createEntityId, type MangaStore } from "./db";

export class NotFoundError extends Error {
  readonly statusCode = 404;
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

export class DuplicateConflictError extends Error {
  readonly statusCode = 409;
  readonly code: string;
  readonly hint?: string;

  constructor(code: string, message: string, hint?: string) {
    super(message);
    this.name = "DuplicateConflictError";
    this.code = code;
    this.hint = hint;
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

/** 半角英数字・記号は 0.65em、全角文字は 1.0em として横書き行の視覚幅（em 換算）を見積もる。 */
function estimateHorizontalLineEm(line: string): number {
  let em = 0;
  for (const ch of Array.from(line)) {
    if (/^[\u0020-\u007e]$/.test(ch)) {
      em += 0.66;
    } else {
      em += 1.04;
    }
  }
  return Math.max(1, em);
}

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
  const hasRuby = parseRubySegments(text).some((seg) => Boolean(seg.ruby));
  const rawLines = plain
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const lines = rawLines.map((line) => Array.from(line).length);
  const charCount = Math.max(
    1,
    lines.reduce((sum, len) => sum + len, 0),
  );
  const fontSize = options.fontSize ?? DEFAULT_AUTO_BALLOON_FONT_SIZE;
  const shape = options.shape ?? "ellipse";
  const inscribed = Math.max(0.6, balloonInscribedFactor(shape));
  const linePitch = fontSize * 1.54 + (hasRuby ? fontSize * 0.45 : 0);
  const charPitch = fontSize * 1.06;

  if (options.writingMode === "horizontal-tb") {
    const lineEms = rawLines.map(estimateHorizontalLineEm);
    const longestEm = Math.max(1, ...lineEms);
    const totalEm = lineEms.reduce((sum, em) => sum + em, 0);
    const isTightBox = shape === "caption" || shape === "roundRect";
    const padX = isTightBox ? 0.018 : 0.022;
    const padY = isTightBox ? 0.014 : 0.018;
    const minY = isTightBox ? 0.042 : 0.052;
    const calcHoriz = (maxEmPerRow: number, scale = 1) => {
      const rows = Math.max(
        rawLines.length || 1,
        lineEms.reduce(
          (sum, em) => sum + Math.max(1, Math.ceil(em / maxEmPerRow)),
          0,
        ),
      );
      const colsEm = Math.min(longestEm, maxEmPerRow);
      // 1行で収まる短い英字タイトル（例: ALICE//REBOOT, 《SUBJECT A-01》）は切らずに 1 行幅を確保
      const innerW = colsEm * fontSize * 1.12 * scale;
      const innerH = (rows === 1 ? fontSize * 1.32 : rows * linePitch) * scale;
      return {
        x: Math.min(0.48, Math.max(0.11, innerW / inscribed + padX)),
        y: Math.min(0.28, Math.max(minY, innerH / inscribed + padY)),
      };
    };
    const singleLineTarget = Math.min(18, Math.max(11, Math.ceil(totalEm + 1)));
    return [
      calcHoriz(singleLineTarget, 1),
      calcHoriz(13, 0.94),
      calcHoriz(10, 0.86),
      calcHoriz(8, 0.78),
    ];
  }

  const isCompactCloud = shape === "cloud";
  const minNaturalCol = Math.min(
    11,
    Math.max(5, estimateLongestNaturalBunsetsuChars(text)),
  );
  const calcVertical = (maxCharsPerCol: number, scale = 1) => {
    const cols = Math.max(
      lines.length || 1,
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
    const padX = isCompactCloud ? 0.014 : 0.018;
    const padY = isCompactCloud ? 0.016 : 0.022;
    return {
      x: Math.min(0.4, Math.max(0.072, innerW / inscribed + padX)),
      y: Math.min(0.44, Math.max(0.088, innerH / inscribed + padY)),
    };
  };

  return [
    calcVertical(Math.max(10, minNaturalCol), 1),
    calcVertical(Math.max(7, minNaturalCol), 0.98),
    calcVertical(Math.max(6, minNaturalCol - 1), 0.92),
    calcVertical(6, 0.85),
    calcVertical(5, 0.78),
  ];
}

/** 配置された吹き出し寸法内に収まる実効フォントサイズを高速近似（同一コマ内の極端なサイズ乖離検知用）。 */
function estimateFittedBalloonFontSize(
  text: string,
  size: { x: number; y: number },
  options: {
    writingMode: "vertical-rl" | "horizontal-tb";
    fontSize: number;
    shape: SpecBalloonV04["shape"];
  },
): number {
  const plain = stripRubyAnnotations(text).trim();
  const hasRuby = parseRubySegments(text).some((seg) => Boolean(seg.ruby));
  const rawLines = plain
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const lines = rawLines.map((line) => Array.from(line).length);
  const inscribed = balloonInscribedFactor(options.shape);
  const availW = Math.max(0.02, size.x * inscribed * 0.88);
  const availH = Math.max(0.02, size.y * inscribed * 0.88);

  const fits = (fs: number): boolean => {
    const pitch = fs * (1.5 + (hasRuby ? 0.48 : 0));
    if (options.writingMode === "horizontal-tb") {
      const lineEms = rawLines.map(estimateHorizontalLineEm);
      const maxEm = Math.max(1, availW / (fs * 1.06));
      const rows = Math.max(
        1,
        lineEms.reduce(
          (sum, em) => sum + Math.max(1, Math.ceil(em / maxEm)),
          0,
        ),
      );
      const neededH = rows === 1 ? fs * 1.25 : rows * pitch;
      return neededH <= availH * 1.05;
    }
    const maxCharsPerCol = Math.max(1, Math.floor(availH / (fs * 1.04)));
    const cols = Math.max(
      1,
      lines.reduce(
        (sum, len) => sum + Math.max(1, Math.ceil(len / maxCharsPerCol)),
        0,
      ),
    );
    const neededW = cols * pitch;
    return neededW <= availW * 1.05;
  };

  if (fits(options.fontSize)) return options.fontSize;
  let lo = 0.012;
  let hi = options.fontSize;
  for (let i = 0; i < 6; i += 1) {
    const mid = (lo + hi) * 0.5;
    if (fits(mid)) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return lo;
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
  if (
    params.shape === "caption" ||
    params.shape === "roundRect" ||
    params.shape === "jagged"
  ) {
    return true;
  }
  if (
    params.balloonStyle === "shout" ||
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

const OFFSCREEN_SPEAKER_LABEL_RE =
  /\b(VO|V\.O\.|O\.S\.|OS|OFF|COMMS|RADIO|INTERCOM|SYSTEM|PA)\b|通信|無線|モノローグ|ナレーション|アナウンス|画面外/i;

function computeAimedBalloonTail(params: {
  balloonId: string;
  balloonCenter: { x: number; y: number };
  balloonSize: { x: number; y: number };
  orderIndex: number;
  speakerCastId?: string | null;
  speakerLabel?: string | null;
  castById?: ReadonlyMap<string, CastDefinition>;
  balloonStyle?: string;
  panel: SpecPanelV04 | null;
  panelSfx?: readonly SpecSfxV04[];
  siblingRects: readonly SiblingBalloonRect[];
  tailWidth: number;
  faceZones?: readonly DialogueAvoidZone[];
}): { tip: [number, number]; width: number } | null {
  const {
    balloonId,
    balloonCenter,
    balloonSize,
    speakerCastId,
    speakerLabel,
    castById,
    balloonStyle,
    panel,
    panelSfx = [],
    siblingRects,
    faceZones = [],
  } = params;

  const normalizedLabel = speakerLabel?.trim() ?? "";
  let speakerPawn =
    panel && speakerCastId
      ? (panel.subjects.find((subj) => subj.castId === speakerCastId) ?? null)
      : null;

  // Off-panel radio/comms or off-screen named speakers must never point a tail at another character.
  if (balloonStyle === "telecom" && !speakerPawn) {
    return null;
  }
  if (speakerCastId && !speakerPawn) {
    return null;
  }
  if (!speakerCastId) {
    if (!panel || panel.subjects.length !== 1) {
      return null;
    }
    if (normalizedLabel) {
      if (OFFSCREEN_SPEAKER_LABEL_RE.test(normalizedLabel)) {
        return null;
      }
      const soleSubj = panel.subjects[0]!;
      const soleCast = castById?.get(soleSubj.castId);
      const cleanLabel = normalizedLabel.toLowerCase();
      const castIdLower = soleSubj.castId.toLowerCase();
      const castNameLower = soleCast?.name.trim().toLowerCase() ?? "";
      const matchesSole =
        cleanLabel === castIdLower ||
        cleanLabel.includes(castIdLower) ||
        (castNameLower.length > 0 &&
          (cleanLabel === castNameLower ||
            cleanLabel.includes(castNameLower) ||
            castNameLower.includes(cleanLabel)));
      if (!matchesSole) {
        return null;
      }
    }
    speakerPawn = panel.subjects[0]!;
  }

  const targetPawn = speakerPawn;
  if (!targetPawn) {
    return null;
  }

  const rx = Math.max(1e-4, balloonSize.x / 2);
  const ry = Math.max(1e-4, balloonSize.y / 2);
  const pBounds = panel ? panelBounds(panel.shape) : null;
  const pGenBounds = panel ? panelGenerationBounds(panel) : null;

  const finalizeCandidateTip = (rawTip: {
    x: number;
    y: number;
  }): { tip: [number, number]; width: number } | null => {
    let localTip = pBounds
      ? constrainBalloonTailTipToBounds(balloonCenter, rawTip, pBounds, 0.015)
      : rawTip;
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

    // Reject only genuinely hidden tails; preserve short, legible tails when balloon sits close to speaker
    if (tipLen < boundaryDist + 0.0095) {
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
  };

  const pawnW = Math.max(1e-4, targetPawn.bbox[2] - targetPawn.bbox[0]);
  const pawnH = Math.max(1e-4, targetPawn.bbox[3] - targetPawn.bbox[1]);
  // SAM3 実測顔 BBox は話者ポーンの上部 42% 以内かつ過大でない場合のみ採用し、下半身・足元誤射を防ぐ
  const matchedFace = faceZones.find((z) => {
    const fcx = z.x + z.width * 0.5;
    const fcy = z.y + z.height * 0.5;
    if (
      pGenBounds &&
      (fcx < pGenBounds[0] ||
        fcx > pGenBounds[2] ||
        fcy < pGenBounds[1] ||
        fcy > pGenBounds[3])
    ) {
      return false;
    }
    if (z.height > pawnH * 0.5) {
      return false;
    }
    const inUpperHeadBand =
      fcx >= targetPawn.bbox[0] - 0.02 &&
      fcx <= targetPawn.bbox[2] + 0.02 &&
      fcy >= targetPawn.bbox[1] - 0.02 &&
      fcy <= targetPawn.bbox[1] + pawnH * 0.42;
    if (!inUpperHeadBand) return false;
    return (
      z.label === `face:${targetPawn.castId}` || !z.label?.startsWith("face:")
    );
  });
  const rawMouthX = matchedFace
    ? matchedFace.x + matchedFace.width * 0.5
    : (targetPawn.bbox[0] + targetPawn.bbox[2]) * 0.5;
  const rawMouthY = matchedFace
    ? matchedFace.y + Math.min(matchedFace.height * 0.72, pawnH * 0.22)
    : targetPawn.bbox[1] + pawnH * 0.22;
  const mouthX = Math.max(
    targetPawn.bbox[0] + pawnW * 0.15,
    Math.min(targetPawn.bbox[2] - pawnW * 0.15, rawMouthX),
  );
  const mouthY = Math.max(
    targetPawn.bbox[1] + pawnH * 0.06,
    Math.min(targetPawn.bbox[1] + pawnH * 0.3, rawMouthY),
  );
  const dx = mouthX - balloonCenter.x;
  const dy = mouthY - balloonCenter.y;
  const dist = Math.hypot(dx, dy);
  if (!(dist > 1e-4)) {
    return null;
  }

  const otherPawns =
    panel && panel.subjects.length > 1
      ? panel.subjects.filter(
          (subj) =>
            subj.id !== targetPawn.id && subj.castId !== targetPawn.castId,
        )
      : [];
  const rayOccludedByNonSpeaker = (vecX: number, vecY: number): boolean => {
    for (const other of otherPawns) {
      const ow = Math.max(1e-4, other.bbox[2] - other.bbox[0]);
      const oh = Math.max(1e-4, other.bbox[3] - other.bbox[1]);
      // 非話者の顔・胴体（上部 85%）を貫通するしっぽを禁止する
      const ox0 = other.bbox[0] + ow * 0.08;
      const ox1 = other.bbox[2] - ow * 0.08;
      const oy0 = other.bbox[1];
      const oy1 = other.bbox[1] + oh * 0.85;
      for (let s = 1; s <= 9; s += 1) {
        const t = s / 10;
        const sx = balloonCenter.x + vecX * t;
        const sy = balloonCenter.y + vecY * t;
        if (sx >= ox0 && sx <= ox1 && sy >= oy0 && sy <= oy1) {
          return true;
        }
      }
    }
    for (const sfx of panelSfx) {
      const sx0 = sfx.center[0] - sfx.size[0] * 0.5 - 0.004;
      const sy0 = sfx.center[1] - sfx.size[1] * 0.5 - 0.004;
      const sx1 = sfx.center[0] + sfx.size[0] * 0.5 + 0.004;
      const sy1 = sfx.center[1] + sfx.size[1] * 0.5 + 0.004;
      for (let s = 2; s <= 10; s += 1) {
        const t = s / 10;
        const px = balloonCenter.x + vecX * t;
        const py = balloonCenter.y + vecY * t;
        if (px >= sx0 && px <= sx1 && py >= sy0 && py <= sy1) {
          return true;
        }
      }
    }
    return false;
  };

  const baseDirX = dx / dist;
  const baseDirY = dy / dist;
  const faceRadius = Math.min(pawnW * 0.22, pawnH * 0.11) + 0.01;
  const candidateAngles = [0, 0.24, -0.24, 0.46, -0.46, 0.65, -0.65];
  for (const rad of candidateAngles) {
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const dirX = baseDirX * c - baseDirY * s;
    const dirY = baseDirX * s + baseDirY * c;
    if (rayOccludedByNonSpeaker(dirX * dist, dirY * dist)) {
      continue;
    }
    const boundary = ellipseBoundaryPoint(rx, ry, dirX, dirY);
    const boundaryDist = Math.hypot(boundary.x, boundary.y);
    const minReach = boundaryDist + 0.013;
    const maxReach = Math.min(
      boundaryDist + 0.075,
      Math.max(balloonSize.x, balloonSize.y) * 0.82,
    );
    const safeDistBeforeFace = Math.max(
      boundaryDist + 0.013,
      dist - faceRadius,
    );
    const reach = Math.min(
      maxReach,
      safeDistBeforeFace,
      Math.max(minReach, dist * 0.56),
    );
    const candidate = finalizeCandidateTip({
      x: dirX * reach,
      y: dirY * reach,
    });
    if (!candidate) continue;
    const clampedLen = Math.hypot(candidate.tip[0], candidate.tip[1]);
    const alignmentDot =
      clampedLen > 1e-6
        ? (candidate.tip[0] * baseDirX + candidate.tip[1] * baseDirY) /
          clampedLen
        : 0;
    if (alignmentDot < 0.55) continue;
    if (rayOccludedByNonSpeaker(candidate.tip[0], candidate.tip[1])) {
      continue;
    }
    return candidate;
  }
  return null;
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
        const existing = this.store.getStorySection(
          command.projectId,
          command.section.id,
        );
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
          throw new DuplicateConflictError(
            "duplicate-page-id",
            `Page "${pageId}" already exists in project "${project.id}"`,
            `Choose a unique --page-id or inspect existing pages with "bun run cli get-project --project ${project.id}".`,
          );
        }
        const existingPages = this.store.listPages(project.id);
        const rawPageNumber = command.pageNumber ?? existingPages.length + 1;
        const pageNumber = Math.max(
          1,
          Math.min(existingPages.length + 1, rawPageNumber),
        );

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

        // 中盤挿入時は既存ページの page_number を +1 シフトして 1..N 連番を保つ。
        if (pageNumber <= existingPages.length) {
          this.store.shiftPageNumbersFrom(project.id, pageNumber, 1, now);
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
        this.store.updatePageSpecJson(project.id, pageId, syncedSpec);

        const finalPage: PageRecord = { ...initialPage, spec: syncedSpec };
        const updatedPages = this.store.listPages(project.id);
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
          pages: updatedPages,
          diagnostics: preflight.diagnostics,
          logEntry,
        };
      }

      case "reorder-pages": {
        const project = this.ensureProject(command.projectId);
        const existingPages = this.store.listPages(project.id);
        const existingIdSet = new Set(existingPages.map((p) => p.id));
        const seen = new Set<string>();
        for (const pid of command.orderedPageIds) {
          if (seen.has(pid) || !existingIdSet.has(pid)) {
            throw new CommandValidationError(
              `Invalid page reorder payload: "${pid}" is duplicated or does not belong to project "${project.id}"`,
              [
                {
                  code: "invalid-page-order",
                  path: "command.orderedPageIds",
                  message: `Page "${pid}" is duplicated or not found in project "${project.id}"`,
                },
              ],
            );
          }
          seen.add(pid);
        }
        if (seen.size !== existingPages.length) {
          throw new CommandValidationError(
            `orderedPageIds must list all ${existingPages.length} pages in project "${project.id}" (got ${seen.size})`,
            [
              {
                code: "invalid-page-order",
                path: "command.orderedPageIds",
                message: `Expected ${existingPages.length} unique page IDs, got ${seen.size}`,
              },
            ],
          );
        }

        const beforeOrder = existingPages
          .map((p) => `${p.pageNumber}:${p.id}`)
          .join("\n");
        this.store.reorderProjectPages(project.id, command.orderedPageIds, now);
        const updatedPages = this.store.listPages(project.id);
        const afterOrder = updatedPages
          .map((p) => `${p.pageNumber}:${p.id}`)
          .join("\n");

        const logEntry = this.recordNonPageLog({
          actor,
          projectId: project.id,
          pageId: null,
          resultingVersion: null,
          command,
          diffPatch: createUnifiedDiff(
            `projects/${project.id}/page_order.txt`,
            beforeOrder,
            afterOrder,
          ),
          now,
        });

        return {
          commandType: command.type,
          projectId: project.id,
          pages: updatedPages,
          diagnostics: [],
          logEntry,
        };
      }

      case "delete-page": {
        const project = this.ensureProject(command.projectId);
        const existingPages = this.store.listPages(project.id);
        const target = existingPages.find((p) => p.id === command.pageId);
        if (!target) {
          throw new NotFoundError(
            `Page "${command.pageId}" was not found in project "${project.id}"`,
          );
        }
        const beforeOrder = existingPages
          .map((p) => `${p.pageNumber}:${p.id}`)
          .join("\n");
        this.store.deletePageRow(project.id, command.pageId);
        const remainingIds = existingPages
          .filter((p) => p.id !== command.pageId)
          .map((p) => p.id);
        if (remainingIds.length > 0) {
          this.store.reorderProjectPages(project.id, remainingIds, now);
        }
        const updatedPages = this.store.listPages(project.id);
        const afterOrder = updatedPages
          .map((p) => `${p.pageNumber}:${p.id}`)
          .join("\n");

        const logEntry = this.recordNonPageLog({
          actor,
          projectId: project.id,
          pageId: null,
          resultingVersion: null,
          command,
          diffPatch: createUnifiedDiff(
            `projects/${project.id}/page_order.txt`,
            beforeOrder,
            afterOrder,
          ),
          now,
        });

        return {
          commandType: command.type,
          projectId: project.id,
          pages: updatedPages,
          diagnostics: [],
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

      case "slant-shared-boundary": {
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
        const angleRad = (command.angleDeg * Math.PI) / 180;
        const slantedLayout = slantSharedBoundary(
          baseEditable,
          boundary,
          angleRad,
        );
        const check = validateEditedNameLayout(slantedLayout, baseEditable);
        if (!check.ok) {
          throw new CommandValidationError(
            `Shared boundary slant violated layout geometry: ${check.errors.map((e) => e.message).join("; ")}`,
            check.errors.map((e) => ({
              code: e.code,
              message: e.message,
              ...(e.panelId ? { panelId: e.panelId } : {}),
            })),
          );
        }

        const shapeById = new Map(
          slantedLayout.panels.map((p) => [p.id, p.shape]),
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

      case "update-feedback-pin": {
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
        const existingPin = panel.feedbackPins.find(
          (pin) => pin.id === command.pinId,
        );
        if (!existingPin) {
          throw new NotFoundError(
            `Feedback pin "${command.pinId}" was not found on panel "${command.panelId}"`,
          );
        }
        const nextPin = { ...existingPin };
        if (command.instruction !== undefined) {
          nextPin.instruction = command.instruction;
        }
        if (command.targetNoun === null) {
          delete nextPin.targetNoun;
        } else if (command.targetNoun !== undefined) {
          nextPin.targetNoun = command.targetNoun;
        }
        if (command.position !== undefined) {
          nextPin.position = command.position;
        }
        if (command.region === null) {
          delete nextPin.region;
        } else if (command.region !== undefined) {
          nextPin.region = command.region;
        }
        if (command.resolved !== undefined) {
          nextPin.resolved = command.resolved;
        }
        const nextPins = panel.feedbackPins.map((pin) =>
          pin.id === command.pinId ? nextPin : pin,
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
        if (!panel.feedbackPins.some((pin) => pin.id === command.pinId)) {
          throw new NotFoundError(
            `Feedback pin "${command.pinId}" was not found on panel "${command.panelId}"`,
          );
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

      case "remove-feedback-pin": {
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
        if (!panel.feedbackPins.some((pin) => pin.id === command.pinId)) {
          throw new NotFoundError(
            `Feedback pin "${command.pinId}" was not found on panel "${command.panelId}"`,
          );
        }
        const nextPins = panel.feedbackPins.filter(
          (pin) => pin.id !== command.pinId,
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
          if (command.sceneNote === null) {
            delete updated.sceneNote;
          } else if (command.sceneNote !== undefined) {
            updated.sceneNote = command.sceneNote;
          }
          if (command.crop === null) {
            delete updated.crop;
          } else if (command.crop !== undefined) {
            updated.crop = command.crop;
          }
          if (command.activePropIds === null) {
            delete updated.activePropIds;
          } else if (command.activePropIds !== undefined) {
            updated.activePropIds = command.activePropIds;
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
        const project = this.store.getProject(command.projectId);
        const castById = new Map((project?.casts ?? []).map((c) => [c.id, c]));
        const layout = specV04ToPageLayout(currentPage.spec);
        const panelById = new Map(
          currentPage.spec.panels.map((panel) => [panel.id, panel]),
        );

        // 0. 話者ごとの固定ボイスプロファイル（AI / 無線 / モノローグ等）を既定適用
        const resolvedItems = command.items.map((item) => {
          const voice = item.speakerCastId
            ? castById.get(item.speakerCastId)?.voiceProfile
            : undefined;
          const resolvedBalloonStyle =
            item.balloonStyle === "telecom" && voice?.telecomStyle
              ? voice.telecomStyle
              : (item.balloonStyle ?? voice?.balloonStyle);
          const resolvedShape = item.shape;
          const resolvedWritingMode: "vertical-rl" | "horizontal-tb" =
            item.writingMode ?? voice?.writingMode ?? "vertical-rl";
          const baseFontSize = item.fontSize ?? DEFAULT_AUTO_BALLOON_FONT_SIZE;
          return {
            raw: item,
            balloonStyle: resolvedBalloonStyle,
            shape: resolvedShape,
            writingMode: resolvedWritingMode,
            baseFontSize,
            preferredPanelId: item.preferredPanelId ?? item.panelId ?? null,
          };
        });

        // 1. 永続化済みの SAM3 顔回避ゾーンを自動結合（コアはハード回避、外周はソフト回避、パネル単位でも保持）
        const rawFaceZones: DialogueAvoidZone[] = [];
        const faceZonesByPanelId = new Map<string, DialogueAvoidZone[]>();
        for (const z of command.avoidZones) {
          if (z.width > 0 && z.height > 0) {
            rawFaceZones.push({ ...z });
            const zcx = z.x + z.width * 0.5;
            const zcy = z.y + z.height * 0.5;
            for (const panel of currentPage.spec.panels) {
              const [gx0, gy0, gx1, gy1] = panelGenerationBounds(panel);
              if (zcx >= gx0 && zcx <= gx1 && zcy >= gy0 && zcy <= gy1) {
                const list = faceZonesByPanelId.get(panel.id) ?? [];
                list.push({ ...z });
                faceZonesByPanelId.set(panel.id, list);
              }
            }
          }
        }
        for (const panel of currentPage.spec.panels) {
          if (!panel.slotId) continue;
          const stored = this.store.getSetting<DialogueAvoidZone[]>(
            `panelFaceAvoidZones:${panel.slotId}`,
          );
          if (Array.isArray(stored)) {
            const list = faceZonesByPanelId.get(panel.id) ?? [];
            for (const zone of stored) {
              if (zone && zone.width > 0 && zone.height > 0) {
                const normalizedZone: DialogueAvoidZone = {
                  x: zone.x,
                  y: zone.y,
                  width: zone.width,
                  height: zone.height,
                  label: zone.label ?? `face:${panel.id}`,
                };
                rawFaceZones.push(normalizedZone);
                list.push(normalizedZone);
              }
            }
            faceZonesByPanelId.set(panel.id, list);
          }
        }

        const faceCoreZones: DialogueAvoidZone[] = [];
        const faceOuterZones: DialogueAvoidZone[] = [];
        for (const zone of rawFaceZones) {
          const coreW = zone.width * 0.72;
          const coreH = zone.height * 0.72;
          faceCoreZones.push({
            x: zone.x + (zone.width - coreW) * 0.5,
            y: zone.y + (zone.height - coreH) * 0.5,
            width: coreW,
            height: coreH,
            label: zone.label ?? "face:core",
            weight: 2.4,
            hard: true,
          });
          faceOuterZones.push({
            x: Math.max(0, zone.x - 0.006),
            y: Math.max(0, zone.y - 0.006),
            width: zone.width + 0.012,
            height: zone.height + 0.012,
            label: zone.label ?? "face:outer",
            weight: 1.5,
          });
        }

        // 2. SAM3 顔ゾーンが無いポーン（メカ頭部・ホログラム・未生成コマ等）にも頭部コア(ハード)＋外周(ソフト)を付与
        const pawnHeadAvoidZones: DialogueAvoidZone[] = [];
        for (const panel of currentPage.spec.panels) {
          for (const subj of panel.subjects) {
            const pw = subj.bbox[2] - subj.bbox[0];
            const ph = subj.bbox[3] - subj.bbox[1];
            if (pw <= 0.02 || ph <= 0.02) continue;
            const hx = subj.bbox[0] + pw * 0.16;
            const hy = subj.bbox[1];
            const hw = pw * 0.68;
            const hh = ph * 0.36;
            const alreadyCovered = rawFaceZones.some(
              (z) =>
                z.x <= hx + hw * 0.5 &&
                z.x + z.width >= hx + hw * 0.5 &&
                z.y <= hy + hh * 0.5 &&
                z.y + z.height >= hy + hh * 0.5,
            );
            if (!alreadyCovered) {
              const coreZone: DialogueAvoidZone = {
                x: subj.bbox[0] + pw * 0.24,
                y: subj.bbox[1] + ph * 0.08,
                width: pw * 0.52,
                height: ph * 0.22,
                label: `head:${subj.castId}:core`,
                weight: 2.0,
                hard: true,
              };
              faceCoreZones.push(coreZone);
              pawnHeadAvoidZones.push(coreZone, {
                x: hx,
                y: hy,
                width: hw,
                height: hh,
                label: `head:${subj.castId}`,
                weight: 1.3,
              });
            }
          }
        }

        // 3. SFX 矩形はハード回避帯として扱い、吹き出しの踏み潰しを防ぐ
        const sfxAvoidZones: DialogueAvoidZone[] = currentPage.spec.sfx.map(
          (sfx) => ({
            x: sfx.center[0] - sfx.size[0] * 0.5 - 0.006,
            y: sfx.center[1] - sfx.size[1] * 0.5 - 0.006,
            width: sfx.size[0] + 0.012,
            height: sfx.size[1] + 0.012,
            label: `SFX:${sfx.id}`,
            weight: 2.6,
            hard: true,
          }),
        );

        // 4. 隣接コマへ深く突き出す意図的ブチ抜き帯をソフト回避ゾーンへ登録
        const neighborProtrusionAvoidZones: DialogueAvoidZone[] = [];
        for (const panel of currentPage.spec.panels) {
          if (!panel.protrusion) continue;
          const [gx0, gy0, gx1, gy1] = panelGenerationBounds(panel);
          for (const other of currentPage.spec.panels) {
            if (other.id === panel.id) continue;
            const [ox0, oy0, ox1, oy1] = panelBounds(other.shape);
            const ix0 = Math.max(gx0, ox0);
            const iy0 = Math.max(gy0, oy0);
            const ix1 = Math.min(gx1, ox1);
            const iy1 = Math.min(gy1, oy1);
            if (ix1 - ix0 >= 0.045 && iy1 - iy0 >= 0.045) {
              neighborProtrusionAvoidZones.push({
                x: ix0,
                y: iy0,
                width: ix1 - ix0,
                height: iy1 - iy0,
                label: `protrusion:${panel.id}`,
                weight: 1.8,
              });
            }
          }
        }

        const allAvoidZones: DialogueAvoidZone[] = [
          ...faceCoreZones,
          ...faceOuterZones,
          ...pawnHeadAvoidZones,
          ...sfxAvoidZones,
          ...neighborProtrusionAvoidZones,
        ];

        const buildSolverItemsForFontSizes = (
          fontSizeByItemId: Map<string, number>,
          guidedPanelIds?: ReadonlySet<string>,
        ): DialogueAutoLayoutItem[] => {
          const panelItemIndex = new Map<string, number>();
          const panelItemTotals = new Map<string, number>();
          for (const entry of resolvedItems) {
            if (entry.preferredPanelId) {
              panelItemTotals.set(
                entry.preferredPanelId,
                (panelItemTotals.get(entry.preferredPanelId) ?? 0) + 1,
              );
            }
          }
          return resolvedItems.map((entry, index) => {
            const { raw: item, preferredPanelId } = entry;
            const prefPanel = preferredPanelId
              ? panelById.get(preferredPanelId)
              : undefined;
            const speakerPawn =
              prefPanel && item.speakerCastId
                ? prefPanel.subjects.find(
                    (s) => s.castId === item.speakerCastId,
                  )
                : undefined;
            const speakerAnchor = speakerPawn
              ? {
                  x: (speakerPawn.bbox[0] + speakerPawn.bbox[2]) * 0.5,
                  y:
                    speakerPawn.bbox[1] +
                    (speakerPawn.bbox[3] - speakerPawn.bbox[1]) * 0.25,
                }
              : null;
            const otherSpeakerAnchors =
              prefPanel && speakerPawn && prefPanel.subjects.length > 1
                ? prefPanel.subjects
                    .filter(
                      (s) =>
                        s.id !== speakerPawn.id &&
                        s.castId !== speakerPawn.castId,
                    )
                    .map((s) => ({
                      x: (s.bbox[0] + s.bbox[2]) * 0.5,
                      y: s.bbox[1] + (s.bbox[3] - s.bbox[1]) * 0.25,
                    }))
                : undefined;
            const effectiveFontSize =
              fontSizeByItemId.get(item.id) ?? entry.baseFontSize;
            const sizingShape =
              entry.shape ??
              resolveBalloonShapeForItem(
                { kind: "balloon", shape: "ellipse" },
                undefined,
                entry.balloonStyle,
              );
            let preferredCenter = item.preferredCenter
              ? {
                  x: item.preferredCenter[0],
                  y: item.preferredCenter[1],
                }
              : undefined;
            if (
              !preferredCenter &&
              preferredPanelId &&
              prefPanel &&
              guidedPanelIds?.has(preferredPanelId)
            ) {
              const localIdx = panelItemIndex.get(preferredPanelId) ?? 0;
              panelItemIndex.set(preferredPanelId, localIdx + 1);
              const totalInPanel = Math.max(
                1,
                panelItemTotals.get(preferredPanelId) ?? 1,
              );
              const t =
                totalInPanel === 1 ? 0.5 : localIdx / (totalInPanel - 1);
              const [px0, py0, px1, py1] = panelBounds(prefPanel.shape);
              const pw = Math.max(1e-4, px1 - px0);
              const ph = Math.max(1e-4, py1 - py0);
              const gx =
                layout.readingDirection === "rtl"
                  ? px0 + pw * (0.82 - 0.64 * t)
                  : px0 + pw * (0.18 + 0.64 * t);
              const gy = py0 + ph * (0.2 + 0.55 * t);
              preferredCenter = { x: gx, y: gy };
            } else if (preferredPanelId) {
              panelItemIndex.set(
                preferredPanelId,
                (panelItemIndex.get(preferredPanelId) ?? 0) + 1,
              );
            }
            return {
              placementId: item.id,
              lineId: item.id,
              text: item.text,
              semanticKind: item.semanticKind,
              ...(entry.balloonStyle
                ? { balloonStyle: entry.balloonStyle }
                : {}),
              speakerLabel: item.speakerLabel || item.speakerCastId || "",
              orderIndex: index + 1,
              preferredPanelId,
              ...(item.speakerCastId
                ? { speakerCastId: item.speakerCastId }
                : {}),
              ...(speakerAnchor ? { speakerAnchor } : {}),
              ...(otherSpeakerAnchors && otherSpeakerAnchors.length > 0
                ? { otherSpeakerAnchors }
                : {}),
              ...(preferredCenter ? { preferredCenter } : {}),
              sizeVariants: buildBalloonSizeVariants(item.text, {
                writingMode: entry.writingMode,
                fontSize: effectiveFontSize,
                shape: sizingShape,
              }),
            };
          });
        };

        const FONT_STEP_LADDER = [
          0.022, 0.019, 0.0165, 0.0145, 0.0125,
        ] as const;
        const maxPanelCoverageRatio = command.maxPanelCoverageRatio ?? 0.46;
        let currentFontSizes = new Map<string, number>(
          resolvedItems.map((e) => [e.raw.id, e.baseFontSize]),
        );
        const resolvedById = new Map(resolvedItems.map((e) => [e.raw.id, e]));

        const solveWithFontSizes = (
          fontMap: Map<string, number>,
          guidedPanelIds?: ReadonlySet<string>,
        ) =>
          runDialogueAutoLayout({
            layout,
            existingObjects: [],
            items: buildSolverItemsForFontSizes(fontMap, guidedPanelIds),
            seed: command.seed,
            avoidZones: allAvoidZones,
            maxPanelCoverageRatio,
            candidateGrid: 11,
            allowPageMarginOverhang: true,
          });

        interface SolvedQualitySummary {
          unplacedCount: number;
          reversalPanels: Set<string>;
          overcrowdedPanels: Set<string>;
          overlapPanels: Set<string>;
          discrepantFontPanels: Set<string>;
          problemPanels: Set<string>;
          warningCount: number;
          avgFontSize: number;
        }

        const evaluateSolvedQuality = (
          result: ReturnType<typeof runDialogueAutoLayout>,
          fontMap: Map<string, number>,
        ): SolvedQualitySummary => {
          const reversalPanels = new Set<string>();
          const overcrowdedPanels = new Set<string>();
          const overlapPanels = new Set<string>();
          const discrepantFontPanels = new Set<string>();
          const problemPanels = new Set<string>();

          for (const unplacedId of result.unplacedPlacementIds) {
            const pid = resolvedById.get(unplacedId)?.preferredPanelId;
            if (pid) problemPanels.add(pid);
          }

          const objMap = new Map(result.objects.map((o) => [o.id, o]));
          const byPanelFont = new Map<
            string,
            Array<{ effectiveFs: number; fittedFs: number }>
          >();
          const byPanelTempBalloons = new Map<string, SpecBalloonV04[]>();

          result.assignments.forEach((assignment, idx) => {
            const pid = assignment.panelId;
            if (!pid) return;
            const obj = objMap.get(assignment.objectId);
            const entry = resolvedById.get(assignment.placementId);
            if (
              !obj ||
              !entry ||
              (obj.kind !== "balloon" && obj.kind !== "box")
            ) {
              return;
            }
            const shape = resolveBalloonShapeForItem(
              obj,
              entry.shape,
              entry.balloonStyle,
            );
            const effectiveFs = fontMap.get(entry.raw.id) ?? entry.baseFontSize;
            const fittedFs = estimateFittedBalloonFontSize(
              entry.raw.text,
              obj.size,
              {
                writingMode: entry.writingMode,
                fontSize: effectiveFs,
                shape,
              },
            );
            const fontList = byPanelFont.get(pid) ?? [];
            fontList.push({ effectiveFs, fittedFs });
            byPanelFont.set(pid, fontList);

            const tempList = byPanelTempBalloons.get(pid) ?? [];
            tempList.push({
              id: obj.id,
              panelId: pid,
              order: idx + 1,
              shape,
              center: [obj.position.x, obj.position.y],
              size: [obj.size.x, obj.size.y],
              rotation: obj.rotation,
              tail: null,
              speakerCastId: entry.raw.speakerCastId ?? null,
              speakerLabel: entry.raw.speakerLabel?.trim() || null,
              dialogueLineId: entry.raw.id,
              text: entry.raw.text,
              writingMode: entry.writingMode,
              fontId: "default",
              fontSize: effectiveFs,
              fill: obj.fill,
              strokeColor: obj.strokeColor,
              strokeWidth: obj.strokeWidth,
            });
            byPanelTempBalloons.set(pid, tempList);
          });

          for (const [pid, list] of byPanelFont.entries()) {
            if (list.length < 2) continue;
            const maxEff = Math.max(...list.map((v) => v.effectiveFs));
            const minFit = Math.min(...list.map((v) => v.fittedFs));
            if (minFit < maxEff * 0.78) {
              discrepantFontPanels.add(pid);
              problemPanels.add(pid);
            }
          }

          for (const [pid, tempBalloons] of byPanelTempBalloons.entries()) {
            const panel = panelById.get(pid);
            if (!panel) continue;
            const panelSfx = currentPage.spec.sfx.filter(
              (s) => s.panelId === pid,
            );
            const geom = evaluatePanelLetteringGeometry(
              panel,
              tempBalloons,
              panelSfx,
              currentPage.spec.page.readingDirection,
            );
            if (geom.reversals.length > 0) {
              reversalPanels.add(pid);
              problemPanels.add(pid);
            }
            if (geom.overcrowded) {
              overcrowdedPanels.add(pid);
              problemPanels.add(pid);
            }
            if (geom.hasSfxOverlap || geom.hasHeadOverlap) {
              overlapPanels.add(pid);
              problemPanels.add(pid);
            }
          }

          const fontValues = [...fontMap.values()];
          const avgFontSize =
            fontValues.length > 0
              ? fontValues.reduce((s, v) => s + v, 0) / fontValues.length
              : DEFAULT_AUTO_BALLOON_FONT_SIZE;

          return {
            unplacedCount: result.unplacedPlacementIds.length,
            reversalPanels,
            overcrowdedPanels,
            overlapPanels,
            discrepantFontPanels,
            problemPanels,
            warningCount: result.warnings.length,
            avgFontSize,
          };
        };

        const isQualityBetter = (
          candidate: SolvedQualitySummary,
          incumbent: SolvedQualitySummary,
        ): boolean => {
          if (candidate.unplacedCount !== incumbent.unplacedCount) {
            return candidate.unplacedCount < incumbent.unplacedCount;
          }
          if (candidate.reversalPanels.size !== incumbent.reversalPanels.size) {
            return (
              candidate.reversalPanels.size < incumbent.reversalPanels.size
            );
          }
          if (
            candidate.overcrowdedPanels.size !==
            incumbent.overcrowdedPanels.size
          ) {
            return (
              candidate.overcrowdedPanels.size <
              incumbent.overcrowdedPanels.size
            );
          }
          if (candidate.overlapPanels.size !== incumbent.overlapPanels.size) {
            return candidate.overlapPanels.size < incumbent.overlapPanels.size;
          }
          if (
            candidate.discrepantFontPanels.size !==
            incumbent.discrepantFontPanels.size
          ) {
            return (
              candidate.discrepantFontPanels.size <
              incumbent.discrepantFontPanels.size
            );
          }
          if (candidate.warningCount !== incumbent.warningCount) {
            return candidate.warningCount < incumbent.warningCount;
          }
          return candidate.avgFontSize > incumbent.avgFontSize + 1e-5;
        };

        const stepDownFontsForPanels = (
          baseMap: Map<string, number>,
          panelIds: ReadonlySet<string>,
        ): { nextMap: Map<string, number>; steppedAny: boolean } => {
          let steppedAny = false;
          const nextMap = new Map(baseMap);
          for (const pid of panelIds) {
            const panelEntries = resolvedItems.filter(
              (e) => e.preferredPanelId === pid && e.baseFontSize <= 0.03,
            );
            if (panelEntries.length === 0) continue;
            const currentMax = Math.max(
              ...panelEntries.map(
                (e) => nextMap.get(e.raw.id) ?? e.baseFontSize,
              ),
            );
            const nextTier = FONT_STEP_LADDER.find(
              (tier) => tier < currentMax - 1e-4,
            );
            if (nextTier === undefined) continue;
            for (const entry of panelEntries) {
              const targetFs = Math.min(entry.baseFontSize, nextTier);
              const prevFs = nextMap.get(entry.raw.id) ?? entry.baseFontSize;
              if (targetFs < prevFs - 1e-4) {
                nextMap.set(entry.raw.id, targetFs);
                steppedAny = true;
              }
            }
          }
          return { nextMap, steppedAny };
        };

        let solved = solveWithFontSizes(currentFontSizes);
        let bestSolved = solved;
        let bestFontSizes = new Map(currentFontSizes);
        let bestQuality = evaluateSolvedQuality(solved, currentFontSizes);

        // Phase 6 決定論的リトライ (1): 未配置・読み順逆流・過密（48%超）・SFX/頭部重複・兄弟フォント乖離があるコマを段階縮小
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const curQuality = evaluateSolvedQuality(solved, currentFontSizes);
          if (curQuality.problemPanels.size === 0) break;
          const { nextMap, steppedAny } = stepDownFontsForPanels(
            currentFontSizes,
            curQuality.problemPanels,
          );
          if (!steppedAny) break;
          currentFontSizes = nextMap;
          solved = solveWithFontSizes(currentFontSizes);
          const nextQuality = evaluateSolvedQuality(solved, currentFontSizes);
          if (isQualityBetter(nextQuality, bestQuality)) {
            bestSolved = solved;
            bestFontSizes = new Map(currentFontSizes);
            bestQuality = nextQuality;
          }
        }

        // Phase 6 決定論的リトライ (2): 縮小後も読み順逆流が残るコマに対し、右上→左下ガイド優先位置を与えて再配置
        if (bestQuality.reversalPanels.size > 0) {
          const guidedPanels = new Set(bestQuality.reversalPanels);
          const guidedFontCandidates: Array<Map<string, number>> = [
            new Map(bestFontSizes),
          ];
          const stepped = stepDownFontsForPanels(bestFontSizes, guidedPanels);
          if (stepped.steppedAny) {
            guidedFontCandidates.push(stepped.nextMap);
          }
          for (const fontCandidate of guidedFontCandidates) {
            const guidedSolved = solveWithFontSizes(
              fontCandidate,
              guidedPanels,
            );
            const guidedQuality = evaluateSolvedQuality(
              guidedSolved,
              fontCandidate,
            );
            if (isQualityBetter(guidedQuality, bestQuality)) {
              bestSolved = guidedSolved;
              bestFontSizes = new Map(fontCandidate);
              bestQuality = guidedQuality;
              if (bestQuality.reversalPanels.size === 0) break;
            }
          }
        }

        solved = bestSolved;
        const finalFontSizes = bestFontSizes;
        const objectById = new Map(solved.objects.map((obj) => [obj.id, obj]));
        const itemById = new Map(command.items.map((item) => [item.id, item]));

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
          const entry = resolvedById.get(assignment.placementId);
          if (!obj || !entry) return;
          const item = entry.raw;
          if (obj.kind === "balloon" || obj.kind === "box") {
            const shape = resolveBalloonShapeForItem(
              obj,
              entry.shape,
              entry.balloonStyle,
            );
            const suppressTail = shouldSuppressBalloonTail({
              objKind: obj.kind,
              shape,
              semanticKind: item.semanticKind,
              balloonStyle: entry.balloonStyle,
            });
            const assignedPanel = assignment.panelId
              ? (panelById.get(assignment.panelId) ?? null)
              : null;
            const assignedPanelSfx = assignedPanel
              ? currentPage.spec.sfx.filter(
                  (s) => s.panelId === assignedPanel.id,
                )
              : [];
            const assignedPanelFaceZones = assignedPanel
              ? (faceZonesByPanelId.get(assignedPanel.id) ?? [])
              : [];
            const tail = suppressTail
              ? null
              : computeAimedBalloonTail({
                  balloonId: obj.id,
                  balloonCenter: obj.position,
                  balloonSize: obj.size,
                  orderIndex: idx + 1,
                  speakerCastId: item.speakerCastId,
                  speakerLabel: item.speakerLabel,
                  castById,
                  balloonStyle: entry.balloonStyle,
                  panel: assignedPanel,
                  panelSfx: assignedPanelSfx,
                  siblingRects,
                  faceZones: assignedPanelFaceZones,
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
              speakerLabel: item.speakerLabel?.trim() || null,
              dialogueLineId: item.id,
              text: item.text,
              writingMode: entry.writingMode,
              fontId: "default",
              fontSize: finalFontSizes.get(item.id) ?? entry.baseFontSize,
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
            const fontSize =
              finalFontSizes.get(unplacedId) ??
              item?.fontSize ??
              DEFAULT_AUTO_BALLOON_FONT_SIZE;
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
        // 配置結果が SFX 矩形や顔コア回避ゾーンと重なっている場合は明示的な診断警告を返す
        const proximityWarnings: SpecPreflightDiagnostic[] = [];
        for (const balloon of balloons) {
          const bx0 = balloon.center[0] - balloon.size[0] * 0.5;
          const by0 = balloon.center[1] - balloon.size[1] * 0.5;
          const bx1 = balloon.center[0] + balloon.size[0] * 0.5;
          const by1 = balloon.center[1] + balloon.size[1] * 0.5;
          for (const sfx of currentPage.spec.sfx) {
            const sx0 = sfx.center[0] - sfx.size[0] * 0.5;
            const sy0 = sfx.center[1] - sfx.size[1] * 0.5;
            const sx1 = sfx.center[0] + sfx.size[0] * 0.5;
            const sy1 = sfx.center[1] + sfx.size[1] * 0.5;
            const ovW = Math.max(0, Math.min(bx1, sx1) - Math.max(bx0, sx0));
            const ovH = Math.max(0, Math.min(by1, sy1) - Math.max(by0, sy0));
            if (ovW * ovH > 0.0002) {
              proximityWarnings.push({
                code: "balloon-sfx-overlap",
                severity: "warning",
                panelId: balloon.panelId ?? "",
                balloonId: balloon.id,
                message: `Balloon "${balloon.id}" overlaps SFX "${sfx.id}" (${sfx.text})`,
                hint: "Move the SFX to an open corner via upsert-sfx or slightly shrink sibling balloons.",
              });
            }
          }
          for (const face of faceCoreZones) {
            const ovW = Math.max(
              0,
              Math.min(bx1, face.x + face.width) - Math.max(bx0, face.x),
            );
            const ovH = Math.max(
              0,
              Math.min(by1, face.y + face.height) - Math.max(by0, face.y),
            );
            if (ovW * ovH > 0.0002) {
              proximityWarnings.push({
                code: "balloon-face-overlap",
                severity: "warning",
                panelId: balloon.panelId ?? "",
                balloonId: balloon.id,
                message: `Balloon "${balloon.id}" overlaps face/head core "${face.label ?? "face"}"`,
                hint: "Move the balloon to panel negative space, split long text, or give this panel a taller/asymmetric preset.",
              });
              break;
            }
          }
        }
        // RTL コマで 1 人目の話者が 2 人目の話者より左に配置されている場合は非ブロッキング警告を返す
        if (currentPage.spec.page.readingDirection === "rtl") {
          for (const panel of currentPage.spec.panels) {
            if (panel.subjects.length < 2) continue;
            const spoken = balloons
              .filter(
                (b) =>
                  b.panelId === panel.id &&
                  Boolean(b.speakerCastId) &&
                  b.shape !== "caption" &&
                  b.shape !== "roundRect",
              )
              .sort((a, b) => a.order - b.order);
            if (spoken.length < 2) continue;
            const first = spoken[0]!;
            const second = spoken.find(
              (b) => b.speakerCastId !== first.speakerCastId,
            );
            if (!second) continue;
            const p1 = panel.subjects.find(
              (s) => s.castId === first.speakerCastId,
            );
            const p2 = panel.subjects.find(
              (s) => s.castId === second.speakerCastId,
            );
            if (!p1 || !p2) continue;
            const [px0, , px1] = panelBounds(panel.shape);
            const pw = Math.max(1e-4, px1 - px0);
            const cx1 = (p1.bbox[0] + p1.bbox[2]) * 0.5;
            const cx2 = (p2.bbox[0] + p2.bbox[2]) * 0.5;
            if (cx1 - cx2 < -0.14 * pw) {
              proximityWarnings.push({
                code: "rtl-speaker-order-inversion",
                severity: "warning",
                panelId: panel.id,
                balloonId: second.id,
                message: `Panel "${panel.id}" first speaker ("${first.speakerCastId}") is staged left of second speaker ("${second.speakerCastId}") in an RTL panel`,
                hint: "Stage the first speaker on the RIGHT and the responder on the LEFT in RTL panels (or split into two panels / vertical step) so reading order aligns with character positions.",
              });
            }
          }
        }
        // 読み順逆流・過密占有率（48%超）・重複・しっぽ不一致が残存している場合は Phase 6 決定論的警告を付与
        const letteringGeomReport = evaluatePageLetteringGeometry(nextSpec);
        return {
          commandType: command.type,
          projectId: command.projectId,
          page: updatedPage,
          unplacedBalloonIds: solved.unplacedPlacementIds,
          balloonWarnings: solved.warnings,
          diagnostics: [
            ...diagnostics,
            ...extraDiagnostics,
            ...proximityWarnings,
            ...letteringGeomReport.diagnostics,
          ],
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
        // パネル帰属 SFX は隣接コマへのガター越境や顔・胴体中央への被りを防ぐため安全クランプ＋退避する
        let normalizedSfx = command.sfx;
        const extraDiagnostics: SpecPreflightDiagnostic[] = [];
        if (command.sfx.panelId) {
          const ownerPanel = currentPage.spec.panels.find(
            (p) => p.id === command.sfx.panelId,
          );
          if (ownerPanel) {
            const [px0, py0, px1, py1] = panelBounds(ownerPanel.shape);
            const panelH = Math.max(1e-4, py1 - py0);
            const inset = Math.max(0.008, command.sfx.haloWidth);
            const safeW = Math.max(0.04, px1 - px0 - inset * 2);
            const safeH = Math.max(0.03, py1 - py0 - inset * 2);
            const rot = command.sfx.rotation ?? 0;
            const cos = Math.abs(Math.cos(rot));
            const sin = Math.abs(Math.sin(rot));
            let sw = command.sfx.size[0];
            let sh = command.sfx.size[1];
            const rotW = sw * cos + sh * sin;
            const rotH = sw * sin + sh * cos;
            const shrink = Math.min(
              1,
              rotW > safeW ? safeW / rotW : 1,
              rotH > safeH ? safeH / rotH : 1,
            );
            sw = Number((sw * shrink).toFixed(4));
            sh = Number((sh * shrink).toFixed(4));
            const halfW = (sw * cos + sh * sin) * 0.5;
            const halfH = (sw * sin + sh * cos) * 0.5;
            const minCx = Math.min(px0 + inset + halfW, (px0 + px1) * 0.5);
            const maxCx = Math.max(px1 - inset - halfW, (px0 + px1) * 0.5);
            const minCy = Math.min(py0 + inset + halfH, (py0 + py1) * 0.5);
            const maxCy = Math.max(py1 - inset - halfH, (py0 + py1) * 0.5);
            let finalCx = Math.min(
              maxCx,
              Math.max(minCx, command.sfx.center[0]),
            );
            let finalCy = Math.min(
              maxCy,
              Math.max(minCy, command.sfx.center[1]),
            );

            // 未レンダリング SFX 配置時のみ、顔・頭部・全身胴体中央軸・既存 SFX との致命的被りを自動退避
            if (
              !command.sfx.renderedAssetPath &&
              (maxCx > minCx + 0.005 || maxCy > minCy + 0.005)
            ) {
              const forbiddenRects: Array<
                readonly [number, number, number, number]
              > = [];
              if (ownerPanel.slotId) {
                const storedFaces = this.store.getSetting<DialogueAvoidZone[]>(
                  `panelFaceAvoidZones:${ownerPanel.slotId}`,
                );
                if (Array.isArray(storedFaces)) {
                  for (const fz of storedFaces) {
                    if (fz && fz.width > 0 && fz.height > 0) {
                      forbiddenRects.push([
                        fz.x,
                        fz.y,
                        fz.x + fz.width,
                        fz.y + fz.height,
                      ]);
                    }
                  }
                }
              }
              for (const subj of ownerPanel.subjects) {
                const pw = subj.bbox[2] - subj.bbox[0];
                const ph = subj.bbox[3] - subj.bbox[1];
                if (pw <= 0.015 || ph <= 0.015) continue;
                // 頭部・顔面領域
                forbiddenRects.push([
                  subj.bbox[0] + pw * 0.12,
                  subj.bbox[1],
                  subj.bbox[2] - pw * 0.12,
                  subj.bbox[1] + ph * 0.36,
                ]);
                // 全身・中景ポーンの中央軸（胸〜股間）の被りによる意図しないシュール演出を防止
                if (ph >= panelH * 0.52 && ownerPanel.shotScale !== "closeup") {
                  const pcx = (subj.bbox[0] + subj.bbox[2]) * 0.5;
                  forbiddenRects.push([
                    pcx - pw * 0.18,
                    subj.bbox[1] + ph * 0.42,
                    pcx + pw * 0.18,
                    subj.bbox[1] + ph * 0.72,
                  ]);
                }
              }
              for (const otherSfx of currentPage.spec.sfx) {
                if (
                  otherSfx.id === command.sfx.id ||
                  otherSfx.panelId !== ownerPanel.id
                ) {
                  continue;
                }
                forbiddenRects.push([
                  otherSfx.center[0] - otherSfx.size[0] * 0.5,
                  otherSfx.center[1] - otherSfx.size[1] * 0.5,
                  otherSfx.center[0] + otherSfx.size[0] * 0.5,
                  otherSfx.center[1] + otherSfx.size[1] * 0.5,
                ]);
              }

              const overlapAreaAt = (cx: number, cy: number): number => {
                const ax0 = cx - halfW;
                const ay0 = cy - halfH;
                const ax1 = cx + halfW;
                const ay1 = cy + halfH;
                let area = 0;
                for (const [fx0, fy0, fx1, fy1] of forbiddenRects) {
                  const ow = Math.max(
                    0,
                    Math.min(ax1, fx1) - Math.max(ax0, fx0),
                  );
                  const oh = Math.max(
                    0,
                    Math.min(ay1, fy1) - Math.max(ay0, fy0),
                  );
                  area += ow * oh;
                }
                return area;
              };

              const initialOverlap = overlapAreaAt(finalCx, finalCy);
              if (initialOverlap > 0.00015) {
                const origCx = finalCx;
                const origCy = finalCy;
                let bestCx = origCx;
                let bestCy = origCy;
                let bestOverlap = initialOverlap;
                let bestCost = initialOverlap * 100;
                const steps = 6;
                for (let ix = 0; ix <= steps; ix += 1) {
                  const cx = minCx + ((maxCx - minCx) * ix) / steps;
                  for (let iy = 0; iy <= steps; iy += 1) {
                    const cy = minCy + ((maxCy - minCy) * iy) / steps;
                    const ov = overlapAreaAt(cx, cy);
                    const dist = Math.hypot(cx - origCx, cy - origCy);
                    const cost = ov * 100 + dist * 0.15;
                    if (cost < bestCost) {
                      bestCost = cost;
                      bestOverlap = ov;
                      bestCx = cx;
                      bestCy = cy;
                    }
                  }
                }
                if (
                  bestOverlap <= initialOverlap * 0.6 &&
                  Math.hypot(bestCx - origCx, bestCy - origCy) > 0.004
                ) {
                  finalCx = bestCx;
                  finalCy = bestCy;
                  extraDiagnostics.push({
                    code: "sfx-subject-nudged",
                    severity: "warning",
                    panelId: ownerPanel.id,
                    message: `SFX "${command.sfx.id}" (${command.sfx.text}) was nudged from [${origCx.toFixed(3)}, ${origCy.toFixed(3)}] to [${finalCx.toFixed(3)}, ${finalCy.toFixed(3)}] to avoid covering a subject face/head or body centerline`,
                    hint: "Inspect the rendered preview and adjust center or drop the SFX if the artwork already communicates the sound.",
                  });
                }
              }
            }

            normalizedSfx = {
              ...command.sfx,
              size: [sw, sh],
              center: [Number(finalCx.toFixed(4)), Number(finalCy.toFixed(4))],
            };
          }
        }
        const nextSfx = [...currentPage.spec.sfx];
        const idx = nextSfx.findIndex((item) => item.id === normalizedSfx.id);
        if (idx >= 0) {
          nextSfx[idx] = normalizedSfx;
        } else {
          nextSfx.push(normalizedSfx);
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
          diagnostics: [...diagnostics, ...extraDiagnostics],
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
