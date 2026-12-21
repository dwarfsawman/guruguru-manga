import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { PRINCIPAL_REQUIRED_REFERENCE_ROLES } from "../shared/domain";
import { CommandEngine } from "./commandEngine";
import { MangaStore } from "./db";
import {
  CastTierGateError,
  compilePanelGenerationPlan,
  resolveCastAppearanceForVariant,
  saveProjectAssetBytes,
} from "./generationPipeline";
import { createBinaryRectMaskPng } from "./pngMaskStats";
import { ComfyImageProvider } from "./providers/comfyProvider";
import { MINIMAL_VALID_PNG_BYTES } from "./providers/fakeProvider";

describe("Phase 4 ComfyUI fixed 4-graph driver & Cast Tier / StorySection memory compiler", () => {
  let tempDir: string;
  let store: MangaStore;
  let engine: CommandEngine;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "guruguru-phase4-test-"));
    store = new MangaStore({ dbPath: ":memory:", dataDir: tempDir });
    engine = new CommandEngine(store);
  });

  afterEach(() => {
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("ComfyImageProvider executes all 4 fixed templates against mock ComfyUI HTTP server without dynamic graph nodes", async () => {
    const uploadedNames: string[] = [];
    const submittedGraphs: Array<
      Record<string, { class_type: string; inputs: Record<string, unknown> }>
    > = [];
    const syntheticMaskPng = await createBinaryRectMaskPng(
      100,
      100,
      [20, 10, 50, 50],
    ); // 30x40 = 1200 / 10000 = 12%

    let counter = 0;
    const mockComfy = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: {
        "/upload/image": {
          POST: async (req) => {
            const form = await req.formData();
            const file = form.get("image") as File;
            const name = file?.name ?? `upload_${counter}.png`;
            uploadedNames.push(name);
            return Response.json({ name, subfolder: "", type: "input" });
          },
        },
        "/prompt": {
          POST: async (req) => {
            const body = (await req.json()) as {
              prompt: Record<
                string,
                { class_type: string; inputs: Record<string, unknown> }
              >;
            };
            counter += 1;
            submittedGraphs.push(body.prompt);
            return Response.json({ prompt_id: `job_${counter}` });
          },
        },
        "/history/:id": {
          GET: (req) => {
            const id = req.params.id;
            const idx = Number(id.replace("job_", "")) - 1;
            const graph = submittedGraphs[idx]!;
            if (graph["402"]) {
              return Response.json({
                [id]: {
                  outputs: {
                    "402": {
                      images: [{ filename: "bbox_out.png", type: "output" }],
                    },
                  },
                },
              });
            }
            if (graph["11"]) {
              return Response.json({
                [id]: {
                  outputs: {
                    "11": {
                      images: [{ filename: "inpaint_out.png", type: "output" }],
                    },
                  },
                },
              });
            }
            if (graph["8"]) {
              return Response.json({
                [id]: {
                  outputs: {
                    "8": {
                      images: [{ filename: "sam3_mask.png", type: "output" }],
                    },
                  },
                },
              });
            }
            return Response.json({
              [id]: {
                outputs: {
                  "6": {
                    images: [{ filename: "birefnet_fg.png", type: "output" }],
                  },
                  "7": {
                    images: [{ filename: "birefnet_mask.png", type: "output" }],
                  },
                },
              },
            });
          },
        },
        "/view": {
          GET: (req) => {
            const url = new URL(req.url);
            const filename = url.searchParams.get("filename");
            const payload =
              filename === "sam3_mask.png"
                ? syntheticMaskPng
                : MINIMAL_VALID_PNG_BYTES;
            return new Response(Buffer.from(payload), {
              headers: { "Content-Type": "image/png" },
            });
          },
        },
      },
    });

    try {
      const comfy = new ComfyImageProvider({
        baseUrl: `http://127.0.0.1:${mockComfy.port}`,
        pollIntervalMs: 5,
      });

      const refImgPath = join(tempDir, "ref_alice_back.png");
      const maskImgPath = join(tempDir, "mask.png");
      await Bun.write(refImgPath, MINIMAL_VALID_PNG_BYTES);
      await Bun.write(maskImgPath, syntheticMaskPng);

      // 1. flux3_bbox_gen
      const gen = await comfy.generatePanelBBox({
        slotId: "pslot_1",
        prompt: "manga panel test",
        canvas: { widthPx: 1024, heightPx: 768 },
        references: [
          {
            slotId: "r1",
            revisionId: "rev1",
            imagePath: refImgPath,
            category: "cast",
            castId: "alice",
            role: "turnaround_back",
          },
        ],
        pawns: [
          {
            pawnId: "pawn_1",
            castId: "alice",
            facing: "N",
            normalizedBBox: [0.2, 0.1, 0.7, 0.9],
            pixelBBox: [204, 76, 717, 692],
          },
        ],
        seed: 42,
      });
      expect(gen.graphId).toBe("flux3_bbox_gen");
      expect(submittedGraphs[0]!["301"]!.inputs.latent).toEqual(["201", 0]);
      // Unused slot 2 has latent detached so ReferenceLatent passes through cleanly
      expect(submittedGraphs[0]!["302"]!.inputs.latent).toBeUndefined();

      // 2. flux3_inpaint
      const inp = await comfy.inpaintRegion({
        slotId: "pslot_1",
        sourceImagePath: refImgPath,
        maskImagePath: maskImgPath,
        prompt: "fix right hand",
        seed: 99,
      });
      expect(inp.graphId).toBe("flux3_inpaint");
      expect(submittedGraphs[1]!["8"]!.class_type).toBe("VAEEncode");
      expect(submittedGraphs[1]!["12"]!.class_type).toBe("ReferenceLatent");
      expect(submittedGraphs[1]!["13"]!.class_type).toBe("SetLatentNoiseMask");

      // 3. sam3_detect (computes exact maskAreaRatio & detectedNormalizedBBox from mask PNG)
      const sam3 = await comfy.detectSam3({
        slotId: "pslot_1",
        sourceImagePath: maskImgPath,
        targetNoun: "hand",
        restrictPixelBBox: [10, 5, 80, 90],
      });
      expect(sam3.maskAreaRatio).toBeCloseTo(0.12, 4);
      expect(sam3.detectedNormalizedBBox).toEqual([0.2, 0.1, 0.5, 0.5]);
      expect(submittedGraphs[2]!["6"]!.class_type).toBe("SAM3_Detect");
      expect(submittedGraphs[2]!["5"]!.class_type).toBe("CreateBoundingBoxes");

      // 4. birefnet_cutout
      const cutout = await comfy.cutoutBiRefNet({
        slotId: "pslot_1",
        sourceImagePath: refImgPath,
      });
      expect(cutout.foregroundRgbaPngBytes.byteLength).toBeGreaterThan(0);
      expect(cutout.alphaMaskPngBytes.byteLength).toBeGreaterThan(0);
      expect(submittedGraphs[3]!["3"]!.class_type).toBe("RemoveBackground");
      expect(uploadedNames.length).toBeGreaterThanOrEqual(4);
    } finally {
      await mockComfy.stop(true);
    }
  });

  test("compilePanelGenerationPlan enforces Cast Tier Gate only at generation time, selects facing turnaround, and excludes background on effect mode", async () => {
    engine.execute({
      actor: "agent",
      command: {
        type: "create-project",
        projectId: "proj_mem",
        title: "Consistency Memory",
        casts: [
          {
            id: "alice",
            name: "アリス",
            tier: "principal",
            appearancePrompt: "silver bob hair, navy pilot suit",
          },
          {
            id: "mob_guard",
            name: "警備員",
            tier: "mob",
            appearancePrompt: "dark helmet guard",
          },
        ],
      },
    });

    const bgEst = engine.execute({
      actor: "agent",
      command: {
        type: "ensure-reference-slot",
        projectId: "proj_mem",
        slotId: "r_bg_est",
        role: "background_anchor",
        tag: "establishing",
      },
    }).slot!;
    const bgRev = engine.execute({
      actor: "agent",
      command: {
        type: "ensure-reference-slot",
        projectId: "proj_mem",
        slotId: "r_bg_rev",
        role: "background_anchor",
        tag: "reverse",
      },
    }).slot!;

    const dummyPath = await saveProjectAssetBytes(
      store,
      "proj_mem",
      "refs/dummy.png",
      MINIMAL_VALID_PNG_BYTES,
    );
    for (const s of [bgEst, bgRev]) {
      engine.execute({
        actor: "agent",
        command: {
          type: "record-revision",
          projectId: "proj_mem",
          slotId: s.id,
          kind: "txt2img",
          imagePath: dummyPath,
          auditScore: 0.9,
        },
      });
    }

    engine.execute({
      actor: "agent",
      command: {
        type: "upsert-story-section",
        projectId: "proj_mem",
        orderIndex: 0,
        section: {
          id: "sec_cockpit",
          title: "Cockpit Scene",
          locationTag: "mecha cockpit",
          timeOfDayTag: "night",
          castVariants: { alice: "pilot" },
          backgroundAnchors: {
            establishing: bgEst.id,
            reverse: bgRev.id,
          },
          propSlotIds: [],
          styleSlotId: null,
        },
      },
    });

    // Storyboarding & 2D pawn placement MUST succeed BEFORE principal sheets exist (ADR-006)
    const createdPage = engine.execute({
      actor: "agent",
      command: {
        type: "create-page",
        projectId: "proj_mem",
        pageId: "p1",
        storySectionId: "sec_cockpit",
        presetId: "builtin:two-horizontal",
      },
    }).page!;

    const panelId = createdPage.spec.panels[0]!.id;
    engine.execute({
      actor: "agent",
      command: {
        type: "upsert-stage-pawn",
        projectId: "proj_mem",
        pageId: "p1",
        expectedVersion: 1,
        panelId,
        pawn: {
          id: "pawn_alice",
          castId: "alice",
          variantId: "pilot",
          bbox: [0.2, 0.1, 0.7, 0.45],
          facing: "N", // back view!
          poseNote: "looking toward radar screen",
          allowBreakout: false,
          zOrder: 0,
        },
      },
    });

    // Attempting generation now MUST fail CastTierGateError because principal sheets are missing
    expect(() =>
      compilePanelGenerationPlan(store, "proj_mem", "p1", panelId),
    ).toThrow(CastTierGateError);

    // Populate all 6 required ReferenceSlots for principal alice (variant=pilot)
    for (const role of PRINCIPAL_REQUIRED_REFERENCE_ROLES) {
      const slot = engine.execute({
        actor: "agent",
        command: {
          type: "ensure-reference-slot",
          projectId: "proj_mem",
          slotId: `r_alice_${role}`,
          role,
          castId: "alice",
          variantId: "pilot",
        },
      }).slot!;
      const refPath = await saveProjectAssetBytes(
        store,
        "proj_mem",
        `refs/alice_${role}.png`,
        MINIMAL_VALID_PNG_BYTES,
      );
      engine.execute({
        actor: "agent",
        command: {
          type: "record-revision",
          projectId: "proj_mem",
          slotId: slot.id,
          kind: "txt2img",
          imagePath: refPath,
          auditScore: 0.92,
        },
      });
    }

    // Now generation plan compiles cleanly and picks `turnaround_back` for facing="N" + `reverse` bg!
    const currentSpec = structuredClone(store.getPage("proj_mem", "p1")!.spec);
    currentSpec.panels[0]!.viewTag = "reverse";
    engine.execute({
      actor: "agent",
      command: {
        type: "replace-page-spec",
        projectId: "proj_mem",
        pageId: "p1",
        expectedVersion: 2,
        spec: currentSpec,
      },
    });

    const plan = compilePanelGenerationPlan(store, "proj_mem", "p1", panelId);
    expect(plan.references.find((r) => r.category === "cast")?.role).toBe(
      "turnaround_back",
    );
    expect(
      plan.references.find((r) => r.category === "background")?.slotId,
    ).toBe(bgRev.id);
    expect(plan.canvas.widthPx % 64).toBe(0);
    expect(plan.canvas.heightPx % 64).toBe(0);

    // Switching panel to backgroundMode="effect" must automatically omit room background anchor
    const effectSpec = structuredClone(store.getPage("proj_mem", "p1")!.spec);
    effectSpec.panels[0]!.backgroundMode = "effect";
    engine.execute({
      actor: "agent",
      command: {
        type: "replace-page-spec",
        projectId: "proj_mem",
        pageId: "p1",
        expectedVersion: 3,
        spec: effectSpec,
      },
    });
    const effectPlan = compilePanelGenerationPlan(
      store,
      "proj_mem",
      "p1",
      panelId,
    );
    expect(
      effectPlan.references.find((r) => r.category === "background"),
    ).toBeUndefined();
  });

  test("resolveCastAppearanceForVariant isolates active variant costume clauses without leaking other variants", () => {
    const prompt =
      "short silver hair, sharp blue eyes; young_pilot: white lunar plugsuit with open-visor helmet; courier: black leather jacket and cargo pants, no helmet";
    const pilot = resolveCastAppearanceForVariant(prompt, "young_pilot");
    expect(pilot).toContain("short silver hair");
    expect(pilot).toContain("white lunar plugsuit");
    expect(pilot).not.toContain("black leather jacket");

    const courier = resolveCastAppearanceForVariant(prompt, "courier");
    expect(courier).toContain("short silver hair");
    expect(courier).toContain("black leather jacket");
    expect(courier).not.toContain("lunar plugsuit");
  });
});
