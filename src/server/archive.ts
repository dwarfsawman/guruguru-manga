/**
 * ADR-002 `Bun.Archive` ベースのプロジェクト ZIP アーカイブ出力・検証付き読込。
 *
 * - 生成: `new Bun.Archive(files, { format: "zip" })`（旧 `guruzip-archive` / `jszip` 非依存）。
 * - 展開: 外部 ZIP 取込時はファイル書込・DB 反映の前に TypeScript 側で必ず
 *   ① エントリパスの厳密検証（パストラバーサル `..`、絶対パス、ドライブレター、バックスラッシュ、予約デバイス名の拒否）
 *   ② 圧縮サイズ・エントリ総数・単一ファイル展開サイズ・総展開サイズの上限検証
 *   ③ 全ページ `SpecPageV04` の Zod スキーマ検証
 *   を通過させ、単一トランザクションで原子的にインポートする。
 */
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import type {
  CommandLogRecord,
  PageRecord,
  ProjectRecord,
  StorySectionRecord,
} from "../shared/commands";
import type { Revision, Slot } from "../shared/domain";
import {
  parseSpecV04,
  serializeSpecV04,
  type SpecPageV04,
} from "../shared/specV04";
import { createEntityId, type MangaStore } from "./db";

export const ARCHIVE_FORMAT_ID = "guruguru-manga-archive" as const;
export const ARCHIVE_FORMAT_VERSION = "0.4.0" as const;

export class ArchiveSecurityError extends Error {
  readonly statusCode: number;
  readonly code:
    | "path-traversal"
    | "invalid-entry-path"
    | "archive-too-large"
    | "too-many-entries"
    | "entry-too-large"
    | "uncompressed-limit-exceeded"
    | "invalid-manifest";

  constructor(
    code: ArchiveSecurityError["code"],
    message: string,
    statusCode = 400,
  ) {
    super(message);
    this.name = "ArchiveSecurityError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface ZipSecurityLimits {
  /** 入力 ZIP 自体の最大バイト数（既定: 256 MiB）。 */
  maxCompressedBytes?: number;
  /** アーカイブ内の最大ファイル数（既定: 4,096）。 */
  maxEntryCount?: number;
  /** 単一エントリの最大展開バイト数（既定: 64 MiB）。 */
  maxSingleEntryBytes?: number;
  /** 全エントリ合計の最大展開バイト数（既定: 512 MiB）。 */
  maxTotalUncompressedBytes?: number;
}

export const DEFAULT_ZIP_SECURITY_LIMITS: Required<ZipSecurityLimits> = {
  maxCompressedBytes: 256 * 1024 * 1024,
  maxEntryCount: 4096,
  maxSingleEntryBytes: 64 * 1024 * 1024,
  maxTotalUncompressedBytes: 512 * 1024 * 1024,
};

const WINDOWS_RESERVED_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) <= 0x1f) return true;
  }
  return false;
}

/**
 * 外部 ZIP のエントリパスを検証・正規化する。
 * パストラバーサル・絶対パス・ドライブレター・バックスラッシュ・制御文字を厳格に拒否する。
 */
export function validateSafeZipEntryPath(entryPath: string): string {
  if (!entryPath || typeof entryPath !== "string") {
    throw new ArchiveSecurityError(
      "invalid-entry-path",
      "ZIP entry path is empty",
    );
  }
  if (hasControlCharacters(entryPath)) {
    throw new ArchiveSecurityError(
      "invalid-entry-path",
      `ZIP entry path contains control characters: "${entryPath}"`,
    );
  }
  if (entryPath.includes("\\")) {
    throw new ArchiveSecurityError(
      "path-traversal",
      `ZIP entry path must not contain backslashes: "${entryPath}"`,
    );
  }
  if (
    entryPath.startsWith("/") ||
    entryPath.startsWith("~") ||
    /^[A-Za-z]:/.test(entryPath)
  ) {
    throw new ArchiveSecurityError(
      "path-traversal",
      `ZIP entry path must be relative: "${entryPath}"`,
    );
  }

  const segments = entryPath.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new ArchiveSecurityError(
        "path-traversal",
        `ZIP entry path contains forbidden traversal segment: "${entryPath}"`,
      );
    }
    const stem = segment.split(".")[0]?.toUpperCase() ?? "";
    if (WINDOWS_RESERVED_NAMES.has(stem)) {
      throw new ArchiveSecurityError(
        "invalid-entry-path",
        `ZIP entry path uses reserved Windows device name: "${entryPath}"`,
      );
    }
  }

  return segments.join("/");
}

/** 展開先ディレクトリ配下に確実に収まることを `path.resolve` ベースで二重検証する。 */
export function resolvePathInsideRoot(
  rootDir: string,
  safeRelPath: string,
): string {
  const normalizedRoot = resolve(rootDir);
  const candidate = resolve(normalizedRoot, ...safeRelPath.split("/"));
  const rootPrefix = normalizedRoot.endsWith(sep)
    ? normalizedRoot
    : `${normalizedRoot}${sep}`;
  if (!candidate.startsWith(rootPrefix)) {
    throw new ArchiveSecurityError(
      "path-traversal",
      `Resolved destination escapes target directory: "${safeRelPath}"`,
    );
  }
  return candidate;
}

interface ArchiveManifest {
  format: typeof ARCHIVE_FORMAT_ID;
  version: typeof ARCHIVE_FORMAT_VERSION;
  exportedAt: string;
  projectId: string;
}

interface ArchivedPageEnvelope {
  id: string;
  pageNumber: number;
  storySectionId: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  specFile: string;
}

interface ArchivedRevisionRecord extends Revision {
  archivedImageEntry?: string | null;
  archivedMaskEntry?: string | null;
}

function isFileInsideDataDir(filePath: string, dataDir: string): boolean {
  try {
    const resolvedRoot = resolve(dataDir);
    const resolvedFile = resolve(filePath);
    const prefix = resolvedRoot.endsWith(sep)
      ? resolvedRoot
      : `${resolvedRoot}${sep}`;
    return resolvedFile.startsWith(prefix) && existsSync(resolvedFile);
  } catch {
    return false;
  }
}

/**
 * 指定プロジェクトの全状態（標準 JSON の SPEC v0.4 ページ群・脚本・Slot/Revision・同梱アセット）を
 * `new Bun.Archive(files, { format: "zip" })` で構築する。
 */
export async function buildProjectZipArchive(
  store: MangaStore,
  projectId: string,
): Promise<Bun.Archive> {
  const snapshot = store.getProjectSnapshot(projectId);
  if (!snapshot) {
    throw new Error(`Project "${projectId}" was not found`);
  }
  const commandLogs = store.listCommandLogs(projectId, 10_000);

  const files: Record<string, string | Uint8Array | Bun.BunFile> = {};
  const manifest: ArchiveManifest = {
    format: ARCHIVE_FORMAT_ID,
    version: ARCHIVE_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    projectId: snapshot.project.id,
  };
  files["manifest.json"] = JSON.stringify(manifest, null, 2);

  const projectMeta: Omit<ProjectRecord, "fountainSource"> = {
    id: snapshot.project.id,
    title: snapshot.project.title,
    readingDirection: snapshot.project.readingDirection,
    aspectRatio: snapshot.project.aspectRatio,
    casts: snapshot.project.casts,
    createdAt: snapshot.project.createdAt,
    updatedAt: snapshot.project.updatedAt,
  };
  files["project.json"] = JSON.stringify(projectMeta, null, 2);
  files["script.fountain"] = snapshot.project.fountainSource;
  files["story_sections.json"] = JSON.stringify(
    snapshot.storySections,
    null,
    2,
  );

  const pageIndex: ArchivedPageEnvelope[] = [];
  for (const page of snapshot.pages) {
    const specFile = `pages/${String(page.pageNumber).padStart(3, "0")}_${basename(page.id)}.spec.json`;
    files[specFile] = serializeSpecV04(page.spec);
    pageIndex.push({
      id: page.id,
      pageNumber: page.pageNumber,
      storySectionId: page.storySectionId,
      version: page.version,
      createdAt: page.createdAt,
      updatedAt: page.updatedAt,
      specFile,
    });
  }
  files["pages/index.json"] = JSON.stringify(pageIndex, null, 2);
  files["slots.json"] = JSON.stringify(snapshot.slots, null, 2);

  const archivedRevisions: ArchivedRevisionRecord[] = snapshot.revisions.map(
    (rev) => {
      const record: ArchivedRevisionRecord = { ...rev };
      if (isFileInsideDataDir(rev.imagePath, store.dataDir)) {
        const ext = extname(rev.imagePath) || ".png";
        const entry = `assets/${basename(rev.id)}_image${ext}`;
        files[entry] = Bun.file(rev.imagePath);
        record.archivedImageEntry = entry;
      }
      if (rev.maskPath && isFileInsideDataDir(rev.maskPath, store.dataDir)) {
        const ext = extname(rev.maskPath) || ".png";
        const entry = `assets/${basename(rev.id)}_mask${ext}`;
        files[entry] = Bun.file(rev.maskPath);
        record.archivedMaskEntry = entry;
      }
      return record;
    },
  );
  files["revisions.json"] = JSON.stringify(archivedRevisions, null, 2);
  files["command_log.json"] = JSON.stringify(commandLogs, null, 2);

  return new Bun.Archive(files, { format: "zip" });
}

export async function exportProjectZipBytes(
  store: MangaStore,
  projectId: string,
): Promise<Uint8Array> {
  const archive = await buildProjectZipArchive(store, projectId);
  return await archive.bytes();
}

export async function writeProjectZipFile(
  store: MangaStore,
  projectId: string,
  outputZipPath: string,
): Promise<void> {
  const archive = await buildProjectZipArchive(store, projectId);
  const parent = dirname(resolve(outputZipPath));
  if (!existsSync(parent)) {
    mkdirSync(parent, { recursive: true });
  }
  await Bun.Archive.write(outputZipPath, archive, { format: "zip" });
}

export interface ImportProjectZipOptions {
  /** 既存 ID と衝突させずに別 ID で取り込む場合に指定。 */
  overrideProjectId?: string;
  limits?: ZipSecurityLimits;
}

/**
 * 外部 ZIP バイト列または Blob を厳密検証して `MangaStore` へインポートする。
 */
export async function importProjectZip(
  store: MangaStore,
  zipInput: Uint8Array | Blob,
  options: ImportProjectZipOptions = {},
): Promise<ProjectRecord> {
  const limits: Required<ZipSecurityLimits> = {
    ...DEFAULT_ZIP_SECURITY_LIMITS,
    ...options.limits,
  };

  const compressedSize =
    zipInput instanceof Blob ? zipInput.size : zipInput.byteLength;
  if (compressedSize > limits.maxCompressedBytes) {
    throw new ArchiveSecurityError(
      "archive-too-large",
      `ZIP archive size (${compressedSize} bytes) exceeds maximum allowed (${limits.maxCompressedBytes} bytes)`,
      413,
    );
  }

  const archive = new Bun.Archive(zipInput);
  const rawEntries = await archive.files();

  if (rawEntries.size > limits.maxEntryCount) {
    throw new ArchiveSecurityError(
      "too-many-entries",
      `ZIP archive contains ${rawEntries.size} entries (maximum allowed: ${limits.maxEntryCount})`,
      413,
    );
  }

  const safeEntries = new Map<string, File>();
  let totalUncompressed = 0;

  for (const [rawPath, file] of rawEntries) {
    const safePath = validateSafeZipEntryPath(rawPath);
    if (file.size > limits.maxSingleEntryBytes) {
      throw new ArchiveSecurityError(
        "entry-too-large",
        `ZIP entry "${safePath}" (${file.size} bytes) exceeds single-entry limit (${limits.maxSingleEntryBytes} bytes)`,
        413,
      );
    }
    totalUncompressed += file.size;
    if (totalUncompressed > limits.maxTotalUncompressedBytes) {
      throw new ArchiveSecurityError(
        "uncompressed-limit-exceeded",
        `Total uncompressed ZIP size (${totalUncompressed} bytes) exceeds limit (${limits.maxTotalUncompressedBytes} bytes)`,
        413,
      );
    }
    safeEntries.set(safePath, file);
  }

  const manifestFile = safeEntries.get("manifest.json");
  const projectFile = safeEntries.get("project.json");
  const pagesIndexFile = safeEntries.get("pages/index.json");
  if (!manifestFile || !projectFile || !pagesIndexFile) {
    throw new ArchiveSecurityError(
      "invalid-manifest",
      "Missing required archive metadata files (manifest.json, project.json, pages/index.json)",
    );
  }

  const manifest = JSON.parse(
    await manifestFile.text(),
  ) as Partial<ArchiveManifest>;
  if (manifest.format !== ARCHIVE_FORMAT_ID) {
    throw new ArchiveSecurityError(
      "invalid-manifest",
      `Unsupported archive format "${String(manifest.format)}"`,
    );
  }

  const rawProject = JSON.parse(await projectFile.text()) as Omit<
    ProjectRecord,
    "fountainSource"
  >;
  const fountainSource = safeEntries.has("script.fountain")
    ? await safeEntries.get("script.fountain")!.text()
    : "";

  const targetProjectId =
    options.overrideProjectId ??
    (store.getProject(rawProject.id) ? createEntityId("proj") : rawProject.id);
  const idRemapped = targetProjectId !== rawProject.id;

  const sectionIdMap = new Map<string, string>();
  const rawSections: StorySectionRecord[] = safeEntries.has(
    "story_sections.json",
  )
    ? (JSON.parse(
        await safeEntries.get("story_sections.json")!.text(),
      ) as StorySectionRecord[])
    : [];

  const pageIdMap = new Map<string, string>();
  const slotIdMap = new Map<string, string>();
  const revisionIdMap = new Map<string, string>();

  const rawPageEnvelopes = JSON.parse(
    await pagesIndexFile.text(),
  ) as ArchivedPageEnvelope[];

  const parsedPages: Array<{
    envelope: ArchivedPageEnvelope;
    spec: SpecPageV04;
  }> = [];
  for (const env of rawPageEnvelopes) {
    const safeSpecPath = validateSafeZipEntryPath(env.specFile);
    const specEntry = safeEntries.get(safeSpecPath);
    if (!specEntry) {
      throw new ArchiveSecurityError(
        "invalid-manifest",
        `Missing page spec file "${safeSpecPath}" referenced in pages/index.json`,
      );
    }
    const spec = parseSpecV04(JSON.parse(await specEntry.text()));
    parsedPages.push({ envelope: env, spec });
    pageIdMap.set(env.id, idRemapped ? createEntityId("page") : env.id);
  }

  for (const sec of rawSections) {
    sectionIdMap.set(sec.id, idRemapped ? createEntityId("sec") : sec.id);
  }

  const rawSlots: Slot[] = safeEntries.has("slots.json")
    ? (JSON.parse(await safeEntries.get("slots.json")!.text()) as Slot[])
    : [];
  for (const s of rawSlots) {
    slotIdMap.set(
      s.id,
      idRemapped
        ? createEntityId(s.kind === "panel" ? "pslot" : "rslot")
        : s.id,
    );
  }

  const rawRevisions: ArchivedRevisionRecord[] = safeEntries.has(
    "revisions.json",
  )
    ? (JSON.parse(
        await safeEntries.get("revisions.json")!.text(),
      ) as ArchivedRevisionRecord[])
    : [];
  for (const r of rawRevisions) {
    revisionIdMap.set(r.id, idRemapped ? createEntityId("rev") : r.id);
  }

  // 同梱アセットの安全な書き出し（dataDir/projects/<targetProjectId>/assets 配下に限定）
  const projectAssetsRoot = join(
    store.dataDir,
    "projects",
    basename(targetProjectId),
    "assets",
  );
  const extractedAssetPaths = new Map<string, string>();

  for (const [entryPath, file] of safeEntries) {
    if (!entryPath.startsWith("assets/")) continue;
    const relInsideAssets = entryPath.slice("assets/".length);
    const destPath = resolvePathInsideRoot(projectAssetsRoot, relInsideAssets);
    const parent = dirname(destPath);
    if (!existsSync(parent)) {
      mkdirSync(parent, { recursive: true });
    }
    await Bun.write(destPath, await file.bytes());
    extractedAssetPaths.set(entryPath, destPath);
  }

  const rawLogs: CommandLogRecord[] = safeEntries.has("command_log.json")
    ? (JSON.parse(
        await safeEntries.get("command_log.json")!.text(),
      ) as CommandLogRecord[])
    : [];

  const importedProject: ProjectRecord = {
    id: targetProjectId,
    title: rawProject.title,
    readingDirection: rawProject.readingDirection,
    aspectRatio: rawProject.aspectRatio,
    fountainSource,
    casts: rawProject.casts ?? [],
    createdAt: rawProject.createdAt,
    updatedAt: new Date().toISOString(),
  };

  store.transaction(() => {
    store.insertProject(importedProject);

    for (const sec of rawSections) {
      const mappedSectionId = sectionIdMap.get(sec.id)!;
      const mappedBgAnchors: Record<string, string> = {};
      for (const [k, slotId] of Object.entries(sec.backgroundAnchors)) {
        mappedBgAnchors[k] = slotIdMap.get(slotId) ?? slotId;
      }
      store.upsertStorySectionRow({
        ...sec,
        id: mappedSectionId,
        projectId: targetProjectId,
        backgroundAnchors: mappedBgAnchors,
        propSlotIds: sec.propSlotIds.map((id) => slotIdMap.get(id) ?? id),
        styleSlotId: sec.styleSlotId
          ? (slotIdMap.get(sec.styleSlotId) ?? sec.styleSlotId)
          : null,
      });
    }

    for (const { envelope, spec } of parsedPages) {
      const newPageId = pageIdMap.get(envelope.id)!;
      const newSectionId = envelope.storySectionId
        ? (sectionIdMap.get(envelope.storySectionId) ?? null)
        : null;
      const remappedSpec: SpecPageV04 = {
        ...spec,
        storySectionId: newSectionId,
        page: { ...spec.page, id: newPageId },
        panels: spec.panels.map((p) => ({
          ...p,
          slotId: p.slotId ? (slotIdMap.get(p.slotId) ?? p.slotId) : null,
        })),
      };
      const pageRecord: PageRecord = {
        id: newPageId,
        projectId: targetProjectId,
        pageNumber: envelope.pageNumber,
        storySectionId: newSectionId,
        version: envelope.version,
        spec: remappedSpec,
        createdAt: envelope.createdAt,
        updatedAt: envelope.updatedAt,
      };
      store.insertPage(pageRecord);
    }

    for (const slot of rawSlots) {
      const newSlotId = slotIdMap.get(slot.id)!;
      if (slot.kind === "panel") {
        store.insertSlot(
          {
            ...slot,
            id: newSlotId,
            projectId: targetProjectId,
            pageId: pageIdMap.get(slot.pageId) ?? slot.pageId,
          },
          importedProject.updatedAt,
        );
      } else {
        store.insertSlot(
          {
            ...slot,
            id: newSlotId,
            projectId: targetProjectId,
          },
          importedProject.updatedAt,
        );
      }
    }

    for (const rev of rawRevisions) {
      const newRevId = revisionIdMap.get(rev.id)!;
      const newSlotId = slotIdMap.get(rev.slotId) ?? rev.slotId;
      const newParentId = rev.parentId
        ? (revisionIdMap.get(rev.parentId) ?? null)
        : null;
      const resolvedImage =
        (rev.archivedImageEntry
          ? extractedAssetPaths.get(rev.archivedImageEntry)
          : undefined) ?? rev.imagePath;
      const resolvedMask =
        (rev.archivedMaskEntry
          ? extractedAssetPaths.get(rev.archivedMaskEntry)
          : undefined) ?? rev.maskPath;

      store.insertRevisionRow({
        id: newRevId,
        slotId: newSlotId,
        parentId: newParentId,
        kind: rev.kind,
        imagePath: resolvedImage,
        maskPath: resolvedMask,
        auditScore: rev.auditScore,
        isActive: rev.isActive,
        createdAt: rev.createdAt,
      });
    }

    for (const log of rawLogs) {
      store.insertCommandLog({
        ...log,
        id: idRemapped ? createEntityId("cmd") : log.id,
        projectId: targetProjectId,
        pageId: log.pageId ? (pageIdMap.get(log.pageId) ?? log.pageId) : null,
      });
    }
  });

  return importedProject;
}
