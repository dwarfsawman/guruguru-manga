import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runAgentCli } from "../cli/agentCli";
import { createThumbnailPng } from "./previewRenderer";
import { startMangaServer, type RunningMangaServer } from "./server";

describe("Phase 2 Bun.serve HTTP/SSE server & Agent CLI end-to-end", () => {
  let tempDir: string;
  let running: RunningMangaServer;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "guruguru-srv-test-"));
    running = startMangaServer({
      port: 0,
      hostname: "127.0.0.1",
      dbPath: ":memory:",
      dataDir: tempDir,
      development: false,
    });
  });

  afterEach(async () => {
    await running.stop(true);
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function invokeCli(args: string[]): Promise<{
    code: number;
    stdout: string;
    stderr: string;
  }> {
    const outChunks: string[] = [];
    const errChunks: string[] = [];
    const code = await runAgentCli({
      argv: [...args, "--server", running.baseUrl],
      stdout: (s) => outChunks.push(s),
      stderr: (s) => errChunks.push(s),
    });
    return {
      code,
      stdout: outChunks.join("\n"),
      stderr: errChunks.join("\n"),
    };
  }

  test("drives full workflow via Agent CLI, emits SSE events, renders preview PNG via Bun.Image, and roundtrips ZIP", async () => {
    const fixtureScript = join(
      import.meta.dir,
      "..",
      "..",
      "fixtures",
      "scripts",
      "alice-reboot-cold-open.fountain",
    );

    // 1. Create project via CLI
    const createProj = await invokeCli([
      "create-project",
      "--id",
      "proj_e2e",
      "--title",
      "ALICE E2E",
      "--script",
      fixtureScript,
    ]);
    expect(createProj.code).toBe(0);

    // 2. Subscribe to SSE stream before mutating page
    const abortCtrl = new AbortController();
    const sseRes = await fetch(
      `${running.baseUrl}/api/projects/proj_e2e/events`,
      {
        signal: abortCtrl.signal,
      },
    );
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const firstChunk = decoder.decode((await reader.read()).value);
    expect(firstChunk).toContain("event: connected");

    // 3. Create page via CLI
    const createPage = await invokeCli([
      "create-page",
      "--project",
      "proj_e2e",
      "--id",
      "page_01",
      "--preset",
      "builtin:three-hero-top",
    ]);
    expect(createPage.code).toBe(0);

    const sseCommandChunk = decoder.decode((await reader.read()).value);
    expect(sseCommandChunk).toContain("event: command");
    expect(sseCommandChunk).toContain('"commandType":"create-page"');
    abortCtrl.abort();

    // 4. Upsert 2D stage pawn & critique pin via CLI
    const upsertPawn = await invokeCli([
      "upsert-pawn",
      "--project",
      "proj_e2e",
      "--page",
      "page_01",
      "--expected-version",
      "1",
      "--panel",
      "hero",
      "--id",
      "pawn_alice",
      "--cast",
      "alice",
      "--bbox",
      "0.2,0.08,0.75,0.7",
      "--facing",
      "SE",
      "--pose",
      "holding control yoke",
    ]);
    expect(upsertPawn.code).toBe(0);
    expect(JSON.parse(upsertPawn.stdout).outcome.page.version).toBe(2);

    // Stale version via CLI fails with non-zero exit code (HTTP 409)
    const stalePawn = await invokeCli([
      "add-pin",
      "--project",
      "proj_e2e",
      "--page",
      "page_01",
      "--expected-version",
      "1",
      "--panel",
      "hero",
      "--id",
      "pin_stale",
      "--pos",
      "0.4,0.3",
      "--instruction",
      "should conflict",
    ]);
    expect(stalePawn.code).toBe(1);
    expect(JSON.parse(stalePawn.stdout).code).toBe("version-conflict");

    // 5. Render preview PNG via CLI & inspect decoded image metadata with Bun.Image
    const previewPath = join(tempDir, "preview.png");
    const rendered = await invokeCli([
      "render-preview",
      "--project",
      "proj_e2e",
      "--page",
      "page_01",
      "--width",
      "480",
      "--out",
      previewPath,
    ]);
    expect(rendered.code).toBe(0);
    expect(existsSync(previewPath)).toBe(true);

    const meta = await new Bun.Image(previewPath).metadata();
    expect(meta.format).toBe("png");
    expect(meta.width).toBe(480);
    expect(meta.height).toBeGreaterThan(600);

    const thumbBytes = await createThumbnailPng(previewPath, 200);
    const thumbMeta = await new Bun.Image(thumbBytes).metadata();
    expect(thumbMeta.format).toBe("png");
    expect(Math.max(thumbMeta.width, thumbMeta.height)).toBe(200);

    // 6. Export & Import ZIP via CLI
    const zipPath = join(tempDir, "proj_e2e.zip");
    const exported = await invokeCli([
      "export-zip",
      "--project",
      "proj_e2e",
      "--out",
      zipPath,
    ]);
    expect(exported.code).toBe(0);
    expect(existsSync(zipPath)).toBe(true);

    const imported = await invokeCli([
      "import-zip",
      "--in",
      zipPath,
      "--project",
      "proj_e2e_copy",
    ]);
    expect(imported.code).toBe(0);
    expect(JSON.parse(imported.stdout).project.id).toBe("proj_e2e_copy");
  });
});
