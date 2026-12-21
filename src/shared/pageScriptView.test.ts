import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  DEFAULT_BOOK_READER_SETTINGS,
  getVisibleReaderPages,
  goNextReaderIndex,
  goPrevReaderIndex,
  readerPageLabel,
} from "./bookReaderLogic";
import type { PageRecord, ProjectSnapshot } from "./commands";
import { findLayoutPreset } from "./layoutPresets";
import {
  buildProjectScriptIndex,
  normalizeScriptMatchText,
} from "./pageScriptView";
import { pageLayoutToSpecV04 } from "./specV04";

function makePage(
  id: string,
  pageNumber: number,
  balloons: Array<{ id: string; order: number; speaker: string; text: string }>,
): PageRecord {
  const preset = findLayoutPreset("builtin:two-horizontal")!;
  const spec = pageLayoutToSpecV04(preset.layout, {
    pageId: id,
    title: preset.name,
  });
  const firstPanelId = spec.panels[0]!.id;
  spec.balloons = balloons.map((b) => ({
    id: b.id,
    panelId: firstPanelId,
    order: b.order,
    shape: "ellipse",
    center: [0.5, 0.3],
    size: [0.2, 0.2],
    rotation: 0,
    tail: null,
    speakerCastId: null,
    speakerLabel: b.speaker,
    text: b.text,
    writingMode: "vertical-rl",
    fontId: "default",
    fontSize: 0.022,
    fill: "#ffffff",
    strokeColor: "#000000",
    strokeWidth: 0.004,
  }));
  const now = "2026-12-20T00:00:00.000Z";
  return {
    id,
    projectId: "proj_script",
    pageNumber,
    storySectionId: null,
    version: 1,
    spec,
    createdAt: now,
    updatedAt: now,
  };
}

describe("pageScriptView & bookReaderLogic", () => {
  test("normalizeScriptMatchText strips ruby annotations and punctuation", () => {
    expect(
      normalizeScriptMatchText(
        "｜白いウサギ《ホワイト・ラビット》を起動して！",
      ),
    ).toBe("白いウサギを起動して");
  });

  test("buildProjectScriptIndex aligns ALICE_REBOOT_E01.fountain monotonically across pages", async () => {
    const fountainSource = await Bun.file(
      resolve(
        import.meta.dir,
        "..",
        "..",
        "fixtures",
        "scripts",
        "ALICE_REBOOT_E01.fountain",
      ),
    ).text();
    const now = "2026-12-20T00:00:00.000Z";
    const snapshot: ProjectSnapshot = {
      project: {
        id: "proj_script",
        title: "ALICE//REBOOT",
        readingDirection: "rtl",
        aspectRatio: [182, 257],
        fountainSource,
        casts: [],
        createdAt: now,
        updatedAt: now,
      },
      storySections: [],
      pages: [
        makePage("p01", 1, [
          {
            id: "b1",
            order: 1,
            speaker: "ナレーション",
            text: "八年前――軌道暦二〇九四年。",
          },
        ]),
        makePage("p02", 2, [
          {
            id: "b2",
            order: 1,
            speaker: "アリス",
            text: "……まだ、動く。あと、十秒……！",
          },
        ]),
        makePage("p03", 3, [
          {
            id: "b3",
            order: 1,
            speaker: "アリス",
            text: "私の名前は、アリス・キサラギ。",
          },
          {
            id: "b4",
            order: 2,
            speaker: "アリス",
            text: "ちゃんと覚えていて。",
          },
        ]),
      ],
      slots: [],
      revisions: [],
    };

    const index = buildProjectScriptIndex(snapshot);
    expect(index.hasFountainSource).toBe(true);
    expect(index.scenes.length).toBeGreaterThan(5);
    expect(index.byPageId.p02?.fountainExcerpts.length).toBeGreaterThan(0);
    expect(index.byPageId.p03?.fountainExcerpts.length).toBeGreaterThan(0);

    const p3Texts = index.byPageId.p03!.fountainExcerpts.flatMap((ex) =>
      ex.blocks.map((b) => b.element.text),
    );
    expect(p3Texts.some((t) => t.includes("アリス・キサラギ"))).toBe(true);
    expect(index.byPageId.p03!.panels.length).toBe(2);
  });

  test("bookReaderLogic pairs RTL spreads cleanly and advances steps accurately", () => {
    const pages = ["p1", "p2", "p3", "p4", "p5"];
    const settings = {
      ...DEFAULT_BOOK_READER_SETTINGS,
      direction: "rtl" as const,
      layout: "spread" as const,
      spreadStartIndex: 2,
    };

    // P1 is solo cover before spreadStartIndex=2
    const v0 = getVisibleReaderPages(pages, 0, settings);
    expect(v0.map((v) => v.page)).toEqual(["p1"]);
    expect(readerPageLabel(v0, 5)).toBe("P1 / 5");

    // Next advances to P2-P3 spread; in RTL, P3 is rendered left, P2 right -> [p3, p2]
    const nextIdx = goNextReaderIndex(0, pages.length, settings);
    expect(nextIdx).toBe(1);
    const v1 = getVisibleReaderPages(pages, nextIdx, settings);
    expect(v1.map((v) => v.page)).toEqual(["p3", "p2"]);
    expect(readerPageLabel(v1, 5)).toBe("P2–P3 / 5");

    // Next advances by 2 to P4-P5; Prev goes back to P2-P3
    const nextIdx2 = goNextReaderIndex(nextIdx, pages.length, settings);
    expect(nextIdx2).toBe(3);
    expect(goPrevReaderIndex(nextIdx2, pages.length, settings)).toBe(1);
  });
});
