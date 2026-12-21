/**
 * ADR-002 / ADR-004 ハイブリッド `bun:sqlite` 永続化ストア。
 *
 * RDB テーブル: `projects`, `story_sections`, `pages` (楽観ロック `version` + `spec_json`),
 * `slots` (`PanelSlot` / `ReferenceSlot`), `revisions`, `command_log`, `app_settings`。
 *
 * 直接の SQL 更新は `CommandEngine` (`src/server/commandEngine.ts`) 経由に限定し、
 * インスタンス分離設計により並列テスト時は `:memory:` や一時ディレクトリで完全隔離できる。
 */
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type {
  CommandLogRecord,
  PageRecord,
  ProjectRecord,
  ProjectSnapshot,
  StorySectionRecord,
} from "../shared/commands";
import type {
  CastDefinition,
  PanelSlot,
  PropSpec,
  ReferenceRole,
  ReferenceSlot,
  Revision,
  RevisionKind,
  Slot,
  SlotStatus,
} from "../shared/domain";
import {
  parseSpecV04,
  serializeSpecV04,
  type SpecPageV04,
} from "../shared/specV04";
import type { FontCachePayload, FontCacheStore } from "./fonts";

export function createEntityId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export interface MangaStoreOptions {
  /** `:memory:` または SQLite ファイルパス。省略時は `join(dataDir, "guruguru-manga.db")`。 */
  dbPath?: string;
  /** アセット・ユーザーフォント等のベースデータディレクトリ。 */
  dataDir?: string;
}

interface ProjectRow {
  id: string;
  title: string;
  reading_direction: "rtl" | "ltr";
  aspect_w: number;
  aspect_h: number;
  fountain_source: string;
  casts_json: string;
  created_at: string;
  updated_at: string;
}

interface StorySectionRow {
  id: string;
  project_id: string;
  order_index: number;
  title: string;
  location_tag: string;
  time_of_day_tag: string;
  cast_variants_json: string;
  background_anchors_json: string;
  prop_slot_ids_json: string;
  prop_specs_json?: string;
  cast_conditions_json?: string;
  style_slot_id: string | null;
  created_at: string;
  updated_at: string;
}

interface PageRow {
  id: string;
  project_id: string;
  page_number: number;
  story_section_id: string | null;
  version: number;
  spec_json: string;
  created_at: string;
  updated_at: string;
}

interface SlotRow {
  id: string;
  project_id: string;
  kind: "panel" | "reference";
  page_id: string | null;
  panel_id: string | null;
  role: string | null;
  cast_id: string | null;
  variant_id: string | null;
  tag: string | null;
  status: SlotStatus;
  reroll_count: number;
  inpaint_count: number;
  created_at: string;
  updated_at: string;
}

interface RevisionRow {
  id: string;
  slot_id: string;
  parent_id: string | null;
  kind: RevisionKind;
  image_path: string;
  mask_path: string | null;
  audit_score: number | null;
  is_active: number;
  created_at: string;
}

interface CommandLogRow {
  id: string;
  project_id: string;
  page_id: string | null;
  actor: "human" | "agent";
  command_type: CommandLogRecord["commandType"];
  expected_version: number | null;
  resulting_version: number | null;
  payload_json: string;
  diff_patch: string | null;
  created_at: string;
}

function rowToProject(row: ProjectRow): ProjectRecord {
  return {
    id: row.id,
    title: row.title,
    readingDirection: row.reading_direction,
    aspectRatio: [row.aspect_w, row.aspect_h],
    fountainSource: row.fountain_source,
    casts: JSON.parse(row.casts_json) as CastDefinition[],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToStorySection(row: StorySectionRow): StorySectionRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    orderIndex: row.order_index,
    title: row.title,
    locationTag: row.location_tag,
    timeOfDayTag: row.time_of_day_tag,
    castVariants: JSON.parse(row.cast_variants_json) as Record<string, string>,
    backgroundAnchors: JSON.parse(row.background_anchors_json) as Record<
      string,
      string
    >,
    propSlotIds: JSON.parse(row.prop_slot_ids_json) as string[],
    propSpecs: row.prop_specs_json
      ? (JSON.parse(row.prop_specs_json) as Record<string, PropSpec>)
      : {},
    castConditions: row.cast_conditions_json
      ? (JSON.parse(row.cast_conditions_json) as Record<string, string>)
      : {},
    styleSlotId: row.style_slot_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToPage(row: PageRow): PageRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    pageNumber: row.page_number,
    storySectionId: row.story_section_id,
    version: row.version,
    spec: parseSpecV04(JSON.parse(row.spec_json)),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToSlot(row: SlotRow): Slot {
  if (row.kind === "panel") {
    const slot: PanelSlot = {
      id: row.id,
      projectId: row.project_id,
      kind: "panel",
      pageId: row.page_id ?? "",
      panelId: row.panel_id ?? "",
      status: row.status,
      rerollCount: row.reroll_count,
      inpaintCount: row.inpaint_count,
    };
    return slot;
  }
  const refSlot: ReferenceSlot = {
    id: row.id,
    projectId: row.project_id,
    kind: "reference",
    role: (row.role ?? "full_body") as ReferenceRole,
    castId: row.cast_id,
    variantId: row.variant_id ?? "base",
    tag: row.tag,
    status: row.status,
  };
  return refSlot;
}

function rowToRevision(row: RevisionRow): Revision {
  return {
    id: row.id,
    slotId: row.slot_id,
    parentId: row.parent_id,
    kind: row.kind,
    imagePath: row.image_path,
    maskPath: row.mask_path,
    auditScore: row.audit_score,
    isActive: row.is_active === 1,
    createdAt: row.created_at,
  };
}

function rowToCommandLog(row: CommandLogRow): CommandLogRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    pageId: row.page_id,
    actor: row.actor,
    commandType: row.command_type,
    expectedVersion: row.expected_version,
    resultingVersion: row.resulting_version,
    payloadJson: row.payload_json,
    diffPatch: row.diff_patch,
    createdAt: row.created_at,
  };
}

export class MangaStore {
  readonly db: Database;
  readonly dataDir: string;
  readonly dbPath: string;

  constructor(options: MangaStoreOptions = {}) {
    this.dataDir = resolve(
      options.dataDir || process.env.GURUGURU_MANGA_DATA_DIR || "./data",
    );
    this.dbPath = options.dbPath ?? join(this.dataDir, "guruguru-manga.db");
    if (this.dbPath !== ":memory:") {
      const parent = dirname(resolve(this.dbPath));
      if (!existsSync(parent)) {
        mkdirSync(parent, { recursive: true });
      }
    }
    if (!existsSync(this.dataDir)) {
      mkdirSync(this.dataDir, { recursive: true });
    }

    this.db = new Database(this.dbPath);
    if (this.dbPath !== ":memory:") {
      this.db.run("PRAGMA journal_mode = WAL;");
    }
    this.db.run("PRAGMA busy_timeout = 5000;");
    this.db.run("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        reading_direction TEXT NOT NULL DEFAULT 'rtl',
        aspect_w REAL NOT NULL DEFAULT 182,
        aspect_h REAL NOT NULL DEFAULT 257,
        fountain_source TEXT NOT NULL DEFAULT '',
        casts_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS story_sections (
        id TEXT NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        order_index INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL,
        location_tag TEXT NOT NULL DEFAULT '',
        time_of_day_tag TEXT NOT NULL DEFAULT '',
        cast_variants_json TEXT NOT NULL DEFAULT '{}',
        background_anchors_json TEXT NOT NULL DEFAULT '{}',
        prop_slot_ids_json TEXT NOT NULL DEFAULT '[]',
        prop_specs_json TEXT NOT NULL DEFAULT '{}',
        cast_conditions_json TEXT NOT NULL DEFAULT '{}',
        style_slot_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, id)
      );
      CREATE INDEX IF NOT EXISTS idx_story_sections_project
        ON story_sections(project_id, order_index);

      CREATE TABLE IF NOT EXISTS pages (
        id TEXT NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        page_number INTEGER NOT NULL,
        story_section_id TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        spec_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, id)
      );
      CREATE INDEX IF NOT EXISTS idx_pages_project
        ON pages(project_id, page_number);

      CREATE TABLE IF NOT EXISTS slots (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('panel', 'reference')),
        page_id TEXT,
        panel_id TEXT,
        role TEXT,
        cast_id TEXT,
        variant_id TEXT,
        tag TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        reroll_count INTEGER NOT NULL DEFAULT 0,
        inpaint_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (project_id, page_id) REFERENCES pages(project_id, id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_slots_project ON slots(project_id, kind);
      CREATE INDEX IF NOT EXISTS idx_slots_page ON slots(project_id, page_id);

      CREATE TABLE IF NOT EXISTS revisions (
        id TEXT PRIMARY KEY,
        slot_id TEXT NOT NULL REFERENCES slots(id) ON DELETE CASCADE,
        parent_id TEXT REFERENCES revisions(id) ON DELETE SET NULL,
        kind TEXT NOT NULL CHECK (kind IN ('txt2img', 'inpaint', 'cutout')),
        image_path TEXT NOT NULL,
        mask_path TEXT,
        audit_score REAL,
        is_active INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_revisions_slot ON revisions(slot_id, created_at);

      CREATE TABLE IF NOT EXISTS command_log (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        page_id TEXT,
        actor TEXT NOT NULL CHECK (actor IN ('human', 'agent')),
        command_type TEXT NOT NULL,
        expected_version INTEGER,
        resulting_version INTEGER,
        payload_json TEXT NOT NULL,
        diff_patch TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_command_log_project
        ON command_log(project_id, created_at);

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS decision_comparisons (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        slot_id TEXT,
        task_kind TEXT NOT NULL,
        primary_model TEXT NOT NULL,
        secondary_model TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_decision_comparisons_project
        ON decision_comparisons(project_id, created_at);
    `);

    // 既存 DB 互換マイグレーション（story_sections の拡張カラムを不足時のみ追加）
    const sectionCols = new Set(
      this.db
        .query<{ name: string }, []>("PRAGMA table_info(story_sections)")
        .all()
        .map((c) => c.name),
    );
    if (!sectionCols.has("prop_specs_json")) {
      this.db.run(
        "ALTER TABLE story_sections ADD COLUMN prop_specs_json TEXT NOT NULL DEFAULT '{}';",
      );
    }
    if (!sectionCols.has("cast_conditions_json")) {
      this.db.run(
        "ALTER TABLE story_sections ADD COLUMN cast_conditions_json TEXT NOT NULL DEFAULT '{}';",
      );
    }

    // 既存 DB 互換マイグレーション（story_sections / pages の主キーを (project_id, id) 複合主キーへ昇格）
    const sectionPkCount = this.db
      .query<{ pk: number }, []>("PRAGMA table_info(story_sections)")
      .all()
      .filter((col) => col.pk > 0).length;
    const pagesPkCount = this.db
      .query<{ pk: number }, []>("PRAGMA table_info(pages)")
      .all()
      .filter((col) => col.pk > 0).length;
    const slotsPageFkCols = this.db
      .query<{ table: string }, []>("PRAGMA foreign_key_list(slots)")
      .all()
      .filter((fk) => fk.table === "pages").length;

    if (sectionPkCount < 2 || pagesPkCount < 2 || slotsPageFkCols < 2) {
      this.db.run("PRAGMA foreign_keys = OFF;");
      try {
        this.db.run("BEGIN IMMEDIATE;");
        this.db.run(`
          CREATE TABLE story_sections_migrated (
            id TEXT NOT NULL,
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            order_index INTEGER NOT NULL DEFAULT 0,
            title TEXT NOT NULL,
            location_tag TEXT NOT NULL DEFAULT '',
            time_of_day_tag TEXT NOT NULL DEFAULT '',
            cast_variants_json TEXT NOT NULL DEFAULT '{}',
            background_anchors_json TEXT NOT NULL DEFAULT '{}',
            prop_slot_ids_json TEXT NOT NULL DEFAULT '[]',
            prop_specs_json TEXT NOT NULL DEFAULT '{}',
            cast_conditions_json TEXT NOT NULL DEFAULT '{}',
            style_slot_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (project_id, id)
          );
          INSERT INTO story_sections_migrated (
            id, project_id, order_index, title, location_tag, time_of_day_tag,
            cast_variants_json, background_anchors_json, prop_slot_ids_json,
            prop_specs_json, cast_conditions_json, style_slot_id,
            created_at, updated_at
          )
          SELECT
            id, project_id, order_index, title, location_tag, time_of_day_tag,
            cast_variants_json, background_anchors_json, prop_slot_ids_json,
            prop_specs_json, cast_conditions_json, style_slot_id,
            created_at, updated_at
          FROM story_sections;
          DROP TABLE story_sections;
          ALTER TABLE story_sections_migrated RENAME TO story_sections;
          CREATE INDEX IF NOT EXISTS idx_story_sections_project
            ON story_sections(project_id, order_index);

          CREATE TABLE pages_migrated (
            id TEXT NOT NULL,
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            page_number INTEGER NOT NULL,
            story_section_id TEXT,
            version INTEGER NOT NULL DEFAULT 1,
            spec_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (project_id, id)
          );
          INSERT INTO pages_migrated (
            id, project_id, page_number, story_section_id, version, spec_json,
            created_at, updated_at
          )
          SELECT
            id, project_id, page_number, story_section_id, version, spec_json,
            created_at, updated_at
          FROM pages;
          DROP TABLE pages;
          ALTER TABLE pages_migrated RENAME TO pages;
          CREATE INDEX IF NOT EXISTS idx_pages_project
            ON pages(project_id, page_number);

          CREATE TABLE slots_migrated (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK (kind IN ('panel', 'reference')),
            page_id TEXT,
            panel_id TEXT,
            role TEXT,
            cast_id TEXT,
            variant_id TEXT,
            tag TEXT,
            status TEXT NOT NULL DEFAULT 'draft',
            reroll_count INTEGER NOT NULL DEFAULT 0,
            inpaint_count INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (project_id, page_id) REFERENCES pages(project_id, id) ON DELETE CASCADE
          );
          INSERT INTO slots_migrated (
            id, project_id, kind, page_id, panel_id, role, cast_id, variant_id,
            tag, status, reroll_count, inpaint_count, created_at, updated_at
          )
          SELECT
            id, project_id, kind, page_id, panel_id, role, cast_id, variant_id,
            tag, status, reroll_count, inpaint_count, created_at, updated_at
          FROM slots;
          DROP TABLE slots;
          ALTER TABLE slots_migrated RENAME TO slots;
          CREATE INDEX IF NOT EXISTS idx_slots_project ON slots(project_id, kind);
          CREATE INDEX IF NOT EXISTS idx_slots_page ON slots(project_id, page_id);
        `);
        this.db.run("COMMIT;");
      } catch (err) {
        try {
          this.db.run("ROLLBACK;");
        } catch {
          // ignore rollback error
        }
        throw err;
      } finally {
        this.db.run("PRAGMA foreign_keys = ON;");
      }
      const fkViolations = this.db
        .query<Record<string, unknown>, []>("PRAGMA foreign_key_check;")
        .all();
      if (fkViolations.length > 0) {
        throw new Error(
          `SQLite foreign_key_check failed after composite PK migration: ${JSON.stringify(fkViolations.slice(0, 5))}`,
        );
      }
    }
  }

  close(): void {
    this.db.close();
  }

  /** `BEGIN IMMEDIATE` トランザクションで複数の更新を原子的に実行する（TOCTOU 防止）。 */
  transaction<T>(fn: () => T): T {
    const wrapped = this.db.transaction(fn);
    return wrapped.immediate();
  }

  createFontCacheStore(settingKey = "fontsCacheV1"): FontCacheStore {
    return {
      get: () => this.getSetting<FontCachePayload>(settingKey),
      set: (payload) => this.setSetting(settingKey, payload),
    };
  }

  getSetting<T>(key: string): T | null {
    const row = this.db
      .query<{ value_json: string }, [string]>(
        "SELECT value_json FROM app_settings WHERE key = ?",
      )
      .get(key);
    if (!row) return null;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  setSetting(key: string, value: unknown): void {
    const now = new Date().toISOString();
    this.db
      .query(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), now);
  }

  // --- 参照クエリ ---

  listProjects(): ProjectRecord[] {
    const rows = this.db
      .query<ProjectRow, []>(
        "SELECT * FROM projects ORDER BY updated_at DESC, id ASC",
      )
      .all();
    return rows.map(rowToProject);
  }

  getProject(projectId: string): ProjectRecord | null {
    const row = this.db
      .query<ProjectRow, [string]>("SELECT * FROM projects WHERE id = ?")
      .get(projectId);
    return row ? rowToProject(row) : null;
  }

  listStorySections(projectId: string): StorySectionRecord[] {
    const rows = this.db
      .query<StorySectionRow, [string]>(
        "SELECT * FROM story_sections WHERE project_id = ? ORDER BY order_index ASC, id ASC",
      )
      .all(projectId);
    return rows.map(rowToStorySection);
  }

  getStorySection(
    projectId: string,
    sectionId: string,
  ): StorySectionRecord | null {
    const row = this.db
      .query<StorySectionRow, [string, string]>(
        "SELECT * FROM story_sections WHERE project_id = ? AND id = ?",
      )
      .get(projectId, sectionId);
    return row ? rowToStorySection(row) : null;
  }

  listPages(projectId: string): PageRecord[] {
    const rows = this.db
      .query<PageRow, [string]>(
        "SELECT * FROM pages WHERE project_id = ? ORDER BY page_number ASC, id ASC",
      )
      .all(projectId);
    return rows.map(rowToPage);
  }

  getPage(projectId: string, pageId: string): PageRecord | null {
    const row = this.db
      .query<PageRow, [string, string]>(
        "SELECT * FROM pages WHERE project_id = ? AND id = ?",
      )
      .get(projectId, pageId);
    return row ? rowToPage(row) : null;
  }

  listSlots(projectId: string): Slot[] {
    const rows = this.db
      .query<SlotRow, [string]>(
        "SELECT * FROM slots WHERE project_id = ? ORDER BY created_at ASC, id ASC",
      )
      .all(projectId);
    return rows.map(rowToSlot);
  }

  getSlot(projectId: string, slotId: string): Slot | null {
    const row = this.db
      .query<SlotRow, [string, string]>(
        "SELECT * FROM slots WHERE project_id = ? AND id = ?",
      )
      .get(projectId, slotId);
    return row ? rowToSlot(row) : null;
  }

  findPanelSlot(
    projectId: string,
    pageId: string,
    panelId: string,
  ): PanelSlot | null {
    const row = this.db
      .query<SlotRow, [string, string, string]>(
        "SELECT * FROM slots WHERE project_id = ? AND kind = 'panel' AND page_id = ? AND panel_id = ?",
      )
      .get(projectId, pageId, panelId);
    return row ? (rowToSlot(row) as PanelSlot) : null;
  }

  findReferenceSlot(
    projectId: string,
    role: ReferenceRole,
    castId: string | null,
    variantId: string,
    tag: string | null,
  ): ReferenceSlot | null {
    const rows = this.db
      .query<SlotRow, [string, string, string]>(
        "SELECT * FROM slots WHERE project_id = ? AND kind = 'reference' AND role = ? AND variant_id = ?",
      )
      .all(projectId, role, variantId);
    const match = rows.find(
      (r) => (r.cast_id ?? null) === castId && (r.tag ?? null) === tag,
    );
    return match ? (rowToSlot(match) as ReferenceSlot) : null;
  }

  listRevisionsForSlot(slotId: string): Revision[] {
    const rows = this.db
      .query<RevisionRow, [string]>(
        "SELECT * FROM revisions WHERE slot_id = ? ORDER BY created_at ASC, rowid ASC",
      )
      .all(slotId);
    return rows.map(rowToRevision);
  }

  listRevisionsForProject(projectId: string): Revision[] {
    const rows = this.db
      .query<RevisionRow, [string]>(
        `SELECT r.* FROM revisions r
         JOIN slots s ON s.id = r.slot_id
         WHERE s.project_id = ?
         ORDER BY r.created_at ASC, r.rowid ASC`,
      )
      .all(projectId);
    return rows.map(rowToRevision);
  }

  listCommandLogs(projectId: string, limit = 100): CommandLogRecord[] {
    const rows = this.db
      .query<CommandLogRow, [string, number]>(
        "SELECT * FROM command_log WHERE project_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?",
      )
      .all(projectId, limit);
    return rows.map(rowToCommandLog);
  }

  getProjectSnapshot(projectId: string): ProjectSnapshot | null {
    const project = this.getProject(projectId);
    if (!project) return null;
    return {
      project,
      storySections: this.listStorySections(projectId),
      pages: this.listPages(projectId),
      slots: this.listSlots(projectId),
      revisions: this.listRevisionsForProject(projectId),
    };
  }

  // --- 内部書込プリミティブ（CommandEngine および ZIP インポータのみが使用） ---

  insertProject(record: ProjectRecord): void {
    this.db
      .query(
        `INSERT INTO projects (
           id, title, reading_direction, aspect_w, aspect_h,
           fountain_source, casts_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.title,
        record.readingDirection,
        record.aspectRatio[0],
        record.aspectRatio[1],
        record.fountainSource,
        JSON.stringify(record.casts),
        record.createdAt,
        record.updatedAt,
      );
  }

  updateProjectScript(
    projectId: string,
    fountainSource: string,
    updatedAt: string,
  ): void {
    this.db
      .query(
        "UPDATE projects SET fountain_source = ?, updated_at = ? WHERE id = ?",
      )
      .run(fountainSource, updatedAt, projectId);
  }

  updateProjectCasts(
    projectId: string,
    casts: readonly CastDefinition[],
    updatedAt: string,
  ): void {
    this.db
      .query("UPDATE projects SET casts_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(casts), updatedAt, projectId);
  }

  upsertStorySectionRow(record: StorySectionRecord): void {
    this.db
      .query(
        `INSERT INTO story_sections (
           id, project_id, order_index, title, location_tag, time_of_day_tag,
           cast_variants_json, background_anchors_json, prop_slot_ids_json,
           prop_specs_json, cast_conditions_json, style_slot_id,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, id) DO UPDATE SET
           order_index = excluded.order_index,
           title = excluded.title,
           location_tag = excluded.location_tag,
           time_of_day_tag = excluded.time_of_day_tag,
           cast_variants_json = excluded.cast_variants_json,
           background_anchors_json = excluded.background_anchors_json,
           prop_slot_ids_json = excluded.prop_slot_ids_json,
           prop_specs_json = excluded.prop_specs_json,
           cast_conditions_json = excluded.cast_conditions_json,
           style_slot_id = excluded.style_slot_id,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.id,
        record.projectId,
        record.orderIndex,
        record.title,
        record.locationTag,
        record.timeOfDayTag,
        JSON.stringify(record.castVariants),
        JSON.stringify(record.backgroundAnchors),
        JSON.stringify(record.propSlotIds),
        JSON.stringify(record.propSpecs ?? {}),
        JSON.stringify(record.castConditions ?? {}),
        record.styleSlotId,
        record.createdAt,
        record.updatedAt,
      );
  }

  insertPage(record: PageRecord): void {
    this.db
      .query(
        `INSERT INTO pages (
           id, project_id, page_number, story_section_id, version, spec_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.projectId,
        record.pageNumber,
        record.storySectionId,
        record.version,
        serializeSpecV04(record.spec),
        record.createdAt,
        record.updatedAt,
      );
  }

  updatePageSpecJson(
    projectId: string,
    pageId: string,
    spec: SpecPageV04,
  ): void {
    this.db
      .query("UPDATE pages SET spec_json = ? WHERE project_id = ? AND id = ?")
      .run(serializeSpecV04(spec), projectId, pageId);
  }

  shiftPageNumbersFrom(
    projectId: string,
    fromPageNumber: number,
    delta: number,
    updatedAt: string,
  ): void {
    this.db
      .query(
        `UPDATE pages
         SET page_number = page_number + ?, updated_at = ?
         WHERE project_id = ? AND page_number >= ?`,
      )
      .run(delta, updatedAt, projectId, fromPageNumber);
  }

  reorderProjectPages(
    projectId: string,
    orderedPageIds: readonly string[],
    updatedAt: string,
  ): void {
    const stmt = this.db.query(
      `UPDATE pages
       SET page_number = ?, updated_at = ?
       WHERE project_id = ? AND id = ?`,
    );
    orderedPageIds.forEach((pageId, idx) => {
      stmt.run(idx + 1, updatedAt, projectId, pageId);
    });
  }

  deletePageRow(projectId: string, pageId: string): boolean {
    const result = this.db
      .query("DELETE FROM pages WHERE project_id = ? AND id = ?")
      .run(projectId, pageId);
    return result.changes === 1;
  }

  /**
   * CAS（Compare-And-Swap）による楽観ロック更新。
   * `expectedVersion` が一致した時のみ `version = expectedVersion + 1` へ更新し `true` を返す。
   */
  casUpdatePageSpec(
    projectId: string,
    pageId: string,
    expectedVersion: number,
    nextSpec: SpecPageV04,
    updatedAt: string,
  ): boolean {
    const result = this.db
      .query(
        `UPDATE pages
         SET spec_json = ?, version = ?, updated_at = ?
         WHERE project_id = ? AND id = ? AND version = ?`,
      )
      .run(
        serializeSpecV04(nextSpec),
        expectedVersion + 1,
        updatedAt,
        projectId,
        pageId,
        expectedVersion,
      );
    return result.changes === 1;
  }

  insertSlot(slot: Slot, now: string): void {
    if (slot.kind === "panel") {
      this.db
        .query(
          `INSERT INTO slots (
             id, project_id, kind, page_id, panel_id, status, reroll_count, inpaint_count, created_at, updated_at
           ) VALUES (?, ?, 'panel', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          slot.id,
          slot.projectId,
          slot.pageId,
          slot.panelId,
          slot.status,
          slot.rerollCount,
          slot.inpaintCount,
          now,
          now,
        );
      return;
    }
    this.db
      .query(
        `INSERT INTO slots (
           id, project_id, kind, role, cast_id, variant_id, tag, status, reroll_count, inpaint_count, created_at, updated_at
         ) VALUES (?, ?, 'reference', ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
      )
      .run(
        slot.id,
        slot.projectId,
        slot.role,
        slot.castId,
        slot.variantId,
        slot.tag,
        slot.status,
        now,
        now,
      );
  }

  updateSlotCountersAndStatus(
    slotId: string,
    patch: { status?: SlotStatus; rerollCount?: number; inpaintCount?: number },
    updatedAt: string,
  ): void {
    const row = this.db
      .query<SlotRow, [string]>("SELECT * FROM slots WHERE id = ?")
      .get(slotId);
    if (!row) return;
    this.db
      .query(
        "UPDATE slots SET status = ?, reroll_count = ?, inpaint_count = ?, updated_at = ? WHERE id = ?",
      )
      .run(
        patch.status ?? row.status,
        patch.rerollCount ?? row.reroll_count,
        patch.inpaintCount ?? row.inpaint_count,
        updatedAt,
        slotId,
      );
  }

  insertRevisionRow(rev: Revision): void {
    this.db
      .query(
        `INSERT INTO revisions (
           id, slot_id, parent_id, kind, image_path, mask_path, audit_score, is_active, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rev.id,
        rev.slotId,
        rev.parentId,
        rev.kind,
        rev.imagePath,
        rev.maskPath,
        rev.auditScore,
        rev.isActive ? 1 : 0,
        rev.createdAt,
      );
  }

  setActiveRevisionRow(slotId: string, activeRevisionId: string): void {
    this.db
      .query(
        "UPDATE revisions SET is_active = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE slot_id = ?",
      )
      .run(activeRevisionId, slotId);
  }

  insertCommandLog(entry: CommandLogRecord): void {
    this.db
      .query(
        `INSERT INTO command_log (
           id, project_id, page_id, actor, command_type,
           expected_version, resulting_version, payload_json, diff_patch, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.projectId,
        entry.pageId,
        entry.actor,
        entry.commandType,
        entry.expectedVersion,
        entry.resultingVersion,
        entry.payloadJson,
        entry.diffPatch,
        entry.createdAt,
      );
  }

  insertDecisionComparison(record: {
    id?: string;
    projectId: string;
    slotId?: string | null;
    taskKind: string;
    primaryModel: string;
    secondaryModel: string;
    result: unknown;
    createdAt?: string;
  }): {
    id: string;
    projectId: string;
    slotId: string | null;
    taskKind: string;
    primaryModel: string;
    secondaryModel: string;
    result: unknown;
    createdAt: string;
  } {
    const id = record.id ?? createEntityId("dcmp");
    const createdAt = record.createdAt ?? new Date().toISOString();
    const slotId = record.slotId ?? null;
    this.db
      .query(
        `INSERT INTO decision_comparisons (
           id, project_id, slot_id, task_kind, primary_model, secondary_model, result_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        record.projectId,
        slotId,
        record.taskKind,
        record.primaryModel,
        record.secondaryModel,
        JSON.stringify(record.result),
        createdAt,
      );
    return {
      id,
      projectId: record.projectId,
      slotId,
      taskKind: record.taskKind,
      primaryModel: record.primaryModel,
      secondaryModel: record.secondaryModel,
      result: record.result,
      createdAt,
    };
  }

  listDecisionComparisons(
    projectId: string,
    limit = 100,
  ): Array<{
    id: string;
    projectId: string;
    slotId: string | null;
    taskKind: string;
    primaryModel: string;
    secondaryModel: string;
    result: unknown;
    createdAt: string;
  }> {
    const rows = this.db
      .query<
        {
          id: string;
          project_id: string;
          slot_id: string | null;
          task_kind: string;
          primary_model: string;
          secondary_model: string;
          result_json: string;
          created_at: string;
        },
        [string, number]
      >(
        "SELECT * FROM decision_comparisons WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
      )
      .all(projectId, limit);
    return rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      slotId: row.slot_id,
      taskKind: row.task_kind,
      primaryModel: row.primary_model,
      secondaryModel: row.secondary_model,
      result: JSON.parse(row.result_json),
      createdAt: row.created_at,
    }));
  }
}
