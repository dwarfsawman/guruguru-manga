import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  evaluatePageLetteringGeometry,
  evaluatePanelLetteringGeometry,
} from "./letteringQuality";
import type { SpecBalloonV04, SpecPageV04, SpecPanelV04 } from "./specV04";

function makePanel(
  id: string,
  bounds: [number, number, number, number],
  subjects: SpecPanelV04["subjects"] = [],
): SpecPanelV04 {
  return {
    id,
    slotId: null,
    order: 1,
    shape: { type: "rect", bounds },
    frame: {
      visible: true,
      style: "solid",
      strokeWidth: 0.006,
      strokeColor: "#000000",
    },
    backgroundMode: "scene",
    viewTag: "establishing",
    shotScale: "medium",
    subjects,
    feedbackPins: [],
    protrusion: null,
  };
}

function makeBalloon(
  id: string,
  panelId: string,
  order: number,
  center: [number, number],
  size: [number, number],
  overrides: Partial<SpecBalloonV04> = {},
): SpecBalloonV04 {
  return {
    id,
    panelId,
    order,
    shape: "ellipse",
    center,
    size,
    rotation: 0,
    tail: null,
    speakerCastId: "alice",
    speakerLabel: "アリス",
    dialogueLineId: id,
    text: "テスト台詞",
    writingMode: "vertical-rl",
    fontId: "default",
    fontSize: 0.022,
    fill: "#ffffff",
    strokeColor: "#000000",
    strokeWidth: 0.004,
    ...overrides,
  };
}

describe("Phase 6/7 deterministic letteringQuality", () => {
  test("detects bottom-to-top and rightward backtrack reversal (p13#4 pattern)", () => {
    const panel = makePanel("r2c1", [0.04, 0.72, 0.49, 1.37]);
    const balloons = [
      makeBalloon("b1", "r2c1", 1, [0.367, 1.154], [0.21, 0.25]),
      makeBalloon("b2", "r2c1", 2, [0.094, 1.178], [0.072, 0.35]),
      makeBalloon("b3", "r2c1", 3, [0.231, 0.827], [0.072, 0.19]),
    ];
    const report = evaluatePanelLetteringGeometry(panel, balloons, [], "rtl");
    expect(report.reversals.length).toBe(2);
    expect(report.reversals.some((r) => r.kind === "upward")).toBe(true);
    expect(
      report.reversals.some((r) => r.kind === "horizontal_backtrack"),
    ).toBe(true);
    expect(report.needsVisualAudit).toBe(true);
  });

  test("detects horizontal 1->3->2 swap in a single row (p10#1 pattern)", () => {
    const panel = makePanel("p1", [0.04, 0.04, 0.96, 0.65]);
    const balloons = [
      makeBalloon("b1", "p1", 1, [0.8, 0.4], [0.12, 0.2]),
      makeBalloon("b2", "p1", 2, [0.18, 0.41], [0.12, 0.2]),
      makeBalloon("b3", "p1", 3, [0.45, 0.43], [0.12, 0.2]),
    ];
    const report = evaluatePanelLetteringGeometry(panel, balloons, [], "rtl");
    expect(report.reversals.length).toBe(1);
    expect(report.reversals[0]!.kind).toBe("horizontal_backtrack");
  });

  test("allows natural Japanese Z-pattern 2-row drop (p10#4 pattern)", () => {
    const panel = makePanel("p4", [0.04, 0.72, 0.49, 1.37]);
    const balloons = [
      makeBalloon("b1", "p4", 1, [0.35, 0.92], [0.14, 0.16]),
      makeBalloon("b2", "p4", 2, [0.11, 0.92], [0.09, 0.16]),
      makeBalloon("b3", "p4", 3, [0.37, 1.24], [0.16, 0.14]),
    ];
    const report = evaluatePanelLetteringGeometry(panel, balloons, [], "rtl");
    expect(report.reversals).toHaveLength(0);
  });

  test("allows natural vertical right-column to left-column wrap", () => {
    const panel = makePanel("p5", [0.5, 0.04, 0.96, 0.9]);
    const balloons = [
      makeBalloon("b1", "p5", 1, [0.88, 0.2], [0.08, 0.2]),
      makeBalloon("b2", "p5", 2, [0.88, 0.56], [0.08, 0.18]),
      makeBalloon("b3", "p5", 3, [0.68, 0.4], [0.1, 0.22]),
    ];
    const report = evaluatePanelLetteringGeometry(panel, balloons, [], "rtl");
    expect(report.reversals).toHaveLength(0);
  });

  test("classifies red / yellow / green coverage zones accurately and gates green panels", () => {
    const panel = makePanel(
      "p1",
      [0, 0, 0.5, 0.8],
      [
        {
          id: "sub1",
          castId: "alice",
          variantId: "base",
          bbox: [0.15, 0.2, 0.35, 0.75],
          facing: "S",
          poseNote: "standing",
          cameraElevation: "eye",
          allowBreakout: false,
          zOrder: 0,
        },
      ],
    );

    // Green: small balloon in top-right negative space (no head overlap, low coverage)
    const green = evaluatePanelLetteringGeometry(
      panel,
      [makeBalloon("g1", "p1", 1, [0.43, 0.12], [0.08, 0.12])],
      [],
      "rtl",
    );
    expect(green.coverageZone).toBe("green");
    expect(green.needsVisualAudit).toBe(false);

    // Yellow: moderate coverage (~30%) triggers gated visual audit
    const yellow = evaluatePanelLetteringGeometry(
      panel,
      [
        makeBalloon("y1", "p1", 1, [0.42, 0.25], [0.14, 0.42]),
        makeBalloon("y2", "p1", 2, [0.08, 0.55], [0.14, 0.42]),
      ],
      [],
      "rtl",
    );
    expect(yellow.coverageZone).toBe("yellow");
    expect(yellow.needsVisualAudit).toBe(true);

    // Red: >= 48% rect coverage triggers overcrowded + red zone
    const red = evaluatePanelLetteringGeometry(
      panel,
      [
        makeBalloon("r1", "p1", 1, [0.36, 0.25], [0.24, 0.44]),
        makeBalloon("r2", "p1", 2, [0.14, 0.55], [0.24, 0.44]),
      ],
      [],
      "rtl",
    );
    expect(red.coverageZone).toBe("red");
    expect(red.overcrowded).toBe(true);
    expect(red.needsVisualAudit).toBe(true);
  });

  test("evaluatePageLetteringGeometry emits balloon-reading-order-reversal and panel-overcrowded diagnostics", () => {
    const spec: SpecPageV04 = {
      schemaVersion: "0.4.0",
      coordinateSystem: {
        preset: "width-relative-top-left",
        unit: "page-width",
      },
      page: {
        id: "p1",
        aspectRatio: [1, 1.4],
        height: 1.4,
        readingDirection: "rtl",
        bleedOvershoot: 0.02,
      },
      panels: [makePanel("p1", [0.04, 0.04, 0.44, 0.64])],
      balloons: [
        makeBalloon("b1", "p1", 1, [0.32, 0.5], [0.22, 0.26]),
        makeBalloon("b2", "p1", 2, [0.16, 0.2], [0.24, 0.3]),
      ],
      sfx: [],
    };
    const pageReport = evaluatePageLetteringGeometry(spec);
    const codes = pageReport.diagnostics.map((d) => d.code);
    expect(codes).toContain("balloon-reading-order-reversal");
    expect(codes).toContain("panel-overcrowded");
    expect(pageReport.summary.reversalPanels).toBe(1);
    expect(pageReport.summary.overcrowdedPanels).toBe(1);
    expect(pageReport.summary.redZonePanels).toBe(1);
  });

  test("property: strictly monotonic RTL balloons never trigger reversals and red zone always requires visual audit", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            dx: fc.double({ min: 0.04, max: 0.22, noNaN: true }),
            dy: fc.double({ min: 0, max: 0.22, noNaN: true }),
            w: fc.double({ min: 0.05, max: 0.28, noNaN: true }),
            h: fc.double({ min: 0.06, max: 0.3, noNaN: true }),
          }),
          { minLength: 1, maxLength: 4 },
        ),
        (steps) => {
          const panel = makePanel("p1", [0.04, 0.04, 0.96, 1.36]);
          let x = 0.88;
          let y = 0.14;
          const balloons = steps.map((st, idx) => {
            if (idx > 0) {
              x = Math.max(0.08, x - st.dx);
              y = Math.min(1.28, y + st.dy);
            }
            return makeBalloon(`b_${idx}`, "p1", idx + 1, [x, y], [st.w, st.h]);
          });
          const report = evaluatePanelLetteringGeometry(
            panel,
            balloons,
            [],
            "rtl",
          );
          expect(report.reversals).toHaveLength(0);
          expect(report.rectCoverageRatio).toBeGreaterThanOrEqual(0);
          expect(report.subjectOcclusionRatio).toBeGreaterThanOrEqual(0);
          expect(report.subjectOcclusionRatio).toBeLessThanOrEqual(1);
          if (report.coverageZone === "red") {
            expect(report.overcrowded).toBe(true);
            expect(report.needsVisualAudit).toBe(true);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
