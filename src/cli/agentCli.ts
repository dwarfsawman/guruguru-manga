/**
 * ADR-002 / ADR-004 エージェント用 CLI（`bun compile --trim` 単一バイナリ化対応）。
 *
 * 規約:
 * - DB や JSON ファイルを直接書き換えず、すべて実行時注入された `--server`（または `GURUGURU_MANGA_SERVER_URL`）上の
 *   共通 Command API (`POST /api/commands`, `actor: "agent"`) を経由する。
 * - 設定・外部アセットパス（脚本 `.fountain`, テンプレート `.json5`, 出力 `.png` / `.zip`）はすべて引数でバイナリ外から明示注入する。
 */
import { mkdirSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { BODY_FACING_8, type BodyFacing8 } from "../shared/domain";
import type { MangaCommand } from "../shared/commands";

export interface CliRunContext {
  argv: readonly string[];
  env?: Record<string, string | undefined>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

interface ParsedFlags {
  subcommand: string;
  flags: Map<string, string | boolean>;
}

function parseArgv(argv: readonly string[]): ParsedFlags {
  const subcommand = argv[0] && !argv[0].startsWith("-") ? argv[0] : "help";
  const startIdx = argv[0] && !argv[0].startsWith("-") ? 1 : 0;
  const flags = new Map<string, string | boolean>();

  for (let i = startIdx; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (!token.startsWith("--")) continue;
    const eqIdx = token.indexOf("=");
    if (eqIdx >= 0) {
      const key = token.slice(2, eqIdx);
      const val = token.slice(eqIdx + 1);
      flags.set(key, val);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(key, next);
      i += 1;
    } else {
      flags.set(key, true);
    }
  }

  return { subcommand, flags };
}

function requireStringFlag(
  flags: ReadonlyMap<string, string | boolean>,
  name: string,
): string {
  const val = flags.get(name);
  if (typeof val !== "string" || !val.trim()) {
    throw new Error(`Missing required flag --${name}`);
  }
  return val.trim();
}

function optionalStringFlag(
  flags: ReadonlyMap<string, string | boolean>,
  name: string,
): string | undefined {
  const val = flags.get(name);
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

function parseNumberTuple<N extends number>(
  raw: string,
  expectedLength: N,
  flagName: string,
): number[] {
  const nums = raw.split(",").map((s) => Number(s.trim()));
  if (nums.length !== expectedLength || nums.some((n) => !Number.isFinite(n))) {
    throw new Error(
      `Flag --${flagName} expects ${expectedLength} comma-separated numbers, got "${raw}"`,
    );
  }
  return nums;
}

function usageText(): string {
  return [
    "guruguru-manga-cli — Agent CLI for guruguru-manga (SPEC v0.4 Command API client)",
    "",
    "Global flags:",
    "  --server <url>             Server base URL (or env GURUGURU_MANGA_SERVER_URL, default http://127.0.0.1:5180)",
    "",
    "Subcommands:",
    "  health",
    "  presets",
    "  projects",
    "  get-project        --project <id>",
    "  get-page           --project <id> --page <pageId>",
    "  commands-log       --project <id> [--limit <n>]",
    "  exec               (--json <commandJson> | --file <commandJsonPath>)",
    "  create-project     --title <title> [--id <id>] [--script <fountainPath>] [--dir rtl|ltr]",
    "  update-script      --project <id> --script <fountainPath>",
    "  create-page        --project <id> [--id <pageId>] [--preset <presetId> | --template <json5Path>]",
    "  split-panel        --project <id> --page <pageId> --expected-version <v> --panel <panelId> --line <x1,y1,x2,y2> [--gutter <g>] [--new-panel-id <id>]",
    "  upsert-pawn        --project <id> --page <pageId> --expected-version <v> --panel <panelId> --id <pawnId> --cast <castId> --bbox <x1,y1,x2,y2> --facing <N|NE|E|SE|S|SW|W|NW> [--pose <note>] [--variant <v>] [--allow-breakout]",
    "  add-pin            --project <id> --page <pageId> --expected-version <v> --panel <panelId> --id <pinId> --pos <x,y> --instruction <text> [--pawn <pawnId>] [--noun <noun>]",
    "  auto-balloons      --project <id> --page <pageId> --expected-version <v> --file <itemsJsonPath> [--seed <n>]",
    "  render-preview     --project <id> --page <pageId> --out <pngPath> [--width <px>]",
    "  export-zip         --project <id> --out <zipPath>",
    "  import-zip         --in <zipPath> [--project <overrideId>]",
  ].join("\n");
}

async function sendAgentCommand(
  serverUrl: string,
  command: MangaCommand,
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${serverUrl}/api/commands`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ actor: "agent", command }),
  });
  const body = await res.json();
  return { status: res.status, body };
}

export async function runAgentCli(ctx: CliRunContext): Promise<number> {
  const writeOut = ctx.stdout ?? ((s: string) => console.log(s));
  const writeErr = ctx.stderr ?? ((s: string) => console.error(s));
  const env = ctx.env ?? (process.env as Record<string, string | undefined>);

  try {
    const { subcommand, flags } = parseArgv(ctx.argv);
    if (subcommand === "help" || flags.get("help") === true) {
      writeOut(usageText());
      return 0;
    }

    const serverUrl = (
      optionalStringFlag(flags, "server") ??
      env.GURUGURU_MANGA_SERVER_URL ??
      "http://127.0.0.1:5180"
    ).replace(/\/+$/, "");

    switch (subcommand) {
      case "health": {
        const res = await fetch(`${serverUrl}/api/health`);
        writeOut(JSON.stringify(await res.json(), null, 2));
        return res.ok ? 0 : 1;
      }

      case "presets": {
        const res = await fetch(`${serverUrl}/api/presets`);
        writeOut(JSON.stringify(await res.json(), null, 2));
        return res.ok ? 0 : 1;
      }

      case "projects": {
        const res = await fetch(`${serverUrl}/api/projects`);
        writeOut(JSON.stringify(await res.json(), null, 2));
        return res.ok ? 0 : 1;
      }

      case "get-project": {
        const projectId = requireStringFlag(flags, "project");
        const res = await fetch(
          `${serverUrl}/api/projects/${encodeURIComponent(projectId)}`,
        );
        writeOut(JSON.stringify(await res.json(), null, 2));
        return res.ok ? 0 : 1;
      }

      case "get-page": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = requireStringFlag(flags, "page");
        const res = await fetch(
          `${serverUrl}/api/projects/${encodeURIComponent(projectId)}/pages/${encodeURIComponent(pageId)}`,
        );
        writeOut(JSON.stringify(await res.json(), null, 2));
        return res.ok ? 0 : 1;
      }

      case "commands-log": {
        const projectId = requireStringFlag(flags, "project");
        const limit = optionalStringFlag(flags, "limit") ?? "100";
        const res = await fetch(
          `${serverUrl}/api/projects/${encodeURIComponent(projectId)}/commands?limit=${encodeURIComponent(limit)}`,
        );
        writeOut(JSON.stringify(await res.json(), null, 2));
        return res.ok ? 0 : 1;
      }

      case "exec": {
        const inlineJson = optionalStringFlag(flags, "json");
        const filePath = optionalStringFlag(flags, "file");
        if (!inlineJson && !filePath) {
          throw new Error(
            "exec requires either --json <commandJson> or --file <path>",
          );
        }
        const rawText =
          inlineJson ?? (await Bun.file(resolve(filePath!)).text());
        const command = JSON.parse(rawText) as MangaCommand;
        const { status, body } = await sendAgentCommand(serverUrl, command);
        writeOut(JSON.stringify(body, null, 2));
        return status >= 200 && status < 300 ? 0 : 1;
      }

      case "create-project": {
        const title = requireStringFlag(flags, "title");
        const projectId = optionalStringFlag(flags, "id");
        const dirRaw = optionalStringFlag(flags, "dir") ?? "rtl";
        if (dirRaw !== "rtl" && dirRaw !== "ltr") {
          throw new Error(`--dir must be "rtl" or "ltr", got "${dirRaw}"`);
        }
        const scriptPath = optionalStringFlag(flags, "script");
        const fountainSource = scriptPath
          ? await Bun.file(resolve(scriptPath)).text()
          : "";

        const { status, body } = await sendAgentCommand(serverUrl, {
          type: "create-project",
          ...(projectId ? { projectId } : {}),
          title,
          readingDirection: dirRaw,
          aspectRatio: [182, 257],
          fountainSource,
          casts: [],
        });
        writeOut(JSON.stringify(body, null, 2));
        return status >= 200 && status < 300 ? 0 : 1;
      }

      case "update-script": {
        const projectId = requireStringFlag(flags, "project");
        const scriptPath = requireStringFlag(flags, "script");
        const fountainSource = await Bun.file(resolve(scriptPath)).text();
        const { status, body } = await sendAgentCommand(serverUrl, {
          type: "update-script",
          projectId,
          fountainSource,
        });
        writeOut(JSON.stringify(body, null, 2));
        return status >= 200 && status < 300 ? 0 : 1;
      }

      case "create-page": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = optionalStringFlag(flags, "id");
        const presetId = optionalStringFlag(flags, "preset");
        const templatePath = optionalStringFlag(flags, "template");
        const externalTemplateJson5 = templatePath
          ? await Bun.file(resolve(templatePath)).text()
          : undefined;

        const { status, body } = await sendAgentCommand(serverUrl, {
          type: "create-page",
          projectId,
          ...(pageId ? { pageId } : {}),
          ...(presetId ? { presetId } : {}),
          ...(externalTemplateJson5 ? { externalTemplateJson5 } : {}),
        });
        writeOut(JSON.stringify(body, null, 2));
        return status >= 200 && status < 300 ? 0 : 1;
      }

      case "split-panel": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = requireStringFlag(flags, "page");
        const expectedVersion = Number(
          requireStringFlag(flags, "expected-version"),
        );
        const panelId = requireStringFlag(flags, "panel");
        const [x1, y1, x2, y2] = parseNumberTuple(
          requireStringFlag(flags, "line"),
          4,
          "line",
        );
        const gutter = Number(optionalStringFlag(flags, "gutter") ?? "0.02");
        const newPanelId = optionalStringFlag(flags, "new-panel-id");

        const { status, body } = await sendAgentCommand(serverUrl, {
          type: "split-panel",
          projectId,
          pageId,
          expectedVersion,
          panelId,
          ...(newPanelId ? { newPanelId } : {}),
          lineStart: [x1!, y1!],
          lineEnd: [x2!, y2!],
          gutter,
        });
        writeOut(JSON.stringify(body, null, 2));
        return status >= 200 && status < 300 ? 0 : 1;
      }

      case "upsert-pawn": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = requireStringFlag(flags, "page");
        const expectedVersion = Number(
          requireStringFlag(flags, "expected-version"),
        );
        const panelId = requireStringFlag(flags, "panel");
        const pawnId = requireStringFlag(flags, "id");
        const castId = requireStringFlag(flags, "cast");
        const [bx1, by1, bx2, by2] = parseNumberTuple(
          requireStringFlag(flags, "bbox"),
          4,
          "bbox",
        );
        const facingRaw = requireStringFlag(flags, "facing") as BodyFacing8;
        if (!(BODY_FACING_8 as readonly string[]).includes(facingRaw)) {
          throw new Error(
            `--facing must be one of ${BODY_FACING_8.join(",")}, got "${facingRaw}"`,
          );
        }
        const poseNote = optionalStringFlag(flags, "pose");
        const variantId = optionalStringFlag(flags, "variant") ?? "base";
        const allowBreakout = flags.get("allow-breakout") === true;

        const { status, body } = await sendAgentCommand(serverUrl, {
          type: "upsert-stage-pawn",
          projectId,
          pageId,
          expectedVersion,
          panelId,
          pawn: {
            id: pawnId,
            castId,
            variantId,
            bbox: [bx1!, by1!, bx2!, by2!],
            facing: facingRaw,
            ...(poseNote ? { poseNote } : {}),
            allowBreakout,
            zOrder: 0,
          },
        });
        writeOut(JSON.stringify(body, null, 2));
        return status >= 200 && status < 300 ? 0 : 1;
      }

      case "add-pin": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = requireStringFlag(flags, "page");
        const expectedVersion = Number(
          requireStringFlag(flags, "expected-version"),
        );
        const panelId = requireStringFlag(flags, "panel");
        const pinId = requireStringFlag(flags, "id");
        const [px, py] = parseNumberTuple(
          requireStringFlag(flags, "pos"),
          2,
          "pos",
        );
        const instruction = requireStringFlag(flags, "instruction");
        const pawnId = optionalStringFlag(flags, "pawn") ?? null;
        const targetNoun = optionalStringFlag(flags, "noun");

        const { status, body } = await sendAgentCommand(serverUrl, {
          type: "add-feedback-pin",
          projectId,
          pageId,
          expectedVersion,
          panelId,
          pin: {
            id: pinId,
            position: [px!, py!],
            pawnId,
            ...(targetNoun ? { targetNoun } : {}),
            instruction,
            resolved: false,
          },
        });
        writeOut(JSON.stringify(body, null, 2));
        return status >= 200 && status < 300 ? 0 : 1;
      }

      case "auto-balloons": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = requireStringFlag(flags, "page");
        const expectedVersion = Number(
          requireStringFlag(flags, "expected-version"),
        );
        const itemsPath = resolve(requireStringFlag(flags, "file"));
        const seed = Number(optionalStringFlag(flags, "seed") ?? "1");
        const items = JSON.parse(await Bun.file(itemsPath).text()) as Extract<
          MangaCommand,
          { type: "auto-layout-balloons" }
        >["items"];

        const { status, body } = await sendAgentCommand(serverUrl, {
          type: "auto-layout-balloons",
          projectId,
          pageId,
          expectedVersion,
          seed,
          avoidZones: [],
          items,
        });
        writeOut(JSON.stringify(body, null, 2));
        return status >= 200 && status < 300 ? 0 : 1;
      }

      case "render-preview": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = requireStringFlag(flags, "page");
        const outPath = resolve(requireStringFlag(flags, "out"));
        const width = optionalStringFlag(flags, "width") ?? "640";

        const res = await fetch(
          `${serverUrl}/api/projects/${encodeURIComponent(projectId)}/pages/${encodeURIComponent(pageId)}/preview.png?width=${encodeURIComponent(width)}`,
        );
        if (!res.ok) {
          writeErr(await res.text());
          return 1;
        }
        const pngBytes = new Uint8Array(await res.arrayBuffer());
        const parent = dirname(outPath);
        if (!existsSync(parent)) {
          mkdirSync(parent, { recursive: true });
        }
        await Bun.write(outPath, pngBytes);
        writeOut(
          JSON.stringify(
            {
              ok: true,
              projectId,
              pageId,
              outPath,
              byteLength: pngBytes.byteLength,
            },
            null,
            2,
          ),
        );
        return 0;
      }

      case "export-zip": {
        const projectId = requireStringFlag(flags, "project");
        const outPath = resolve(requireStringFlag(flags, "out"));
        const res = await fetch(
          `${serverUrl}/api/projects/${encodeURIComponent(projectId)}/archive.zip`,
        );
        if (!res.ok) {
          writeErr(await res.text());
          return 1;
        }
        const zipBytes = new Uint8Array(await res.arrayBuffer());
        const parent = dirname(outPath);
        if (!existsSync(parent)) {
          mkdirSync(parent, { recursive: true });
        }
        await Bun.write(outPath, zipBytes);
        writeOut(
          JSON.stringify(
            {
              ok: true,
              projectId,
              outPath,
              byteLength: zipBytes.byteLength,
            },
            null,
            2,
          ),
        );
        return 0;
      }

      case "import-zip": {
        const inPath = resolve(requireStringFlag(flags, "in"));
        const overrideId = optionalStringFlag(flags, "project");
        const zipBytes = await Bun.file(inPath).bytes();
        const query = overrideId
          ? `?projectId=${encodeURIComponent(overrideId)}`
          : "";
        const res = await fetch(
          `${serverUrl}/api/projects/import-zip${query}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/zip" },
            body: zipBytes,
          },
        );
        writeOut(JSON.stringify(await res.json(), null, 2));
        return res.ok ? 0 : 1;
      }

      default:
        throw new Error(
          `Unknown subcommand "${subcommand}". Run with --help for usage.`,
        );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeErr(JSON.stringify({ ok: false, error: message }));
    return 1;
  }
}

if (import.meta.main) {
  const exitCode = await runAgentCli({ argv: Bun.argv.slice(2) });
  process.exit(exitCode);
}
