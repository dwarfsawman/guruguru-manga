/**
 * Phase 6 / Phase 7 共通の決定論的コマ写植品質評価（0 円・0ms）:
 * - 読み順逆流（上下逆流・右/左戻り。正当な Z 字 2 段読みや縦 2 列改列は許容）
 * - 吹き出し占有率（矩形占有率 `rectCoverageRatio` / 形状補正＋SFX `visualCoverageRatio`）
 * - 被写体被覆率（`subjectOcclusionRatio`）・ポーン頭部コア重複・SFX 重複
 * - Phase 7 JEV 視覚写植監査に向けた緩やかな 3 ゾーン分類（`red` / `yellow` / `green`）
 */
import { panelBounds } from "./pageLayout";
import type {
  SpecBalloonV04,
  SpecPageV04,
  SpecPanelV04,
  SpecPreflightDiagnostic,
  SpecSfxV04,
} from "./specV04";

export type LetteringCoverageZone = "green" | "yellow" | "red";

export interface ReadingOrderReversalIssue {
  fromIndex: number; // 1-based within panel
  toIndex: number; // 1-based within panel
  fromBalloonId: string;
  toBalloonId: string;
  kind: "upward" | "horizontal_backtrack";
  /** コマ幅比での水平移動量（RTL では正が逆戻り）。 */
  dxRatio: number;
  /** コマ高比での垂直移動量（負が上方向逆流）。 */
  dyRatio: number;
}

export interface PanelLetteringThresholds {
  /** 明白な過密とみなす矩形占有率しきい値（既定: 0.48）。 */
  redRectCoverage: number;
  /** 明白な過密とみなす形状補正＋SFX 占有率しきい値（既定: 0.42）。 */
  redVisualCoverage: number;
  /** グレーゾーン（JEV 審査対象）の下限矩形占有率（既定: 0.25）。 */
  yellowRectCoverage: number;
  /** グレーゾーン（JEV 審査対象）の下限被写体被覆率（既定: 0.35）。 */
  yellowSubjectOcclusion: number;
  /** 横方向の逆戻りしきい値（コマ幅比、既定: 0.05）。 */
  horizontalBacktrackThreshold: number;
  /** 上方向の逆流しきい値（コマ高比、既定: 0.15）。 */
  upwardReversalThreshold: number;
}

export const DEFAULT_LETTERING_THRESHOLDS: PanelLetteringThresholds = {
  redRectCoverage: 0.48,
  redVisualCoverage: 0.42,
  yellowRectCoverage: 0.25,
  yellowSubjectOcclusion: 0.35,
  horizontalBacktrackThreshold: 0.05,
  upwardReversalThreshold: 0.15,
};

export interface PanelLetteringGeometryReport {
  panelId: string;
  panelOrder: number;
  balloonCount: number;
  totalChars: number;
  rectCoverageRatio: number;
  visualCoverageRatio: number;
  subjectOcclusionRatio: number;
  coverageZone: LetteringCoverageZone;
  reversals: ReadingOrderReversalIssue[];
  overcrowded: boolean;
  hasHeadOverlap: boolean;
  hasSfxOverlap: boolean;
  hasBalloonOverlap: boolean;
  hasTailSpeakerMismatch: boolean;
  /** 2 人以上のキャラが登場するコマに会話吹き出しが存在するか（話者誤認リスク）。 */
  hasMultiCastSpeakerRisk: boolean;
  /** `mode === "gated"` 時に Phase 7 の JEV 2 枚比較へ送るべきか。 */
  needsVisualAudit: boolean;
  visualAuditReasons: string[];
}

export interface PageLetteringGeometryReport {
  panels: PanelLetteringGeometryReport[];
  diagnostics: SpecPreflightDiagnostic[];
  summary: {
    panelsWithBalloons: number;
    reversalPanels: number;
    overcrowdedPanels: number;
    headOverlapPanels: number;
    sfxOverlapPanels: number;
    redZonePanels: number;
    yellowZonePanels: number;
    greenZonePanels: number;
    gatedVisualAuditPanels: number;
  };
}

type Rect4 = readonly [number, number, number, number];

function rectOverlapArea(a: Rect4, b: Rect4): number {
  const ix = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const iy = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  return ix * iy;
}

export function balloonShapeVisualFillFactor(
  shape: SpecBalloonV04["shape"],
): number {
  if (shape === "caption" || shape === "roundRect") return 0.96;
  if (shape === "ellipse" || shape === "compound" || shape === "rounded") {
    return Math.PI / 4;
  }
  return 0.72;
}

export function evaluatePanelLetteringGeometry(
  panel: SpecPanelV04,
  panelBalloons: readonly SpecBalloonV04[],
  panelSfx: readonly SpecSfxV04[],
  readingDirection: "rtl" | "ltr" = "rtl",
  thresholds: Partial<PanelLetteringThresholds> = {},
): PanelLetteringGeometryReport {
  const cfg: PanelLetteringThresholds = {
    ...DEFAULT_LETTERING_THRESHOLDS,
    ...thresholds,
  };
  const pb = panelBounds(panel.shape);
  const pw = Math.max(1e-4, pb[2] - pb[0]);
  const ph = Math.max(1e-4, pb[3] - pb[1]);
  const panelArea = pw * ph;

  const sorted = [...panelBalloons].sort((a, b) => a.order - b.order);

  let rectSum = 0;
  let visualSum = 0;
  let totalChars = 0;
  const balloonBoxes: Rect4[] = [];

  for (const b of sorted) {
    const bb: Rect4 = [
      b.center[0] - b.size[0] * 0.5,
      b.center[1] - b.size[1] * 0.5,
      b.center[0] + b.size[0] * 0.5,
      b.center[1] + b.size[1] * 0.5,
    ];
    balloonBoxes.push(bb);
    const clipped = rectOverlapArea(bb, pb);
    rectSum += clipped;
    visualSum += clipped * balloonShapeVisualFillFactor(b.shape);
    totalChars += Array.from(b.text.replace(/\s+/g, "")).length;
  }

  for (const sfx of panelSfx) {
    const sb: Rect4 = [
      sfx.center[0] - sfx.size[0] * 0.5,
      sfx.center[1] - sfx.size[1] * 0.5,
      sfx.center[0] + sfx.size[0] * 0.5,
      sfx.center[1] + sfx.size[1] * 0.5,
    ];
    visualSum += rectOverlapArea(sb, pb) * 0.6;
  }

  // 被写体被覆率 & ポーン頭部コア重複
  let totalSubjectArea = 0;
  let subjectOverlapSum = 0;
  let hasHeadOverlap = false;
  for (const subj of panel.subjects) {
    const sb: Rect4 = subj.bbox;
    const sa = Math.max(0, (sb[2] - sb[0]) * (sb[3] - sb[1]));
    totalSubjectArea += sa;
    const sw = sb[2] - sb[0];
    const sh = sb[3] - sb[1];
    const headCore: Rect4 = [
      sb[0] + sw * 0.2,
      sb[1] + sh * 0.05,
      sb[2] - sw * 0.2,
      sb[1] + sh * 0.3,
    ];
    const headArea = Math.max(
      1e-9,
      (headCore[2] - headCore[0]) * (headCore[3] - headCore[1]),
    );
    for (const bb of balloonBoxes) {
      subjectOverlapSum += rectOverlapArea(sb, bb);
      if (rectOverlapArea(bb, headCore) / headArea > 0.22) {
        hasHeadOverlap = true;
      }
    }
  }

  // SFX 重複
  let hasSfxOverlap = false;
  for (const sfx of panelSfx) {
    const sb: Rect4 = [
      sfx.center[0] - sfx.size[0] * 0.5,
      sfx.center[1] - sfx.size[1] * 0.5,
      sfx.center[0] + sfx.size[0] * 0.5,
      sfx.center[1] + sfx.size[1] * 0.5,
    ];
    const sArea = Math.max(1e-9, (sb[2] - sb[0]) * (sb[3] - sb[1]));
    for (const bb of balloonBoxes) {
      const ov = rectOverlapArea(bb, sb);
      if (ov / sArea > 0.15 || ov > 0.00025) {
        hasSfxOverlap = true;
      }
    }
  }

  // 吹き出し同士の重なり検出
  let hasBalloonOverlap = false;
  for (let i = 0; i < sorted.length; i += 1) {
    const ba = balloonBoxes[i]!;
    const areaA = Math.max(1e-9, (ba[2] - ba[0]) * (ba[3] - ba[1]));
    for (let j = i + 1; j < sorted.length; j += 1) {
      const bb = balloonBoxes[j]!;
      const areaB = Math.max(1e-9, (bb[2] - bb[0]) * (bb[3] - bb[1]));
      const ov = rectOverlapArea(ba, bb);
      if (ov > 0 && (ov / Math.min(areaA, areaB) > 0.04 || ov > 0.00018)) {
        hasBalloonOverlap = true;
      }
    }
  }

  // しっぽと意図話者の整合チェック（画面外話者へのしっぽ・非話者胴体貫通・逆向きしっぽを検出）
  let hasTailSpeakerMismatch = false;
  for (const b of sorted) {
    if (
      !b.tail ||
      b.shape === "caption" ||
      b.shape === "roundRect" ||
      b.shape === "cloud"
    ) {
      continue;
    }
    const speakerPawn = b.speakerCastId
      ? (panel.subjects.find((s) => s.castId === b.speakerCastId) ?? null)
      : null;
    if (b.speakerCastId && !speakerPawn) {
      hasTailSpeakerMismatch = true;
      continue;
    }
    if (!speakerPawn) continue;
    const sx = (speakerPawn.bbox[0] + speakerPawn.bbox[2]) * 0.5;
    const sy =
      speakerPawn.bbox[1] + (speakerPawn.bbox[3] - speakerPawn.bbox[1]) * 0.25;
    const vx = sx - b.center[0];
    const vy = sy - b.center[1];
    const vLen = Math.hypot(vx, vy);
    const tx = b.tail.tip[0];
    const ty = b.tail.tip[1];
    const tLen = Math.hypot(tx, ty);
    if (vLen > 0.03 && tLen > 1e-4) {
      const dot = (vx * tx + vy * ty) / (vLen * tLen);
      if (dot < 0.35) {
        hasTailSpeakerMismatch = true;
        continue;
      }
      const tipX = b.center[0] + tx;
      const tipY = b.center[1] + ty;
      const tipDistToSpeaker = Math.hypot(sx - tipX, sy - tipY);
      const otherPawns = panel.subjects.filter(
        (s) => s.id !== speakerPawn.id && s.castId !== speakerPawn.castId,
      );
      for (const other of otherPawns) {
        const ow = Math.max(1e-4, other.bbox[2] - other.bbox[0]);
        const oh = Math.max(1e-4, other.bbox[3] - other.bbox[1]);
        const ox0 = other.bbox[0] + ow * 0.08;
        const ox1 = other.bbox[2] - ow * 0.08;
        const oy0 = other.bbox[1];
        const oy1 = other.bbox[1] + oh * 0.85;
        if (tipX >= ox0 && tipX <= ox1 && tipY >= oy0 && tipY <= oy1) {
          hasTailSpeakerMismatch = true;
          break;
        }
        const otherHeadX = (other.bbox[0] + other.bbox[2]) * 0.5;
        const otherHeadY = other.bbox[1] + oh * 0.25;
        const tipDistToOther = Math.hypot(otherHeadX - tipX, otherHeadY - tipY);
        if (tipDistToOther < tipDistToSpeaker * 0.72 && dot < 0.75) {
          hasTailSpeakerMismatch = true;
          break;
        }
      }
    }
  }

  // 読み順逆流検出（正当な Z 字 2 段読み・異話者ステップ改行・縦 2 列改列のみ許容）
  const reversals: ReadingOrderReversalIssue[] = [];
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    const dxRatio = (b.center[0] - a.center[0]) / pw;
    const dyRatio = (b.center[1] - a.center[1]) / ph;
    const prevDxRatio =
      i > 0 ? (sorted[i]!.center[0] - sorted[i - 1]!.center[0]) / pw : 0;
    const prevDyRatio =
      i > 0 ? (sorted[i]!.center[1] - sorted[i - 1]!.center[1]) / ph : 0;
    const precededByVerticalColumn = i > 0 && prevDyRatio > 0.18;

    // 正当な 2 段 Z 字改行（上段右→上段左→下段右など、先行 2 件が同一行を進行方向に進んだ後の下段移動）
    const isTrueZRowWrap =
      i > 0 &&
      (readingDirection === "rtl" ? prevDxRatio < -0.05 : prevDxRatio > 0.05) &&
      Math.abs(prevDyRatio) <= 0.18 &&
      dyRatio > 0.25;

    // 異話者ステップ改行（出口側話者が上段 45% 以内で話し、入口側話者が明確に下段へ降りる掛け合い）
    const pawnA = a.speakerCastId
      ? panel.subjects.find((s) => s.castId === a.speakerCastId)
      : undefined;
    const pawnB = b.speakerCastId
      ? panel.subjects.find((s) => s.castId === b.speakerCastId)
      : undefined;
    const isSteppedCrossSpeakerWrap =
      !precededByVerticalColumn &&
      Boolean(
        a.speakerCastId &&
        b.speakerCastId &&
        a.speakerCastId !== b.speakerCastId &&
        pawnA &&
        pawnB,
      ) &&
      (readingDirection === "rtl"
        ? (pawnB!.bbox[0] + pawnB!.bbox[2]) * 0.5 -
            (pawnA!.bbox[0] + pawnA!.bbox[2]) * 0.5 >=
          pw * 0.12
        : (pawnA!.bbox[0] + pawnA!.bbox[2]) * 0.5 -
            (pawnB!.bbox[0] + pawnB!.bbox[2]) * 0.5 >=
          pw * 0.12) &&
      (a.center[1] - pb[1]) / ph <= 0.45 &&
      dyRatio > 0.28;

    const isZRowWrap = isTrueZRowWrap || isSteppedCrossSpeakerWrap;

    // 縦 2 列の改列（直前で同列を下方向へ進み、今回大きく次列へ移る）
    const movedToNextColumn =
      readingDirection === "rtl" ? dxRatio < -0.18 : dxRatio > 0.18;
    const isVerticalColumnWrap =
      i > 0 &&
      movedToNextColumn &&
      prevDyRatio > 0.18 &&
      dyRatio < 0 &&
      dyRatio > -0.35;

    const isHorizontalBacktrack =
      readingDirection === "rtl"
        ? dxRatio > cfg.horizontalBacktrackThreshold
        : dxRatio < -cfg.horizontalBacktrackThreshold;
    if (isHorizontalBacktrack && !isZRowWrap) {
      reversals.push({
        fromIndex: i + 1,
        toIndex: i + 2,
        fromBalloonId: a.id,
        toBalloonId: b.id,
        kind: "horizontal_backtrack",
        dxRatio: Number(dxRatio.toFixed(3)),
        dyRatio: Number(dyRatio.toFixed(3)),
      });
    }

    if (dyRatio < -cfg.upwardReversalThreshold && !isVerticalColumnWrap) {
      reversals.push({
        fromIndex: i + 1,
        toIndex: i + 2,
        fromBalloonId: a.id,
        toBalloonId: b.id,
        kind: "upward",
        dxRatio: Number(dxRatio.toFixed(3)),
        dyRatio: Number(dyRatio.toFixed(3)),
      });
    }
  }

  const rectCoverageRatio = Number(
    Math.min(1.5, rectSum / panelArea).toFixed(3),
  );
  const visualCoverageRatio = Number(
    Math.min(1.5, visualSum / panelArea).toFixed(3),
  );
  const subjectOcclusionRatio =
    totalSubjectArea > 0
      ? Number(Math.min(1, subjectOverlapSum / totalSubjectArea).toFixed(3))
      : 0;

  const overcrowded =
    sorted.length > 0 &&
    (rectCoverageRatio >= cfg.redRectCoverage ||
      visualCoverageRatio >= cfg.redVisualCoverage);

  let coverageZone: LetteringCoverageZone = "green";
  if (overcrowded || (sorted.length > 0 && subjectOcclusionRatio >= 0.48)) {
    coverageZone = "red";
  } else if (
    sorted.length > 0 &&
    (rectCoverageRatio >= cfg.yellowRectCoverage ||
      subjectOcclusionRatio >= cfg.yellowSubjectOcclusion)
  ) {
    coverageZone = "yellow";
  }

  const hasMultiCastSpeakerRisk =
    panel.subjects.length >= 2 &&
    sorted.some(
      (b) =>
        Boolean(b.speakerCastId) &&
        b.shape !== "caption" &&
        b.shape !== "roundRect",
    );

  const visualAuditReasons: string[] = [];
  if (coverageZone === "red") visualAuditReasons.push("coverage-red-zone");
  if (coverageZone === "yellow")
    visualAuditReasons.push("coverage-yellow-zone");
  if (reversals.length > 0) visualAuditReasons.push("reading-order-reversal");
  if (hasHeadOverlap) visualAuditReasons.push("head-overlap");
  if (hasSfxOverlap) visualAuditReasons.push("sfx-overlap");
  if (hasBalloonOverlap) visualAuditReasons.push("balloon-overlap");
  if (hasTailSpeakerMismatch) visualAuditReasons.push("tail-speaker-mismatch");
  if (hasMultiCastSpeakerRisk) visualAuditReasons.push("multi-cast-speaker");

  const needsVisualAudit = sorted.length > 0 && visualAuditReasons.length > 0;

  return {
    panelId: panel.id,
    panelOrder: panel.order,
    balloonCount: sorted.length,
    totalChars,
    rectCoverageRatio,
    visualCoverageRatio,
    subjectOcclusionRatio,
    coverageZone,
    reversals,
    overcrowded,
    hasHeadOverlap,
    hasSfxOverlap,
    hasBalloonOverlap,
    hasTailSpeakerMismatch,
    hasMultiCastSpeakerRisk,
    needsVisualAudit,
    visualAuditReasons,
  };
}

export function evaluatePageLetteringGeometry(
  spec: SpecPageV04,
  thresholds: Partial<PanelLetteringThresholds> = {},
): PageLetteringGeometryReport {
  const panels: PanelLetteringGeometryReport[] = [];
  const diagnostics: SpecPreflightDiagnostic[] = [];

  for (const panel of spec.panels) {
    const panelBalloons = spec.balloons.filter((b) => b.panelId === panel.id);
    const panelSfx = spec.sfx.filter((s) => s.panelId === panel.id);
    const report = evaluatePanelLetteringGeometry(
      panel,
      panelBalloons,
      panelSfx,
      spec.page.readingDirection,
      thresholds,
    );
    panels.push(report);

    for (const rev of report.reversals) {
      diagnostics.push({
        code: "balloon-reading-order-reversal",
        severity: "warning",
        panelId: panel.id,
        balloonId: rev.toBalloonId,
        message:
          rev.kind === "upward"
            ? `Panel "${panel.id}" balloon #${rev.fromIndex}->#${rev.toIndex} reverses upward (dy=${rev.dyRatio})`
            : `Panel "${panel.id}" balloon #${rev.fromIndex}->#${rev.toIndex} backtracks horizontally (dx=${rev.dxRatio})`,
        hint: "Shrink sibling fontSize (0.019 -> 0.0165 -> 0.0145 -> 0.0125), pass explicit preferredCenter hints in top-right to bottom-left order, or move dialogue to a wider panel.",
        details: {
          fromIndex: rev.fromIndex,
          toIndex: rev.toIndex,
          fromBalloonId: rev.fromBalloonId,
          toBalloonId: rev.toBalloonId,
          kind: rev.kind,
          dxRatio: rev.dxRatio,
          dyRatio: rev.dyRatio,
        },
      });
    }

    if (report.overcrowded) {
      diagnostics.push({
        code: "panel-overcrowded",
        severity: "warning",
        panelId: panel.id,
        message: `Panel "${panel.id}" is overcrowded with balloons (rectCoverage=${(report.rectCoverageRatio * 100).toFixed(1)}%, visualCoverage=${(report.visualCoverageRatio * 100).toFixed(1)}%, ${report.balloonCount} balloons / ${report.totalChars} chars)`,
        hint: "Shorten or split dialogue across adjacent panels, shrink fontSize down to 0.0125-0.0145, or choose a larger/wider panel preset via match-layouts.",
        details: {
          rectCoverageRatio: report.rectCoverageRatio,
          visualCoverageRatio: report.visualCoverageRatio,
          subjectOcclusionRatio: report.subjectOcclusionRatio,
          balloonCount: report.balloonCount,
          totalChars: report.totalChars,
        },
      });
    }

    if (report.hasBalloonOverlap) {
      diagnostics.push({
        code: "balloon-overlap",
        severity: "warning",
        panelId: panel.id,
        message: `Panel "${panel.id}" contains overlapping speech balloons`,
        hint: "Shrink fontSize or adjust preferredCenter hints so sibling balloons maintain clean separation.",
      });
    }

    if (report.hasTailSpeakerMismatch) {
      diagnostics.push({
        code: "balloon-tail-speaker-mismatch",
        severity: "warning",
        panelId: panel.id,
        message: `Panel "${panel.id}" has a speech balloon tail pointing away from its intended speaker or toward a non-speaker`,
        hint: "Verify speakerCastId matches a staged subject in this panel (omit tail for off-screen speakers) and reposition balloons closer to their true speaker.",
      });
    }
  }

  const withBalloons = panels.filter((p) => p.balloonCount > 0);
  return {
    panels,
    diagnostics,
    summary: {
      panelsWithBalloons: withBalloons.length,
      reversalPanels: withBalloons.filter((p) => p.reversals.length > 0).length,
      overcrowdedPanels: withBalloons.filter((p) => p.overcrowded).length,
      headOverlapPanels: withBalloons.filter((p) => p.hasHeadOverlap).length,
      sfxOverlapPanels: withBalloons.filter((p) => p.hasSfxOverlap).length,
      redZonePanels: withBalloons.filter((p) => p.coverageZone === "red")
        .length,
      yellowZonePanels: withBalloons.filter((p) => p.coverageZone === "yellow")
        .length,
      greenZonePanels: withBalloons.filter((p) => p.coverageZone === "green")
        .length,
      gatedVisualAuditPanels: withBalloons.filter((p) => p.needsVisualAudit)
        .length,
    },
  };
}
