import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { listFonts, resolveMangaFontId } from "../server/fonts";
import { orderPanelsByReadingDirection } from "./dialogueAutoLayout";
import { parseFountain } from "./fountain";
import type { LayoutPanel } from "./pageLayout";
import {
  insertPolygonVertex,
  movePolygonVertex,
  removePolygonVertex,
  splitPanelByLine,
} from "./panelShapeEdit";
import { polygonArea, polygonSignedArea } from "./polygon";

describe("ADR-003 fast-check property-based tests: geometry & reading order", () => {
  const pointArb = fc.tuple(
    fc.double({ min: -10, max: 10, noNaN: true, noDefaultInfinity: true }),
    fc.double({ min: -10, max: 10, noNaN: true, noDefaultInfinity: true }),
  );

  test("polygonArea is translation-invariant, scale-quadratic, and reversal-invariant", () => {
    fc.assert(
      fc.property(
        fc.array(pointArb, { minLength: 3, maxLength: 12 }),
        fc.double({ min: -5, max: 5, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: -5, max: 5, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0.2, max: 4, noNaN: true, noDefaultInfinity: true }),
        (pts, dx, dy, scale) => {
          const baseSigned = polygonSignedArea(pts);
          const baseArea = polygonArea(pts);

          const translated = pts.map(
            ([x, y]) => [x + dx, y + dy] as [number, number],
          );
          expect(Math.abs(polygonArea(translated) - baseArea)).toBeLessThan(
            1e-6,
          );

          const scaled = pts.map(
            ([x, y]) => [x * scale, y * scale] as [number, number],
          );
          expect(
            Math.abs(polygonArea(scaled) - baseArea * scale * scale),
          ).toBeLessThan(1e-5);

          const reversed = [...pts].reverse();
          expect(
            Math.abs(polygonSignedArea(reversed) + baseSigned),
          ).toBeLessThan(1e-6);
          expect(Math.abs(polygonArea(reversed) - baseArea)).toBeLessThan(1e-6);
        },
      ),
      { numRuns: 200 },
    );
  });

  test("insertPolygonVertex preserves polygon area and splitPanelByLine conserves/reduces area", () => {
    fc.assert(
      fc.property(
        fc.double({
          min: 0.05,
          max: 0.35,
          noNaN: true,
          noDefaultInfinity: true,
        }),
        fc.double({
          min: 0.05,
          max: 0.4,
          noNaN: true,
          noDefaultInfinity: true,
        }),
        fc.double({
          min: 0.3,
          max: 0.55,
          noNaN: true,
          noDefaultInfinity: true,
        }),
        fc.double({ min: 0.3, max: 0.7, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0.2, max: 0.8, noNaN: true, noDefaultInfinity: true }),
        fc.integer({ min: 0, max: 3 }),
        (x, y, w, h, cutRatio, edgeIdx) => {
          const rect: [number, number][] = [
            [x, y],
            [x + w, y],
            [x + w, y + h],
            [x, y + h],
          ];
          const origArea = polygonArea(rect);
          const withMid = insertPolygonVertex(rect, edgeIdx);
          expect(withMid).toHaveLength(5);
          expect(Math.abs(polygonArea(withMid) - origArea)).toBeLessThan(1e-9);

          const cutX = x + w * cutRatio;
          const zeroGutterSplit = splitPanelByLine(
            rect,
            [cutX, y - 1],
            [cutX, y + h + 1],
            0,
          );
          expect(zeroGutterSplit).not.toBeNull();
          if (zeroGutterSplit) {
            const sumZero =
              polygonArea(zeroGutterSplit.a) + polygonArea(zeroGutterSplit.b);
            expect(Math.abs(sumZero - origArea)).toBeLessThan(1e-7);
          }

          const gutterSplit = splitPanelByLine(
            rect,
            [cutX, y - 1],
            [cutX, y + h + 1],
            0.02,
          );
          if (gutterSplit) {
            const sumGutter =
              polygonArea(gutterSplit.a) + polygonArea(gutterSplit.b);
            expect(sumGutter).toBeLessThan(origArea);
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  test("stateful polygon vertex editing commands never produce < 3 vertices or out-of-bounds/NaN points", () => {
    interface PolyState {
      points: [number, number][];
    }
    const maxY = 1.412;

    class MoveCmd implements fc.Command<PolyState, PolyState> {
      constructor(
        readonly idxSeed: number,
        readonly nx: number,
        readonly ny: number,
      ) {}
      check(): boolean {
        return true;
      }
      run(m: PolyState, r: PolyState): void {
        const idx = this.idxSeed % r.points.length;
        r.points = movePolygonVertex(r.points, idx, [this.nx, this.ny], {
          maxX: 1,
          maxY,
        });
        m.points = r.points;
        expect(r.points.length).toBeGreaterThanOrEqual(3);
        for (const [px, py] of r.points) {
          expect(Number.isFinite(px)).toBe(true);
          expect(Number.isFinite(py)).toBe(true);
          expect(px).toBeGreaterThanOrEqual(0);
          expect(px).toBeLessThanOrEqual(1);
          expect(py).toBeGreaterThanOrEqual(0);
          expect(py).toBeLessThanOrEqual(maxY);
        }
      }
      toString(): string {
        return `Move(${this.idxSeed}, ${this.nx}, ${this.ny})`;
      }
    }

    class InsertCmd implements fc.Command<PolyState, PolyState> {
      constructor(readonly edgeSeed: number) {}
      check(m: Readonly<PolyState>): boolean {
        return m.points.length < 16;
      }
      run(m: PolyState, r: PolyState): void {
        const prevLen = r.points.length;
        r.points = insertPolygonVertex(r.points, this.edgeSeed);
        m.points = r.points;
        expect(r.points).toHaveLength(prevLen + 1);
      }
      toString(): string {
        return `Insert(${this.edgeSeed})`;
      }
    }

    class RemoveCmd implements fc.Command<PolyState, PolyState> {
      constructor(readonly idxSeed: number) {}
      check(): boolean {
        return true;
      }
      run(m: PolyState, r: PolyState): void {
        const idx = this.idxSeed % r.points.length;
        const candidate = removePolygonVertex(r.points, idx);
        if (r.points.length <= 3) {
          expect(candidate).toBeNull();
        } else {
          expect(candidate).not.toBeNull();
          r.points = candidate!;
          m.points = r.points;
        }
        expect(r.points.length).toBeGreaterThanOrEqual(3);
      }
      toString(): string {
        return `Remove(${this.idxSeed})`;
      }
    }

    const cmdsArb = fc.commands(
      [
        fc
          .tuple(
            fc.nat(20),
            fc.double({ min: -0.5, max: 1.5 }),
            fc.double({ min: -0.5, max: 2.0 }),
          )
          .map(([i, x, y]) => new MoveCmd(i, x, y)),
        fc.nat(20).map((e) => new InsertCmd(e)),
        fc.nat(20).map((i) => new RemoveCmd(i)),
      ],
      { maxCommands: 30 },
    );

    fc.assert(
      fc.property(cmdsArb, (cmds) => {
        const initial = (): [number, number][] => [
          [0.1, 0.1],
          [0.9, 0.1],
          [0.9, 0.8],
          [0.1, 0.8],
        ];
        fc.modelRun(
          () => ({ model: { points: initial() }, real: { points: initial() } }),
          cmds,
        );
      }),
      { numRuns: 100 },
    );
  });

  test("orderPanelsByReadingDirection is a permutation, idempotent, and reverses horizontal rows between RTL and LTR", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 0, max: 8 }), {
          minLength: 1,
          maxLength: 6,
        }),
        (slots) => {
          const panels: LayoutPanel[] = slots.map((col, idx) => ({
            id: `p_${idx}`,
            order: idx + 1,
            shape: {
              type: "rect",
              bounds: [col * 0.1 + 0.02, 0.1, col * 0.1 + 0.09, 0.5],
            },
          }));
          const rtl = orderPanelsByReadingDirection(panels, "rtl");
          const ltr = orderPanelsByReadingDirection(panels, "ltr");

          // Permutation & idempotence
          expect(rtl.map((p) => p.id).sort()).toEqual(
            panels.map((p) => p.id).sort(),
          );
          expect(
            orderPanelsByReadingDirection(rtl, "rtl").map((p) => p.id),
          ).toEqual(rtl.map((p) => p.id));

          // Same row: RTL must be exact reverse of LTR
          expect(rtl.map((p) => p.id)).toEqual(
            [...ltr].reverse().map((p) => p.id),
          );
        },
      ),
      { numRuns: 150 },
    );
  });
});

describe("Script fixtures & local manga font smoke verification", () => {
  const scriptsDir = join(import.meta.dir, "..", "..", "fixtures", "scripts");

  test("parses alice-reboot-cold-open.fountain and full ALICE_REBOOT_E01.fountain cleanly", () => {
    const coldOpenSource = readFileSync(
      join(scriptsDir, "alice-reboot-cold-open.fountain"),
      "utf8",
    );
    const coldOpen = parseFountain(coldOpenSource);
    expect(coldOpen.warnings).toHaveLength(0);
    expect(coldOpen.doc.titlePage.Title).toBe("ALICE//REBOOT");
    expect(coldOpen.doc.scenes.length).toBeGreaterThanOrEqual(2);

    // UTF-8 BOM 付きファイルでもタイトルページが壊れないこと
    const withBom = parseFountain(`\uFEFF${coldOpenSource}`);
    expect(withBom.doc.titlePage.Title).toBe("ALICE//REBOOT");

    const fullSource = readFileSync(
      join(scriptsDir, "ALICE_REBOOT_E01.fountain"),
      "utf8",
    );
    const full = parseFountain(fullSource);
    expect(full.warnings).toHaveLength(0);
    const totalDialogues = full.doc.scenes.reduce(
      (sum, scene) =>
        sum + scene.elements.filter((el) => el.type === "dialogue").length,
      0,
    );
    // 231 true @speaker dialogues (monitor display lines like 《生命維持限界》 / 《出力低下》 are action, not speakers)
    expect(totalDialogues).toBe(231);
  });

  test("fontkit scanner discovers installed fonts and resolves manga font ID", () => {
    const fonts = listFonts();
    expect(fonts.length).toBeGreaterThan(0);
    const mangaFontId = resolveMangaFontId();
    expect(mangaFontId).not.toBe("default");
  });
});
