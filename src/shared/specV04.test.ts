import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { BODY_FACING_8 } from "./domain";
import { findLayoutPreset } from "./layoutPresets";
import {
  SPEC_V04_SCHEMA_VERSION,
  classifyPanelRegenerationRoute,
  pageLayoutToSpecV04,
  panelGenerationBounds,
  parseExternalTemplateJson5,
  parseSpecV04,
  projectPawnToCanvas,
  serializeSpecV04,
  snapPanelCanvasDimensions,
  specV04ToPageLayout,
  validateSpecV04Preflight,
  type StagePawnV04,
} from "./specV04";

const LEGACY_V03_TEMPLATE_JSON5 = `
{
  // SPEC v0.3 external template with JSON5 comments & trailing commas
  schemaVersion: '0.3.0',
  metadata: { title: 'Slanted Action 3-Panel' },
  coordinateSystem: { preset: 'width-relative-top-left' },
  document: { mode: 'single-page', readingDirection: 'rtl' },
  pages: [
    { id: 'page_1', aspectRatio: [182, 257], height: 1.412088 },
  ],
  panels: [
    {
      id: 'p1',
      pageId: 'page_1',
      order: 1,
      shape: { type: 'polygon', points: [[0.04, 0.04], [0.96, 0.04], [0.96, 0.52], [0.04, 0.44]] },
    },
    {
      id: 'p2',
      pageId: 'page_1',
      order: 2,
      shape: { type: 'rect', bounds: [0.52, 0.55, 0.96, 1.37] },
    },
    {
      id: 'p3',
      pageId: 'page_1',
      order: 3,
      role: 'figure',
      shape: { type: 'rect', bounds: [0.04, 0.55, 0.49, 1.37] },
    },
  ],
}
`;

describe("SPEC v0.4 canonical JSON & external JSON5 ingestion", () => {
  test("ingests external JSON5 v0.3 template via Bun.JSON5.parse and outputs standard JSON", () => {
    const spec = parseExternalTemplateJson5(LEGACY_V03_TEMPLATE_JSON5);
    expect(spec.schemaVersion).toBe(SPEC_V04_SCHEMA_VERSION);
    expect(spec.panels).toHaveLength(3);
    expect(spec.panels[2]?.role).toBe("figure");

    const jsonText = serializeSpecV04(spec);
    // Must be valid standard JSON (JSON.parse succeeds without JSON5)
    const reparsed = parseSpecV04(JSON.parse(jsonText));
    expect(reparsed).toEqual(spec);

    const bridgedLayout = specV04ToPageLayout(reparsed);
    expect(bridgedLayout.panels).toHaveLength(3);
    expect(bridgedLayout.readingDirection).toBe("rtl");
  });

  test("rejects panels exceeding bleed overshoot", () => {
    const preset = findLayoutPreset("builtin:two-horizontal")!;
    const spec = pageLayoutToSpecV04(preset.layout);
    const first = spec.panels[0]!;
    const broken = {
      ...spec,
      panels: [
        {
          ...first,
          shape: {
            type: "rect" as const,
            bounds: [-0.15, 0.04, 0.96, 0.6] as [
              number,
              number,
              number,
              number,
            ],
          },
        },
        ...spec.panels.slice(1),
      ],
    };
    expect(() => parseSpecV04(broken)).toThrow(/bleed overshoot/);
  });

  test("routes pawn edits: stable position + pin -> inpaint, large shift or facing change -> txt2img", () => {
    const basePawn: StagePawnV04 = {
      id: "pawn_alice",
      castId: "alice",
      variantId: "base",
      bbox: [0.2, 0.1, 0.6, 0.7],
      facing: "S",
      allowBreakout: false,
      zOrder: 0,
    };

    // Unmoved pawn + unresolved hand pin -> SAM3 local inpaint
    expect(
      classifyPanelRegenerationRoute({
        previousSubjects: [basePawn],
        nextSubjects: [{ ...basePawn, bbox: [0.21, 0.1, 0.61, 0.7] }],
        feedbackPins: [
          {
            id: "pin_1",
            position: [0.35, 0.45],
            pawnId: "pawn_alice",
            targetNoun: "hand",
            instruction: "右手の指が6本になっているので5本に修正",
            resolved: false,
          },
        ],
      }),
    ).toBe("inpaint");

    // Large spatial move -> full txt2img
    expect(
      classifyPanelRegenerationRoute({
        previousSubjects: [basePawn],
        nextSubjects: [{ ...basePawn, bbox: [0.55, 0.1, 0.95, 0.7] }],
        feedbackPins: [],
      }),
    ).toBe("txt2img");

    // Facing dial change -> full txt2img
    expect(
      classifyPanelRegenerationRoute({
        previousSubjects: [basePawn],
        nextSubjects: [{ ...basePawn, facing: "N" }],
        feedbackPins: [],
      }),
    ).toBe("txt2img");
  });

  test("expands generation bounds only on protrusion.allowedEdges", () => {
    const bounds = panelGenerationBounds({
      shape: { type: "rect", bounds: [0.2, 0.3, 0.8, 0.9] },
      protrusion: {
        allowedEdges: ["top", "left"],
        overscanMargin: 0.05,
        frameKnockoutHalo: 0.008,
      },
    });
    expect(bounds[0]).toBeCloseTo(0.15, 6);
    expect(bounds[1]).toBeCloseTo(0.25, 6);
    expect(bounds[2]).toBeCloseTo(0.8, 6);
    expect(bounds[3]).toBeCloseTo(0.9, 6);
  });

  test("asymmetric preflight: closeup crowding blocks agent but only warns human", () => {
    const preset = findLayoutPreset("builtin:two-horizontal")!;
    const spec = pageLayoutToSpecV04(preset.layout);
    spec.panels[0]!.shotScale = "closeup";
    spec.panels[0]!.subjects = [
      {
        id: "p1",
        castId: "alice",
        variantId: "base",
        bbox: [0.1, 0.1, 0.45, 0.5],
        facing: "SE",
        allowBreakout: false,
        zOrder: 0,
      },
      {
        id: "p2",
        castId: "mira",
        variantId: "base",
        bbox: [0.5, 0.1, 0.85, 0.5],
        facing: "SW",
        allowBreakout: false,
        zOrder: 1,
      },
    ];

    const agentCheck = validateSpecV04Preflight(spec, "agent");
    expect(agentCheck.ok).toBe(false);
    expect(agentCheck.diagnostics[0]?.severity).toBe("error");

    const humanCheck = validateSpecV04Preflight(spec, "human");
    expect(humanCheck.ok).toBe(true);
    expect(humanCheck.diagnostics[0]?.severity).toBe("warning");
  });
});

describe("SPEC v0.4 property-based tests (fast-check)", () => {
  test("snapPanelCanvasDimensions always returns 64px multiples within ~1MP budget", () => {
    fc.assert(
      fc.property(
        fc.double({
          min: 0.03,
          max: 1.0,
          noNaN: true,
          noDefaultInfinity: true,
        }),
        fc.double({
          min: 0.03,
          max: 1.5,
          noNaN: true,
          noDefaultInfinity: true,
        }),
        (w, h) => {
          const snapped = snapPanelCanvasDimensions(w, h);
          expect(snapped.widthPx % 64).toBe(0);
          expect(snapped.heightPx % 64).toBe(0);
          expect(snapped.widthPx).toBeGreaterThanOrEqual(512);
          expect(snapped.widthPx).toBeLessThanOrEqual(2048);
          expect(snapped.heightPx).toBeGreaterThanOrEqual(512);
          expect(snapped.heightPx).toBeLessThanOrEqual(2048);
          expect(snapped.widthPx * snapped.heightPx).toBeLessThanOrEqual(
            1024 * 1024 * 1.15,
          );
        },
      ),
      { numRuns: 200 },
    );
  });

  test("projectPawnToCanvas produces valid clamped normalized & pixel BBoxes whenever overlapping", () => {
    fc.assert(
      fc.property(
        fc.double({
          min: 0.05,
          max: 0.6,
          noNaN: true,
          noDefaultInfinity: true,
        }),
        fc.double({
          min: 0.05,
          max: 0.8,
          noNaN: true,
          noDefaultInfinity: true,
        }),
        fc.double({ min: 0.1, max: 0.4, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0.1, max: 0.5, noNaN: true, noDefaultInfinity: true }),
        fc.constantFrom(...BODY_FACING_8),
        (px, py, pw, ph, facing) => {
          const genBounds: [number, number, number, number] = [
            0.1, 0.1, 0.9, 1.2,
          ];
          const canvas = snapPanelCanvasDimensions(0.8, 1.1);
          const pawn = {
            id: "pawn_test",
            castId: "alice",
            facing,
            bbox: [px, py, px + pw, py + ph] as [
              number,
              number,
              number,
              number,
            ],
          };
          const projected = projectPawnToCanvas(pawn, genBounds, canvas);
          if (projected !== null) {
            const [nx1, ny1, nx2, ny2] = projected.normalizedBBox;
            expect(nx1).toBeGreaterThanOrEqual(0);
            expect(ny1).toBeGreaterThanOrEqual(0);
            expect(nx2).toBeLessThanOrEqual(1);
            expect(ny2).toBeLessThanOrEqual(1);
            expect(nx2).toBeGreaterThan(nx1);
            expect(ny2).toBeGreaterThan(ny1);

            const [x1, y1, x2, y2] = projected.pixelBBox;
            expect(x1).toBeGreaterThanOrEqual(0);
            expect(y1).toBeGreaterThanOrEqual(0);
            expect(x2).toBeLessThanOrEqual(canvas.widthPx);
            expect(y2).toBeLessThanOrEqual(canvas.heightPx);
            expect(x2).toBeGreaterThan(x1);
            expect(y2).toBeGreaterThan(y1);
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});
