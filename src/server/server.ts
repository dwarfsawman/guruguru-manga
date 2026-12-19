/**
 * ADR-002 / ADR-004 `Bun.serve({ routes })` サーバー実装。
 *
 * - 人間の GUI と外部エージェントの AOT CLI はすべて `POST /api/commands` を経由して状態を更新する。
 * - `GET /api/projects/:projectId/events` で SSE 更新ストリームを配信する（Phase 3 Root HSM の保留キュー連携先）。
 * - `GET /api/projects/:projectId/pages/:pageId/preview.png` (`.svg`) で空間配置確認用 `render-preview` を提供する。
 * - `GET /api/projects/:projectId/archive.zip` / `POST /api/projects/import-zip` で検証付き `Bun.Archive` ZIP 入出力を提供する。
 */
import { LAYOUT_PRESETS } from "../shared/layoutPresets";
import { pageLayoutToSpecV04 } from "../shared/specV04";
import {
  ArchiveSecurityError,
  exportProjectZipBytes,
  importProjectZip,
  type ZipSecurityLimits,
} from "./archive";
import {
  CommandEngine,
  CommandValidationError,
  NotFoundError,
  VersionConflictError,
} from "./commandEngine";
import { MangaStore, type MangaStoreOptions } from "./db";
import { configureFontScanner, listFonts } from "./fonts";
import {
  renderSpecPagePreviewPng,
  renderSpecPagePreviewSvg,
} from "./previewRenderer";

export interface MangaServerOptions extends MangaStoreOptions {
  port?: number;
  hostname?: string;
  development?: boolean;
  compositorBinPath?: string | null;
  zipLimits?: ZipSecurityLimits;
}

export interface RunningMangaServer {
  readonly server: Bun.Server<undefined>;
  readonly store: MangaStore;
  readonly engine: CommandEngine;
  readonly baseUrl: string;
  stop(closeActiveConnections?: boolean): Promise<void>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function errorResponse(err: unknown): Response {
  if (err instanceof VersionConflictError) {
    return jsonResponse(
      {
        ok: false,
        error: err.message,
        code: "version-conflict",
        pageId: err.pageId,
        expectedVersion: err.expectedVersion,
        currentVersion: err.currentVersion,
      },
      409,
    );
  }
  if (err instanceof CommandValidationError) {
    return jsonResponse(
      {
        ok: false,
        error: err.message,
        code: "validation-error",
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
  const hostname = options.hostname ?? "127.0.0.1";
  const port = options.port ?? Number(process.env.PORT ?? 5180);
  const development =
    options.development ?? process.env.NODE_ENV !== "production";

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

  const server = Bun.serve({
    hostname,
    port,
    development,
    routes: {
      "/api/health": {
        GET: () =>
          jsonResponse({
            ok: true,
            service: "guruguru-manga",
            schemaVersion: "0.4.0",
            bunVersion: Bun.version,
          }),
      },

      "/api/fonts": {
        GET: () => jsonResponse({ ok: true, fonts: listFonts() }),
      },

      "/api/presets": {
        GET: () =>
          jsonResponse({
            ok: true,
            presets: LAYOUT_PRESETS.map((preset) => ({
              id: preset.id,
              name: preset.name,
              panelCount: preset.layout.panels.length,
              spec: pageLayoutToSpecV04(preset.layout, { title: preset.name }),
            })),
          }),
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

      "/api/projects/:projectId/events": {
        GET: (req) => {
          const { projectId } = req.params;
          if (!store.getProject(projectId)) {
            return errorResponse(
              new NotFoundError(`Project "${projectId}" was not found`),
            );
          }
          let unsubscribe: (() => void) | null = null;
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `event: connected\ndata: ${JSON.stringify({ projectId })}\n\n`,
                ),
              );
              unsubscribe = engine.subscribeProjectEvents(projectId, (ev) => {
                controller.enqueue(
                  encoder.encode(
                    `id: ${ev.eventId}\nevent: command\ndata: ${JSON.stringify(ev)}\n\n`,
                  ),
                );
              });
              req.signal.addEventListener("abort", () => {
                unsubscribe?.();
                unsubscribe = null;
                try {
                  controller.close();
                } catch {
                  // 既に閉じている場合は無視
                }
              });
            },
            cancel() {
              unsubscribe?.();
              unsubscribe = null;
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

      "/api/projects/:projectId/pages/:pageId": {
        GET: (req) => {
          const page = store.getPage(req.params.projectId, req.params.pageId);
          if (!page) {
            return errorResponse(
              new NotFoundError(`Page "${req.params.pageId}" was not found`),
            );
          }
          return jsonResponse({ ok: true, page });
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
            const png = await renderSpecPagePreviewPng(page.spec, {
              widthPx,
              compositorBinPath: options.compositorBinPath,
              slotImages: resolveSlotImagesForPage(projectId, pageId),
            });
            return new Response(Buffer.from(png), {
              headers: { "Content-Type": "image/png" },
            });
          } catch (err) {
            return errorResponse(err);
          }
        },
      },
    },
    fetch() {
      return jsonResponse(
        { ok: false, error: "Route not found", code: "not-found" },
        404,
      );
    },
  });

  const baseUrl = `http://${server.hostname}:${server.port}`;

  return {
    server,
    store,
    engine,
    baseUrl,
    async stop(closeActiveConnections = true) {
      await server.stop(closeActiveConnections);
      configureFontScanner({});
      store.close();
    },
  };
}
