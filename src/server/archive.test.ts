import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fc from "fast-check";
import { MINIMAL_VALID_PNG_BYTES } from "./providers/fakeProvider";
import {
  ArchiveSecurityError,
  exportProjectZipBytes,
  importProjectZip,
  resolvePathInsideRoot,
  validateSafeZipEntryPath,
} from "./archive";
import { CommandEngine } from "./commandEngine";
import { MangaStore } from "./db";

describe("ADR-002 Bun.Archive ZIP export/import & security guards", () => {
  let tempDir: string;
  let store: MangaStore;
  let engine: CommandEngine;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "guruguru-zip-test-"));
    store = new MangaStore({ dbPath: ":memory:", dataDir: tempDir });
    engine = new CommandEngine(store);
  });

  afterEach(() => {
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("exports project with revisions & local assets to ZIP and imports cleanly with ID remapping", async () => {
    engine.execute({
      actor: "agent",
      command: {
        type: "create-project",
        projectId: "proj_orig",
        title: "ALICE ZIP Roundtrip",
        fountainSource: "EXT. MOON ORBIT - SPACE\n\n@少女アリス\n行く！\n",
        casts: [
          {
            id: "alice",
            name: "アリス",
            tier: "principal",
            appearancePrompt: "white pilot suit",
          },
        ],
      },
    });

    const pageRes = engine.execute({
      actor: "agent",
      command: {
        type: "create-page",
        projectId: "proj_orig",
        pageId: "p_01",
        presetId: "builtin:three-hero-top",
      },
    });

    const assetDir = join(tempDir, "raw");
    mkdirSync(assetDir, { recursive: true });
    const imgPath = join(assetDir, "panel1.png");
    await Bun.write(imgPath, MINIMAL_VALID_PNG_BYTES);

    const slotId = pageRes.page!.spec.panels[0]!.slotId!;
    engine.execute({
      actor: "agent",
      command: {
        type: "record-revision",
        projectId: "proj_orig",
        slotId,
        revisionId: "rev_01",
        kind: "txt2img",
        imagePath: imgPath,
        auditScore: 0.92,
      },
    });

    const zipBytes = await exportProjectZipBytes(store, "proj_orig");
    // PK\x03\x04 ZIP magic header
    expect(zipBytes[0]).toBe(0x50);
    expect(zipBytes[1]).toBe(0x4b);

    // Import into the same store with collision auto-remapping
    const imported = await importProjectZip(store, zipBytes);
    expect(imported.id).not.toBe("proj_orig");
    expect(imported.title).toBe("ALICE ZIP Roundtrip");
    expect(imported.fountainSource).toContain("少女アリス");

    const snap = store.getProjectSnapshot(imported.id)!;
    expect(snap.pages).toHaveLength(1);
    expect(snap.pages[0]!.spec.panels).toHaveLength(3);
    expect(snap.revisions).toHaveLength(1);
    expect(existsSync(snap.revisions[0]!.imagePath)).toBe(true);
  });

  test("rejects malicious ZIP path traversal and Windows reserved device entries", async () => {
    const evilPaths = [
      "../escape.json",
      "assets/../../outside.png",
      "/etc/passwd",
      "C:/Windows/win.ini",
      "assets\\backslash.png",
      "assets/CON.png",
      "pages/./bad.json",
    ];

    for (const evil of evilPaths) {
      expect(() => validateSafeZipEntryPath(evil)).toThrow(
        ArchiveSecurityError,
      );
    }

    const traversalZip = await new Bun.Archive(
      {
        "manifest.json": JSON.stringify({
          format: "guruguru-manga-archive",
          version: "0.4.0",
        }),
        "../../pwned.txt": "nope",
      },
      { format: "zip" },
    ).bytes();

    await expect(importProjectZip(store, traversalZip)).rejects.toThrow(
      ArchiveSecurityError,
    );
  });

  test("enforces compressed size, entry count, single-entry, and total uncompressed byte caps", async () => {
    const payloadZip = await new Bun.Archive(
      {
        "manifest.json": JSON.stringify({
          format: "guruguru-manga-archive",
          version: "0.4.0",
        }),
        "project.json": JSON.stringify({
          id: "p",
          title: "t",
          readingDirection: "rtl",
          aspectRatio: [182, 257],
          casts: [],
          createdAt: "2026-12-19T00:00:00.000Z",
          updatedAt: "2026-12-19T00:00:00.000Z",
        }),
        "pages/index.json": "[]",
        "assets/big.bin": new Uint8Array(4096),
      },
      { format: "zip" },
    ).bytes();

    await expect(
      importProjectZip(store, payloadZip, {
        limits: { maxSingleEntryBytes: 1024 },
      }),
    ).rejects.toThrow(ArchiveSecurityError);

    await expect(
      importProjectZip(store, payloadZip, {
        limits: { maxEntryCount: 2 },
      }),
    ).rejects.toThrow(ArchiveSecurityError);

    await expect(
      importProjectZip(store, payloadZip, {
        limits: { maxTotalUncompressedBytes: 2048 },
      }),
    ).rejects.toThrow(ArchiveSecurityError);
  });

  test("fast-check property: safe relative paths always resolve strictly inside target root", () => {
    const segmentArb = fc
      .stringMatching(/^[a-z0-9_-]{1,12}$/)
      .filter((s) => !["con", "prn", "aux", "nul"].includes(s.toLowerCase()));
    fc.assert(
      fc.property(
        fc.array(segmentArb, { minLength: 1, maxLength: 5 }),
        (segments) => {
          const rel = segments.join("/");
          const validated = validateSafeZipEntryPath(rel);
          const resolved = resolvePathInsideRoot(tempDir, validated);
          expect(resolved.startsWith(tempDir)).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });
});
