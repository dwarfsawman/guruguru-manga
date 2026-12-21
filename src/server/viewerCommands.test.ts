import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandEngine, CommandValidationError } from "./commandEngine";
import { MangaStore } from "./db";
import { startMangaServer } from "./server";

const cleanupDirs: string[] = [];

function createTempDir(): string {
  const dir = join(
    tmpdir(),
    `gm_viewer_cmds_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
  );
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Viewer Command API extensions (insert, reorder, delete, critique pin CRUD & fonts)", () => {
  test("create-page shifts existing pages on mid-book insertion, reorder-pages permutes atomically, and delete-page compacts 1..N", () => {
    const store = new MangaStore({
      dbPath: ":memory:",
      dataDir: createTempDir(),
    });
    const engine = new CommandEngine(store);

    engine.execute({
      actor: "human",
      command: {
        type: "create-project",
        projectId: "book_1",
        title: "Test Book",
        readingDirection: "rtl",
        aspectRatio: [182, 257],
        fountainSource: "",
        casts: [],
      },
    });

    engine.execute({
      actor: "human",
      command: {
        type: "create-page",
        projectId: "book_1",
        pageId: "p1",
        presetId: "builtin:two-horizontal",
      },
    });
    engine.execute({
      actor: "human",
      command: {
        type: "create-page",
        projectId: "book_1",
        pageId: "p2",
        presetId: "builtin:three-hero-top",
      },
    });
    engine.execute({
      actor: "human",
      command: {
        type: "create-page",
        projectId: "book_1",
        pageId: "p3",
        presetId: "builtin:four-grid",
      },
    });

    // Insert mid-book at pageNumber 2 (between p1 and p2)
    const inserted = engine.execute({
      actor: "human",
      command: {
        type: "create-page",
        projectId: "book_1",
        pageId: "p_mid",
        pageNumber: 2,
        presetId: "builtin:five-panel",
      },
    });
    expect(inserted.pages?.map((p) => `${p.pageNumber}:${p.id}`)).toEqual([
      "1:p1",
      "2:p_mid",
      "3:p2",
      "4:p3",
    ]);

    // Reorder pages cleanly
    const reordered = engine.execute({
      actor: "human",
      command: {
        type: "reorder-pages",
        projectId: "book_1",
        orderedPageIds: ["p3", "p1", "p_mid", "p2"],
      },
    });
    expect(reordered.pages?.map((p) => `${p.pageNumber}:${p.id}`)).toEqual([
      "1:p3",
      "2:p1",
      "3:p_mid",
      "4:p2",
    ]);

    // Reject invalid permutation (missing page)
    expect(() =>
      engine.execute({
        actor: "human",
        command: {
          type: "reorder-pages",
          projectId: "book_1",
          orderedPageIds: ["p3", "p1"],
        },
      }),
    ).toThrow(CommandValidationError);

    // Delete page and verify contiguous compaction 1..3
    const deleted = engine.execute({
      actor: "human",
      command: {
        type: "delete-page",
        projectId: "book_1",
        pageId: "p_mid",
      },
    });
    expect(deleted.pages?.map((p) => `${p.pageNumber}:${p.id}`)).toEqual([
      "1:p3",
      "2:p1",
      "3:p2",
    ]);

    store.close();
  });

  test("feedback pin full CRUD with region box (add -> update -> resolve -> remove)", () => {
    const store = new MangaStore({
      dbPath: ":memory:",
      dataDir: createTempDir(),
    });
    const engine = new CommandEngine(store);

    engine.execute({
      actor: "human",
      command: {
        type: "create-project",
        projectId: "pin_proj",
        title: "Pin Test",
        readingDirection: "rtl",
        aspectRatio: [182, 257],
        fountainSource: "",
        casts: [],
      },
    });
    const created = engine.execute({
      actor: "human",
      command: {
        type: "create-page",
        projectId: "pin_proj",
        pageId: "p1",
        presetId: "builtin:two-horizontal",
      },
    });
    const panelId = created.page!.spec.panels[0]!.id;

    // 1. Add pin with Antigravity-style region box
    const added = engine.execute({
      actor: "human",
      command: {
        type: "add-feedback-pin",
        projectId: "pin_proj",
        pageId: "p1",
        expectedVersion: 1,
        panelId,
        pin: {
          id: "pin_1",
          position: [0.3, 0.25],
          region: [0.2, 0.15, 0.4, 0.35],
          targetNoun: "hand",
          instruction: "指を5本に修正",
          resolved: false,
        },
      },
    });
    const pin1 = added.page!.spec.panels[0]!.feedbackPins[0]!;
    expect(pin1.region).toEqual([0.2, 0.15, 0.4, 0.35]);
    expect(pin1.targetNoun).toBe("hand");

    // 2. Update instruction and clear targetNoun
    const updated = engine.execute({
      actor: "human",
      command: {
        type: "update-feedback-pin",
        projectId: "pin_proj",
        pageId: "p1",
        expectedVersion: 2,
        panelId,
        pinId: "pin_1",
        instruction: "右手の角度を自然に",
        targetNoun: null,
      },
    });
    const pinAfterUpdate = updated.page!.spec.panels[0]!.feedbackPins[0]!;
    expect(pinAfterUpdate.instruction).toBe("右手の角度を自然に");
    expect(pinAfterUpdate.targetNoun).toBeUndefined();
    expect(pinAfterUpdate.region).toEqual([0.2, 0.15, 0.4, 0.35]);

    // 3. Resolve
    const resolved = engine.execute({
      actor: "human",
      command: {
        type: "resolve-feedback-pin",
        projectId: "pin_proj",
        pageId: "p1",
        expectedVersion: 3,
        panelId,
        pinId: "pin_1",
        resolved: true,
      },
    });
    expect(resolved.page!.spec.panels[0]!.feedbackPins[0]!.resolved).toBe(true);

    // 4. Remove
    const removed = engine.execute({
      actor: "human",
      command: {
        type: "remove-feedback-pin",
        projectId: "pin_proj",
        pageId: "p1",
        expectedVersion: 4,
        panelId,
        pinId: "pin_1",
      },
    });
    expect(removed.page!.spec.panels[0]!.feedbackPins).toHaveLength(0);

    store.close();
  });

  test("server serves bundled /assets/app.js and self-hosted /fonts/ibm-plex-sans-latin.woff2", async () => {
    const running = startMangaServer({
      port: 0,
      dbPath: ":memory:",
      dataDir: createTempDir(),
      useFakeProviders: true,
    });
    try {
      const fontRes = await fetch(
        `${running.baseUrl}/fonts/ibm-plex-sans-latin.woff2`,
      );
      expect(fontRes.status).toBe(200);
      expect(fontRes.headers.get("content-type")).toBe("font/woff2");
      const fontBytes = await fontRes.arrayBuffer();
      expect(fontBytes.byteLength).toBeGreaterThan(10_000);

      const badFontRes = await fetch(`${running.baseUrl}/fonts/../index.html`);
      expect(badFontRes.status).toBe(404);

      const jsRes = await fetch(`${running.baseUrl}/assets/app.js`);
      expect(jsRes.status).toBe(200);
      const jsText = await jsRes.text();
      expect(jsText.length).toBeGreaterThan(1000);

      const faviconSvgRes = await fetch(`${running.baseUrl}/favicon.svg`);
      expect(faviconSvgRes.status).toBe(200);
      expect(faviconSvgRes.headers.get("content-type")).toContain(
        "image/svg+xml",
      );
      expect(await faviconSvgRes.text()).toContain("<svg");

      const spiralSvgRes = await fetch(`${running.baseUrl}/spiral.svg`);
      expect(spiralSvgRes.status).toBe(200);
      expect(spiralSvgRes.headers.get("content-type")).toContain(
        "image/svg+xml",
      );
      expect(await spiralSvgRes.text()).toContain("<path");

      const faviconPngRes = await fetch(`${running.baseUrl}/favicon.png`);
      expect(faviconPngRes.status).toBe(200);
      expect(faviconPngRes.headers.get("content-type")).toBe("image/png");
      const pngBytes = new Uint8Array(await faviconPngRes.arrayBuffer());
      expect(Array.from(pngBytes.slice(0, 4))).toEqual([
        0x89, 0x50, 0x4e, 0x47,
      ]);

      const faviconIcoRes = await fetch(`${running.baseUrl}/favicon.ico`);
      expect(faviconIcoRes.status).toBe(200);
      expect(faviconIcoRes.headers.get("content-type")).toBe("image/png");
      const icoBytes = new Uint8Array(await faviconIcoRes.arrayBuffer());
      expect(Array.from(icoBytes.slice(0, 4))).toEqual([
        0x89, 0x50, 0x4e, 0x47,
      ]);

      const cssRes = await fetch(`${running.baseUrl}/assets/styles.css`);
      expect(cssRes.status).toBe(200);
      const cssText = await cssRes.text();
      const railInsertBlock = cssText.match(
        /\.gm-rail-insert\s*\{[^}]*\}/,
      )?.[0];
      expect(railInsertBlock).toBeDefined();
      expect(railInsertBlock).not.toMatch(/transition:[^;]*height/);
      const railInsertHoverBlock = cssText.match(
        /\.gm-rail-insert:hover,\s*\.gm-rail-insert:focus-visible\s*\{[^}]*\}/,
      )?.[0];
      expect(railInsertHoverBlock).toBeDefined();
      expect(railInsertHoverBlock).not.toMatch(/\bheight\s*:/);
      const filmstripListBlock = cssText.match(
        /\.gm-filmstrip-list\s*\{[^}]*\}/,
      )?.[0];
      expect(filmstripListBlock).toContain("scrollbar-gutter: stable;");
      expect(filmstripListBlock).toContain("overflow-anchor: none;");
    } finally {
      await running.stop(true);
    }
  });

  test("SSE endpoint emits periodic keepalive comments without premature idle disconnect", async () => {
    const running = startMangaServer({
      port: 0,
      dbPath: ":memory:",
      dataDir: createTempDir(),
      useFakeProviders: true,
      sseHeartbeatMs: 30,
    });
    const ac = new AbortController();
    const safetyTimer = setTimeout(() => ac.abort(), 3000);
    try {
      running.engine.execute({
        actor: "human",
        command: {
          type: "create-project",
          projectId: "sse_proj",
          title: "SSE Keepalive Book",
          readingDirection: "rtl",
          aspectRatio: [182, 257],
          fountainSource: "",
          casts: [],
        },
      });

      const res = await fetch(
        `${running.baseUrl}/api/projects/sse_proj/events`,
        { signal: ac.signal },
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      expect(res.body).not.toBeNull();

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let received = "";
      let keepaliveCount = 0;

      while (keepaliveCount < 2) {
        const chunk = await reader.read();
        if (chunk.done) break;
        received += decoder.decode(chunk.value, { stream: true });
        keepaliveCount = (received.match(/: keepalive\n\n/g) ?? []).length;
      }

      expect(received).toContain("event: connected");
      expect(keepaliveCount).toBeGreaterThanOrEqual(2);

      ac.abort();
      await reader.cancel().catch(() => {});
    } finally {
      clearTimeout(safetyTimer);
      await running.stop(true);
    }
  });
});
