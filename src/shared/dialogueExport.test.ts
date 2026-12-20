import { describe, expect, test } from "bun:test";
import {
  extractOrderedPageDialogues,
  formatDialogueReadingOrderJson,
  formatDialogueReadingOrderTxt,
} from "./dialogueExport";
import { parseSpecV04 } from "./specV04";

describe("ADR-008 reading-order dialogue export (.txt / .json)", () => {
  const pageSpec = parseSpecV04({
    schemaVersion: "0.4.0",
    page: {
      id: "page_01",
      aspectRatio: [182, 257],
      height: 257 / 182,
      readingDirection: "rtl",
    },
    panels: [
      {
        id: "p_right",
        order: 1,
        shape: { type: "rect", bounds: [0.52, 0.05, 0.95, 0.65] },
      },
      {
        id: "p_left",
        order: 2,
        shape: { type: "rect", bounds: [0.05, 0.05, 0.48, 0.65] },
      },
    ],
    balloons: [
      {
        id: "b_second",
        panelId: "p_left",
        order: 1,
        center: [0.25, 0.25],
        size: [0.15, 0.2],
        speakerCastId: "mira",
        text: "｜超電磁砲《レールガン》を撃つよ！",
      },
      {
        id: "b_first",
        panelId: "p_right",
        order: 1,
        center: [0.75, 0.25],
        size: [0.15, 0.2],
        speakerCastId: "alice",
        text: "準備《じゅんび》はいい？",
      },
    ],
  });

  test("orders dialogues by panel reading order and strips ruby for plainText", () => {
    const ordered = extractOrderedPageDialogues(pageSpec, 1);
    expect(ordered.items.map((i) => i.balloonId)).toEqual([
      "b_first",
      "b_second",
    ]);
    expect(ordered.items[0]!.rawText).toBe("準備《じゅんび》はいい？");
    expect(ordered.items[0]!.plainText).toBe("準備はいい？");
    expect(ordered.items[1]!.plainText).toBe("超電磁砲を撃つよ！");

    const txt = formatDialogueReadingOrderTxt(
      [{ id: "page_01", pageNumber: 1, spec: pageSpec }],
      "ALICE//REBOOT",
    );
    expect(txt).toContain("# ALICE//REBOOT");
    expect(txt).toContain("1. [Panel 1] alice: 準備はいい？");
    expect(txt).toContain("2. [Panel 2] mira: 超電磁砲を撃つよ！");

    const json = formatDialogueReadingOrderJson(
      "proj_1",
      [{ id: "page_01", pageNumber: 1, spec: pageSpec }],
      "ALICE//REBOOT",
    );
    expect(json.schemaVersion).toBe("0.4.0");
    expect(json.pages).toHaveLength(1);
    expect(json.pages[0]!.items[1]!.rawText).toContain("《レールガン》");
    expect(json.pages[0]!.items[1]!.plainText).toBe("超電磁砲を撃つよ！");
  });
});
