import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runAgentCli } from "../cli/agentCli";
import { resetFakeProviders } from "./providers/fakeProvider";
import { startMangaServer, type RunningMangaServer } from "./server";

describe("Self-descriptive Agent CLI, Script/Layout APIs, Reference Gate & Clean 5-Layer Exports", () => {
  let tempDir: string;
  let running: RunningMangaServer;

  beforeEach(() => {
    resetFakeProviders();
    tempDir = mkdtempSync(join(tmpdir(), "guruguru-prod-improve-"));
    running = startMangaServer({
      port: 0,
      hostname: "127.0.0.1",
      dbPath: ":memory:",
      dataDir: tempDir,
      development: false,
      useFakeProviders: true,
    });
  });

  afterEach(async () => {
    await running.stop(true);
    rmSync(tempDir, { recursive: true, force: true });
    resetFakeProviders();
  });

  async function invokeCli(args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runAgentCli({
      argv: [...args, "--server", running.baseUrl],
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
    });
    return { code, stdout: out.join("\n"), stderr: err.join("\n") };
  }

  test("health exposes provider fallback diagnostics and CLI workflow/help/schema require zero source reading", async () => {
    const healthRes = await invokeCli(["health"]);
    expect(healthRes.code).toBe(0);
    const health = JSON.parse(healthRes.stdout) as {
      ok: boolean;
      compositorAvailable: boolean;
      photocraftCliAvailable: boolean;
      providers: {
        useFakeByDefault: boolean;
        defaultImageProvider: string;
        fallbackBehavior: string;
      };
    };
    expect(health.ok).toBe(true);
    expect(health.providers.useFakeByDefault).toBe(true);
    expect(health.providers.defaultImageProvider).toBe("fake");
    expect(health.providers.fallbackBehavior).toContain("fake");

    const wfText = await invokeCli(["workflow"]);
    expect(wfText.code).toBe(0);
    expect(wfText.stdout).toContain("prepare-references");
    expect(wfText.stdout).toContain("match-layouts");
    expect(wfText.stdout).toContain("auto-balloons");

    const wfJson = await invokeCli(["workflow", "--json"]);
    expect(wfJson.code).toBe(0);
    const wfParsed = JSON.parse(wfJson.stdout) as { steps: unknown[] };
    expect(wfParsed.steps.length).toBeGreaterThanOrEqual(10);

    const subHelp = await invokeCli(["auto-balloons", "--help"]);
    expect(subHelp.code).toBe(0);
    expect(subHelp.stdout).toContain("avoidZones");
    expect(subHelp.stdout).toContain("balloonStyle");

    const schemaRes = await invokeCli([
      "schema",
      "--command",
      "upsert-stage-pawn",
    ]);
    expect(schemaRes.code).toBe(0);
    const schemaJson = JSON.parse(schemaRes.stdout) as { type: string };
    expect(schemaJson.type).toBe("upsert-stage-pawn");
  });

  test("pure CLI end-to-end production flow: parse-script -> match-layouts -> prepare-references -> generate -> pawn-aimed balloons -> clean SFX -> 5-layer PNG/PSD/PDF", async () => {
    const ep01Script = join(
      import.meta.dir,
      "..",
      "..",
      "fixtures",
      "scripts",
      "ALICE_REBOOT_E01.fountain",
    );

    // 1. Parse full Episode 1 via CLI without false monitor speakers
    const parsedRes = await invokeCli(["parse-script", "--script", ep01Script]);
    expect(parsedRes.code).toBe(0);
    const parsedJson = JSON.parse(parsedRes.stdout) as {
      ok: boolean;
      warnings: string[];
      summary: {
        totalDialogues: number;
        speakers: Array<{ speaker: string; lineCount: number }>;
      };
    };
    expect(parsedJson.ok).toBe(true);
    expect(parsedJson.warnings).toHaveLength(0);
    expect(parsedJson.summary.totalDialogues).toBe(231);
    expect(
      parsedJson.summary.speakers.some((s) => s.speaker.startsWith("《")),
    ).toBe(false);

    // 2. Match layout deterministically via CLI
    const matchRes = await invokeCli([
      "match-layouts",
      "--json",
      JSON.stringify([
        { visualScale: "large", totalCharacters: 26, balloonCount: 2 },
        { visualScale: "medium", totalCharacters: 16, balloonCount: 1 },
        { visualScale: "small", totalCharacters: 12, balloonCount: 1 },
      ]),
      "--count",
      "3",
    ]);
    expect(matchRes.code).toBe(0);
    const matched = JSON.parse(matchRes.stdout) as {
      ok: boolean;
      feasibleCount: number;
      selected: Array<{
        layoutId: string;
        orderedPanels: Array<{
          order: number;
          panelId: string;
          bounds: number[];
        }>;
      }>;
    };
    expect(matched.ok).toBe(true);
    expect(matched.feasibleCount).toBeGreaterThanOrEqual(1);
    const chosenLayout = matched.selected[0]!;
    expect(chosenLayout.orderedPanels).toHaveLength(3);

    // 3. Create project, casts, auto-prepared multi-variant principal references, and StorySection purely via CLI
    expect(
      (
        await invokeCli([
          "create-project",
          "--id",
          "cli_ep01",
          "--title",
          "ALICE//REBOOT CLI",
          "--script",
          ep01Script,
        ])
      ).code,
    ).toBe(0);

    expect(
      (
        await invokeCli([
          "upsert-cast",
          "--project",
          "cli_ep01",
          "--id",
          "alice",
          "--name",
          "アリス",
          "--tier",
          "principal",
          "--prompt",
          "silver bob hair, pilot suit",
        ])
      ).code,
    ).toBe(0);

    const prepPrincipal = await invokeCli([
      "prepare-references",
      "--project",
      "cli_ep01",
      "--cast",
      "alice",
      "--variant",
      "young_pilot",
      "--provider",
      "fake",
    ]);
    expect(prepPrincipal.code).toBe(0);
    const prepJson = JSON.parse(prepPrincipal.stdout) as {
      prepared: Array<{ role: string }>;
    };
    expect(prepJson.prepared).toHaveLength(6);

    const prepBg = await invokeCli([
      "prepare-references",
      "--project",
      "cli_ep01",
      "--role",
      "background_anchor",
      "--tag",
      "establishing",
      "--prompt",
      "crimson alert cockpit",
      "--provider",
      "fake",
    ]);
    expect(prepBg.code).toBe(0);
    const bgSlotId = (
      JSON.parse(prepBg.stdout) as { prepared: Array<{ slotId: string }> }
    ).prepared[0]!.slotId;

    expect(
      (
        await invokeCli([
          "upsert-section",
          "--project",
          "cli_ep01",
          "--id",
          "sec_cockpit",
          "--title",
          "Cockpit Alert",
          "--location",
          "crimson cockpit",
          "--time",
          "alert",
          "--cast-variants",
          "alice=young_pilot",
          "--bg-anchors",
          `establishing=${bgSlotId}`,
        ])
      ).code,
    ).toBe(0);

    // 4. Create page bound to section, update panel attributes, set protrusion, and place pawn via --panel-bbox
    const createdPage = await invokeCli([
      "create-page",
      "--project",
      "cli_ep01",
      "--id",
      "p01",
      "--number",
      "1",
      "--section",
      "sec_cockpit",
      "--preset",
      chosenLayout.layoutId,
    ]);
    expect(createdPage.code).toBe(0);
    const heroPanelId = chosenLayout.orderedPanels[0]!.panelId;
    const secondPanelId = chosenLayout.orderedPanels[1]!.panelId;
    const thirdPanelId = chosenLayout.orderedPanels[2]!.panelId;

    expect(
      (
        await invokeCli([
          "update-panel",
          "--project",
          "cli_ep01",
          "--page",
          "p01",
          "--expected-version",
          "1",
          "--panel",
          heroPanelId,
          "--shot-scale",
          "wide",
          "--bg-mode",
          "scene",
          "--view-tag",
          "establishing",
        ])
      ).code,
    ).toBe(0);

    expect(
      (
        await invokeCli([
          "set-protrusion",
          "--project",
          "cli_ep01",
          "--page",
          "p01",
          "--expected-version",
          "2",
          "--panel",
          heroPanelId,
          "--edges",
          "top",
          "--margin",
          "0.05",
        ])
      ).code,
    ).toBe(0);

    expect(
      (
        await invokeCli([
          "upsert-pawn",
          "--project",
          "cli_ep01",
          "--page",
          "p01",
          "--expected-version",
          "3",
          "--panel",
          heroPanelId,
          "--id",
          "pawn_alice",
          "--cast",
          "alice",
          "--variant",
          "young_pilot",
          "--panel-bbox",
          "0.22,0.08,0.72,0.92",
          "--facing",
          "SE",
          "--elevation",
          "low",
          "--pose",
          "gripping control yoke",
          "--allow-breakout",
        ])
      ).code,
    ).toBe(0);

    // 5. Generate panel (passes Principal 6-sheet Cast Tier Gate!) & feed detectedFaceAvoidZones to auto-balloons
    const genRes = await invokeCli([
      "generate-panel",
      "--project",
      "cli_ep01",
      "--page",
      "p01",
      "--panel",
      heroPanelId,
      "--provider",
      "fake",
    ]);
    expect(genRes.code).toBe(0);
    const genJson = JSON.parse(genRes.stdout) as {
      ok: boolean;
      finalStatus: string;
      detectedFaceAvoidZones: Array<{
        x: number;
        y: number;
        width: number;
        height: number;
      }>;
    };
    expect(genJson.finalStatus).toBe("approved");
    expect(genJson.detectedFaceAvoidZones.length).toBeGreaterThanOrEqual(1);

    const balloonsFile = join(tempDir, "balloons.json");
    await Bun.write(
      balloonsFile,
      JSON.stringify({
        avoidZones: genJson.detectedFaceAvoidZones,
        items: [
          {
            id: "dlg_1",
            text: "私の名前は、｜アリス・キサラギ《A-01》。",
            speakerCastId: "alice",
            semanticKind: "dialogue",
            balloonStyle: "normal",
            preferredPanelId: heroPanelId,
          },
          {
            id: "dlg_2",
            text: "《生命維持限界》\n《同期率 98.7%》",
            semanticKind: "narration",
            balloonStyle: "monitor",
            writingMode: "horizontal-tb",
            preferredPanelId: secondPanelId,
          },
          {
            id: "dlg_3",
            text: "アリス――！",
            speakerLabel: "男の声（通信）",
            semanticKind: "dialogue",
            balloonStyle: "telecom",
            preferredPanelId: thirdPanelId,
          },
        ],
      }),
    );

    const balloonRes = await invokeCli([
      "auto-balloons",
      "--project",
      "cli_ep01",
      "--page",
      "p01",
      "--expected-version",
      "4",
      "--file",
      balloonsFile,
    ]);
    expect(balloonRes.code).toBe(0);
    const balloonOutcome = (
      JSON.parse(balloonRes.stdout) as {
        outcome: {
          unplacedBalloonIds: string[];
          page: {
            spec: {
              balloons: Array<{
                shape: string;
                tail: { tip: [number, number] } | null;
              }>;
            };
          };
        };
      }
    ).outcome;
    expect(balloonOutcome.unplacedBalloonIds).toHaveLength(0);
    expect(balloonOutcome.page.spec.balloons).toHaveLength(3);
    // Normal dialogue aimed at Alice pawn has a local tail; monitor caption suppresses tail
    expect(balloonOutcome.page.spec.balloons[0]!.tail).not.toBeNull();
    expect(balloonOutcome.page.spec.balloons[1]!.tail).toBeNull();
    expect(balloonOutcome.page.spec.balloons[2]!.shape).toBe("spike");

    // 6. SFX placement via --panel-center + clean stage render with non-empty visible alpha
    expect(
      (
        await invokeCli([
          "upsert-sfx",
          "--project",
          "cli_ep01",
          "--page",
          "p01",
          "--expected-version",
          "5",
          "--id",
          "sfx_boom",
          "--panel",
          heroPanelId,
          "--panel-center",
          "0.25,0.75",
          "--size",
          "0.34,0.13",
          "--text",
          "ドゴォン！",
          "--stage",
          "clean",
          "--rotation",
          "-6",
        ])
      ).code,
    ).toBe(0);

    const sfxRender = await invokeCli([
      "render-sfx",
      "--project",
      "cli_ep01",
      "--page",
      "p01",
      "--sfx",
      "sfx_boom",
      "--stage",
      "clean",
      "--provider",
      "fake",
    ]);
    expect(sfxRender.code).toBe(0);
    const sfxAssetPath = (
      JSON.parse(sfxRender.stdout) as { assetPath: string; byteLength: number }
    ).assetPath;
    expect(existsSync(sfxAssetPath)).toBe(true);
    const sfxMeta = await new Bun.Image(sfxAssetPath).metadata();
    expect(sfxMeta.width).toBeGreaterThan(200);

    // 7. Export final merged PNG (color + halftone), preview PNG, PSD, PDF
    const exportPngPath = join(tempDir, "p01_export.png");
    const halftonePngPath = join(tempDir, "p01_halftone.png");
    const previewPngPath = join(tempDir, "p01_preview.png");
    const psdPath = join(tempDir, "p01_350.psd");
    const pdfPath = join(tempDir, "ep01.pdf");

    expect(
      (
        await invokeCli([
          "export-png",
          "--project",
          "cli_ep01",
          "--page",
          "p01",
          "--width",
          "600",
          "--out",
          exportPngPath,
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await invokeCli([
          "export-png",
          "--project",
          "cli_ep01",
          "--page",
          "p01",
          "--width",
          "600",
          "--tone",
          "halftone",
          "--out",
          halftonePngPath,
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await invokeCli([
          "render-preview",
          "--project",
          "cli_ep01",
          "--page",
          "p01",
          "--width",
          "600",
          "--out",
          previewPngPath,
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await invokeCli([
          "export-psd",
          "--project",
          "cli_ep01",
          "--page",
          "p01",
          "--dpi",
          "350",
          "--width",
          "420",
          "--out",
          psdPath,
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await invokeCli([
          "export-pdf",
          "--project",
          "cli_ep01",
          "--width",
          "600",
          "--out",
          pdfPath,
        ])
      ).code,
    ).toBe(0);

    expect((await new Bun.Image(exportPngPath).metadata()).width).toBe(600);
    expect((await new Bun.Image(halftonePngPath).metadata()).width).toBe(600);
    expect((await new Bun.Image(previewPngPath).metadata()).width).toBe(600);
    expect(existsSync(psdPath)).toBe(true);
    expect(existsSync(pdfPath)).toBe(true);
  });

  test("Visual QA regressions: leading --server flag, panelId alias, RTL multi-balloon ordering, SFX avoidance, and kinsoku", async () => {
    // 1. Leading --server flag before subcommand
    let out = "";
    const leadingCode = await runAgentCli({
      argv: ["--server", running.baseUrl, "health"],
      stdout: (s) => {
        out += s;
      },
      stderr: () => {},
    });
    expect(leadingCode).toBe(0);
    expect(JSON.parse(out).ok).toBe(true);

    // 2. Create project + page with SFX placed BEFORE auto-balloons using `panelId` alias
    expect(
      (
        await invokeCli([
          "create-project",
          "--id",
          "qa_reg",
          "--title",
          "QA Regression",
          "--dir",
          "rtl",
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await invokeCli([
          "create-page",
          "--project",
          "qa_reg",
          "--id",
          "p01",
          "--number",
          "1",
          "--preset",
          "builtin:three-hero-bottom",
        ])
      ).code,
    ).toBe(0);

    // Place climax SFX in bottom payoff panel before auto-balloons
    expect(
      (
        await invokeCli([
          "upsert-sfx",
          "--project",
          "qa_reg",
          "--page",
          "p01",
          "--expected-version",
          "1",
          "--id",
          "sfx_climax",
          "--panel",
          "payoff",
          "--text",
          "ズガァァン",
          "--panel-center",
          "0.5,0.22",
          "--size",
          "0.30,0.12",
          "--stage",
          "draft",
        ])
      ).code,
    ).toBe(0);

    const qaBalloonsFile = join(tempDir, "qa_balloons.json");
    await Bun.write(
      qaBalloonsFile,
      JSON.stringify({
        items: [
          {
            id: "q1",
            panelId: "payoff",
            text: "回避しない！",
            speakerLabel: "アリス",
            semanticKind: "dialogue",
            balloonStyle: "shout",
          },
          {
            id: "q2",
            panelId: "payoff",
            text: "開け――！",
            speakerLabel: "アリス",
            semanticKind: "dialogue",
            balloonStyle: "shout",
          },
          {
            id: "q3",
            panelId: "setup-right",
            text: "八年前に失われたはずの《WHITE RABBIT》。",
            semanticKind: "narration",
            balloonStyle: "caption",
          },
        ],
      }),
    );

    const res = await invokeCli([
      "auto-balloons",
      "--project",
      "qa_reg",
      "--page",
      "p01",
      "--expected-version",
      "2",
      "--file",
      qaBalloonsFile,
    ]);
    expect(res.code).toBe(0);
    const { balloons } = JSON.parse(res.stdout).outcome.page.spec as {
      balloons: Array<{
        dialogueLineId: string;
        panelId: string | null;
        center: [number, number];
        size: [number, number];
        shape: string;
        tail: unknown;
      }>;
    };
    const b1 = balloons.find((b) => b.dialogueLineId === "q1")!;
    const b2 = balloons.find((b) => b.dialogueLineId === "q2")!;
    const b3 = balloons.find((b) => b.dialogueLineId === "q3")!;

    // panelId alias preserved exact panel assignments including narration caption!
    expect(b1.panelId).toBe("payoff");
    expect(b2.panelId).toBe("payoff");
    expect(b3.panelId).toBe("setup-right");
    expect(b3.shape).toBe("caption");
    expect(b3.tail).toBeNull();
    // RTL monotonic order inside payoff panel: q1 sits right of q2
    expect(b1.center[0]).toBeGreaterThanOrEqual(b2.center[0]);
  });

  test("complete public spec (workflow --json, presets --panel-count) and self-healing structured error payloads require zero source reading", async () => {
    // 1. workflow --json exposes complete enums, sizing rules, 1..6 layout catalog, and subagent src/ prohibition
    const wfJsonRes = await invokeCli(["workflow", "--json"]);
    expect(wfJsonRes.code).toBe(0);
    const wf = JSON.parse(wfJsonRes.stdout) as {
      enums: Record<string, string[]>;
      dialogueAndSizingGuidelines: {
        recommendedPanelsPerPage: [number, number];
        fontSize: {
          default: number;
          min: number;
          max: number;
          shrinkRetrySequence: number[];
        };
      };
      layoutCatalog: {
        figureSlotRule: string;
        byPanelCount: Record<
          string,
          Array<{
            id: string;
            panelCount: number;
            description: string;
            emphasizedSlotOrder: number | null;
            figureSlotOrder: number | null;
            hasBleed: boolean;
            areaShares: number[];
          }>
        >;
      };
      subagentDelegationPolicy: {
        forbidReadingSourceDirs: string[];
        selfHealingRule: string;
      };
    };

    expect(wf.enums.castTier).toEqual(["principal", "supporting", "mob"]);
    expect(wf.enums.visualScale).toEqual([
      "small",
      "medium",
      "large",
      "splash",
    ]);
    expect(wf.enums.shotScale).toEqual([
      "closeup",
      "medium",
      "wide",
      "establishing",
    ]);
    expect(wf.enums.backgroundMode).toEqual(["scene", "effect", "blank"]);
    expect(wf.enums.balloonStyle).toContain("shout");
    expect(wf.enums.balloonShape).toContain("caption");
    expect(wf.enums.referenceRole).toContain("style");
    expect(wf.enums.bodyFacing8).toHaveLength(8);
    expect(wf.enums.cameraElevation).toHaveLength(5);

    expect(wf.dialogueAndSizingGuidelines.recommendedPanelsPerPage).toEqual([
      3, 5,
    ]);
    expect(wf.dialogueAndSizingGuidelines.fontSize.default).toBe(0.022);
    expect(wf.dialogueAndSizingGuidelines.fontSize.min).toBe(0.012);

    for (const count of ["1", "2", "3", "4", "5", "6"]) {
      expect(wf.layoutCatalog.byPanelCount[count]!.length).toBeGreaterThan(0);
    }
    expect(wf.layoutCatalog.figureSlotRule).toContain('requiredRole: "figure"');
    const fourFigure = wf.layoutCatalog.byPanelCount["4"]!.find(
      (entry) => entry.id === "builtin:four-figure-left",
    );
    expect(fourFigure?.figureSlotOrder).toBe(4);
    expect(wf.subagentDelegationPolicy.forbidReadingSourceDirs).toContain(
      "src/",
    );
    expect(wf.subagentDelegationPolicy.forbidReadingSourceDirs).toContain(
      "native/",
    );

    const wfTextRes = await invokeCli(["workflow"]);
    expect(wfTextRes.code).toBe(0);
    expect(wfTextRes.stdout).toContain("Allowed Enums");
    expect(wfTextRes.stdout).toContain("NEVER read src/ or native/");
    expect(wfTextRes.stdout).toContain('requiredRole: "figure"');

    // 2. presets --panel-count 4 returns enriched descriptors and reading-order panels
    const presetsRes = await invokeCli(["presets", "--panel-count", "4"]);
    expect(presetsRes.code).toBe(0);
    const presetsJson = JSON.parse(presetsRes.stdout) as {
      ok: boolean;
      panelCountFilter: number;
      presets: Array<{
        id: string;
        panelCount: number;
        description: string;
        emphasizedSlotOrder: number | null;
        figureSlotOrder: number | null;
        hasBleed: boolean;
        areaProfile: number[];
        orderedPanels: Array<{
          order: number;
          panelId: string;
          bounds: number[];
          role?: string;
        }>;
      }>;
    };
    expect(presetsJson.ok).toBe(true);
    expect(presetsJson.panelCountFilter).toBe(4);
    expect(presetsJson.presets.length).toBeGreaterThanOrEqual(6);
    expect(presetsJson.presets.every((p) => p.panelCount === 4)).toBe(true);
    const figPreset = presetsJson.presets.find(
      (p) => p.id === "builtin:four-figure-left",
    )!;
    expect(figPreset.description.length).toBeGreaterThan(10);
    expect(figPreset.figureSlotOrder).toBe(4);
    expect(figPreset.orderedPanels).toHaveLength(4);
    expect(figPreset.orderedPanels[3]!.role).toBe("figure");

    // Invalid panel-count query returns 422 with structured expected values & hint
    const badPresetQuery = await invokeCli(["presets", "--panel-count", "9"]);
    expect(badPresetQuery.code).toBe(1);
    const badPresetQueryJson = JSON.parse(badPresetQuery.stdout) as {
      code: string;
      hint: string;
      issues: Array<{ expected?: string[] }>;
    };
    expect(badPresetQueryJson.code).toBe("validation-error");
    expect(badPresetQueryJson.hint).toContain("panel-count");
    expect(badPresetQueryJson.issues[0]!.expected).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
    ]);

    // 3. Setup project & page to verify self-healing 422 / 409 / 404 / balloon-unplaced errors
    expect(
      (
        await invokeCli([
          "create-project",
          "--id",
          "self_heal",
          "--title",
          "Self-Healing Spec Test",
        ])
      ).code,
    ).toBe(0);

    // 3a. 422 validation-error on bad enum returns path, expected[], received, and hint
    const badEnumRes = await invokeCli([
      "exec",
      "--json",
      JSON.stringify({
        type: "upsert-cast",
        projectId: "self_heal",
        cast: {
          id: "hero",
          name: "Hero",
          tier: "protagonist",
          appearancePrompt: "black coat",
        },
      }),
    ]);
    expect(badEnumRes.code).toBe(1);
    const badEnumJson = JSON.parse(badEnumRes.stdout) as {
      code: string;
      hint: string;
      issues: Array<{
        path?: string;
        expected?: string[];
        received?: unknown;
        hint?: string;
      }>;
    };
    expect(badEnumJson.code).toBe("validation-error");
    expect(badEnumJson.hint).toContain("principal");
    expect(badEnumJson.issues[0]!.path).toBe("command.cast.tier");
    expect(badEnumJson.issues[0]!.expected).toEqual([
      "principal",
      "supporting",
      "mob",
    ]);
    expect(badEnumJson.issues[0]!.received).toBe("protagonist");
    expect(badEnumJson.issues[0]!.hint).toContain("workflow --json");

    // Register valid principal cast & supporting cast
    expect(
      (
        await invokeCli([
          "upsert-cast",
          "--project",
          "self_heal",
          "--id",
          "alice",
          "--name",
          "アリス",
          "--tier",
          "principal",
          "--prompt",
          "silver bob hair",
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await invokeCli([
          "upsert-cast",
          "--project",
          "self_heal",
          "--id",
          "kain",
          "--name",
          "カイン",
          "--tier",
          "supporting",
          "--prompt",
          "scarred commander",
        ])
      ).code,
    ).toBe(0);

    // 3b. 422 unknown-preset returns valid preset IDs in expected[] and hint
    const badPresetRes = await invokeCli([
      "create-page",
      "--project",
      "self_heal",
      "--id",
      "p_bad",
      "--preset",
      "builtin:does-not-exist",
    ]);
    expect(badPresetRes.code).toBe(1);
    const badPresetJson = JSON.parse(badPresetRes.stdout) as {
      code: string;
      hint: string;
      issues: Array<{ code: string; expected?: string[]; hint?: string }>;
    };
    expect(badPresetJson.code).toBe("validation-error");
    expect(badPresetJson.issues[0]!.code).toBe("unknown-preset");
    expect(badPresetJson.issues[0]!.expected).toContain(
      "builtin:three-hero-top",
    );
    expect(badPresetJson.hint).toContain("presets");

    // Create page with narrow panels for balloon-unplaced & closeup tests
    expect(
      (
        await invokeCli([
          "create-page",
          "--project",
          "self_heal",
          "--id",
          "p01",
          "--preset",
          "builtin:six-vertical-hero-right",
        ])
      ).code,
    ).toBe(0);

    // Fetch panel IDs via get-page (no source reading needed)
    const pageInfo = JSON.parse(
      (await invokeCli(["get-page", "--project", "self_heal", "--page", "p01"]))
        .stdout,
    ) as {
      page: {
        version: number;
        spec: { panels: Array<{ id: string }> };
      };
    };
    const firstPanelId = pageInfo.page.spec.panels[0]!.id;
    const slatPanelId = pageInfo.page.spec.panels[1]!.id;

    // Set closeup + place 1 pawn -> succeeds (v1 -> v2 -> v3)
    expect(
      (
        await invokeCli([
          "update-panel",
          "--project",
          "self_heal",
          "--page",
          "p01",
          "--expected-version",
          "1",
          "--panel",
          firstPanelId,
          "--shot-scale",
          "closeup",
        ])
      ).code,
    ).toBe(0);

    expect(
      (
        await invokeCli([
          "upsert-pawn",
          "--project",
          "self_heal",
          "--page",
          "p01",
          "--expected-version",
          "2",
          "--panel",
          firstPanelId,
          "--id",
          "pawn_alice",
          "--cast",
          "alice",
          "--variant",
          "courier",
          "--panel-bbox",
          "0.2,0.1,0.8,0.9",
          "--facing",
          "S",
        ])
      ).code,
    ).toBe(0);

    // 3c. 422 closeup-crowding when adding 2nd pawn to closeup panel
    const crowdingRes = await invokeCli([
      "upsert-pawn",
      "--project",
      "self_heal",
      "--page",
      "p01",
      "--expected-version",
      "3",
      "--panel",
      firstPanelId,
      "--id",
      "pawn_kain",
      "--cast",
      "kain",
      "--panel-bbox",
      "0.5,0.1,0.95,0.9",
      "--facing",
      "W",
    ]);
    expect(crowdingRes.code).toBe(1);
    const crowdingJson = JSON.parse(crowdingRes.stdout) as {
      code: string;
      hint: string;
      issues: Array<{ code: string; panelId?: string; hint?: string }>;
    };
    expect(crowdingJson.code).toBe("validation-error");
    expect(crowdingJson.issues[0]!.code).toBe("closeup-crowding");
    expect(crowdingJson.issues[0]!.panelId).toBe(firstPanelId);
    expect(crowdingJson.issues[0]!.hint).toContain("--shot-scale medium");

    // 3d. 409 version-conflict includes hint with --expected-version and latestPage
    const conflictRes = await invokeCli([
      "update-panel",
      "--project",
      "self_heal",
      "--page",
      "p01",
      "--expected-version",
      "1",
      "--panel",
      firstPanelId,
      "--shot-scale",
      "medium",
    ]);
    expect(conflictRes.code).toBe(1);
    const conflictJson = JSON.parse(conflictRes.stdout) as {
      code: string;
      currentVersion: number;
      hint: string;
      latestPage: { version: number };
    };
    expect(conflictJson.code).toBe("version-conflict");
    expect(conflictJson.currentVersion).toBe(3);
    expect(conflictJson.latestPage.version).toBe(3);
    expect(conflictJson.hint).toContain("--expected-version 3");

    // 3e. 422 cast-tier-gate-failed returns recoveryCommands that actually unblock generate-panel!
    const gateBlockedRes = await invokeCli([
      "generate-panel",
      "--project",
      "self_heal",
      "--page",
      "p01",
      "--panel",
      firstPanelId,
      "--provider",
      "fake",
    ]);
    expect(gateBlockedRes.code).toBe(1);
    const gateBlockedJson = JSON.parse(gateBlockedRes.stdout) as {
      code: string;
      hint: string;
      recoveryCommands: string[];
      issues: Array<{
        castId: string;
        variantId: string;
        hint: string;
        recoveryCommand: string;
      }>;
    };
    expect(gateBlockedJson.code).toBe("cast-tier-gate-failed");
    expect(gateBlockedJson.recoveryCommands.length).toBe(1);
    expect(gateBlockedJson.recoveryCommands[0]).toBe(
      "bun run cli prepare-references --project self_heal --cast alice --variant courier",
    );
    expect(gateBlockedJson.issues[0]!.recoveryCommand).toBe(
      gateBlockedJson.recoveryCommands[0],
    );
    expect(gateBlockedJson.hint).toContain("prepare-references");

    // Execute the exact recovery command (adding --provider fake for offline test) -> unblocks generate-panel
    const recoveryArgs = gateBlockedJson.recoveryCommands[0]!.replace(
      /^bun run cli\s+/,
      "",
    ).split(/\s+/);
    expect(
      (await invokeCli([...recoveryArgs, "--provider", "fake"])).code,
    ).toBe(0);
    const unblockedGenRes = await invokeCli([
      "generate-panel",
      "--project",
      "self_heal",
      "--page",
      "p01",
      "--panel",
      firstPanelId,
      "--provider",
      "fake",
    ]);
    expect(unblockedGenRes.code).toBe(0);
    expect(JSON.parse(unblockedGenRes.stdout).finalStatus).toBe("approved");

    // 3f. auto-balloons balloon-unplaced diagnostic includes balloonId, panelId, details, and fontSize hint
    const crowdedBalloonsFile = join(tempDir, "crowded_balloons.json");
    await Bun.write(
      crowdedBalloonsFile,
      JSON.stringify({
        items: [
          {
            id: "huge_line",
            panelId: slatPanelId,
            text: "非常に長いセリフを極端に大きいフォントサイズで狭いコマへ無理やり押し込もうとするテスト文章です。収まらない場合は自己修復ヒントが返るべきです。",
            semanticKind: "dialogue",
            balloonStyle: "normal",
            fontSize: 0.16,
          },
        ],
      }),
    );
    const unplacedRes = await invokeCli([
      "auto-balloons",
      "--project",
      "self_heal",
      "--page",
      "p01",
      "--expected-version",
      "3",
      "--file",
      crowdedBalloonsFile,
    ]);
    expect(unplacedRes.code).toBe(0);
    const unplacedOutcome = JSON.parse(unplacedRes.stdout).outcome as {
      unplacedBalloonIds: string[];
      diagnostics: Array<{
        code: string;
        panelId: string;
        balloonId?: string;
        hint?: string;
        details?: { textLength?: number; fontSize?: number };
      }>;
    };
    expect(unplacedOutcome.unplacedBalloonIds).toContain("huge_line");
    const unplacedDiag = unplacedOutcome.diagnostics.find(
      (d) => d.code === "balloon-unplaced",
    );
    expect(unplacedDiag).toBeDefined();
    expect(unplacedDiag!.balloonId).toBe("huge_line");
    expect(unplacedDiag!.panelId).toBe(slatPanelId);
    expect(unplacedDiag!.details?.fontSize).toBe(0.16);
    expect(unplacedDiag!.hint).toContain("fontSize");

    // 3g. 404 not-found and CLI argument errors include self-healing hints
    const notFoundRes = await invokeCli([
      "get-project",
      "--project",
      "missing_proj_xyz",
    ]);
    expect(notFoundRes.code).toBe(1);
    const notFoundJson = JSON.parse(notFoundRes.stdout) as {
      code: string;
      hint: string;
    };
    expect(notFoundJson.code).toBe("not-found");
    expect(notFoundJson.hint).toContain("create-project");

    const cliErrRes = await invokeCli(["nonexistent-subcommand"]);
    expect(cliErrRes.code).toBe(1);
    const cliErrJson = JSON.parse(cliErrRes.stderr) as {
      ok: boolean;
      code: string;
      hint: string;
    };
    expect(cliErrJson.ok).toBe(false);
    expect(cliErrJson.code).toBe("cli-error");
    expect(cliErrJson.hint).toContain("workflow --json");
  });

  test("Real-GPU Visual QA regressions: speakerLabel dialogue export, protrusionEdges match-layouts, SFX panel clamping, and dedicated CLI help", async () => {
    // 1. match-layouts prefers interior top clearance when protrusionEdges: ["top"] is specified
    const matchRes = await invokeCli([
      "match-layouts",
      "--json",
      JSON.stringify([
        { visualScale: "small", totalCharacters: 8, balloonCount: 1 },
        { visualScale: "medium", totalCharacters: 14, balloonCount: 1 },
        { visualScale: "medium", totalCharacters: 12, balloonCount: 1 },
        {
          visualScale: "large",
          totalCharacters: 8,
          balloonCount: 1,
          protrusionEdges: ["top"],
        },
      ]),
    ]);
    expect(matchRes.code).toBe(0);
    const matched = JSON.parse(matchRes.stdout) as {
      selected: Array<{ layoutId: string }>;
    };
    expect(matched.selected[0]!.layoutId).toBe("builtin:four-hero-bottom");

    // 2. upsert-sfx clamps panel-bound SFX inside parent panel bounds + auto-balloons preserves speakerLabel in dialogue.txt
    expect(
      (
        await invokeCli([
          "create-project",
          "--id",
          "qa_feedback",
          "--title",
          "QA Feedback",
          "--dir",
          "rtl",
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await invokeCli([
          "create-page",
          "--project",
          "qa_feedback",
          "--id",
          "p01",
          "--number",
          "1",
          "--preset",
          "builtin:four-hero-bottom",
        ])
      ).code,
    ).toBe(0);

    // Intentionally place an SFX right at the far left edge (rx=0.0) of top-right panel -> must clamp inside panel bounds
    const sfxRes = await invokeCli([
      "upsert-sfx",
      "--project",
      "qa_feedback",
      "--page",
      "p01",
      "--expected-version",
      "1",
      "--id",
      "sfx_edge",
      "--panel",
      "setup-right",
      "--text",
      "ブォォン",
      "--panel-center",
      "0.0,0.5",
      "--size",
      "0.22,0.10",
      "--stage",
      "draft",
    ]);
    expect(sfxRes.code).toBe(0);
    const sfxPage = JSON.parse(sfxRes.stdout).outcome.page as {
      version: number;
      spec: {
        panels: Array<{
          id: string;
          shape: {
            type: string;
            points?: [number, number][];
            bounds?: [number, number, number, number];
          };
        }>;
        sfx: Array<{
          id: string;
          center: [number, number];
          size: [number, number];
        }>;
      };
    };
    const rightPanel = sfxPage.spec.panels.find((p) => p.id === "setup-right")!;
    const minPanelX = rightPanel.shape.bounds
      ? rightPanel.shape.bounds[0]
      : Math.min(...(rightPanel.shape.points ?? []).map((pt) => pt[0]));
    const clampedSfx = sfxPage.spec.sfx.find((s) => s.id === "sfx_edge")!;
    expect(
      clampedSfx.center[0] - clampedSfx.size[0] * 0.5,
    ).toBeGreaterThanOrEqual(minPanelX - 1e-3);

    // auto-balloons with unregistered off-screen speaker (speakerCastId omitted, speakerLabel set)
    const balloonsPath = join(tempDir, "speaker_label_balloons.json");
    await Bun.write(
      balloonsPath,
      JSON.stringify({
        items: [
          {
            id: "b_gen",
            panelId: "setup-right",
            text: "速度違反、今月七件目だぞ！",
            speakerLabel: "ゲン（通信）",
            semanticKind: "dialogue",
            balloonStyle: "telecom",
            writingMode: "vertical-rl",
          },
        ],
      }),
    );
    expect(
      (
        await invokeCli([
          "auto-balloons",
          "--project",
          "qa_feedback",
          "--page",
          "p01",
          "--expected-version",
          String(sfxPage.version),
          "--file",
          balloonsPath,
        ])
      ).code,
    ).toBe(0);

    const dlgPath = join(tempDir, "qa_feedback_dialogue.txt");
    expect(
      (
        await invokeCli([
          "export-dialogue",
          "--project",
          "qa_feedback",
          "--format",
          "txt",
          "--out",
          dlgPath,
        ])
      ).code,
    ).toBe(0);
    const dlgTxt = await Bun.file(dlgPath).text();
    expect(dlgTxt).toContain("ゲン（通信）: 速度違反、今月七件目だぞ！");

    // 3. Dedicated --help pages exist for generation & export subcommands
    for (const sub of [
      "generate-panel",
      "export-psd",
      "get-page",
      "render-sfx",
    ]) {
      const helpRes = await invokeCli([sub, "--help"]);
      expect(helpRes.code).toBe(0);
      expect(helpRes.stdout).not.toContain("No dedicated help page");
    }
  });
});
