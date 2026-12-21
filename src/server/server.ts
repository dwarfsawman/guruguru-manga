/**
 * ADR-002 / ADR-003 / ADR-004 / ADR-007 / ADR-008 `Bun.serve({ routes })` サーバー実装。
 *
 * - `/` / `/assets/app.js` / `/assets/styles.css` で Passive View ＋ Root HSM ブラウザビューワーを配信する。
 * - 人間の GUI と外部エージェントの AOT CLI はすべて `POST /api/commands` を経由して状態を更新する。
 * - `GET /api/projects/:projectId/events` で SSE 更新ストリームを配信する。
 * - Phase 4/5 の生成・監査・SAM3 自動修復・救済 Inpaint・2 段階 SFX・5 層 PSD / PNG / PDF / セリフ出力を提供する。
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { orderPanelsByReadingDirection } from "../shared/dialogueAutoLayout";
import {
  PRINCIPAL_REQUIRED_REFERENCE_ROLES,
  SUPPORTING_REQUIRED_REFERENCE_ROLES,
  type CompiledReferenceEntry,
  type ReferenceRole,
} from "../shared/domain";
import { parseFountain } from "../shared/fountain";
import { extractLayoutFeatures } from "../shared/layoutFeatures";
import {
  buildPanelDemand,
  feasibleLayouts,
  rankLayouts,
  selectDiverseLayouts,
  type RankedLayout,
} from "../shared/layoutMatcher";
import {
  describeScriptMangaLayouts,
  emphasizedSlotForLayout,
  LAYOUT_PRESETS,
  layoutAreaProfile,
  resolveScriptMangaLayout,
} from "../shared/layoutPresets";
import type { MangaVisualScale } from "../shared/mangaTypes";
import {
  detectSharedBoundaries,
  toEditableNameLayout,
} from "../shared/nameLayoutEdit";
import { panelBounds } from "../shared/pageLayout";
import { pageLayoutToSpecV04, specV04ToPageLayout } from "../shared/specV04";
import {
  ArchiveSecurityError,
  exportProjectZipBytes,
  importProjectZip,
  type ZipSecurityLimits,
} from "./archive";
import {
  runHumanRescueMaskInpaint,
  runPanelGenerationAndRepairLoop,
} from "./auditRepairLoop";
import { auditPageLettering, type LetteringAuditMode } from "./letteringAudit";
import {
  CommandEngine,
  CommandValidationError,
  DuplicateConflictError,
  NotFoundError,
  VersionConflictError,
} from "./commandEngine";
import { MangaStore, type MangaStoreOptions } from "./db";
import {
  buildPanelPreviewOverlaySvg,
  exportPagePngBytes,
  exportPagePsdBytes,
  exportProjectDialogueJson,
  exportProjectDialogueTxt,
  exportProjectPdfBytes,
  renderPageSfxAsset,
  resolveCachedProtrusionMasksForPage,
  resolveCompositorBinary,
} from "./exportService";
import { configureFontScanner, listFonts } from "./fonts";
import {
  CastTierGateError,
  formatCastGateIssueRecovery,
  resolveCastAppearanceForVariant,
  resolveProjectAssetPath,
  saveProjectAssetBytes,
} from "./generationPipeline";
import {
  renderSpecPagePreviewPng,
  renderSpecPagePreviewSvg,
} from "./previewRenderer";
import {
  getImageProvider,
  resolveDecisionProvider,
} from "./providers/registry";
import type {
  DecisionModelId,
  DecisionProvider,
  ImageGenerationProvider,
} from "./providers/types";

export interface MangaServerOptions extends MangaStoreOptions {
  port?: number;
  hostname?: string;
  development?: boolean;
  compositorBinPath?: string | null;
  zipLimits?: ZipSecurityLimits;
  defaultImageProvider?: ImageGenerationProvider;
  defaultDecisionProvider?: DecisionProvider;
  secondaryDecisionProvider?: DecisionProvider;
  useFakeProviders?: boolean;
  sseHeartbeatMs?: number;
}

export interface RunningMangaServer {
  readonly server: Bun.Server<undefined>;
  readonly store: MangaStore;
  readonly engine: CommandEngine;
  readonly baseUrl: string;
  stop(closeActiveConnections?: boolean): Promise<void>;
}

const CLIENT_DIR = resolve(import.meta.dir, "..", "client");

function locatePhotocraftCliBinary(): string | null {
  const fromEnv = process.env.PHOTOCRAFT_CLI_BIN;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const defaultWin =
    "C:\\Program Files\\ArtCraft\\PhotoCraft\\photocraft-cli.exe";
  return existsSync(defaultWin) ? defaultWin : null;
}

function summarizeParsedFountain(source: string) {
  const parsed = parseFountain(source);
  const speakerCounts: Record<string, number> = {};
  let totalDialogues = 0;
  let totalActions = 0;
  for (const scene of parsed.doc.scenes) {
    for (const el of scene.elements) {
      if (el.type === "dialogue") {
        totalDialogues += 1;
        speakerCounts[el.speaker] = (speakerCounts[el.speaker] ?? 0) + 1;
      } else if (el.type === "action") {
        totalActions += 1;
      }
    }
  }
  return {
    ...parsed,
    summary: {
      sceneCount: parsed.doc.scenes.length,
      totalActions,
      totalDialogues,
      speakers: Object.entries(speakerCounts)
        .sort((a, b) => b[1] - a[1])
        .map(([speaker, lineCount]) => ({ speaker, lineCount })),
    },
  };
}

function enrichRankedLayout(entry: RankedLayout) {
  const layout = resolveScriptMangaLayout(entry.layoutId);
  const orderedPanels = layout
    ? orderPanelsByReadingDirection(layout.panels, layout.readingDirection).map(
        (panel, idx) => ({
          order: idx + 1,
          panelId: panel.id,
          bounds: panelBounds(panel.shape),
          ...(panel.role ? { role: panel.role } : {}),
        }),
      )
    : [];
  return {
    ...entry,
    orderedPanels,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function buildNotFoundHint(message: string): string {
  if (/^Project\s+/i.test(message)) {
    return 'List existing projects with "bun run cli projects" or create one with "bun run cli create-project".';
  }
  if (/^Page\s+/i.test(message)) {
    return 'Inspect project pages with "bun run cli get-project --project <projectId>" or create one with "bun run cli create-page".';
  }
  if (/^Cast\s+/i.test(message)) {
    return 'Register the cast first with "bun run cli upsert-cast --project <projectId> --id <castId> --name <name> --tier <principal|supporting|mob> --prompt <desc>".';
  }
  if (/^Panel\s+/i.test(message)) {
    return 'Inspect panel IDs on this page with "bun run cli get-page --project <projectId> --page <pageId>".';
  }
  if (/^Slot\s+/i.test(message)) {
    return 'Inspect slots with "bun run cli get-project --project <projectId>" or prepare reference slots with "bun run cli prepare-references".';
  }
  return 'Verify IDs with "bun run cli projects" or "bun run cli get-project --project <projectId>".';
}

function errorResponse(err: unknown): Response {
  if (err instanceof DuplicateConflictError) {
    return jsonResponse(
      {
        ok: false,
        error: err.message,
        code: err.code,
        ...(err.hint ? { hint: err.hint } : {}),
      },
      409,
    );
  }
  if (err instanceof VersionConflictError) {
    return jsonResponse(
      {
        ok: false,
        error: err.message,
        code: "version-conflict",
        pageId: err.pageId,
        expectedVersion: err.expectedVersion,
        currentVersion: err.currentVersion,
        latestPage: err.latestPage,
        hint: `Page "${err.pageId}" is now at version ${err.currentVersion}. Inspect latestPage and retry the command with --expected-version ${err.currentVersion}.`,
      },
      409,
    );
  }
  if (err instanceof CastTierGateError) {
    return jsonResponse(
      {
        ok: false,
        error: err.message,
        code: "cast-tier-gate-failed",
        hint: err.hint,
        recoveryCommands: err.recoveryCommands,
        issues: err.issues.map((issue) => ({
          ...issue,
          ...formatCastGateIssueRecovery(issue, err.projectId),
        })),
      },
      422,
    );
  }
  if (err instanceof CommandValidationError) {
    const firstHint = err.issues.find((issue) => issue.hint)?.hint;
    return jsonResponse(
      {
        ok: false,
        error: err.message,
        code: "validation-error",
        hint:
          firstHint ??
          'Inspect issues[].path, issues[].expected, and issues[].hint, or run "bun run cli workflow --json" / "bun run cli schema" for allowed parameters.',
        issues: err.issues,
      },
      422,
    );
  }
  if (err instanceof ArchiveSecurityError) {
    return jsonResponse(
      {
        ok: false,
        error: err.message,
        code: err.code,
      },
      err.statusCode,
    );
  }
  if (err instanceof NotFoundError) {
    return jsonResponse(
      {
        ok: false,
        error: err.message,
        code: "not-found",
        hint: buildNotFoundHint(err.message),
      },
      404,
    );
  }
  const message = err instanceof Error ? err.message : String(err);
  return jsonResponse(
    {
      ok: false,
      error: message,
      code: "internal-error",
    },
    500,
  );
}

export function startMangaServer(
  options: MangaServerOptions = {},
): RunningMangaServer {
  const store = new MangaStore({
    dbPath: options.dbPath,
    dataDir: options.dataDir,
  });
  configureFontScanner({
    dataDir: store.dataDir,
    cacheStore: store.createFontCacheStore(),
  });

  const engine = new CommandEngine(store);
  const startedAt = new Date().toISOString();
  const hostname = options.hostname ?? "127.0.0.1";
  const port = options.port ?? Number(process.env.PORT ?? 5180);
  const development =
    options.development ?? process.env.NODE_ENV !== "production";
  const sseHeartbeatMs = Math.max(10, options.sseHeartbeatMs ?? 15_000);
  const compositorBinPath = resolveCompositorBinary(options.compositorBinPath);
  const geminiApiKeyConfigured = Boolean(process.env.GEMINI_API_KEY);
  const jevApiKeyConfigured = Boolean(
    process.env.JEV_API_KEY ||
    process.env.TYPESAFE_API_KEY ||
    process.env.OPENROUTER_API_KEY,
  );
  const openRouterApiKeyConfigured = Boolean(process.env.OPENROUTER_API_KEY);
  const useFakeByDefault =
    options.useFakeProviders ??
    (process.env.GURUGURU_USE_FAKE_PROVIDERS === "1" ||
      (!geminiApiKeyConfigured && !jevApiKeyConfigured));
  const defaultDecisionModel: DecisionModelId =
    !geminiApiKeyConfigured && jevApiKeyConfigured
      ? "jev-1.16.0"
      : "gemini-decision-2";

  let cachedClientBundle: string | null = null;
  async function getClientBundleJs(): Promise<string> {
    if (!development && cachedClientBundle !== null) {
      return cachedClientBundle;
    }
    const built = await Bun.build({
      entrypoints: [resolve(CLIENT_DIR, "main.ts")],
      target: "browser",
      format: "esm",
      minify: !development,
    });
    if (!built.success || built.outputs.length === 0) {
      const msg = built.logs.map((l) => l.message).join("; ");
      throw new Error(`Client bundle build failed: ${msg}`);
    }
    const js = await built.outputs[0]!.text();
    if (!development) cachedClientBundle = js;
    return js;
  }

  const pickImageProvider = (providerId?: string): ImageGenerationProvider => {
    if (providerId) return getImageProvider(providerId);
    if (options.defaultImageProvider) return options.defaultImageProvider;
    return getImageProvider(useFakeByDefault ? "fake" : "comfy");
  };

  const pickDecisionProviders = (
    primaryModel: DecisionModelId = defaultDecisionModel,
    secondaryModel: DecisionModelId = primaryModel === "gemini-decision-2"
      ? "jev-1.16.0"
      : "gemini-decision-2",
    forceFake?: boolean,
  ): { primary: DecisionProvider; secondary: DecisionProvider } => {
    const useFake = forceFake ?? useFakeByDefault;
    const primary =
      !forceFake &&
      options.defaultDecisionProvider &&
      options.defaultDecisionProvider.defaultModel === primaryModel
        ? options.defaultDecisionProvider
        : resolveDecisionProvider(primaryModel, useFake);
    const secondary =
      !forceFake &&
      options.secondaryDecisionProvider &&
      options.secondaryDecisionProvider.defaultModel === secondaryModel
        ? options.secondaryDecisionProvider
        : resolveDecisionProvider(secondaryModel, useFake);
    return { primary, secondary };
  };

  const resolveSlotImagesForPage = (projectId: string, pageId: string) => {
    const page = store.getPage(projectId, pageId);
    if (!page) return {};
    const map: Record<string, string> = {};
    for (const panel of page.spec.panels) {
      if (!panel.slotId) continue;
      const active = store
        .listRevisionsForSlot(panel.slotId)
        .find((r) => r.isActive);
      if (active) {
        map[panel.slotId] = active.imagePath;
      }
    }
    return map;
  };

  let activeServer: Bun.Server<undefined> | null = null;
  const activeSseCleanups = new Set<() => void>();

  const server = Bun.serve({
    hostname,
    port,
    development,
    idleTimeout: 255,
    routes: {
      "/": {
        GET: async () => {
          const html = await Bun.file(resolve(CLIENT_DIR, "index.html")).text();
          return new Response(html, {
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        },
      },

      "/assets/styles.css": {
        GET: async () => {
          const css = await Bun.file(resolve(CLIENT_DIR, "styles.css")).text();
          return new Response(css, {
            headers: { "Content-Type": "text/css; charset=utf-8" },
          });
        },
      },

      "/assets/app.js": {
        GET: async () => {
          try {
            const js = await getClientBundleJs();
            return new Response(js, {
              headers: {
                "Content-Type": "application/javascript; charset=utf-8",
              },
            });
          } catch (err) {
            return errorResponse(err);
          }
        },
      },

      "/favicon.svg": {
        GET: async () => {
          return new Response(Bun.file(resolve(CLIENT_DIR, "favicon.svg")), {
            headers: {
              "Content-Type": "image/svg+xml; charset=utf-8",
              "Cache-Control": "public, max-age=3600",
            },
          });
        },
      },

      "/spiral.svg": {
        GET: async () => {
          return new Response(Bun.file(resolve(CLIENT_DIR, "spiral.svg")), {
            headers: {
              "Content-Type": "image/svg+xml; charset=utf-8",
              "Cache-Control": "public, max-age=3600",
            },
          });
        },
      },

      "/favicon.png": {
        GET: async () => {
          return new Response(Bun.file(resolve(CLIENT_DIR, "favicon.png")), {
            headers: {
              "Content-Type": "image/png",
              "Cache-Control": "public, max-age=3600",
            },
          });
        },
      },

      "/favicon.ico": {
        GET: async () => {
          return new Response(Bun.file(resolve(CLIENT_DIR, "favicon.png")), {
            headers: {
              "Content-Type": "image/png",
              "Cache-Control": "public, max-age=3600",
            },
          });
        },
      },

      "/api/health": {
        GET: async () => {
          const photocraftCli = locatePhotocraftCliBinary();
          const comfyBaseUrl = (
            process.env.COMFYUI_BASE_URL ?? "http://127.0.0.1:8188"
          ).replace(/\/+$/, "");
          let comfyUiReachable: boolean;
          try {
            const probe = await fetch(`${comfyBaseUrl}/system_stats`, {
              signal: AbortSignal.timeout(1500),
            });
            comfyUiReachable = probe.ok;
          } catch {
            comfyUiReachable = false;
          }
          const defaultImageProvider =
            options.defaultImageProvider?.id ??
            (useFakeByDefault ? "fake" : "comfy");
          const defaultDecisionProvider =
            options.defaultDecisionProvider?.id ??
            (useFakeByDefault
              ? `fake-decision:${defaultDecisionModel}`
              : defaultDecisionModel === "jev-1.16.0"
                ? "jev-decision"
                : "gemini-decision");
          return jsonResponse({
            ok: true,
            service: "guruguru-manga",
            schemaVersion: "0.4.0",
            bunVersion: Bun.version,
            startedAt,
            features: [
              "smooth-protrusion-halo",
              "composite-project-pk",
              "scoped-panel-audit",
              "small-kana-sfx",
            ],
            compositorAvailable: Boolean(compositorBinPath),
            compositorBinPath: compositorBinPath ?? null,
            photocraftCliAvailable: Boolean(photocraftCli),
            providers: {
              useFakeByDefault,
              defaultImageProvider,
              comfyBaseUrl,
              comfyUiReachable,
              geminiApiKeyConfigured,
              jevApiKeyConfigured,
              openRouterApiKeyConfigured,
              defaultDecisionModel,
              defaultDecisionProvider,
              fallbackBehavior: useFakeByDefault
                ? "Automatic fake provider fallback is active (no live API keys or GURUGURU_USE_FAKE_PROVIDERS=1). Override per call with --provider fake|comfy."
                : "Live ComfyUI + Decision API providers active by default (override with --provider fake for offline runs).",
            },
          });
        },
      },

      "/api/script/parse": {
        POST: async (req) => {
          try {
            const body = (await req.json()) as { fountainSource?: string };
            if (typeof body.fountainSource !== "string") {
              throw new CommandValidationError(
                "fountainSource (string) is required",
              );
            }
            return jsonResponse({
              ok: true,
              ...summarizeParsedFountain(body.fountainSource),
            });
          } catch (err) {
            return errorResponse(err);
          }
        },
      },

      "/api/layouts/match": {
        POST: async (req) => {
          try {
            const body = (await req.json()) as {
              demands?: Array<{
                visualScale?: MangaVisualScale;
                totalCharacters?: number;
                balloonCount?: number;
                maxBalloonCharacters?: number;
                preferredAspect?: "wide" | "tall" | "square" | "any";
                requiredRole?: "figure";
                protrusionEdges?: Array<"top" | "right" | "bottom" | "left">;
                preferDiagonal?: boolean;
              }>;
              preferDiagonal?: boolean;
              previousLayoutId?: string;
              recentLayoutIds?: string[];
              count?: number;
            };
            if (!Array.isArray(body.demands) || body.demands.length === 0) {
              throw new CommandValidationError(
                "demands must be a non-empty array of panel demand entries (1..6)",
              );
            }
            const panelDemands = body.demands.map((d) =>
              buildPanelDemand({
                visualScale: d.visualScale ?? "medium",
                totalCharacters: Math.max(
                  0,
                  Math.round(d.totalCharacters ?? 0),
                ),
                balloonCount: Math.max(0, Math.round(d.balloonCount ?? 0)),
                ...(d.maxBalloonCharacters !== undefined
                  ? {
                      maxBalloonCharacters: Math.max(
                        0,
                        Math.round(d.maxBalloonCharacters),
                      ),
                    }
                  : {}),
                ...(d.preferredAspect
                  ? { preferredAspect: d.preferredAspect }
                  : {}),
                ...(d.requiredRole ? { requiredRole: d.requiredRole } : {}),
                ...(Array.isArray(d.protrusionEdges) &&
                d.protrusionEdges.length > 0
                  ? { protrusionEdges: d.protrusionEdges }
                  : {}),
                ...(d.preferDiagonal || body.preferDiagonal
                  ? { preferDiagonal: true }
                  : {}),
              }),
            );
            const ctx = {
              ...(body.previousLayoutId
                ? { previousLayoutId: body.previousLayoutId }
                : {}),
              ...(body.recentLayoutIds
                ? { recentLayoutIds: body.recentLayoutIds }
                : {}),
            };
            const allRanked = rankLayouts(panelDemands, ctx);
            const feasible = feasibleLayouts(panelDemands, ctx);
            const count = Math.min(10, Math.max(1, body.count ?? 3));
            const selected = selectDiverseLayouts(feasible, { count }).map(
              enrichRankedLayout,
            );
            const fallbackBest =
              selected.length === 0 && allRanked[0]
                ? enrichRankedLayout(allRanked[0])
                : null;
            return jsonResponse({
              ok: true,
              panelCount: panelDemands.length,
              feasibleCount: feasible.length,
              selected,
              ...(fallbackBest ? { fallbackBest } : {}),
              allRanked: allRanked.slice(0, 8).map(enrichRankedLayout),
            });
          } catch (err) {
            return errorResponse(err);
          }
        },
      },

      "/api/fonts": {
        GET: () => jsonResponse({ ok: true, fonts: listFonts() }),
      },

      "/api/presets": {
        GET: (req) => {
          const url = new URL(req.url);
          const panelCountRaw = url.searchParams.get("panelCount");
          let panelCountFilter: number | null = null;
          if (panelCountRaw !== null && panelCountRaw.trim() !== "") {
            const parsed = Number.parseInt(panelCountRaw, 10);
            if (!Number.isInteger(parsed) || parsed < 1 || parsed > 6) {
              return errorResponse(
                new CommandValidationError(
                  `Invalid panelCount query "${panelCountRaw}" (expected integer 1..6)`,
                  [
                    {
                      code: "invalid-query",
                      path: "panelCount",
                      expected: ["1", "2", "3", "4", "5", "6"],
                      received: panelCountRaw,
                      message: `panelCount must be an integer between 1 and 6`,
                      hint: 'Pass ?panelCount=1..6 (or CLI "--panel-count <1..6>"), or omit it to list all presets.',
                    },
                  ],
                ),
              );
            }
            panelCountFilter = parsed;
          }

          const filtered =
            panelCountFilter === null
              ? LAYOUT_PRESETS
              : LAYOUT_PRESETS.filter(
                  (preset) => preset.layout.panels.length === panelCountFilter,
                );

          return jsonResponse({
            ok: true,
            ...(panelCountFilter !== null ? { panelCountFilter } : {}),
            presets: filtered.map((preset) => {
              const descriptor = describeScriptMangaLayouts([preset.id])[0];
              const emphasizedIdx = emphasizedSlotForLayout(
                preset.id,
                preset.layout,
              );
              const areaProfile = (layoutAreaProfile(preset.id) ?? []).map(
                (share) => Number(share.toFixed(4)),
              );
              const orderedPanels = orderPanelsByReadingDirection(
                preset.layout.panels,
                preset.layout.readingDirection,
              ).map((panel, idx) => {
                const bounds = panelBounds(panel.shape);
                const w = Math.max(0, bounds[2] - bounds[0]);
                const h = Math.max(1e-6, bounds[3] - bounds[1]);
                return {
                  order: idx + 1,
                  panelId: panel.id,
                  bounds,
                  aspectRatio: Number((w / h).toFixed(3)),
                  ...(panel.role ? { role: panel.role } : {}),
                };
              });
              const hasBleed = preset.layout.panels.some((panel) => {
                const [x1, y1, x2, y2] = panelBounds(panel.shape);
                return (
                  x1 < 0 || y1 < 0 || x2 > 1 || y2 > preset.layout.page.height
                );
              });

              const features = extractLayoutFeatures(preset.id, preset.layout);
              return {
                id: preset.id,
                name: preset.name,
                panelCount: preset.layout.panels.length,
                description: descriptor?.description ?? preset.name,
                emphasizedSlotOrder:
                  emphasizedIdx !== null ? emphasizedIdx + 1 : null,
                figureSlotOrder: descriptor?.figureSlot ?? null,
                hasBleed,
                hasDiagonal: features.hasDiagonal,
                areaProfile,
                orderedPanels,
                spec: pageLayoutToSpecV04(preset.layout, {
                  title: preset.name,
                }),
              };
            }),
          });
        },
      },

      "/api/commands": {
        POST: async (req) => {
          try {
            const payload = await req.json();
            const outcome = engine.execute(payload);
            return jsonResponse({ ok: true, outcome });
          } catch (err) {
            return errorResponse(err);
          }
        },
      },

      "/api/projects": {
        GET: () => jsonResponse({ ok: true, projects: store.listProjects() }),
      },

      "/api/projects/import-zip": {
        POST: async (req) => {
          try {
            const url = new URL(req.url);
            const overrideProjectId =
              url.searchParams.get("projectId") || undefined;
            const bytes = new Uint8Array(await req.arrayBuffer());
            const project = await importProjectZip(store, bytes, {
              overrideProjectId,
              limits: options.zipLimits,
            });
            return jsonResponse({ ok: true, project }, 201);
          } catch (err) {
            return errorResponse(err);
          }
        },
      },

      "/api/projects/:projectId": {
        GET: (req) => {
          const snapshot = store.getProjectSnapshot(req.params.projectId);
          if (!snapshot) {
            return errorResponse(
              new NotFoundError(
                `Project "${req.params.projectId}" was not found`,
              ),
            );
          }
          return jsonResponse({ ok: true, snapshot });
        },
      },

      "/api/projects/:projectId/script/parsed": {
        GET: (req) => {
          const project = store.getProject(req.params.projectId);
          if (!project) {
            return errorResponse(
              new NotFoundError(
                `Project "${req.params.projectId}" was not found`,
              ),
            );
          }
          return jsonResponse({
            ok: true,
            projectId: project.id,
            ...summarizeParsedFountain(project.fountainSource),
          });
        },
      },

      "/api/projects/:projectId/references/prepare": {
        POST: async (req) => {
          try {
            const { projectId } = req.params;
            const project = store.getProject(projectId);
            if (!project) {
              throw new NotFoundError(`Project "${projectId}" was not found`);
            }
            const body = (await req.json().catch(() => ({}))) as {
              castId?: string | null;
              variantId?: string;
              role?: ReferenceRole;
              roles?: ReferenceRole[];
              tag?: string | null;
              prompt?: string;
              imageProvider?: string;
              pngBase64?: string;
              seed?: number;
            };
            const castId = body.castId?.trim() || null;
            const variantId = body.variantId?.trim() || "base";
            const tag = body.tag?.trim() || null;

            let roles: ReferenceRole[] = [];
            if (Array.isArray(body.roles) && body.roles.length > 0) {
              roles = body.roles;
            } else if (body.role) {
              roles = [body.role];
            } else if (castId) {
              const cast = project.casts.find((c) => c.id === castId);
              if (!cast) {
                throw new NotFoundError(
                  `Cast "${castId}" was not found in project "${projectId}". Register it first via upsert-cast.`,
                );
              }
              if (cast.tier === "mob") {
                return jsonResponse({
                  ok: true,
                  projectId,
                  castId,
                  variantId,
                  skipped:
                    "Mob tier casts only require appearancePrompt and need no reference image sheets.",
                  prepared: [],
                });
              }
              roles =
                cast.tier === "principal"
                  ? [...PRINCIPAL_REQUIRED_REFERENCE_ROLES]
                  : [...SUPPORTING_REQUIRED_REFERENCE_ROLES];
            } else {
              throw new CommandValidationError(
                "Specify either castId (auto-expands required tier roles) or explicit role/roles.",
              );
            }

            const castDef = castId
              ? project.casts.find((c) => c.id === castId)
              : undefined;
            const provider = pickImageProvider(body.imageProvider);
            const providedBytes = body.pngBase64
              ? Uint8Array.from(Buffer.from(body.pngBase64, "base64"))
              : null;
            const baseSeed = body.seed ?? 5000;
            const prepared: Array<{
              slotId: string;
              role: ReferenceRole;
              castId: string | null;
              variantId: string;
              tag: string | null;
              revisionId: string;
              imagePath: string;
              providerId: string;
              appliedReferenceSlotIds: string[];
            }> = [];

            let anchorCastRef: CompiledReferenceEntry | null = null;

            const buildReferencePrompt = (role: ReferenceRole): string => {
              const customOverride = body.prompt?.trim();
              if (castDef) {
                const resolvedCastDesc = resolveCastAppearanceForVariant(
                  castDef.appearancePrompt,
                  variantId,
                );
                const charDesc = customOverride
                  ? resolvedCastDesc
                    ? `${resolvedCastDesc}; ${customOverride}`
                    : customOverride
                  : resolvedCastDesc || castDef.name;
                switch (role) {
                  case "front_face":
                    return `single close-up front-facing portrait of character (${charDesc}), neutral clear lighting on plain pure white studio background, Japanese seinen sci-fi manga ink illustration, absolutely no text, no labels, no grid, no multiple views, pure artwork only`;
                  case "full_body":
                    return `single full-body standing figure head to toe facing forward (${charDesc}), plain pure white studio background, Japanese seinen sci-fi manga ink illustration, absolutely no text, no labels, no turnaround grid, pure artwork only`;
                  case "turnaround_front":
                    return `single full-body standing figure seen directly from the front, head to toe (${charDesc}), plain pure white studio background, Japanese seinen sci-fi manga ink illustration, absolutely no text, no labels, no multiple poses, pure artwork only`;
                  case "turnaround_side":
                    return `single full-body standing figure seen from strict 90-degree side profile, head to toe (${charDesc}), plain pure white studio background, Japanese seinen sci-fi manga ink illustration, absolutely no text, no labels, no multiple poses, pure artwork only`;
                  case "turnaround_back":
                    return `single full-body standing figure seen directly from behind, rear view head to toe (${charDesc}), plain pure white studio background, Japanese seinen sci-fi manga ink illustration, absolutely no text, no labels, no multiple poses, pure artwork only`;
                  case "expressions":
                    return `expressive head-and-shoulders bust portrait showing intense determined expression (${charDesc}), plain pure white studio background, Japanese seinen sci-fi manga ink illustration, absolutely no text, no labels, no captions, pure artwork only`;
                  default:
                    return `manga reference illustration of ${charDesc}, plain clean background, absolutely no text, no labels, pure artwork only`;
                }
              }
              if (customOverride) {
                return `${customOverride}, clean Japanese seinen sci-fi manga illustration, absolutely no text, no typography, no labels, no speech bubbles, pure artwork only`;
              }
              return `Japanese seinen sci-fi manga ${role} artwork (${tag ?? "default"}), crisp black ink lineart, absolutely no text, no labels, no speech bubbles, pure artwork only`;
            };

            const canvasForRole = (role: ReferenceRole) => {
              if (role === "background_anchor") {
                return { widthPx: 1024, heightPx: 768 };
              }
              if (role === "style" || role === "prop") {
                return { widthPx: 640, heightPx: 640 };
              }
              if (role === "front_face" || role === "expressions") {
                return { widthPx: 768, heightPx: 768 };
              }
              return { widthPx: 768, heightPx: 1024 };
            };

            for (let idx = 0; idx < roles.length; idx += 1) {
              const role = roles[idx]!;
              const ensured = engine.execute({
                actor: "agent",
                command: {
                  type: "ensure-reference-slot",
                  projectId,
                  role,
                  castId,
                  variantId,
                  tag,
                },
              });
              const slot = ensured.slot!;

              const refEntries: CompiledReferenceEntry[] = [];
              let pngBytes: Uint8Array;
              if (providedBytes) {
                const isPngHeader =
                  providedBytes.byteLength >= 8 &&
                  providedBytes[0] === 0x89 &&
                  providedBytes[1] === 0x50 &&
                  providedBytes[2] === 0x4e &&
                  providedBytes[3] === 0x47 &&
                  providedBytes[4] === 0x0d &&
                  providedBytes[5] === 0x0a &&
                  providedBytes[6] === 0x1a &&
                  providedBytes[7] === 0x0a;
                if (isPngHeader) {
                  pngBytes = providedBytes;
                } else {
                  try {
                    pngBytes = await new Bun.Image(providedBytes)
                      .png({ compressionLevel: 6 })
                      .bytes();
                  } catch {
                    pngBytes = providedBytes;
                  }
                }
              } else {
                const facing =
                  role === "turnaround_back"
                    ? "N"
                    : role === "turnaround_side"
                      ? "E"
                      : "S";
                const promptText = buildReferencePrompt(role);
                // Chain only the first view of THIS cast variant into its remaining views (never inject unrelated style scenes!)
                if (castId && anchorCastRef) {
                  refEntries.push(anchorCastRef);
                }
                const canvas = canvasForRole(role);
                const artifact = await provider.generatePanelBBox({
                  slotId: slot.id,
                  prompt: promptText,
                  canvas,
                  references: refEntries,
                  pawns: castId
                    ? [
                        {
                          pawnId: `ref_${castId}_${role}`,
                          castId,
                          facing,
                          normalizedBBox: [0.18, 0.08, 0.82, 0.94],
                          pixelBBox: [
                            Math.round(canvas.widthPx * 0.18),
                            Math.round(canvas.heightPx * 0.08),
                            Math.round(canvas.widthPx * 0.82),
                            Math.round(canvas.heightPx * 0.94),
                          ],
                        },
                      ]
                    : [],
                  seed: baseSeed + idx,
                });
                pngBytes = artifact.pngBytes;
              }

              const safeKey = [castId ?? "env", variantId, role, tag ?? ""]
                .filter(Boolean)
                .join("_")
                .replace(/[^a-zA-Z0-9_-]/g, "_");
              const imagePath = await saveProjectAssetBytes(
                store,
                projectId,
                `refs/${safeKey}_${slot.id}.png`,
                pngBytes,
              );
              const rec = engine.execute({
                actor: "agent",
                command: {
                  type: "record-revision",
                  projectId,
                  slotId: slot.id,
                  parentId: null,
                  kind: "txt2img",
                  imagePath,
                  maskPath: null,
                  auditScore: 0.95,
                },
              });
              engine.execute({
                actor: "agent",
                command: {
                  type: "update-slot-status",
                  projectId,
                  slotId: slot.id,
                  status: "approved",
                },
              });
              if (castId && !anchorCastRef && rec.revision) {
                anchorCastRef = {
                  slotId: slot.id,
                  revisionId: rec.revision.id,
                  imagePath,
                  category: "cast",
                  castId,
                  role,
                };
              }
              prepared.push({
                slotId: slot.id,
                role,
                castId,
                variantId,
                tag,
                revisionId: rec.revision!.id,
                imagePath,
                providerId: providedBytes ? "uploaded" : provider.id,
                appliedReferenceSlotIds: refEntries.map((r) => r.slotId),
              });
            }

            return jsonResponse({
              ok: true,
              projectId,
              prepared,
            });
          } catch (err) {
            return errorResponse(err);
          }
        },
      },

      "/api/projects/:projectId/commands": {
        GET: (req) => {
          const url = new URL(req.url);
          const limit = Math.min(
            1000,
            Math.max(1, Number(url.searchParams.get("limit") || 100)),
          );
          if (!store.getProject(req.params.projectId)) {
            return errorResponse(
              new NotFoundError(
                `Project "${req.params.projectId}" was not found`,
              ),
            );
          }
          return jsonResponse({
            ok: true,
            commands: store.listCommandLogs(req.params.projectId, limit),
          });
        },
      },

      "/api/projects/:projectId/decision-comparisons": {
        GET: (req) => {
          const { projectId } = req.params;
          if (!store.getProject(projectId)) {
            return errorResponse(
              new NotFoundError(`Project "${projectId}" was not found`),
            );
          }
          const url = new URL(req.url);
          const limit = Math.min(
            500,
            Math.max(1, Number(url.searchParams.get("limit") || 100)),
          );
          return jsonResponse({
            ok: true,
            comparisons: store.listDecisionComparisons(projectId, limit),
          });
        },
      },

      "/api/projects/:projectId/events": {
        GET: (req) => {
          const { projectId } = req.params;
          if (!store.getProject(projectId)) {
            return errorResponse(
              new NotFoundError(`Project "${projectId}" was not found`),
            );
          }
          activeServer?.timeout(req, 0);
          let unsubscribe: (() => void) | null = null;
          let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
          let cleanedUp = false;
          const cleanup = () => {
            if (cleanedUp) return;
            cleanedUp = true;
            activeSseCleanups.delete(cleanup);
            if (heartbeatTimer) {
              clearInterval(heartbeatTimer);
              heartbeatTimer = null;
            }
            unsubscribe?.();
            unsubscribe = null;
          };
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              activeSseCleanups.add(cleanup);
              controller.enqueue(
                encoder.encode(
                  `event: connected\ndata: ${JSON.stringify({ projectId })}\n\n`,
                ),
              );
              unsubscribe = engine.subscribeProjectEvents(projectId, (ev) => {
                try {
                  controller.enqueue(
                    encoder.encode(
                      `id: ${ev.eventId}\nevent: command\ndata: ${JSON.stringify(ev)}\n\n`,
                    ),
                  );
                } catch {
                  cleanup();
                }
              });
              heartbeatTimer = setInterval(() => {
                try {
                  controller.enqueue(encoder.encode(": keepalive\n\n"));
                } catch {
                  cleanup();
                }
              }, sseHeartbeatMs);
              heartbeatTimer.unref?.();
              req.signal.addEventListener("abort", () => {
                cleanup();
                try {
                  controller.close();
                } catch {
                  // 既に閉じている場合は無視
                }
              });
            },
            cancel() {
              cleanup();
            },
          });
          return new Response(stream, {
            headers: {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache, no-transform",
              Connection: "keep-alive",
            },
          });
        },
      },

      "/api/projects/:projectId/archive.zip": {
        GET: async (req) => {
          try {
            const { projectId } = req.params;
            if (!store.getProject(projectId)) {
              throw new NotFoundError(`Project "${projectId}" was not found`);
            }
            const bytes = await exportProjectZipBytes(store, projectId);
            return new Response(Buffer.from(bytes), {
              headers: {
                "Content-Type": "application/zip",
                "Content-Disposition": `attachment; filename="${projectId}.guruguru-manga.zip"`,
              },
            });
          } catch (err) {
            return errorResponse(err);
          }
        },
      },

      "/api/projects/:projectId/export.pdf": {
        GET: async (req) => {
          try {
            const { projectId } = req.params;
            const url = new URL(req.url);
            const widthPx = url.searchParams.get("width")
              ? Number(url.searchParams.get("width"))
              : undefined;
            const toneRaw = url.searchParams.get("tone");
            const toneMode =
              toneRaw === "grayscale" || toneRaw === "halftone"
                ? toneRaw
                : "color";
            const providerParam = url.searchParams.get("provider") || undefined;
            const pdfBytes = await exportProjectPdfBytes(
              {
                store,
                imageProvider: pickImageProvider(providerParam),
                compositorBinPath,
              },
              {
                projectId,
                ...(widthPx ? { widthPx } : {}),
                toneMode,
              },
            );
            return new Response(Buffer.from(pdfBytes), {
              headers: {
                "Content-Type": "application/pdf",
                "Content-Disposition": `attachment; filename="${projectId}.pdf"`,
              },
            });
          } catch (err) {
            return errorResponse(err);
          }
        },
      },

      "/api/projects/:projectId/export/dialogue.txt": {
        GET: (req) => {
          try {
            const txt = exportProjectDialogueTxt(store, req.params.projectId);
            return new Response(txt, {
              headers: {
                "Content-Type": "text/plain; charset=utf-8",
                "Content-Disposition": `attachment; filename="${req.params.projectId}-dialogue.txt"`,
              },
            });
          } catch (err) {
            return errorResponse(err);
          }
        },
      },

      "/api/projects/:projectId/export/dialogue.json": {
        GET: (req) => {
          try {
            const payload = exportProjectDialogueJson(
              store,
              req.params.projectId,
            );
            return jsonResponse(payload);
          } catch (err) {
            return errorResponse(err);
          }
        },
      },

      "/api/projects/:projectId/pages/:pageId": {
        GET: (req) => {
          const page = store.getPage(req.params.projectId, req.params.pageId);
          if (!page) {
            return errorResponse(
              new NotFoundError(`Page "${req.params.pageId}" was not found`),
            );
          }
          const storedFaceAvoidZones: Array<{
            x: number;
            y: number;
            width: number;
            height: number;
            label?: string;
          }> = [];
          for (const panel of page.spec.panels) {
            if (!panel.slotId) continue;
            const zones = store.getSetting<
              Array<{
                x: number;
                y: number;
                width: number;
                height: number;
                label?: string;
              }>
            >(`panelFaceAvoidZones:${panel.slotId}`);
            if (Array.isArray(zones)) {
              storedFaceAvoidZones.push(...zones);
            }
          }
          const sharedBoundaries = detectSharedBoundaries(
            toEditableNameLayout(specV04ToPageLayout(page.spec)),
          ).map((b) => ({
            id: b.id,
            center: b.center,
            start: b.start,
            end: b.end,
            normal: b.normal,
            gutterWidth: b.gutterWidth,
          }));
          return jsonResponse({
            ok: true,
            page,
            storedFaceAvoidZones,
            sharedBoundaries,
          });
        },
      },

      "/api/projects/:projectId/pages/:pageId/preview.svg": {
        GET: (req) => {
          const page = store.getPage(req.params.projectId, req.params.pageId);
          if (!page) {
            return errorResponse(
              new NotFoundError(`Page "${req.params.pageId}" was not found`),
            );
          }
          const url = new URL(req.url);
          const widthPx = Math.min(
            2048,
            Math.max(128, Number(url.searchParams.get("width") || 720)),
          );
          const svg = renderSpecPagePreviewSvg(page.spec, widthPx);
          return new Response(svg, {
            headers: { "Content-Type": "image/svg+xml; charset=utf-8" },
          });
        },
      },

      "/api/projects/:projectId/pages/:pageId/preview.png": {
        GET: async (req) => {
          try {
            const { projectId, pageId } = req.params;
            const page = store.getPage(projectId, pageId);
            if (!page) {
              throw new NotFoundError(`Page "${pageId}" was not found`);
            }
            const url = new URL(req.url);
            const widthPx = Math.min(
              2048,
              Math.max(128, Number(url.searchParams.get("width") || 640)),
            );
            const heightPx = Math.max(
              64,
              Math.round(widthPx * page.spec.page.height),
            );
            const drawWireframe = url.searchParams.get("wireframe") !== "0";
            const protrusionMasks = resolveCachedProtrusionMasksForPage(
              store,
              projectId,
              page.spec,
              widthPx,
            );
            const png = await renderSpecPagePreviewPng(page.spec, {
              widthPx,
              compositorBinPath,
              slotImages: resolveSlotImagesForPage(projectId, pageId),
              protrusionMasks,
              overlaySvg: buildPanelPreviewOverlaySvg(
                page.spec,
                widthPx,
                heightPx,
                { includePanelBadges: drawWireframe },
              ),
              drawWireframe,
            });
            return new Response(Buffer.from(png), {
              headers: { "Content-Type": "image/png" },
            });
          } catch (err) {
            return errorResponse(err);
          }
        },
      },

      "/api/projects/:projectId/pages/:pageId/export.png": {
        GET: async (req) => {
          try {
            const { projectId, pageId } = req.params;
            const url = new URL(req.url);
            const widthPx = url.searchParams.get("width")
              ? Number(url.searchParams.get("width"))
              : 1200;
            const toneRaw = url.searchParams.get("tone");
            const toneMode =
              toneRaw === "grayscale" || toneRaw === "halftone"
                ? toneRaw
                : "color";
            const providerParam = url.searchParams.get("provider") || undefined;
            const png = await exportPagePngBytes(
              {
                store,
                imageProvider: pickImageProvider(providerParam),
                compositorBinPath,
              },
              { projectId, pageId, widthPx, toneMode },
            );
            return new Response(Buffer.from(png), {
              headers: {
                "Content-Type": "image/png",
                "Content-Disposition": `attachment; filename="${pageId}.png"`,
              },
            });
          } catch (err) {
            return errorResponse(err);
          }
        },
      },

      "/api/projects/:projectId/pages/:pageId/export.psd": {
        GET: async (req) => {
          try {
            const { projectId, pageId } = req.params;
            const url = new URL(req.url);
            const dpiParam = Number(url.searchParams.get("dpi") || 350);
            const dpi: 350 | 600 = dpiParam === 600 ? 600 : 350;
            const widthPx = url.searchParams.get("width")
              ? Number(url.searchParams.get("width"))
              : undefined;
            const toneRaw = url.searchParams.get("tone");
            const toneMode =
              toneRaw === "grayscale" || toneRaw === "halftone"
                ? toneRaw
                : "color";
            const providerParam = url.searchParams.get("provider") || undefined;
            const exported = await exportPagePsdBytes(
              {
                store,
                imageProvider: pickImageProvider(providerParam),
                compositorBinPath,
              },
              {
                projectId,
                pageId,
                dpi,
                ...(widthPx ? { widthPx } : {}),
                toneMode,
              },
            );
            return new Response(Buffer.from(exported.psdBytes), {
              headers: {
                "Content-Type": "image/vnd.adobe.photoshop",
                "Content-Disposition": `attachment; filename="${pageId}_${dpi}dpi.psd"`,
              },
            });
          } catch (err) {
            return errorResponse(err);
          }
        },
      },

      "/api/projects/:projectId/pages/:pageId/audit-lettering": {
        POST: async (req) => {
          try {
            const { projectId, pageId } = req.params;
            const body = (await req.json().catch(() => ({}))) as {
              panelId?: string;
              mode?: LetteringAuditMode;
              widthPx?: number;
              decisionModel?: DecisionModelId;
              secondaryDecisionModel?: DecisionModelId;
              compare?: boolean;
              imageProvider?: string;
              useFakeDecision?: boolean;
            };
            const mode: LetteringAuditMode =
              body.mode === "all" ? "all" : "gated";
            const primaryModel = body.decisionModel ?? defaultDecisionModel;
            const secondaryModel =
              body.secondaryDecisionModel ??
              (primaryModel === "gemini-decision-2"
                ? "jev-1.16.0"
                : "gemini-decision-2");
            const { primary, secondary } = pickDecisionProviders(
              primaryModel,
              secondaryModel,
              body.useFakeDecision,
            );
            const report = await auditPageLettering(
              {
                store,
                imageProvider: pickImageProvider(body.imageProvider),
                primaryDecisionProvider: primary,
                secondaryDecisionProvider: secondary,
                compositorBinPath,
              },
              {
                projectId,
                pageId,
                ...(body.panelId ? { panelId: body.panelId } : {}),
                mode,
                ...(body.widthPx ? { widthPx: body.widthPx } : {}),
                decisionModel: primaryModel,
                secondaryDecisionModel: secondaryModel,
                compare: Boolean(body.compare),
              },
            );
            return jsonResponse({ ok: true, ...report });
          } catch (err) {
            return errorResponse(err);
          }
        },
      },

      "/api/projects/:projectId/pages/:pageId/panels/:panelId/generate": {
        POST: async (req) => {
          try {
            const { projectId, pageId, panelId } = req.params;
            const body = (await req.json().catch(() => ({}))) as {
              decisionModel?: DecisionModelId;
              secondaryDecisionModel?: DecisionModelId;
              compare?: boolean;
              candidates?: number;
              imageProvider?: string;
              baseSeed?: number;
              useFakeDecision?: boolean;
            };
            const primaryModel = body.decisionModel ?? defaultDecisionModel;
            const secondaryModel =
              body.secondaryDecisionModel ??
              (primaryModel === "gemini-decision-2"
                ? "jev-1.16.0"
                : "gemini-decision-2");
            const { primary, secondary } = pickDecisionProviders(
              primaryModel,
              secondaryModel,
              body.useFakeDecision,
            );

            const report = await runPanelGenerationAndRepairLoop(
              {
                store,
                engine,
                imageProvider: pickImageProvider(body.imageProvider),
                primaryDecisionProvider: primary,
                secondaryDecisionProvider: secondary,
              },
              {
                projectId,
                pageId,
                panelId,
                decisionModel: primaryModel,
                secondaryDecisionModel: secondaryModel,
                compare: Boolean(body.compare),
                candidates: body.candidates ?? 1,
                ...(body.baseSeed !== undefined
                  ? { baseSeed: body.baseSeed }
                  : {}),
              },
            );
            return jsonResponse({ ok: true, ...report });
          } catch (err) {
            return errorResponse(err);
          }
        },
      },

      "/api/projects/:projectId/pages/:pageId/panels/:panelId/rescue-inpaint": {
        POST: async (req) => {
          try {
            const { projectId, pageId, panelId } = req.params;
            const body = (await req.json()) as {
              instruction?: string;
              maskPngBase64?: string;
              decisionModel?: DecisionModelId;
              imageProvider?: string;
              seed?: number;
            };
            if (!body.maskPngBase64) {
              throw new CommandValidationError(
                "maskPngBase64 is required for rescue-inpaint",
              );
            }
            const maskBytes = Uint8Array.from(
              Buffer.from(body.maskPngBase64, "base64"),
            );
            const model = body.decisionModel ?? defaultDecisionModel;
            const { primary } = pickDecisionProviders(model);
            const result = await runHumanRescueMaskInpaint(
              {
                store,
                engine,
                imageProvider: pickImageProvider(body.imageProvider),
                primaryDecisionProvider: primary,
              },
              {
                projectId,
                pageId,
                panelId,
                maskPngBytes: maskBytes,
                instruction: body.instruction ?? "Refine masked region",
                decisionModel: model,
                ...(body.seed !== undefined ? { seed: body.seed } : {}),
              },
            );
            return jsonResponse({ ok: true, ...result });
          } catch (err) {
            return errorResponse(err);
          }
        },
      },

      "/api/projects/:projectId/pages/:pageId/sfx/:sfxId/render": {
        POST: async (req) => {
          try {
            const { projectId, pageId, sfxId } = req.params;
            const body = (await req.json().catch(() => ({}))) as {
              stage?: "draft" | "clean";
              imageProvider?: string;
              seed?: number;
            };
            const result = await renderPageSfxAsset(
              {
                store,
                engine,
                imageProvider: pickImageProvider(body.imageProvider),
                compositorBinPath,
              },
              {
                projectId,
                pageId,
                sfxId,
                ...(body.stage ? { stage: body.stage } : {}),
                ...(body.seed !== undefined ? { seed: body.seed } : {}),
              },
            );
            return jsonResponse({
              ok: true,
              assetPath: result.assetPath,
              stage: result.stage,
              byteLength: result.bytes.byteLength,
              pageVersion: result.pageVersion,
            });
          } catch (err) {
            return errorResponse(err);
          }
        },
      },
    },

    async fetch(req) {
      // Serve self-hosted client fonts safely: /fonts/<file>.woff2
      const url = new URL(req.url);
      const fontMatch = url.pathname.match(
        /^\/fonts\/([a-zA-Z0-9._-]+\.woff2)$/,
      );
      if (req.method === "GET" && fontMatch) {
        const fontFile = fontMatch[1]!;
        if (!fontFile.includes("..")) {
          const fontsRoot = resolve(CLIENT_DIR, "fonts");
          const fontPath = resolve(fontsRoot, fontFile);
          if (fontPath.startsWith(fontsRoot) && existsSync(fontPath)) {
            return new Response(Bun.file(fontPath), {
              headers: {
                "Content-Type": "font/woff2",
                "Cache-Control": "public, max-age=31536000, immutable",
              },
            });
          }
        }
        return errorResponse(new NotFoundError("Font not found"));
      }
      // Serve project-scoped static image assets safely: /api/projects/:projectId/assets/<relPath>
      const match = url.pathname.match(
        /^\/api\/projects\/([^/]+)\/assets\/(.+)$/,
      );
      if (req.method === "GET" && match) {
        const projectId = decodeURIComponent(match[1]!);
        const relPath = decodeURIComponent(match[2]!);
        const fullPath = resolveProjectAssetPath(store, projectId, relPath);
        if (!fullPath) {
          return errorResponse(new NotFoundError("Asset not found"));
        }
        return new Response(Bun.file(fullPath), {
          headers: { "Content-Type": "image/png" },
        });
      }
      return jsonResponse(
        { ok: false, error: "Route not found", code: "not-found" },
        404,
      );
    },
  });

  activeServer = server;
  const baseUrl = `http://${server.hostname}:${server.port}`;

  return {
    server,
    store,
    engine,
    baseUrl,
    async stop(closeActiveConnections = true) {
      for (const cleanup of [...activeSseCleanups]) {
        cleanup();
      }
      await server.stop(closeActiveConnections);
      configureFontScanner({});
      store.close();
    },
  };
}
