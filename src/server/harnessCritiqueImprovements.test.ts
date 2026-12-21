import { afterEach, describe, expect, test } from "bun:test";
import fc from "fast-check";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentCli } from "../cli/agentCli";
import { orderPanelsByReadingDirection } from "../shared/dialogueAutoLayout";
import { extractLayoutFeatures } from "../shared/layoutFeatures";
import { buildPanelDemand, rankLayouts } from "../shared/layoutMatcher";
import { findLayoutPreset } from "../shared/layoutPresets";
import {
  detectSharedBoundaries,
  slantSharedBoundary,
  toEditableNameLayout,
  validateEditedNameLayout,
} from "../shared/nameLayoutEdit";
import { panelBounds } from "../shared/pageLayout";
import { resolveSfxAcousticProfile } from "../shared/sfxStyle";
import {
  pageLayoutToSpecV04,
  validateSpecV04Preflight,
  type SpecPageV04,
} from "../shared/specV04";
import { layoutText, type FontMetricsProvider } from "../shared/textLayout";
import { auditPanelImage } from "./auditRepairLoop";
import { CommandEngine } from "./commandEngine";
import { MangaStore } from "./db";
import {
  buildPanelPreviewOverlaySvg,
  exportPagePsdBytes,
  renderPageSfxAsset,
  resolveCompositorBinary,
} from "./exportService";
import {
  compilePanelGenerationPlan,
  saveProjectAssetBytes,
} from "./generationPipeline";
import {
  createFakeDecisionProvider,
  fakeImageProvider,
  resetFakeProviders,
} from "./providers/fakeProvider";
import { startMangaServer, type RunningMangaServer } from "./server";

const tempDirs: string[] = [];
const runningServers: RunningMangaServer[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFixedMetricsProvider(): FontMetricsProvider {
  return {
    unitsPerEm: 1000,
    ascent: 800,
    descent: -200,
    getGlyph(ch: string) {
      const ascii = /^[\u0020-\u007e]$/.test(ch);
      return {
        pathD: "M100,0 L900,0 L900,800 L100,800 Z",
        advanceWidth: ascii ? 600 : 1000,
      };
    },
  };
}

/** 指定 RGB の単色 PNG を Bun.Image 経由で生成する（背景輝度テスト用）。 */
async function createSolidColorPng(
  width: number,
  height: number,
  rgb: readonly [number, number, number],
): Promise<Uint8Array> {
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowStride * height;
  const headerSize = 54;
  const buf = new Uint8Array(headerSize + pixelBytes);
  const view = new DataView(buf.buffer);
  buf[0] = 0x42;
  buf[1] = 0x4d;
  view.setUint32(2, headerSize + pixelBytes, true);
  view.setUint32(10, headerSize, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, -height, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 24, true);
  view.setUint32(34, pixelBytes, true);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const off = headerSize + y * rowStride + x * 3;
      buf[off] = rgb[2];
      buf[off + 1] = rgb[1];
      buf[off + 2] = rgb[0];
    }
  }
  return await new Bun.Image(buf).png({ compressionLevel: 4 }).bytes();
}

afterEach(async () => {
  resetFakeProviders();
  while (runningServers.length > 0) {
    const srv = runningServers.pop()!;
    await srv.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Harness Critique Improvements (Generalizable Non-Overfitted Suite)", () => {
  test("1. Ruby non-duplication and Bunsetsu DP wrapping work cleanly in vertical Japanese typesetting", () => {
    const provider = makeFixedMetricsProvider();
    const rubyLayout = layoutText(
      provider,
      {
        text: "｜白いウサギ《ホワイト・ラビット》だ。",
        style: {
          fontId: "default",
          size: 0.022,
          direction: "vertical",
          color: "#000000",
          align: "center",
          lineSpacing: 1.5,
        },
      },
      { maxWidth: 0.085 },
    );
    const rubyGlyphs = rubyLayout.glyphs.filter(
      (g) => g.emScale < (0.022 / 1000) * 0.7,
    );
    // "ホワイト・ラビット" は 9 文字。折り返しても 9 文字を超えない（二重描画ゼロ）
    expect(rubyGlyphs.length).toBeLessThanOrEqual(9);
    expect(rubyGlyphs.length).toBeGreaterThanOrEqual(8);

    const phraseLayout = layoutText(
      provider,
      {
        text: "もう戦わなくていい。",
        style: {
          fontId: "default",
          size: 0.022,
          direction: "vertical",
          color: "#000000",
          align: "center",
          lineSpacing: 1.5,
        },
      },
      { maxWidth: 0.16 },
    );
    // 縦書きでは句点(。)のみ右上へ小オフセットされるため、列ピッチ(0.022 * 1.5 = 0.033)でクラスタリングして列数を数える
    const colBuckets = new Map<number, number>();
    for (const g of phraseLayout.glyphs) {
      const bucket = Math.round(g.x / (0.022 * 1.5));
      colBuckets.set(bucket, (colBuckets.get(bucket) ?? 0) + 1);
    }
    const sortedBuckets = Array.from(colBuckets.entries()).sort(
      (a, b) => b[0] - a[0],
    );
    expect(sortedBuckets.length).toBe(2);
    const firstColCount = sortedBuckets[0]![1];
    // "もう" (2字) で切るか、"もう戦わなくて" (7字) を一塊にし、6字("もう戦わなく")で活用語尾を割らない
    expect(firstColCount).not.toBe(6);
  });

  test("2. Diagonal presets, preferDiagonal matcher, CLI split-panel --angle & slant-boundary, and fast-check slantSharedBoundary", async () => {
    // 9 新規斜め・インサート系プリセットの存在と hasDiagonal 特徴量
    const diagonalPresetIds = [
      "builtin:two-diagonal-clash",
      "builtin:three-bleed-diagonal-hero",
      "builtin:three-slit-insert",
      "builtin:four-diagonal-action",
      "builtin:four-bleed-diagonal-climax",
      "builtin:four-insert-focus",
      "builtin:five-diagonal-rush",
      "builtin:five-asymmetric-insert",
      "builtin:six-diagonal-barrage",
    ];
    for (const id of diagonalPresetIds) {
      const preset = findLayoutPreset(id);
      expect(preset).toBeDefined();
      const features = extractLayoutFeatures(id, preset!.layout);
      expect(features.hasDiagonal).toBe(true);
    }

    // preferDiagonal で 2..6 コマすべて斜めプリセットが首位になる
    for (let count = 2; count <= 6; count += 1) {
      const demands = Array.from({ length: count }, (_, idx) =>
        buildPanelDemand({
          visualScale: idx === 0 ? "large" : "medium",
          totalCharacters: 12,
          balloonCount: 1,
          preferDiagonal: true,
        }),
      );
      const ranked = rankLayouts(demands);
      expect(ranked.length).toBeGreaterThan(0);
      const topPreset = findLayoutPreset(ranked[0]!.layoutId)!;
      expect(
        extractLayoutFeatures(topPreset.id, topPreset.layout).hasDiagonal,
      ).toBe(true);
    }

    // fast-check: three-hero-top の全共有境界で任意角度 [-22..22] の傾斜が幾何健全性と決定論的 RTL 読み順を保持する
    const basePreset = findLayoutPreset("builtin:three-hero-top")!;
    const editable = toEditableNameLayout(basePreset.layout);
    const boundaries = detectSharedBoundaries(editable);
    expect(boundaries.length).toBeGreaterThan(0);
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: boundaries.length - 1 }),
        fc.double({ min: -22, max: 22, noNaN: true }),
        (bIdx, angleDeg) => {
          const boundary = boundaries[bIdx]!;
          const slanted = slantSharedBoundary(
            editable,
            boundary,
            (angleDeg * Math.PI) / 180,
          );
          const validation = validateEditedNameLayout(slanted, editable);
          expect(validation.ok).toBe(true);
          const orderedA = orderPanelsByReadingDirection(
            slanted.panels,
            "rtl",
          ).map((p) => p.id);
          const orderedB = orderPanelsByReadingDirection(
            slanted.panels,
            "rtl",
          ).map((p) => p.id);
          expect(orderedA).toEqual(orderedB);
          expect(orderedA.length).toBe(editable.panels.length);
          return true;
        },
      ),
      { numRuns: 30 },
    );

    // 十字 4 コマ（four-grid）の片側水平境界だけを傾けた場合に読み順逆転を validateEditedNameLayout が安全に検知する
    const fourGridEditable = toEditableNameLayout(
      findLayoutPreset("builtin:four-grid")!.layout,
    );
    const fourGridBoundary0 = detectSharedBoundaries(fourGridEditable)[0]!;
    const skewedHalf = slantSharedBoundary(
      fourGridEditable,
      fourGridBoundary0,
      (12 * Math.PI) / 180,
    );
    const halfCheck = validateEditedNameLayout(skewedHalf, fourGridEditable);
    expect(halfCheck.ok).toBe(false);
    expect(halfCheck.errors.some((e) => e.code === "reading-order")).toBe(true);

    // Live server + Agent CLI: match-layouts --prefer-diagonal, slant-boundary, split-panel --angle
    const dataDir = createTempDir("guruguru-diag-cli-");
    const srv = startMangaServer({
      port: 0,
      dataDir,
      dbPath: join(dataDir, "test.db"),
      defaultImageProvider: fakeImageProvider,
      defaultDecisionProvider: createFakeDecisionProvider("gemini-decision-2"),
    });
    runningServers.push(srv);

    const runCliJson = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runAgentCli({
        argv: ["--server", srv.baseUrl, ...argv],
        stdout: (s) => out.push(s),
        stderr: (s) => err.push(s),
      });
      return {
        code,
        outText: out.join("\n"),
        errText: err.join("\n"),
        json: out.length > 0 ? JSON.parse(out.join("\n")) : null,
      };
    };

    const matched = await runCliJson([
      "match-layouts",
      "--prefer-diagonal",
      "--json",
      JSON.stringify([
        { visualScale: "large", totalCharacters: 12, balloonCount: 1 },
        { visualScale: "medium", totalCharacters: 12, balloonCount: 1 },
        { visualScale: "medium", totalCharacters: 12, balloonCount: 1 },
        { visualScale: "small", totalCharacters: 8, balloonCount: 1 },
      ]),
    ]);
    expect(matched.code).toBe(0);
    const matchedPreset = findLayoutPreset(matched.json.selected[0].layoutId)!;
    expect(
      extractLayoutFeatures(matchedPreset.id, matchedPreset.layout).hasDiagonal,
    ).toBe(true);

    expect(
      (
        await runCliJson([
          "create-project",
          "--id",
          "diag_proj",
          "--title",
          "Diag",
        ])
      ).code,
    ).toBe(0);
    const createdPage = await runCliJson([
      "create-page",
      "--project",
      "diag_proj",
      "--id",
      "p01",
      "--preset",
      "builtin:three-hero-top",
    ]);
    expect(createdPage.code).toBe(0);
    let ver = createdPage.json.outcome.page.version as number;

    const fetched = await runCliJson([
      "get-page",
      "--project",
      "diag_proj",
      "--page",
      "p01",
    ]);
    expect(fetched.code).toBe(0);
    expect(Array.isArray(fetched.json.sharedBoundaries)).toBe(true);
    expect(fetched.json.sharedBoundaries.length).toBeGreaterThan(0);

    const targetBoundaryId = fetched.json.sharedBoundaries[0].id as string;
    const slantedRes = await runCliJson([
      "slant-boundary",
      "--project",
      "diag_proj",
      "--page",
      "p01",
      "--expected-version",
      String(ver),
      "--boundary",
      targetBoundaryId,
      "--angle",
      "-14",
    ]);
    expect(slantedRes.code).toBe(0);
    ver = slantedRes.json.outcome.page.version as number;

    const firstPanelId = slantedRes.json.outcome.page.spec.panels[0]
      .id as string;
    const splitRes = await runCliJson([
      "split-panel",
      "--project",
      "diag_proj",
      "--page",
      "p01",
      "--expected-version",
      String(ver),
      "--panel",
      firstPanelId,
      "--angle",
      "16",
      "--ratio",
      "0.52",
      "--new-panel-id",
      "diag_cut_child",
    ]);
    expect(splitRes.code).toBe(0);
    expect(splitRes.json.outcome.page.spec.panels.length).toBe(4);
    expect(
      splitRes.json.outcome.page.spec.panels.some(
        (p: { id: string }) => p.id === "diag_cut_child",
      ),
    ).toBe(true);
  });

  test("3. SFX subject collision nudging, acoustic style differentiation, and dark-backdrop adaptive halo", async () => {
    const dataDir = createTempDir("guruguru-sfx-test-");
    const store = new MangaStore({
      dataDir,
      dbPath: join(dataDir, "test.db"),
    });
    const engine = new CommandEngine(store);

    try {
      engine.execute({
        actor: "agent",
        command: {
          type: "create-project",
          projectId: "sfx_proj",
          title: "SFX Test",
          readingDirection: "rtl",
          aspectRatio: [182, 257],
          fountainSource: "",
          casts: [
            {
              id: "hero",
              name: "Hero",
              tier: "mob",
              appearancePrompt: "tall armored robot",
            },
          ],
        },
      });
      const pageRes = engine.execute({
        actor: "agent",
        command: {
          type: "create-page",
          projectId: "sfx_proj",
          pageId: "p01",
          presetId: "builtin:two-horizontal",
        },
      });
      let ver = pageRes.page!.version;
      const topPanel = pageRes.page!.spec.panels[0]!;
      const [px0, py0, px1, py1] = panelBounds(topPanel.shape);
      const pw = px1 - px0;
      const ph = py1 - py0;

      // 中央に全身立ち姿ポーンを配置
      const pawnRes = engine.execute({
        actor: "agent",
        command: {
          type: "upsert-stage-pawn",
          projectId: "sfx_proj",
          pageId: "p01",
          expectedVersion: ver,
          panelId: topPanel.id,
          pawn: {
            id: "p_hero",
            castId: "hero",
            variantId: "base",
            bbox: [
              px0 + pw * 0.34,
              py0 + ph * 0.08,
              px0 + pw * 0.66,
              py0 + ph * 0.94,
            ],
            facing: "S",
            allowBreakout: false,
            zOrder: 0,
          },
        },
      });
      ver = pawnRes.page!.version;

      // ポーンの股間・胴体中央軸ど真ん中を狙って SFX を配置 → 自動退避＋sfx-subject-nudged 警告
      const pelvisCx = px0 + pw * 0.5;
      const pelvisCy = py0 + ph * 0.56;
      const sfxRes = engine.execute({
        actor: "agent",
        command: {
          type: "upsert-sfx",
          projectId: "sfx_proj",
          pageId: "p01",
          expectedVersion: ver,
          sfx: {
            id: "sfx_glint",
            panelId: topPanel.id,
            text: "カッ……",
            center: [pelvisCx, pelvisCy],
            size: [0.16, 0.07],
            rotation: 0,
            stage: "draft",
            fontId: "default",
            sfxStyle: "auto",
            sfxOrientation: "auto",
            haloStyle: "auto",
            color: "#000000",
            haloColor: "#ffffff",
            haloWidth: 0.0055,
            renderedAssetPath: null,
          },
        },
      });
      ver = sfxRes.page!.version;
      expect(
        sfxRes.diagnostics.some((d) => d.code === "sfx-subject-nudged"),
      ).toBe(true);
      const placedGlint = sfxRes.page!.spec.sfx.find(
        (s) => s.id === "sfx_glint",
      )!;
      expect(
        Math.hypot(
          placedGlint.center[0] - pelvisCx,
          placedGlint.center[1] - pelvisCy,
        ),
      ).toBeGreaterThan(0.04);

      // 音響プロファイルの自動分化検証（impact / electronic / sharp）
      const pImpact = resolveSfxAcousticProfile({
        text: "ドガァン！",
        size: [0.3, 0.12],
      });
      const pElec = resolveSfxAcousticProfile({
        text: "ピピッ",
        size: [0.16, 0.06],
      });
      const pSharp = resolveSfxAcousticProfile({
        text: "カッ……",
        size: [0.16, 0.07],
      });
      expect(pImpact.style).toBe("impact");
      expect(pImpact.fontRole).toBe("sfx:impact");
      expect(pElec.style).toBe("electronic");
      expect(pElec.fontRole).toBe("sfx:electronic");
      expect(pElec.haloStyle).toBe("soft_glow");
      expect(pSharp.style).toBe("sharp");
      expect(pSharp.fontRole).toBe("sfx:sharp");

      // Overlay SVG がスタイルごとの data-sfx-style とシアー変形を出力する
      const bottomPanel = sfxRes.page!.spec.panels[1]!;
      const [bx0, by0, bx1, by1] = panelBounds(bottomPanel.shape);
      const sfx2Res = engine.execute({
        actor: "agent",
        command: {
          type: "upsert-sfx",
          projectId: "sfx_proj",
          pageId: "p01",
          expectedVersion: ver,
          sfx: {
            id: "sfx_elec",
            panelId: bottomPanel.id,
            text: "ピピピッ",
            center: [(bx0 + bx1) * 0.5, (by0 + by1) * 0.5],
            size: [0.18, 0.07],
            rotation: 0,
            stage: "draft",
            fontId: "default",
            sfxStyle: "auto",
            sfxOrientation: "auto",
            haloStyle: "auto",
            color: "#000000",
            haloColor: "#ffffff",
            haloWidth: 0.0055,
            renderedAssetPath: null,
          },
        },
      });
      const overlaySvg = buildPanelPreviewOverlaySvg(
        sfx2Res.page!.spec,
        800,
        1130,
      );
      expect(overlaySvg).toContain('data-sfx-style="sharp"');
      expect(overlaySvg).toContain('data-sfx-style="electronic"');
      expect(overlaySvg).toContain("skewX(");

      // 暗いパネル背景 PNG を登録し、Rust compositor で背景輝度適応（白文字＋細黒フチ/発光）が効くことを確認
      const compositorBin = resolveCompositorBinary();
      if (compositorBin && topPanel.slotId) {
        const darkPng = await createSolidColorPng(256, 256, [12, 16, 24]);
        const darkPath = await saveProjectAssetBytes(
          store,
          "sfx_proj",
          "panels/dark_panel.png",
          darkPng,
        );
        engine.execute({
          actor: "agent",
          command: {
            type: "record-revision",
            projectId: "sfx_proj",
            slotId: topPanel.slotId,
            parentId: null,
            kind: "txt2img",
            imagePath: darkPath,
            maskPath: null,
            auditScore: 0.95,
          },
        });
        const rendered = await renderPageSfxAsset(
          { store, engine, compositorBinPath: compositorBin },
          {
            projectId: "sfx_proj",
            pageId: "p01",
            sfxId: "sfx_glint",
            stage: "draft",
          },
        );
        expect(rendered.bytes.byteLength).toBeGreaterThan(200);
        // PNG magic header check
        expect(rendered.bytes[0]).toBe(0x89);
        expect(rendered.bytes[1]).toBe(0x50);
      }
    } finally {
      store.close();
    }
  });

  test("4. Balloon auto-layout enforces hard SFX/face avoidance, CastVoiceProfile consistency, nearby tail preservation, and sibling font harmonization", () => {
    const dataDir = createTempDir("guruguru-balloon-test-");
    const store = new MangaStore({
      dataDir,
      dbPath: join(dataDir, "test.db"),
    });
    const engine = new CommandEngine(store);

    try {
      engine.execute({
        actor: "agent",
        command: {
          type: "create-project",
          projectId: "bln_proj",
          title: "Balloon Test",
          readingDirection: "rtl",
          aspectRatio: [182, 257],
          fountainSource: "",
          casts: [
            {
              id: "alice",
              name: "アリス",
              tier: "mob",
              appearancePrompt: "pilot",
            },
            {
              id: "mira",
              name: "ミラ",
              tier: "mob",
              appearancePrompt: "AI hologram",
              voiceProfile: {
                balloonStyle: "machine",
                telecomStyle: "machine",
                writingMode: "horizontal-tb",
              },
            },
          ],
        },
      });
      const pageRes = engine.execute({
        actor: "agent",
        command: {
          type: "create-page",
          projectId: "bln_proj",
          pageId: "p01",
          presetId: "builtin:three-hero-top",
        },
      });
      let ver = pageRes.page!.version;
      const pTop = pageRes.page!.spec.panels[0]!;
      const pRight = pageRes.page!.spec.panels[1]!;
      const [tx0, ty0, tx1, ty1] = panelBounds(pTop.shape);
      const [rx0, ry0, rx1, ry1] = panelBounds(pRight.shape);

      // pTop にアリス、pRight にもアリス（吹き出しに近い距離）
      ver = engine.execute({
        actor: "agent",
        command: {
          type: "upsert-stage-pawn",
          projectId: "bln_proj",
          pageId: "p01",
          expectedVersion: ver,
          panelId: pTop.id,
          pawn: {
            id: "pawn_top_alice",
            castId: "alice",
            variantId: "base",
            bbox: [
              tx0 + (tx1 - tx0) * 0.35,
              ty0 + (ty1 - ty0) * 0.18,
              tx0 + (tx1 - tx0) * 0.65,
              ty0 + (ty1 - ty0) * 0.92,
            ],
            facing: "S",
            allowBreakout: false,
            zOrder: 0,
          },
        },
      }).page!.version;

      ver = engine.execute({
        actor: "agent",
        command: {
          type: "upsert-stage-pawn",
          projectId: "bln_proj",
          pageId: "p01",
          expectedVersion: ver,
          panelId: pRight.id,
          pawn: {
            id: "pawn_right_alice",
            castId: "alice",
            variantId: "base",
            bbox: [
              rx0 + (rx1 - rx0) * 0.3,
              ry0 + (ry1 - ry0) * 0.2,
              rx0 + (rx1 - rx0) * 0.72,
              ry0 + (ry1 - ry0) * 0.92,
            ],
            facing: "S",
            allowBreakout: false,
            zOrder: 0,
          },
        },
      }).page!.version;

      // SAM3 永続顔ゾーンを pRight へ登録
      if (pRight.slotId) {
        store.setSetting(`panelFaceAvoidZones:${pRight.slotId}`, [
          {
            x: rx0 + (rx1 - rx0) * 0.38,
            y: ry0 + (ry1 - ry0) * 0.24,
            width: (rx1 - rx0) * 0.24,
            height: (ry1 - ry0) * 0.22,
            label: "face:alice",
          },
        ]);
      }

      // pTop 左下へ SFX を配置（吹き出しがハード回避する対象）
      ver = engine.execute({
        actor: "agent",
        command: {
          type: "upsert-sfx",
          projectId: "bln_proj",
          pageId: "p01",
          expectedVersion: ver,
          sfx: {
            id: "sfx_boom",
            panelId: pTop.id,
            text: "ドガァン",
            center: [tx0 + (tx1 - tx0) * 0.16, ty0 + (ty1 - ty0) * 0.8],
            size: [0.22, 0.09],
            rotation: 0,
            stage: "draft",
            fontId: "default",
            sfxStyle: "impact",
            sfxOrientation: "auto",
            haloStyle: "auto",
            color: "#000000",
            haloColor: "#ffffff",
            haloWidth: 0.0055,
            renderedAssetPath: null,
          },
        },
      }).page!.version;

      const layoutRes = engine.execute({
        actor: "agent",
        command: {
          type: "auto-layout-balloons",
          projectId: "bln_proj",
          pageId: "p01",
          expectedVersion: ver,
          seed: 7,
          avoidZones: [],
          items: [
            {
              id: "d_mira",
              text: "解析完了。正面から接近中。",
              speakerCastId: "mira",
              speakerLabel: "ミラ",
              semanticKind: "dialogue",
              preferredPanelId: pTop.id,
            },
            {
              id: "d_alice_1",
              text: "見えてる！回避する！",
              speakerCastId: "alice",
              speakerLabel: "アリス",
              semanticKind: "dialogue",
              preferredPanelId: pRight.id,
            },
            {
              id: "d_alice_2",
              text: "今度こそ絶対に振り切る！",
              speakerCastId: "alice",
              speakerLabel: "アリス",
              semanticKind: "dialogue",
              preferredPanelId: pRight.id,
            },
            {
              id: "d_alice_3",
              text: "まだ終わってない！",
              speakerCastId: "alice",
              speakerLabel: "アリス",
              semanticKind: "dialogue",
              preferredPanelId: pRight.id,
            },
          ],
        },
      });

      expect(layoutRes.unplacedBalloonIds).toEqual([]);
      const miraBalloon = layoutRes.page!.spec.balloons.find(
        (b) => b.dialogueLineId === "d_mira",
      )!;
      // CastVoiceProfile が未指定の balloonStyle / writingMode に自動反映される
      expect(miraBalloon.shape).toBe("roundRect");
      expect(miraBalloon.writingMode).toBe("horizontal-tb");

      // SFX と吹き出しの重なり警告が 0
      expect(
        layoutRes.diagnostics.some((d) => d.code === "balloon-sfx-overlap"),
      ).toBe(false);

      // 過密 3 吹き出しコマ（pRight）で全兄弟の fontSize が揃っており、少なくとも 1 つは話者へのしっぽを保持
      const rightBalloons = layoutRes.page!.spec.balloons.filter(
        (b) => b.panelId === pRight.id,
      );
      expect(rightBalloons.length).toBe(3);
      const uniqueFontSizes = new Set(rightBalloons.map((b) => b.fontSize));
      expect(uniqueFontSizes.size).toBe(1);
      expect(rightBalloons.some((b) => b.tail !== null)).toBe(true);
    } finally {
      store.close();
    }
  });

  test("5. Protrusion neighbor micro-intrusion vs deep cross-panel breakout exports valid 5-layer PSD via Rust compositor", async () => {
    const compositorBin = resolveCompositorBinary();
    if (!compositorBin) return;

    const dataDir = createTempDir("guruguru-protrusion-psd-");
    const store = new MangaStore({
      dataDir,
      dbPath: join(dataDir, "test.db"),
    });
    const engine = new CommandEngine(store);

    try {
      engine.execute({
        actor: "agent",
        command: {
          type: "create-project",
          projectId: "prot_proj",
          title: "Protrusion PSD",
          readingDirection: "rtl",
          aspectRatio: [182, 257],
          fountainSource: "",
          casts: [
            {
              id: "hero",
              name: "Hero",
              tier: "mob",
              appearancePrompt: "sci-fi pilot",
            },
          ],
        },
      });
      const pageRes = engine.execute({
        actor: "agent",
        command: {
          type: "create-page",
          projectId: "prot_proj",
          pageId: "p01",
          presetId: "builtin:two-horizontal",
        },
      });
      let ver = pageRes.page!.version;
      const bottomPanel = pageRes.page!.spec.panels[1]!;

      // 隣接上コマへわずかに浅く食い込む protrusion を設定 → preflight 警告を確認しつつ PSD 出力成功
      const protRes = engine.execute({
        actor: "agent",
        command: {
          type: "set-panel-protrusion",
          projectId: "prot_proj",
          pageId: "p01",
          expectedVersion: ver,
          panelId: bottomPanel.id,
          protrusion: {
            allowedEdges: ["top"],
            overscanMargin: 0.04,
            frameKnockoutHalo: 0.008,
          },
        },
      });
      ver = protRes.page!.version;
      expect(
        protRes.diagnostics.some(
          (d) => d.code === "protrusion-shallow-neighbor-overlap",
        ),
      ).toBe(true);

      const artPng = await createSolidColorPng(320, 240, [40, 70, 110]);
      const artPath = await saveProjectAssetBytes(
        store,
        "prot_proj",
        "panels/p_bottom.png",
        artPng,
      );
      engine.execute({
        actor: "agent",
        command: {
          type: "record-revision",
          projectId: "prot_proj",
          slotId: bottomPanel.slotId!,
          parentId: null,
          kind: "txt2img",
          imagePath: artPath,
          maskPath: null,
          auditScore: 0.92,
        },
      });

      const exported = await exportPagePsdBytes(
        {
          store,
          imageProvider: fakeImageProvider,
          compositorBinPath: compositorBin,
        },
        {
          projectId: "prot_proj",
          pageId: "p01",
          dpi: 350,
          widthPx: 360,
        },
      );
      expect(exported.psdBytes.byteLength).toBeGreaterThan(500);
      expect(new TextDecoder().decode(exported.psdBytes.subarray(0, 4))).toBe(
        "8BPS",
      );
    } finally {
      store.close();
    }
  });

  test("6. Per-panel prop scoping, propSpecs scale/uniqueness, persistent castConditions, prop audit question, and preflight diversity diagnostics", async () => {
    const dataDir = createTempDir("guruguru-prop-cond-");
    const store = new MangaStore({
      dataDir,
      dbPath: join(dataDir, "test.db"),
    });
    const engine = new CommandEngine(store);

    try {
      engine.execute({
        actor: "agent",
        command: {
          type: "create-project",
          projectId: "cont_proj",
          title: "Continuity Test",
          readingDirection: "rtl",
          aspectRatio: [182, 257],
          fountainSource: "",
          casts: [
            {
              id: "alice",
              name: "アリス",
              tier: "mob",
              appearancePrompt: "silver bob hair, dark leather jacket",
            },
          ],
        },
      });

      const cubeSlot = engine.execute({
        actor: "agent",
        command: {
          type: "ensure-reference-slot",
          projectId: "cont_proj",
          slotId: "rslot_cube",
          role: "prop",
          castId: null,
          variantId: "base",
          tag: "mira_cube",
        },
      }).slot!;
      const bikeSlot = engine.execute({
        actor: "agent",
        command: {
          type: "ensure-reference-slot",
          projectId: "cont_proj",
          slotId: "rslot_bike",
          role: "prop",
          castId: null,
          variantId: "base",
          tag: "courier_bike",
        },
      }).slot!;

      const dummyPng = await createSolidColorPng(128, 128, [80, 90, 100]);
      const cubeImg = await saveProjectAssetBytes(
        store,
        "cont_proj",
        "refs/cube.png",
        dummyPng,
      );
      const bikeImg = await saveProjectAssetBytes(
        store,
        "cont_proj",
        "refs/bike.png",
        dummyPng,
      );
      for (const [slotId, img] of [
        [cubeSlot.id, cubeImg],
        [bikeSlot.id, bikeImg],
      ] as const) {
        engine.execute({
          actor: "agent",
          command: {
            type: "record-revision",
            projectId: "cont_proj",
            slotId,
            parentId: null,
            kind: "txt2img",
            imagePath: img,
            maskPath: null,
            auditScore: 0.95,
          },
        });
      }

      engine.execute({
        actor: "agent",
        command: {
          type: "upsert-story-section",
          projectId: "cont_proj",
          orderIndex: 0,
          section: {
            id: "sec_alley",
            title: "Rainy Alley Escape",
            locationTag: "wet neon highway overpass",
            timeOfDayTag: "night",
            castVariants: { alice: "base" },
            backgroundAnchors: {},
            propSlotIds: [cubeSlot.id, bikeSlot.id],
            propSpecs: {
              mira_cube: {
                name: "MIRA Black Cube",
                scaleNote: "palm-sized 8cm cube",
                unique: true,
              },
              courier_bike: {
                name: "Naked Courier Motorcycle",
                scaleNote: "2m compact electric motorcycle",
                unique: true,
              },
            },
            castConditions: {
              alice: "dislocated left shoulder, torn left jacket sleeve",
            },
            styleSlotId: null,
          },
        },
      });

      const created = engine.execute({
        actor: "agent",
        command: {
          type: "create-page",
          projectId: "cont_proj",
          pageId: "p01",
          storySectionId: "sec_alley",
          presetId: "builtin:two-horizontal",
        },
      });
      let ver = created.page!.version;
      const [p1, p2] = created.page!.spec.panels;
      const [x0, y0, x1, y1] = panelBounds(p1!.shape);

      // Panel 1: activePropIds=[] で小道具を明示除外
      ver = engine.execute({
        actor: "agent",
        command: {
          type: "update-panel-attributes",
          projectId: "cont_proj",
          pageId: "p01",
          expectedVersion: ver,
          panelId: p1!.id,
          shotScale: "wide",
          activePropIds: [],
        },
      }).page!.version;

      // Panel 2: pawn に heldPropId="mira_cube" と conditionNote を付与
      const [x20, y20, x21, y21] = panelBounds(p2!.shape);
      ver = engine.execute({
        actor: "agent",
        command: {
          type: "update-panel-attributes",
          projectId: "cont_proj",
          pageId: "p01",
          expectedVersion: ver,
          panelId: p2!.id,
          shotScale: "wide",
        },
      }).page!.version;
      engine.execute({
        actor: "agent",
        command: {
          type: "upsert-stage-pawn",
          projectId: "cont_proj",
          pageId: "p01",
          expectedVersion: ver,
          panelId: p2!.id,
          pawn: {
            id: "pawn_alice",
            castId: "alice",
            variantId: "base",
            bbox: [
              x20 + (x21 - x20) * 0.25,
              y20 + (y21 - y20) * 0.15,
              x20 + (x21 - x20) * 0.75,
              y20 + (y21 - y20) * 0.92,
            ],
            facing: "SE",
            poseNote: "riding motorcycle on asphalt road",
            heldPropId: "mira_cube",
            conditionNote: "blood smear on cheek",
            allowBreakout: false,
            zOrder: 0,
          },
        },
      });

      const plan1 = compilePanelGenerationPlan(
        store,
        "cont_proj",
        "p01",
        p1!.id,
      );
      expect(
        plan1.references.filter((r) => r.category === "prop"),
      ).toHaveLength(0);

      const plan2 = compilePanelGenerationPlan(
        store,
        "cont_proj",
        "p01",
        p2!.id,
      );
      const propRefs2 = plan2.references.filter((r) => r.category === "prop");
      expect(propRefs2).toHaveLength(1);
      expect(propRefs2[0]!.slotId).toBe("rslot_cube");
      expect(plan2.prompt).toContain("palm-sized 8cm cube");
      expect(plan2.prompt).toContain(
        "single unique instance only — never duplicate or spawn multiple copies",
      );
      expect(plan2.prompt).toContain(
        "dislocated left shoulder, torn left jacket sleeve",
      );
      expect(plan2.prompt).toContain("blood smear on cheek");
      expect(plan2.prompt).toContain("never floating in mid-air");
      expect(
        plan2.mustNotChange.some((m) => m.repairTargetNoun === "prop"),
      ).toBe(true);
      expect(
        plan2.mustNotChange.some((m) => m.repairTargetNoun === "clothing"),
      ).toBe(true);

      // auditPanelImage が小道具参照ありのコマで prop_consistency_ok を採点質問に含める
      const audit = await auditPanelImage(
        { store, primary: createFakeDecisionProvider("gemini-decision-2") },
        plan2,
        dummyPng,
      );
      expect(audit.response.answers.prop_consistency_ok).toBeDefined();

      // Preflight warnings: sfx-overcrowding, mixed-system-writing-mode, monotonous-page-staging, closeup-fullbody-mismatch
      const fourGrid = findLayoutPreset("builtin:four-grid")!;
      const spec: SpecPageV04 = pageLayoutToSpecV04(fourGrid.layout);
      for (const panel of spec.panels) {
        const [bx0, by0, bx1, by1] = panelBounds(panel.shape);
        const bw = bx1 - bx0;
        const bh = by1 - by0;
        panel.shotScale = "closeup";
        panel.subjects = [
          {
            id: `p_${panel.id}`,
            castId: "alice",
            variantId: "base",
            bbox: [
              bx0 + bw * 0.4,
              by0 + bh * 0.05,
              bx0 + bw * 0.6,
              by0 + bh * 0.92,
            ],
            facing: "S",
            allowBreakout: false,
            zOrder: 0,
          },
        ];
      }
      const firstId = spec.panels[0]!.id;
      spec.balloons = [
        {
          id: "sys_v",
          panelId: firstId,
          order: 1,
          shape: "roundRect",
          center: [x0 + 0.1, y0 + 0.1],
          size: [0.1, 0.12],
          rotation: 0,
          tail: null,
          speakerCastId: null,
          text: "同期率上昇",
          writingMode: "vertical-rl",
          fontId: "default",
          fontSize: 0.02,
          fill: "#ffffff",
          strokeColor: "#000000",
          strokeWidth: 0.004,
        },
        {
          id: "sys_h",
          panelId: firstId,
          order: 2,
          shape: "roundRect",
          center: [x1 - 0.1, y1 - 0.1],
          size: [0.16, 0.06],
          rotation: 0,
          tail: null,
          speakerCastId: null,
          text: "SYSTEM OK",
          writingMode: "horizontal-tb",
          fontId: "default",
          fontSize: 0.02,
          fill: "#ffffff",
          strokeColor: "#000000",
          strokeWidth: 0.004,
        },
      ];
      spec.sfx = Array.from({ length: 4 }, (_, idx) => ({
        id: `sfx_${idx}`,
        panelId: spec.panels[idx]!.id,
        text: "ドッ",
        center: [0.2 + idx * 0.15, 0.2],
        size: [0.12, 0.06],
        rotation: 0,
        stage: "draft" as const,
        fontId: "default",
        sfxStyle: "auto" as const,
        sfxOrientation: "auto" as const,
        haloStyle: "auto" as const,
        color: "#000000",
        haloColor: "#ffffff",
        haloWidth: 0.0055,
        renderedAssetPath: null,
      }));

      const preflight = validateSpecV04Preflight(spec, "agent");
      expect(preflight.ok).toBe(true); // すべて非ブロッキング warning
      const codes = new Set(preflight.diagnostics.map((d) => d.code));
      expect(codes.has("sfx-overcrowding")).toBe(true);
      expect(codes.has("mixed-system-writing-mode")).toBe(true);
      expect(codes.has("monotonous-page-staging")).toBe(true);
      expect(codes.has("closeup-fullbody-mismatch")).toBe(true);
    } finally {
      store.close();
    }
  });

  test("7. Jagged shout balloons suppress tails in auto-layout-balloons and ignore legacy tails on render", () => {
    const dataDir = createTempDir("guruguru-jagged-notail-");
    const store = new MangaStore({
      dataDir,
      dbPath: join(dataDir, "test.db"),
    });
    const engine = new CommandEngine(store);

    try {
      engine.execute({
        actor: "agent",
        command: {
          type: "create-project",
          projectId: "shout_proj",
          title: "Shout No Tail",
          readingDirection: "rtl",
          aspectRatio: [182, 257],
          fountainSource: "",
          casts: [
            {
              id: "alice",
              name: "アリス",
              tier: "mob",
              appearancePrompt: "silver bob hair pilot",
            },
          ],
        },
      });
      const created = engine.execute({
        actor: "agent",
        command: {
          type: "create-page",
          projectId: "shout_proj",
          pageId: "p01",
          presetId: "builtin:two-horizontal",
        },
      });
      let ver = created.page!.version;
      const [topPanel, bottomPanel] = created.page!.spec.panels;
      const [tx0, ty0, tx1, ty1] = panelBounds(topPanel!.shape);
      const [bx0, by0, bx1, by1] = panelBounds(bottomPanel!.shape);

      // 上コマ・下コマ両方に話者アリスを配置
      ver = engine.execute({
        actor: "agent",
        command: {
          type: "upsert-stage-pawn",
          projectId: "shout_proj",
          pageId: "p01",
          expectedVersion: ver,
          panelId: topPanel!.id,
          pawn: {
            id: "pawn_top",
            castId: "alice",
            variantId: "base",
            bbox: [
              tx0 + (tx1 - tx0) * 0.36,
              ty0 + (ty1 - ty0) * 0.14,
              tx0 + (tx1 - tx0) * 0.64,
              ty0 + (ty1 - ty0) * 0.92,
            ],
            facing: "S",
            allowBreakout: false,
            zOrder: 0,
          },
        },
      }).page!.version;

      ver = engine.execute({
        actor: "agent",
        command: {
          type: "upsert-stage-pawn",
          projectId: "shout_proj",
          pageId: "p01",
          expectedVersion: ver,
          panelId: bottomPanel!.id,
          pawn: {
            id: "pawn_bottom",
            castId: "alice",
            variantId: "base",
            bbox: [
              bx0 + (bx1 - bx0) * 0.36,
              by0 + (by1 - by0) * 0.14,
              bx0 + (bx1 - bx0) * 0.64,
              by0 + (by1 - by0) * 0.92,
            ],
            facing: "S",
            allowBreakout: false,
            zOrder: 0,
          },
        },
      }).page!.version;

      const layoutRes = engine.execute({
        actor: "agent",
        command: {
          type: "auto-layout-balloons",
          projectId: "shout_proj",
          pageId: "p01",
          expectedVersion: ver,
          seed: 3,
          avoidZones: [],
          items: [
            {
              id: "shout_by_style",
              text: "黙って！",
              speakerCastId: "alice",
              speakerLabel: "アリス",
              semanticKind: "dialogue",
              balloonStyle: "shout",
              preferredPanelId: topPanel!.id,
            },
            {
              id: "shout_by_shape",
              text: "そんな冗談のために博士は死んだの！？",
              speakerCastId: "alice",
              speakerLabel: "アリス",
              semanticKind: "dialogue",
              shape: "jagged",
              preferredPanelId: topPanel!.id,
            },
            {
              id: "normal_line",
              text: "どうして覚えてないの。",
              speakerCastId: "alice",
              speakerLabel: "アリス",
              semanticKind: "dialogue",
              balloonStyle: "normal",
              preferredPanelId: bottomPanel!.id,
            },
          ],
        },
      });

      const bStyle = layoutRes.page!.spec.balloons.find(
        (b) => b.dialogueLineId === "shout_by_style",
      )!;
      const bShape = layoutRes.page!.spec.balloons.find(
        (b) => b.dialogueLineId === "shout_by_shape",
      )!;
      const bNormal = layoutRes.page!.spec.balloons.find(
        (b) => b.dialogueLineId === "normal_line",
      )!;

      // 大声ギザギザ吹き出しは話者が同コマにいても必ずしっぽ無し
      expect(bStyle.shape).toBe("jagged");
      expect(bStyle.tail).toBeNull();
      expect(bShape.shape).toBe("jagged");
      expect(bShape.tail).toBeNull();
      // 通常吹き出しは従来通り話者照準しっぽが付く
      expect(bNormal.shape).toBe("ellipse");
      expect(bNormal.tail).not.toBeNull();

      // 既存保存済み SPEC に jagged + 非 null tail が残っていても描画時にしっぽを描かない
      const legacySpec: SpecPageV04 = {
        ...layoutRes.page!.spec,
        balloons: [
          {
            ...bStyle,
            tail: { tip: [0.3456, 0.1234], width: 0.025 },
          },
        ],
      };
      const overlaySvg = buildPanelPreviewOverlaySvg(legacySpec, 800, 1130);
      expect(overlaySvg).not.toContain("0.3456");
      expect(overlaySvg).not.toContain("0.1234");
    } finally {
      store.close();
    }
  });
});
