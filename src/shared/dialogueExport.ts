/**
 * ADR-008: 読み順セリフデータ（`.txt` / `.json`）出力用の純粋フォーマッタ。
 *
 * PhotoCraft 上でラスタライズ済み `Texts` レイヤーを参照・校正しやすいよう、
 * ページ順・コマ読み順（RTL/LTR）・吹き出し順で整列したプレーン `.txt` および標準 `.json` を生成する。
 */
import type { PageRecord } from "./commands";
import { panelBounds } from "./pageLayout";
import type { SpecBalloonV04, SpecPageV04 } from "./specV04";
import { stripRubyAnnotations } from "./textLayout";

export interface OrderedDialogueItem {
  order: number;
  pageId: string;
  pageNumber: number;
  panelId: string | null;
  panelOrder: number | null;
  balloonId: string;
  speakerCastId: string | null;
  speakerLabel: string | null;
  rawText: string;
  plainText: string;
  writingMode: SpecBalloonV04["writingMode"];
}

export interface OrderedPageDialogueSection {
  pageId: string;
  pageNumber: number;
  readingDirection: SpecPageV04["page"]["readingDirection"];
  items: OrderedDialogueItem[];
}

export interface DialogueReadingOrderJsonPayload {
  schemaVersion: "0.4.0";
  projectId: string;
  title?: string;
  pages: OrderedPageDialogueSection[];
}

function inferContainingPanelOrder(
  balloon: SpecBalloonV04,
  panels: readonly SpecPageV04["panels"][number][],
): number {
  const [cx, cy] = balloon.center;
  for (const panel of panels) {
    const [x1, y1, x2, y2] = panelBounds(panel.shape);
    if (cx >= x1 && cx <= x2 && cy >= y1 && cy <= y2) {
      return panel.order;
    }
  }
  return Number.MAX_SAFE_INTEGER;
}

function compareBalloonsInReadingOrder(
  a: SpecBalloonV04,
  b: SpecBalloonV04,
  panelOrderById: ReadonlyMap<string, number>,
  panels: readonly SpecPageV04["panels"][number][],
  readingDirection: "rtl" | "ltr",
): number {
  const pa =
    a.panelId !== null
      ? (panelOrderById.get(a.panelId) ?? Number.MAX_SAFE_INTEGER)
      : inferContainingPanelOrder(a, panels);
  const pb =
    b.panelId !== null
      ? (panelOrderById.get(b.panelId) ?? Number.MAX_SAFE_INTEGER)
      : inferContainingPanelOrder(b, panels);
  if (pa !== pb) return pa - pb;
  if (a.order !== b.order) return a.order - b.order;
  const dx =
    readingDirection === "rtl"
      ? b.center[0] - a.center[0]
      : a.center[0] - b.center[0];
  if (Math.abs(dx) > 1e-4) return dx;
  return a.center[1] - b.center[1];
}

export function extractOrderedPageDialogues(
  spec: SpecPageV04,
  pageNumber = 1,
): OrderedPageDialogueSection {
  const panelOrderById = new Map<string, number>();
  for (const panel of spec.panels) {
    panelOrderById.set(panel.id, panel.order);
  }
  const sorted = [...spec.balloons].sort((a, b) =>
    compareBalloonsInReadingOrder(
      a,
      b,
      panelOrderById,
      spec.panels,
      spec.page.readingDirection,
    ),
  );
  const items: OrderedDialogueItem[] = sorted.map((balloon, idx) => ({
    order: idx + 1,
    pageId: spec.page.id,
    pageNumber,
    panelId: balloon.panelId,
    panelOrder:
      balloon.panelId !== null
        ? (panelOrderById.get(balloon.panelId) ?? null)
        : null,
    balloonId: balloon.id,
    speakerCastId: balloon.speakerCastId ?? null,
    speakerLabel: balloon.speakerLabel ?? null,
    rawText: balloon.text,
    plainText: stripRubyAnnotations(balloon.text),
    writingMode: balloon.writingMode,
  }));

  return {
    pageId: spec.page.id,
    pageNumber,
    readingDirection: spec.page.readingDirection,
    items,
  };
}

export function formatDialogueReadingOrderTxt(
  pages: readonly Pick<PageRecord, "id" | "pageNumber" | "spec">[],
  projectTitle?: string,
): string {
  const orderedPages = [...pages].sort((a, b) => a.pageNumber - b.pageNumber);
  const lines: string[] = [];
  if (projectTitle) {
    lines.push(`# ${projectTitle}`, "");
  }
  for (const page of orderedPages) {
    const section = extractOrderedPageDialogues(page.spec, page.pageNumber);
    lines.push(`## Page ${section.pageNumber} (${section.pageId})`);
    if (section.items.length === 0) {
      lines.push("(no dialogue)");
    } else {
      for (const item of section.items) {
        const panelTag =
          item.panelOrder !== null ? `[Panel ${item.panelOrder}]` : "[Page]";
        const speakerName = item.speakerLabel ?? item.speakerCastId;
        const speakerTag = speakerName ? `${speakerName}: ` : "";
        const normalized = item.plainText.replace(/\r?\n/g, " / ");
        lines.push(`${item.order}. ${panelTag} ${speakerTag}${normalized}`);
      }
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export function formatDialogueReadingOrderJson(
  projectId: string,
  pages: readonly Pick<PageRecord, "id" | "pageNumber" | "spec">[],
  projectTitle?: string,
): DialogueReadingOrderJsonPayload {
  const orderedPages = [...pages].sort((a, b) => a.pageNumber - b.pageNumber);
  return {
    schemaVersion: "0.4.0",
    projectId,
    ...(projectTitle ? { title: projectTitle } : {}),
    pages: orderedPages.map((page) =>
      extractOrderedPageDialogues(page.spec, page.pageNumber),
    ),
  };
}
