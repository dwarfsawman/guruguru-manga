import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runAgentCli } from "../cli/agentCli";
import type { PageRecord } from "../shared/commands";
import { serializeSpecV04 } from "../shared/specV04";
import { CommandEngine, VersionConflictError } from "./commandEngine";
import { MangaStore } from "./db";
import { startMangaServer, type RunningMangaServer } from "./server";

describe("ADR-004 Command API concurrency, optimistic locking (409 + latestPage), and failure rollback", () => {
  let tempDir: string;
  let dbPath: string;
  let running: RunningMangaServer;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "guruguru-concurrency-test-"));
    dbPath = join(tempDir, "concurrent.db");
    running = startMangaServer({
      port: 0,
      hostname: "127.0.0.1",
      dbPath,
      dataDir: tempDir,
      development: false,
    });
  });

  afterEach(async () => {
    await running.stop(true);
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function seedProjectAndPage(): Promise<PageRecord> {
    const pRes = await fetch(`${running.baseUrl}/api/commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        actor: "agent",
        command: {
          type: "create-project",
          projectId: "proj_race",
          title: "Concurrency Spec",
        },
      }),
    });
    expect(pRes.status).toBe(200);

    const pageRes = await fetch(`${running.baseUrl}/api/commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        actor: "agent",
        command: {
          type: "create-page",
          projectId: "proj_race",
          pageId: "page_race",
          presetId: "builtin:two-horizontal",
        },
      }),
    });
    expect(pageRes.status).toBe(200);
    const json = (await pageRes.json()) as {
      ok: boolean;
      outcome: { page: PageRecord };
    };
    return json.outcome.page;
  }

  test("Promise.all concurrent GUI (human) vs CLI (agent) burst with identical expectedVersion yields exactly 1x 200 OK and Nx 409 Conflict with latestPage", async () => {
    const initialPage = await seedProjectAndPage();
    expect(initialPage.version).toBe(1);
    const panelId = initialPage.spec.panels[0]!.id;
    const logsBefore = running.store.listCommandLogs("proj_race", 500).length;

    const sseEvents: string[] = [];
    const abortCtrl = new AbortController();
    const sseRes = await fetch(
      `${running.baseUrl}/api/projects/proj_race/events`,
      { signal: abortCtrl.signal },
    );
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const hello = decoder.decode((await reader.read()).value);
    expect(hello).toContain("event: connected");

    const pumpSse = (async () => {
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          sseEvents.push(decoder.decode(chunk.value));
        }
      } catch {
        // aborted at end of test
      }
    })();

    // Launch simultaneous GUI drops (HTTP POST actor: "human") and Agent CLI commands (actor: "agent")
    const humanRequests = Array.from({ length: 4 }, (_, idx) =>
      fetch(`${running.baseUrl}/api/commands`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          actor: "human",
          command: {
            type: "upsert-stage-pawn",
            projectId: "proj_race",
            pageId: "page_race",
            expectedVersion: 1,
            panelId,
            pawn: {
              id: `pawn_human_${idx}`,
              castId: "alice",
              variantId: "base",
              bbox: [0.15 + idx * 0.02, 0.1, 0.45, 0.4],
              facing: "S",
              allowBreakout: false,
              zOrder: 0,
            },
          },
        }),
      }).then(async (res) => ({
        source: `human_${idx}`,
        status: res.status,
        body: (await res.json()) as Record<string, unknown>,
      })),
    );

    const cliRequests = Array.from({ length: 4 }, (_, idx) => {
      const outChunks: string[] = [];
      return runAgentCli({
        argv: [
          "upsert-pawn",
          "--server",
          running.baseUrl,
          "--project",
          "proj_race",
          "--page",
          "page_race",
          "--expected-version",
          "1",
          "--panel",
          panelId,
          "--id",
          `pawn_agent_${idx}`,
          "--cast",
          "mira",
          "--bbox",
          "0.2,0.12,0.5,0.42",
          "--facing",
          "SE",
        ],
        stdout: (line) => outChunks.push(line),
        stderr: () => {},
      }).then((exitCode) => {
        const parsed = JSON.parse(outChunks.join("\n")) as Record<
          string,
          unknown
        >;
        return {
          source: `cli_${idx}`,
          status:
            exitCode === 0
              ? 200
              : parsed.code === "version-conflict"
                ? 409
                : 500,
          body: parsed,
        };
      });
    });

    const results = await Promise.all([...humanRequests, ...cliRequests]);
    const winners = results.filter((r) => r.status === 200);
    const conflicts = results.filter((r) => r.status === 409);

    expect(winners).toHaveLength(1);
    expect(conflicts).toHaveLength(7);

    const winnerPage = (winners[0]!.body.outcome as { page: PageRecord }).page;
    expect(winnerPage.version).toBe(2);

    // Every 409 Conflict must include the latest authoritative page state (ADR-004)
    for (const conflict of conflicts) {
      expect(conflict.body.ok).toBe(false);
      expect(conflict.body.code).toBe("version-conflict");
      expect(conflict.body.expectedVersion).toBe(1);
      expect(conflict.body.currentVersion).toBe(2);
      const latestPage = conflict.body.latestPage as PageRecord | null;
      expect(latestPage).not.toBeNull();
      expect(latestPage!.id).toBe("page_race");
      expect(latestPage!.version).toBe(2);
      expect(serializeSpecV04(latestPage!.spec)).toBe(
        serializeSpecV04(winnerPage.spec),
      );
    }

    // DB command_log recorded strictly the 1 winning mutation
    const logsAfter = running.store.listCommandLogs("proj_race", 500);
    expect(logsAfter).toHaveLength(logsBefore + 1);
    expect(logsAfter[logsAfter.length - 1]!.resultingVersion).toBe(2);

    // Give SSE microtask queue a moment to flush, then verify strictly 1 command event arrived
    await Bun.sleep(30);
    abortCtrl.abort();
    await pumpSse;
    const combinedSse = sseEvents.join("");
    const commandEventMatches = combinedSse.match(/event: command/g) ?? [];
    expect(commandEventMatches).toHaveLength(1);
    expect(combinedSse).toContain('"version":2');
  });

  test("two independent WAL SQLite connections racing on identical expectedVersion preserve CAS atomicity", async () => {
    const initialPage = await seedProjectAndPage();
    const panelId = initialPage.spec.panels[0]!.id;

    const storeA = new MangaStore({ dbPath, dataDir: tempDir });
    const storeB = new MangaStore({ dbPath, dataDir: tempDir });
    const engineA = new CommandEngine(storeA);
    const engineB = new CommandEngine(storeB);

    try {
      const attempt = (
        eng: CommandEngine,
        actor: "human" | "agent",
        pinId: string,
      ) =>
        Promise.resolve().then(() =>
          eng.execute({
            actor,
            command: {
              type: "add-feedback-pin",
              projectId: "proj_race",
              pageId: "page_race",
              expectedVersion: 1,
              panelId,
              pin: {
                id: pinId,
                position: [0.3, 0.25],
                instruction: `edit by ${actor}`,
                resolved: false,
              },
            },
          }),
        );

      const settled = await Promise.allSettled([
        attempt(engineA, "human", "pin_a"),
        attempt(engineB, "agent", "pin_b"),
      ]);

      const fulfilled = settled.filter((s) => s.status === "fulfilled");
      const rejected = settled.filter((s) => s.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toBeInstanceOf(VersionConflictError);
      const conflictErr = rejected[0]!.reason as VersionConflictError;
      expect(conflictErr.currentVersion).toBe(2);
      expect(conflictErr.latestPage?.version).toBe(2);
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  test("geometry and preflight validation failures (422) completely roll back pages.spec_json, slots, command_log, and SSE", async () => {
    const initialPage = await seedProjectAndPage();
    const initialSpecJson = serializeSpecV04(initialPage.spec);
    const initialSlotCount = running.store.listSlots("proj_race").length;
    const initialLogCount = running.store.listCommandLogs(
      "proj_race",
      500,
    ).length;

    const sseChunks: string[] = [];
    const abortCtrl = new AbortController();
    const sseRes = await fetch(
      `${running.baseUrl}/api/projects/proj_race/events`,
      { signal: abortCtrl.signal },
    );
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    await reader.read(); // connected

    const pump = (async () => {
      try {
        while (true) {
          const res = await reader.read();
          if (res.done) break;
          sseChunks.push(decoder.decode(res.value));
        }
      } catch {
        // aborted
      }
    })();

    const panelId = initialPage.spec.panels[0]!.id;

    // 1. Bleed overshoot violation on replace-page-spec
    const badBleedSpec = structuredClone(initialPage.spec);
    badBleedSpec.panels[0]!.shape = {
      type: "rect",
      bounds: [-0.5, 0.05, 0.5, 0.5],
    };
    const r1 = await fetch(`${running.baseUrl}/api/commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        actor: "human",
        command: {
          type: "replace-page-spec",
          projectId: "proj_race",
          pageId: "page_race",
          expectedVersion: 1,
          spec: badBleedSpec,
        },
      }),
    });
    expect(r1.status).toBe(422);

    // 2. Degenerate polygon area via move-panel-vertex collapsing polygon
    const collapsedSpec = structuredClone(initialPage.spec);
    collapsedSpec.panels[0]!.shape = {
      type: "polygon",
      points: [
        [0.1, 0.1],
        [0.101, 0.1],
        [0.101, 0.101],
      ],
    };
    const r2 = await fetch(`${running.baseUrl}/api/commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        actor: "human",
        command: {
          type: "replace-page-spec",
          projectId: "proj_race",
          pageId: "page_race",
          expectedVersion: 1,
          spec: collapsedSpec,
        },
      }),
    });
    expect(r2.status).toBe(422);

    // 3. Invalid split-panel line outside polygon
    const r3 = await fetch(`${running.baseUrl}/api/commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        actor: "human",
        command: {
          type: "split-panel",
          projectId: "proj_race",
          pageId: "page_race",
          expectedVersion: 1,
          panelId,
          lineStart: [2.0, 2.0],
          lineEnd: [3.0, 2.5],
        },
      }),
    });
    expect(r3.status).toBe(422);

    // 4. Agent closeup crowding hard constraint rejection
    const crowdedSpec = structuredClone(initialPage.spec);
    crowdedSpec.panels[0]!.shotScale = "closeup";
    crowdedSpec.panels[0]!.subjects = [
      {
        id: "p1",
        castId: "alice",
        variantId: "base",
        bbox: [0.1, 0.1, 0.4, 0.4],
        facing: "S",
        allowBreakout: false,
        zOrder: 0,
      },
      {
        id: "p2",
        castId: "mira",
        variantId: "base",
        bbox: [0.5, 0.1, 0.8, 0.4],
        facing: "S",
        allowBreakout: false,
        zOrder: 1,
      },
    ];
    const r4 = await fetch(`${running.baseUrl}/api/commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        actor: "agent",
        command: {
          type: "replace-page-spec",
          projectId: "proj_race",
          pageId: "page_race",
          expectedVersion: 1,
          spec: crowdedSpec,
        },
      }),
    });
    expect(r4.status).toBe(422);

    await Bun.sleep(30);
    abortCtrl.abort();
    await pump;

    // Verify complete rollback: spec_json, version, slots, command_log, and zero SSE command events
    const afterPage = running.store.getPage("proj_race", "page_race")!;
    expect(afterPage.version).toBe(1);
    expect(serializeSpecV04(afterPage.spec)).toBe(initialSpecJson);
    expect(running.store.listSlots("proj_race")).toHaveLength(initialSlotCount);
    expect(running.store.listCommandLogs("proj_race", 500)).toHaveLength(
      initialLogCount,
    );
    expect(sseChunks.join("")).not.toContain("event: command");
  });
});
