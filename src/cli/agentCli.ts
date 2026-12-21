/**
 * ADR-002 / ADR-004 / ADR-007 / ADR-008 エージェント用 CLI（`bun compile --trim` 単一バイナリ化対応）。
 *
 * 規約:
 * - DB や JSON ファイルを直接書き換えず、すべて実行時注入された `--server`（または `GURUGURU_MANGA_SERVER_URL`）上の
 *   共通 Command API (`POST /api/commands`, `actor: "agent"`) およびサーバーエンドポイントを経由する。
 * - 設定・外部アセットパス（脚本 `.fountain`, テンプレート `.json5`, 出力 `.psd` / `.png` / `.pdf` / `.txt` / `.json` / `.zip`）は
 *   すべて引数でバイナリ外から明示注入する。
 * - ソースコードを読まなくても完走できるよう `workflow`, `help <subcommand>`, `<subcommand> --help`, `schema` を内蔵する。
 */
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { MangaCommand, PageRecord } from "../shared/commands";
import {
  BODY_FACING_8,
  CAST_ARCHETYPES,
  PRINCIPAL_REQUIRED_REFERENCE_ROLES,
  SUPPORTING_REQUIRED_REFERENCE_ROLES,
  type BodyFacing8,
  type CastArchetype,
  type CastBalloonStylePreference,
  type CastTier,
  type CastVoiceProfile,
  type ReferenceRole,
} from "../shared/domain";
import { extractLayoutFeatures } from "../shared/layoutFeatures";
import {
  describeScriptMangaLayouts,
  emphasizedSlotForLayout,
  findLayoutPreset,
  layoutAreaProfile,
  scriptMangaLayoutCandidates,
} from "../shared/layoutPresets";
import { MANGA_VISUAL_SCALES } from "../shared/mangaTypes";
import { panelBounds } from "../shared/pageLayout";
import {
  SFX_HALO_STYLES,
  SFX_ORIENTATIONS,
  SFX_STYLES,
  type SfxHaloStyle,
  type SfxOrientation,
  type SfxStyle,
} from "../shared/sfxStyle";
import {
  CAMERA_ELEVATIONS,
  PROTRUSION_EDGES,
  type CameraElevation,
  type ProtrusionEdge,
} from "../shared/specV04";

export interface CliRunContext {
  argv: readonly string[];
  env?: Record<string, string | undefined>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

interface ParsedFlags {
  subcommand: string;
  positionals: string[];
  flags: Map<string, string | boolean>;
}

function parseArgv(argv: readonly string[]): ParsedFlags {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];
  let subcommand: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "-h") {
      flags.set("help", true);
      continue;
    }
    if (!token.startsWith("--")) {
      if (subcommand === null) {
        subcommand = token;
      } else {
        positionals.push(token);
      }
      continue;
    }
    const eqIdx = token.indexOf("=");
    if (eqIdx >= 0) {
      const key = token.slice(2, eqIdx);
      const val = token.slice(eqIdx + 1);
      flags.set(key, val);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    // Before subcommand, only value-taking global flags like --server consume the next token
    const isBooleanFlag =
      key === "help" ||
      key === "allow-breakout" ||
      key === "compare" ||
      key === "clear" ||
      key === "compact" ||
      key === "prefer-diagonal" ||
      (subcommand === null && key !== "server");
    if (!isBooleanFlag && next !== undefined && !next.startsWith("--")) {
      flags.set(key, next);
      i += 1;
    } else {
      flags.set(key, true);
    }
  }

  return { subcommand: subcommand ?? "help", positionals, flags };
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

function parseKeyValuePairs(raw?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const part of raw.split(/[,;](?=\s*[a-zA-Z0-9_.:-]+\s*=)/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      throw new Error(
        `Expected key=value pair, got "${trimmed}" (comma- or semicolon-separated list)`,
      );
    }
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

async function writeBinaryFile(
  outPath: string,
  bytes: Uint8Array,
): Promise<void> {
  const parent = dirname(outPath);
  if (!existsSync(parent)) {
    mkdirSync(parent, { recursive: true });
  }
  await Bun.write(outPath, bytes);
}

async function fetchPageRecord(
  serverUrl: string,
  projectId: string,
  pageId: string,
): Promise<PageRecord> {
  const res = await fetch(
    `${serverUrl}/api/projects/${encodeURIComponent(projectId)}/pages/${encodeURIComponent(pageId)}`,
  );
  const body = (await res.json()) as {
    ok?: boolean;
    page?: PageRecord;
    error?: string;
  };
  if (!res.ok || !body.page) {
    throw new Error(
      body.error ?? `Failed to fetch page "${pageId}" (${res.status})`,
    );
  }
  return body.page;
}

interface LayoutCatalogEntry {
  id: string;
  name: string;
  panelCount: number;
  description: string;
  emphasizedSlotOrder: number | null;
  figureSlotOrder: number | null;
  hasBleed: boolean;
  hasDiagonal: boolean;
  areaShares: number[];
  slotAspectRatios: number[];
}

function buildLayoutCatalogSpec(): {
  note: string;
  figureSlotRule: string;
  additionalSpecialPresets: Array<{
    id: string;
    name: string;
    panelCount: number;
    description: string;
  }>;
  byPanelCount: Record<string, LayoutCatalogEntry[]>;
} {
  const byPanelCount: Record<string, LayoutCatalogEntry[]> = {};
  for (let count = 1; count <= 6; count += 1) {
    const ids = scriptMangaLayoutCandidates(count);
    const descriptors = describeScriptMangaLayouts(ids);
    byPanelCount[String(count)] = descriptors.map((desc) => {
      const preset = findLayoutPreset(desc.id);
      const emphasizedIdx = preset
        ? emphasizedSlotForLayout(desc.id, preset.layout)
        : null;
      const hasBleed = preset
        ? preset.layout.panels.some((panel) => {
            const [x1, y1, x2, y2] = panelBounds(panel.shape);
            return x1 < 0 || y1 < 0 || x2 > 1 || y2 > preset.layout.page.height;
          })
        : false;
      const areaShares = (layoutAreaProfile(desc.id) ?? []).map((share) =>
        Number(share.toFixed(3)),
      );
      const features = preset
        ? extractLayoutFeatures(desc.id, preset.layout)
        : null;
      const slotAspectRatios = features
        ? features.slots.map((slot) => slot.aspectRatio)
        : [];
      return {
        id: desc.id,
        name: preset?.name ?? desc.id,
        panelCount: desc.panelCount,
        description: desc.description,
        emphasizedSlotOrder: emphasizedIdx !== null ? emphasizedIdx + 1 : null,
        figureSlotOrder: desc.figureSlot ?? null,
        hasBleed,
        hasDiagonal: features?.hasDiagonal ?? false,
        areaShares,
        slotAspectRatios,
      };
    });
  }

  const specialDescriptors = describeScriptMangaLayouts([
    "builtin:yonkoma",
    "builtin:cover",
  ]);
  const additionalSpecialPresets = specialDescriptors.map((desc) => ({
    id: desc.id,
    name: findLayoutPreset(desc.id)?.name ?? desc.id,
    panelCount: desc.panelCount,
    description: desc.description,
  }));

  return {
    note: 'Query live preset geometry and reading-order panel IDs via "bun run cli presets --panel-count <1..6>", or rank presets automatically from beat demands via "bun run cli match-layouts".',
    figureSlotRule:
      'Presets with figureSlotOrder != null (builtin:three-figure-left, builtin:four-figure-left) contain a borderless full-body punch-out slot (role="figure"). match-layouts rejects them with hardViolation="figure-slot-unwanted" unless the panel demand explicitly sets requiredRole: "figure". Reserve figure slots for character-defining full-body beats with minimal dialogue.',
    additionalSpecialPresets,
    byPanelCount,
  };
}

const WORKFLOW_SPEC = {
  title: "guruguru-manga End-to-End Agent Manga Production Playbook",
  schemaVersion: "0.4.0",
  coordinateSystem: {
    preset: "width-relative-top-left",
    pageWidth: 1.0,
    b5PageHeight: 1.412088,
    readingDirection: "rtl (top-to-bottom, right-to-left within each row)",
    bleedOvershootMax: 0.02,
    tip: "Use --panel-bbox <rx1,ry1,rx2,ry2> on upsert-pawn and --panel-center <rx,ry> on upsert-sfx to avoid manual page-coordinate float math.",
  },
  enums: {
    readingDirection: ["rtl", "ltr"] as const,
    castTier: ["principal", "supporting", "mob"] as const,
    castArchetype: [...CAST_ARCHETYPES],
    telecomStyle: ["telecom", "machine", "normal"] as const,
    referenceRole: [
      "front_face",
      "full_body",
      "turnaround_front",
      "turnaround_side",
      "turnaround_back",
      "expressions",
      "background_anchor",
      "prop",
      "style",
    ] as const,
    principalRequiredRoles: [...PRINCIPAL_REQUIRED_REFERENCE_ROLES],
    supportingRequiredRoles: [...SUPPORTING_REQUIRED_REFERENCE_ROLES],
    visualScale: [...MANGA_VISUAL_SCALES],
    shotScale: ["closeup", "medium", "wide", "establishing"] as const,
    backgroundMode: ["scene", "effect", "blank"] as const,
    protrusionEdges: [...PROTRUSION_EDGES],
    bodyFacing8: [...BODY_FACING_8],
    cameraElevation: [...CAMERA_ELEVATIONS],
    semanticKind: ["dialogue", "monologue", "narration", "sfx"] as const,
    balloonStyle: [
      "normal",
      "thought",
      "shout",
      "telecom",
      "machine",
      "vo",
      "caption",
      "monitor",
    ] as const,
    balloonShape: [
      "ellipse",
      "rounded",
      "cloud",
      "jagged",
      "thought",
      "compound",
      "spike",
      "roundRect",
      "caption",
    ] as const,
    writingMode: ["vertical-rl", "horizontal-tb"] as const,
    sfxStage: ["draft", "clean"] as const,
    sfxStyle: [...SFX_STYLES],
    sfxOrientation: [...SFX_ORIENTATIONS],
    sfxHaloStyle: [...SFX_HALO_STYLES],
    toneMode: ["color", "grayscale", "halftone"] as const,
    decisionModel: ["gemini-decision-2", "jev-1.16.0"] as const,
  },
  dialogueAndSizingGuidelines: {
    recommendedPanelsPerPage: [3, 5] as const,
    supportedPanelCountRange: [1, 6] as const,
    recommendedCharsPerBalloon: {
      sweetSpot: [4, 28] as const,
      compoundAutoSwitchAt: 34,
      hardPageCapacityChars: 900,
    },
    fontSize: {
      default: 0.022,
      min: 0.012,
      max: 0.2,
      shrinkRetrySequence: [0.0185, 0.016, 0.014, 0.012] as const,
      tip: "If outcome.unplacedBalloonIds is non-empty, shrink fontSize step-by-step down to 0.012 (for dense 3-balloon panels, also equalize sibling balloons in that panel to 0.016), split long dialogue into two balloons, move nearby SFX out of corners, or pick a taller preset via match-layouts.",
    },
    rubyNotation:
      "Use ｜親文字《ルビ》 (explicit pipe supports any ruby including Katakana/ASCII) or 漢字《ひらがな》 (implicit pipe-less Han ruby matches Hiragana only, so codenames like 機械知性群《ナイトメア》, 企業連合《AEGIS》, and 機動兵器《WHITE RABBIT》 stay literal in both balloons and dialogue.txt).",
    fieldLimits: {
      pawnConditionNoteMaxChars: 200,
      panelSceneNoteMaxChars: 400,
      sectionPropSlotIdsMax: 12,
      compiledPropsPerPanelMax: 2,
    },
    sfxCoordinateRule:
      "Always run upsert-sfx before auto-balloons so the balloon solver treats SFX boxes as hard avoid zones. --panel-center uses panel-relative [0..1], while --size <w,h> uses page-width normalized units (e.g. 0.24,0.10). SFX placed on a face/head or full-body torso centerline are auto-nudged with warning sfx-subject-nudged.",
    sfxSubtractionAndStylingRule:
      "Apply subtraction: omit SFX when explosions, gunfire, or eye glints already read visually (keep <= max(3, ceil(panels * 0.65)) per page to avoid sfx-overcrowding). Acoustic styles (--style auto|impact|sharp|electronic|rumble|subtle) automatically select distinct fonts, shear/crescendo/tremor, and luminance-adaptive halos (--halo-style auto|solid|thin_invert|soft_glow|none) that invert black-on-dark into white ink + thin dark outline or soft glow.",
    freeFormAndDiagonalLayoutRule:
      "For action/climax pages, pass --prefer-diagonal to match-layouts (9 diagonal/asymmetric/insert presets across 2..6 panels), cut arbitrary diagonal dividers via split-panel --angle <-45..45> [--ratio 0.5] (or --line), and adjust shared gutters from get-page (.sharedBoundaries) via slide-boundary / slant-boundary.",
    protrusionBreakoutRule:
      'Pass protrusionEdges (e.g. ["top", "right"]) in match-layouts demands so slots with interior clearance win. Either keep overscan inside the gutter (~0.015..0.025) or commit to a bold intentional overlap (>= 0.06, avoiding shallow <0.045 slivers into neighbor panels). Rust export automatically clips accidental shallow micro-slivers into neighboring panels while preserving gutter and deep breakouts.',
    castVoiceProfileRule:
      "Set --archetype (human|mecha|creature|object), --balloon-style, --telecom-style (telecom|machine|normal), and --writing-mode on upsert-cast so every character/mecha/AI/radio voice uses scoped audits and consistent balloon styling episode-wide without repeating overrides on every line.",
    propAndConditionContinuityRule:
      "Use upsert-section --cast-conditions and --prop-scales (or --prop-specs) for injury/clothing damage continuity and fixed prop physical scales (single unique instance enforcement). Scope props per panel via update-panel --active-props <id1,id2|none|inherit> and upsert-pawn --held-prop / --condition.",
    backgroundAnchorKeyRule:
      'Bind StorySection --bg-anchors with key "establishing=<bgSlotId>" (the default fallback viewTag key). Use --view-tag on update-panel for camera angle/background anchor lookup ("establishing", "reverse", etc.), --scene-note for establishing/environment focus cues (max 400 chars), and pawn --pose notes for character actions.',
    speakerBindingRule:
      "For registered cast speakers set both speakerCastId and localized speakerLabel; for unregistered/off-screen voices (radio, PA, narrator), omit speakerCastId (or set null) and set speakerLabel so reading-order dialogue exports retain the speaker prefix.",
    variantAppearanceSyntax:
      'In upsert-cast --prompt, put shared invariant traits before the first semicolon and variant-specific outfits after labeled semicolons (e.g. "silver bob hair, violet eyes; young_pilot: white lunar plugsuit and helmet; courier: bare-headed, dark leather jacket").',
    panelIdAliasRule:
      "In auto-balloons JSON items, both panelId and preferredPanelId are accepted (preferredPanelId takes precedence if both are set). Optional preferredCenter: [x, y] hints narration/footer placement. Persisted SAM3 detectedFaceAvoidZones and pawn upper-head zones are merged automatically. Shout/jagged burst balloons automatically suppress tails (tail=null).",
  },
  layoutCatalog: buildLayoutCatalogSpec(),
  castTierGate: {
    enforcedAt:
      "generate-panel only (storyboarding/pawns work before sheets exist)",
    tiers: {
      principal: {
        requiredRoles: PRINCIPAL_REQUIRED_REFERENCE_ROLES,
        howToSatisfy:
          "prepare-references --project <id> --cast <castId> --variant <variantId>",
      },
      supporting: {
        requiredRoles: SUPPORTING_REQUIRED_REFERENCE_ROLES,
        howToSatisfy:
          "prepare-references --project <id> --cast <castId> --variant <variantId>",
      },
      mob: {
        requiredRoles: [],
        howToSatisfy: "No reference images required; appearancePrompt only.",
      },
    },
  },
  preflightRules: {
    closeupCrowding:
      "For actor=agent, panels with shotScale=closeup allow at most 1 StagePawn (returns HTTP 422 otherwise; use medium/wide for multi-character shots).",
    optimisticLocking:
      "Every page mutation requires --expected-version <v>. Check outcome.page.version after each command; on 409 version-conflict, read latestPage.version and retry.",
    nonBlockingQualityWarnings:
      "Inspect outcome.diagnostics warnings: sfx-subject-nudged, sfx-overcrowding, balloon-face-overlap, balloon-sfx-overlap, balloon-reading-order-reversal, panel-overcrowded, mixed-system-writing-mode, protrusion-shallow-neighbor-overlap, monotonous-page-staging, closeup-fullbody-mismatch.",
  },
  subagentDelegationPolicy: {
    forbidReadingSourceDirs: ["src/", "native/"] as const,
    allowedReferencesOnly: [
      "bun run cli workflow --json",
      "bun run cli presets --panel-count <1..6>",
      "bun run cli <subcommand> --help",
      "bun run cli schema [--command <type>]",
      "docs/PLAYBOOK.md",
      ".agents/skills/manga-production/SKILL.md",
    ] as const,
    selfHealingRule:
      "Do NOT read implementation files when a command fails. Read the JSON response fields code, hint, recoveryCommands, latestPage, and issues[].{path,expected,received,hint}, then correct the CLI invocation directly.",
    delegationGuidance:
      "When delegating storyboarding, directing, or production work to subagents, explicitly forbid inspecting src/ or native/ and pass either `bun run cli workflow --json` output or `docs/PLAYBOOK.md` as the complete public specification.",
  },
  steps: [
    {
      step: 0,
      name: "Check server & provider environment",
      command: "bun run cli health",
      note: "Inspect compositorAvailable, photocraftCliAvailable, and providers.useFakeByDefault / fallbackBehavior.",
    },
    {
      step: 1,
      name: "Parse .fountain script into structured scenes & speakers",
      command:
        "bun run cli parse-script --script fixtures/scripts/ALICE_REBOOT_E01.fountain",
      note: "Use summary.speakers to decide principal / supporting / mob cast tiers.",
    },
    {
      step: 2,
      name: "Create project with Fountain source",
      command:
        'bun run cli create-project --id my_ep01 --title "ALICE//REBOOT Ep.1" --script fixtures/scripts/ALICE_REBOOT_E01.fountain --dir rtl',
    },
    {
      step: 3,
      name: "Register casts (principal / supporting / mob)",
      command:
        'bun run cli upsert-cast --project my_ep01 --id alice --name "アリス" --tier principal --prompt "silver-gray short hair, black jacket"',
    },
    {
      step: 4,
      name: "Prepare ReferenceSlots (Cast Tier Gate + background anchors)",
      command:
        "bun run cli prepare-references --project my_ep01 --cast alice --variant courier",
      note: "Automatically creates and approves all 6 sliced roles for principal or full_body for supporting. Repeat for each costume variant and for --role background_anchor --tag establishing.",
    },
    {
      step: 5,
      name: "Register StorySections (consistency memory across pages)",
      command:
        'bun run cli upsert-section --project my_ep01 --id sec_highway --title "Arc City Highway" --location "floating city highway" --time "day" --order 0 --cast-variants "alice=courier" --bg-anchors "establishing=<bgSlotId>"',
      note: 'Bind --bg-anchors with key "establishing=<bgSlotId>" (the default fallback viewTag key in compileStorySectionReferences).',
    },
    {
      step: 6,
      name: "Match deterministic layout preset from beat demands",
      command:
        'bun run cli match-layouts --json \'[{"visualScale":"large","totalCharacters":24,"balloonCount":2},{"visualScale":"medium","totalCharacters":18,"balloonCount":1},{"visualScale":"small","totalCharacters":8,"balloonCount":1}]\'',
      note: "Returns ranked feasible presets + orderedPanels (reading-order panelId & bounds). Pass --previous <lastLayoutId> and newest-first --recent <l1,l2,l3> to avoid repeating identical grids.",
    },
    {
      step: 7,
      name: "Create page bound to StorySection and stage panels",
      command:
        "bun run cli create-page --project my_ep01 --id p01 --number 1 --section sec_highway --preset builtin:three-bleed-hero-top",
      followUps: [
        "bun run cli update-panel --project my_ep01 --page p01 --expected-version 1 --panel hero-bleed --shot-scale wide --bg-mode scene --view-tag establishing",
        "bun run cli set-protrusion --project my_ep01 --page p01 --expected-version 2 --panel hero-bleed --edges top --margin 0.06 --halo 0.008",
        'bun run cli upsert-pawn --project my_ep01 --page p01 --expected-version 3 --panel hero-bleed --id pawn_alice --cast alice --variant courier --panel-bbox 0.25,-0.10,0.75,0.92 --facing SE --pose "leaning forward on hoverbike" --allow-breakout',
      ],
      note: "For visible frame-breakout protrusions, extend --panel-bbox slightly past 0 or 1 on allowedEdges (e.g. ry1=-0.10 for top breakout) with --allow-breakout.",
    },
    {
      step: 8,
      name: "Generate panels & collect SAM3 detectedFaceAvoidZones",
      command:
        "bun run cli generate-panel --project my_ep01 --page p01 --panel hero-bleed --decision-model gemini-decision-2 --compare",
      note: "Collect detectedFaceAvoidZones from every panel on the page to pass into auto-balloons.",
    },
    {
      step: 9,
      name: "Place SFX first, then auto-layout balloons (auto-avoids faces & SFX!)",
      command:
        'bun run cli upsert-sfx --project my_ep01 --page p01 --expected-version 4 --id sfx_1 --panel hero-bleed --text "ギュオォン" --panel-center 0.22,0.78 --size 0.30,0.12 --stage clean',
      followUps: [
        "bun run cli render-sfx --project my_ep01 --page p01 --sfx sfx_1 --stage clean",
        "bun run cli auto-balloons --project my_ep01 --page p01 --expected-version 6 --file p01_balloons.json",
      ],
      note: "Placing SFX before auto-balloons lets the solver automatically avoid occluding SFX with balloons. Both panelId and preferredPanelId are accepted per item; inspect outcome.unplacedBalloonIds (must be []). Use ruby notation ｜親文字《ルビ》 freely.",
    },
    {
      step: 10,
      name: "Visual QA, hybrid lettering audit & local repair (optional)",
      command:
        "bun run cli audit-lettering --project my_ep01 --page p01 --mode gated --decision-model jev-1.16.0",
      followUps: [
        "bun run cli render-preview --project my_ep01 --page p01 --width 720 --out outputs/p01_preview.png",
      ],
      note: "audit-lettering runs a 0-cost geometric 3-zone gate (red/yellow/green) first, skipping clear green panels and running Before/After 2-image Decision API checks (face/head occlusion, art over-occlusion, reading-order safety net, multi-cast speaker attribution) only on flagged/yellow panels. Use render-preview, add-pin, or rescue-inpaint as needed.",
    },
    {
      step: 11,
      name: "Export final deliverables (5-layer PhotoCraft PSD, clean PNG, PDF, Dialogue, ZIP)",
      commands: [
        "bun run cli export-png --project my_ep01 --page p01 --width 1200 --out outputs/p01.png",
        "bun run cli export-psd --project my_ep01 --page p01 --dpi 350 --out outputs/p01_350dpi.psd",
        "bun run cli export-pdf --project my_ep01 --width 1024 --out outputs/book.pdf",
        "bun run cli export-dialogue --project my_ep01 --format txt --out outputs/dialogue.txt",
        "bun run cli export-dialogue --project my_ep01 --format json --out outputs/dialogue.json",
        "bun run cli export-zip --project my_ep01 --out outputs/my_ep01.guruguru-manga.zip",
      ],
    },
  ],
};

function formatWorkflowText(): string {
  const lines: string[] = [
    `=== ${WORKFLOW_SPEC.title} (SPEC v${WORKFLOW_SPEC.schemaVersion}) ===`,
    "",
    "Coordinate System & Constraints:",
    `  - ${WORKFLOW_SPEC.coordinateSystem.preset}: width=1.0, B5 height≈${WORKFLOW_SPEC.coordinateSystem.b5PageHeight}, reading=${WORKFLOW_SPEC.coordinateSystem.readingDirection}`,
    `  - Tip: ${WORKFLOW_SPEC.coordinateSystem.tip}`,
    `  - Cast Tier Gate: principal=[${PRINCIPAL_REQUIRED_REFERENCE_ROLES.join(", ")}] | supporting=[${SUPPORTING_REQUIRED_REFERENCE_ROLES.join(", ")}] | mob=[text only]`,
    `  - Agent Preflight: ${WORKFLOW_SPEC.preflightRules.closeupCrowding}`,
    `  - Optimistic Locking: ${WORKFLOW_SPEC.preflightRules.optimisticLocking}`,
    "",
    "Standard 12-Step CLI Pipeline (zero source-reading required):",
  ];
  for (const s of WORKFLOW_SPEC.steps) {
    lines.push(`\n[Step ${s.step}] ${s.name}`);
    if ("command" in s && s.command) {
      lines.push(`  $ ${s.command}`);
    }
    if ("followUps" in s && Array.isArray(s.followUps)) {
      for (const fu of s.followUps) lines.push(`  $ ${fu}`);
    }
    if ("commands" in s && Array.isArray(s.commands)) {
      for (const c of s.commands) lines.push(`  $ ${c}`);
    }
    if ("note" in s && s.note) {
      lines.push(`  Note: ${s.note}`);
    }
  }
  lines.push(
    "",
    "Allowed Enums & Sizing Guidelines (machine-readable in `bun run cli workflow --json`):",
    `  - readingDirection: ${WORKFLOW_SPEC.enums.readingDirection.join(" | ")}`,
    `  - castTier: ${WORKFLOW_SPEC.enums.castTier.join(" | ")} | castArchetype: ${WORKFLOW_SPEC.enums.castArchetype.join(" | ")}`,
    `  - referenceRole: ${WORKFLOW_SPEC.enums.referenceRole.join(" | ")}`,
    `  - visualScale (match-layouts): ${WORKFLOW_SPEC.enums.visualScale.join(" | ")} (optional requiredRole: "figure")`,
    `  - shotScale: ${WORKFLOW_SPEC.enums.shotScale.join(" | ")} | backgroundMode: ${WORKFLOW_SPEC.enums.backgroundMode.join(" | ")}`,
    `  - bodyFacing8: ${WORKFLOW_SPEC.enums.bodyFacing8.join(" | ")} | cameraElevation: ${WORKFLOW_SPEC.enums.cameraElevation.join(" | ")}`,
    `  - protrusionEdges: ${WORKFLOW_SPEC.enums.protrusionEdges.join(" | ")}`,
    `  - semanticKind: ${WORKFLOW_SPEC.enums.semanticKind.join(" | ")} | writingMode: ${WORKFLOW_SPEC.enums.writingMode.join(" | ")}`,
    `  - balloonStyle: ${WORKFLOW_SPEC.enums.balloonStyle.join(" | ")} | telecomStyle: ${WORKFLOW_SPEC.enums.telecomStyle.join(" | ")}`,
    `  - balloonShape: ${WORKFLOW_SPEC.enums.balloonShape.join(" | ")}`,
    `  - sfxStage: ${WORKFLOW_SPEC.enums.sfxStage.join(" | ")} | sfxStyle: ${WORKFLOW_SPEC.enums.sfxStyle.join(" | ")} | sfxOrientation: ${WORKFLOW_SPEC.enums.sfxOrientation.join(" | ")} | sfxHaloStyle: ${WORKFLOW_SPEC.enums.sfxHaloStyle.join(" | ")}`,
    `  - toneMode: ${WORKFLOW_SPEC.enums.toneMode.join(" | ")} | decisionModel: ${WORKFLOW_SPEC.enums.decisionModel.join(" | ")}`,
    `  - Panels/page: supported 1..6, recommended 3..5 | Balloons: sweet spot 4..28 chars, fontSize default 0.022 (auto sibling step-down & margin overhang active)`,
    `  - Free-form layouts: match-layouts --prefer-diagonal | split-panel --angle <deg> [--ratio 0.5] | slide-boundary | slant-boundary`,
    `  - Figure slot rule: ${WORKFLOW_SPEC.layoutCatalog.figureSlotRule}`,
    "",
    "Built-in Presets by Panel Count (use `bun run cli presets --panel-count <1..6>` for live orderedPanels geometry):",
    ...Object.entries(WORKFLOW_SPEC.layoutCatalog.byPanelCount).map(
      ([count, entries]) =>
        `  - ${count} panel(s): ${entries
          .map(
            (e) =>
              `${e.id}${e.figureSlotOrder !== null ? ` [figure=#${e.figureSlotOrder}]` : ""}${e.hasDiagonal ? " [diagonal]" : ""}${e.hasBleed ? " [bleed]" : ""}`,
          )
          .join(", ")}`,
    ),
    "",
    "Subagent & Self-Healing Policy (NEVER read src/ or native/):",
    "  - Do NOT read `src/` or `native/` files when storyboarding or producing manga.",
    "  - Rely solely on `workflow --json`, `presets --panel-count <1..6>`, `<subcommand> --help`, `schema`, and `docs/PLAYBOOK.md`.",
    "  - On HTTP 409/422 errors, follow the returned `hint`, `recoveryCommands`, `latestPage`, and `issues[].{path,expected,received,hint}`.",
    "",
    "Run `bun run cli <subcommand> --help` for detailed flags & JSON examples, `bun run cli workflow --json` for the complete machine-readable spec, or `bun run cli schema` for raw Command API payloads.",
  );
  return lines.join("\n");
}

const COMMAND_SCHEMA_EXAMPLES: Record<string, Record<string, unknown>> = {
  "create-project": {
    type: "create-project",
    projectId: "my_ep01",
    title: "ALICE//REBOOT 第1話",
    readingDirection: "rtl",
    aspectRatio: [182, 257],
    fountainSource: "Title: ALICE//REBOOT\n\nEXT. SPACE - NIGHT\n",
    casts: [],
  },
  "upsert-cast": {
    type: "upsert-cast",
    projectId: "my_ep01",
    cast: {
      id: "mira",
      name: "ミラ",
      tier: "supporting",
      appearancePrompt: "holographic translucent cyan AI interface avatar",
      voiceProfile: {
        balloonStyle: "machine",
        telecomStyle: "machine",
        writingMode: "vertical-rl",
      },
    },
  },
  "upsert-story-section": {
    type: "upsert-story-section",
    projectId: "my_ep01",
    orderIndex: 0,
    section: {
      id: "sec_cockpit",
      title: "Cold Open Cockpit",
      locationTag: "crimson warning-lit mecha cockpit",
      timeOfDayTag: "emergency alert",
      castVariants: { alice: "young_pilot" },
      backgroundAnchors: { establishing: "rslot_bg_est" },
      propSlotIds: ["rslot_cube"],
      propSpecs: {
        mira_cube: {
          name: "MIRA Black Cube",
          scaleNote: "palm-sized 8cm cube",
          unique: true,
        },
      },
      castConditions: { alice: "dislocated left shoulder, torn left sleeve" },
      styleSlotId: null,
    },
  },
  "create-page": {
    type: "create-page",
    projectId: "my_ep01",
    pageId: "p01",
    pageNumber: 1,
    storySectionId: "sec_cockpit",
    presetId: "builtin:three-bleed-hero-top",
  },
  "reorder-pages": {
    type: "reorder-pages",
    projectId: "my_ep01",
    orderedPageIds: ["p02", "p01"],
  },
  "delete-page": {
    type: "delete-page",
    projectId: "my_ep01",
    pageId: "p02",
  },
  "add-feedback-pin": {
    type: "add-feedback-pin",
    projectId: "my_ep01",
    pageId: "p01",
    expectedVersion: 1,
    panelId: "hero-bleed",
    pin: {
      id: "pin_1",
      position: [0.52, 0.34],
      region: [0.42, 0.25, 0.62, 0.43],
      targetNoun: "hand",
      instruction: "Fix hand fingers count",
      resolved: false,
    },
  },
  "update-feedback-pin": {
    type: "update-feedback-pin",
    projectId: "my_ep01",
    pageId: "p01",
    expectedVersion: 2,
    panelId: "hero-bleed",
    pinId: "pin_1",
    instruction: "Fix right hand fingers",
    targetNoun: "hand",
    resolved: false,
  },
  "resolve-feedback-pin": {
    type: "resolve-feedback-pin",
    projectId: "my_ep01",
    pageId: "p01",
    expectedVersion: 3,
    panelId: "hero-bleed",
    pinId: "pin_1",
    resolved: true,
  },
  "remove-feedback-pin": {
    type: "remove-feedback-pin",
    projectId: "my_ep01",
    pageId: "p01",
    expectedVersion: 4,
    panelId: "hero-bleed",
    pinId: "pin_1",
  },
  "update-panel-attributes": {
    type: "update-panel-attributes",
    projectId: "my_ep01",
    pageId: "p01",
    expectedVersion: 1,
    panelId: "hero-bleed",
    shotScale: "wide",
    backgroundMode: "scene",
    viewTag: "establishing",
    activePropIds: ["mira_cube"],
  },
  "slide-shared-boundary": {
    type: "slide-shared-boundary",
    projectId: "my_ep01",
    pageId: "p01",
    expectedVersion: 2,
    boundaryId: "boundary-0",
    delta: 0.04,
  },
  "slant-shared-boundary": {
    type: "slant-shared-boundary",
    projectId: "my_ep01",
    pageId: "p01",
    expectedVersion: 3,
    boundaryId: "boundary-0",
    angleDeg: -14,
  },
  "set-panel-protrusion": {
    type: "set-panel-protrusion",
    projectId: "my_ep01",
    pageId: "p01",
    expectedVersion: 2,
    panelId: "hero-bleed",
    protrusion: {
      allowedEdges: ["top"],
      overscanMargin: 0.06,
      frameKnockoutHalo: 0.008,
    },
  },
  "upsert-stage-pawn": {
    type: "upsert-stage-pawn",
    projectId: "my_ep01",
    pageId: "p01",
    expectedVersion: 3,
    panelId: "hero-bleed",
    pawn: {
      id: "pawn_alice",
      castId: "alice",
      variantId: "young_pilot",
      bbox: [0.22, 0.08, 0.78, 0.72],
      facing: "SE",
      poseNote: "gripping control yoke tightly",
      cameraElevation: "low",
      allowBreakout: true,
      heldPropId: "mira_cube",
      conditionNote: "torn left jacket sleeve",
      zOrder: 0,
    },
  },
  "auto-layout-balloons": {
    type: "auto-layout-balloons",
    projectId: "my_ep01",
    pageId: "p01",
    expectedVersion: 4,
    seed: 1,
    avoidZones: [
      { x: 0.35, y: 0.14, width: 0.25, height: 0.18, label: "face:alice" },
    ],
    items: [
      {
        id: "dlg_1",
        text: "｜白いウサギ《ホワイト・ラビット》を起動して！",
        speakerCastId: "mira",
        speakerLabel: "ミラ",
        semanticKind: "dialogue",
        balloonStyle: "normal",
        shape: "ellipse",
        writingMode: "vertical-rl",
        preferredPanelId: "hero-bleed",
      },
      {
        id: "dlg_2",
        text: "《生命維持限界》\n《同期率 98.7%》",
        speakerCastId: null,
        speakerLabel: "MONITOR",
        semanticKind: "narration",
        balloonStyle: "monitor",
        shape: "caption",
        writingMode: "horizontal-tb",
        preferredPanelId: "reaction-right",
      },
    ],
  },
  "upsert-sfx": {
    type: "upsert-sfx",
    projectId: "my_ep01",
    pageId: "p01",
    expectedVersion: 5,
    sfx: {
      id: "sfx_1",
      panelId: "hero-bleed",
      text: "ドゴォン！",
      center: [0.26, 0.65],
      size: [0.34, 0.13],
      rotation: -0.08,
      stage: "clean",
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
};

const SUBCOMMAND_HELP: Record<string, string> = {
  health: [
    "health — Inspect server health, compositor/PhotoCraft binaries, and image/decision provider fallback state.",
    "Usage: guruguru-manga-cli health [--server <url>]",
  ].join("\n"),
  workflow: [
    "workflow — Print the complete 12-step Agent Manga Production Playbook.",
    "Usage: guruguru-manga-cli workflow [--json]",
  ].join("\n"),
  schema: [
    "schema — Print example JSON payloads for `exec` and Command API.",
    "Usage: guruguru-manga-cli schema [--command <commandType>]",
    `Available types: ${Object.keys(COMMAND_SCHEMA_EXAMPLES).join(", ")}`,
  ].join("\n"),
  presets: [
    "presets — List built-in layout presets with descriptions, emphasizedSlotOrder, figureSlotOrder, areaProfile, and reading-order orderedPanels.",
    "Usage:",
    "  guruguru-manga-cli presets [--panel-count <1..6>]",
    'Note: Presets with figureSlotOrder != null require requiredRole: "figure" in match-layouts to be selected.',
  ].join("\n"),
  "parse-script": [
    "parse-script — Parse a .fountain script (from local file or existing project) into scenes, beats, dialogues, speakers, and warnings.",
    "Usage:",
    "  guruguru-manga-cli parse-script --script <fountainPath>",
    "  guruguru-manga-cli parse-script --project <projectId>",
  ].join("\n"),
  "match-layouts": [
    "match-layouts — Deterministically rank feasible manga presets for a page's panel demands (1..6 panels) and return orderedPanels.",
    "Usage:",
    "  guruguru-manga-cli match-layouts (--json <demandsJson> | --file <path>) [--prefer-diagonal] [--previous <presetId>] [--recent <id1,id2>] [--count <n>]",
    "JSON format (array of demands or object { demands, preferDiagonal?, previousLayoutId?, recentLayoutIds?, count? }):",
    '  [{"visualScale":"large","totalCharacters":28,"balloonCount":2,"preferredAspect":"wide","protrusionEdges":["top"]},{"visualScale":"medium","totalCharacters":14,"balloonCount":1}]',
    'visualScale enum: small | medium | large | splash (optional preferredAspect: wide|tall|square|any, requiredRole: "figure", protrusionEdges: [...], preferDiagonal: true)',
  ].join("\n"),
  "create-project": [
    "create-project — Create a new manga project and optionally import a .fountain script.",
    "Usage:",
    '  guruguru-manga-cli create-project --id <projectId> --title "<title>" [--script <fountainPath>] [--dir rtl|ltr] [--aspect 182x257] [--compact]',
  ].join("\n"),
  "upsert-cast": [
    "upsert-cast — Create or update a cast definition, archetype, and consistent voiceProfile in a project.",
    "Usage:",
    '  guruguru-manga-cli upsert-cast --project <id> --id <castId> --name <name> --tier <principal|supporting|mob> [--archetype human|mecha|creature|object] --prompt "<base traits; variant1: outfit1>" [--balloon-style normal|machine|telecom|thought|shout|vo|caption|monitor] [--telecom-style telecom|machine|normal] [--writing-mode vertical-rl|horizontal-tb] [--compact]',
  ].join("\n"),
  "prepare-references": [
    "prepare-references — Create and approve ReferenceSlots via Command API to satisfy ADR-006 Cast Tier Gate or background/prop/style anchors.",
    "Usage:",
    "  guruguru-manga-cli prepare-references --project <id> --cast <castId> [--variant <v>] [--roles <r1,r2>] [--prompt <extraVariantPrompt>] [--provider fake|comfy]",
    "  guruguru-manga-cli prepare-references --project <id> --role <role> [--cast <castId>] [--variant <v>] [--tag <tag>] [--prompt <text>] [--image <pngPath>] [--provider fake|comfy]",
    "Roles: front_face | full_body | turnaround_front | turnaround_side | turnaround_back | expressions | background_anchor | prop | style",
    "Note: Omitting --role with --cast auto-expands all 6 required roles for principal or full_body for supporting. Passing --prompt with --cast appends variant details inside each role's studio framing.",
  ].join("\n"),
  "upsert-section": [
    "upsert-section — Register or full-overwrite a StorySection consistency memory (location, time, costume variants, background anchors, props, prop scales, cast conditions, style).",
    "Usage:",
    '  guruguru-manga-cli upsert-section --project <id> --id <secId> --title <title> [--location <loc>] [--time <time>] [--order <n>] [--cast-variants "alice=courier,kain=base"] [--cast-conditions "alice=torn left sleeve"] [--bg-anchors "establishing=rslot_1"] [--props "rslot_p1,rslot_p2"] [--prop-scales "mira_cube=palm-sized 8cm cube"] [--prop-specs <json>] [--style-slot <slotId>] [--compact]',
    "  guruguru-manga-cli upsert-section --project <id> --file <sectionJsonPath> [--compact]",
    "Note: Updating an existing section ID performs a full overwrite of fields; always pass all desired flags.",
  ].join("\n"),
  "create-page": [
    "create-page — Create a new page using a builtin preset, external JSON5 template, or default 3-panel layout.",
    "Usage:",
    "  guruguru-manga-cli create-page --project <id> [--id <pageId>] [--number <n>] [--section <storySectionId>] [--preset <presetId> | --template <json5Path>]",
  ].join("\n"),
  "update-panel": [
    "update-panel — Atomically update panel staging attributes (shotScale, backgroundMode, viewTag, sceneNote, crop, activePropIds) with CAS optimistic lock.",
    "Usage:",
    "  guruguru-manga-cli update-panel --project <id> --page <pageId> --expected-version <v> --panel <panelId> [--shot-scale closeup|medium|wide|establishing|none] [--bg-mode scene|effect|blank] [--view-tag <tag|none>] [--scene-note <text|none>] [--crop <x,y,w,h|none>] [--active-props <id1,id2|none|inherit>]",
  ].join("\n"),
  "split-panel": [
    "split-panel — Cut a panel along an arbitrary straight or diagonal line with constant gutter width.",
    "Usage:",
    "  guruguru-manga-cli split-panel --project <id> --page <pageId> --expected-version <v> --panel <panelId> (--line <x1,y1,x2,y2> | --angle <-80..80> [--ratio 0.5] [--axis horizontal|vertical]) [--gutter 0.02] [--new-panel-id <id>]",
  ].join("\n"),
  "slide-boundary": [
    "slide-boundary — Shift a shared gutter boundary (from get-page .sharedBoundaries) along its normal.",
    "Usage:",
    "  guruguru-manga-cli slide-boundary --project <id> --page <pageId> --expected-version <v> --boundary <boundaryId> --delta <num>",
  ].join("\n"),
  "slant-boundary": [
    "slant-boundary — Rotate a shared gutter boundary (from get-page .sharedBoundaries) into a constant-width diagonal cut.",
    "Usage:",
    "  guruguru-manga-cli slant-boundary --project <id> --page <pageId> --expected-version <v> --boundary <boundaryId> --angle <-40..40>",
  ].join("\n"),
  "set-protrusion": [
    "set-protrusion — Configure or clear partial breakout (protrusion) overscan edges and non-destructive frame knockout halo.",
    "Usage:",
    "  guruguru-manga-cli set-protrusion --project <id> --page <pageId> --expected-version <v> --panel <panelId> --edges <top,right,bottom,left> [--margin 0.06] [--halo 0.008]",
    "  guruguru-manga-cli set-protrusion --project <id> --page <pageId> --expected-version <v> --panel <panelId> --clear",
  ].join("\n"),
  "upsert-pawn": [
    "upsert-pawn — Place or update a 2D StagePawn inside a panel.",
    "Usage:",
    "  guruguru-manga-cli upsert-pawn --project <id> --page <pageId> --expected-version <v> --panel <panelId> --id <pawnId> --cast <castId> (--bbox <x1,y1,x2,y2> | --panel-bbox <rx1,ry1,rx2,ry2>) --facing <N|NE|E|SE|S|SW|W|NW> [--pose <note>] [--variant <v>] [--elevation worm|low|eye|high|bird] [--held-prop <idOrTag>] [--condition <note>] [--allow-breakout]",
    "Note: --panel-bbox takes panel-relative [0..1] fractions (e.g. 0.2,0.08,0.8,0.92) and automatically projects them to page coordinates.",
  ].join("\n"),
  "auto-balloons": [
    "auto-balloons — Deterministically place speech balloons & captions with speaker-pawn tail aiming and face avoidance.",
    "Usage:",
    "  guruguru-manga-cli auto-balloons --project <id> --page <pageId> --expected-version <v> --file <jsonPath> [--avoid-zones <jsonOrPath>] [--seed <n>]",
    "Input file may be either an array of items OR an object `{ seed?, avoidZones?, items: [...] }`:",
    JSON.stringify(
      {
        avoidZones: [
          { x: 0.35, y: 0.14, width: 0.22, height: 0.18, label: "face:alice" },
        ],
        items: [
          {
            id: "dlg_1",
            text: "｜白いウサギ《ホワイト・ラビット》を起動して！",
            speakerCastId: "mira",
            speakerLabel: "ミラ",
            semanticKind: "dialogue",
            balloonStyle: "normal",
            shape: "ellipse",
            writingMode: "vertical-rl",
            preferredPanelId: "hero",
          },
        ],
      },
      null,
      2,
    ),
    "semanticKind: dialogue | monologue | narration | sfx",
    "balloonStyle: normal | thought | shout | telecom | machine | vo | caption | monitor",
    "shape: ellipse | rounded | cloud | jagged | thought | compound | spike | roundRect | caption",
    "writingMode: vertical-rl | horizontal-tb | fontSize: 0.012..0.2 (default 0.022)",
    "Panel binding: accepts panelId or preferredPanelId (preferredPanelId wins if both set); optional preferredCenter: [x, y].",
  ].join("\n"),
  "upsert-sfx": [
    "upsert-sfx — Place or update a 2-stage SFX item on a page (auto-clamped inside parent panel and auto-nudged away from face/head & full-body torso centerline).",
    "Usage:",
    "  guruguru-manga-cli upsert-sfx --project <id> --page <pageId> --expected-version <v> --id <sfxId> --text <text> (--center <x,y> | --panel <panelId> --panel-center <rx,ry>) --size <w,h> [--stage draft|clean] [--style auto|impact|sharp|electronic|rumble|subtle] [--orientation auto|horizontal|vertical] [--halo-style auto|solid|thin_invert|soft_glow|none] [--color <#rrggbb>] [--halo-color <#rrggbb>] [--halo-width <num>] [--panel <panelId>] [--rotation <deg>]",
    "Note: --panel-center is panel-relative [0..1]; --size <w,h> is in page-width normalized units (e.g. 0.24,0.10).",
  ].join("\n"),
  "get-page": [
    "get-page — Fetch current page SPEC v0.4, optimistic-lock version, and persisted SAM3 storedFaceAvoidZones.",
    "Usage:",
    "  guruguru-manga-cli get-page --project <id> --page <pageId> [--compact]",
  ].join("\n"),
  "generate-panel": [
    "generate-panel — Compile 10-ref StorySection plan, generate panel art via ComfyUI/fake, run Decision API audit + SAM3 auto-repair loop, and persist detectedFaceAvoidZones.",
    "Usage:",
    "  guruguru-manga-cli generate-panel --project <id> --page <pageId> --panel <panelId> [--decision-model gemini-decision-2|jev-1.16.0] [--compare] [--candidates <n>] [--seed <n>] [--provider fake|comfy]",
    "Note: Real GPU generation uses --provider comfy (ComfyUI default http://127.0.0.1:8188). OpenRouter jev-1.16.0 is auto-selected when OPENROUTER_API_KEY is configured.",
  ].join("\n"),
  "rescue-inpaint": [
    "rescue-inpaint — Run localized FLUX 3 inpaint on an existing panel using a user/agent rescue mask PNG, with re-audit and non-degradation rollback.",
    "Usage:",
    "  guruguru-manga-cli rescue-inpaint --project <id> --page <pageId> --panel <panelId> --mask <pngPath> --instruction <text> [--decision-model gemini-decision-2|jev-1.16.0] [--provider fake|comfy]",
  ].join("\n"),
  "render-sfx": [
    "render-sfx — Render a placed SFX item into a transparent RGBA PNG with white halo (draft: fontkit+Rust, clean: FLUX 3 stylization + Rust alpha/halo).",
    "Usage:",
    "  guruguru-manga-cli render-sfx --project <id> --page <pageId> --sfx <sfxId> [--stage draft|clean] [--seed <n>] [--provider fake|comfy]",
  ].join("\n"),
  "audit-lettering": [
    "audit-lettering — Hybrid Phase 7 lettering QA: runs 0-cost 3-zone geometric checks (reading-order reversal, panel overcrowding, SFX/head overlap) and invokes Before/After 2-image Decision API (jev-1.16.0 / gemini-decision-2) only on gated yellow/red/flagged panels (or all panels with --mode all).",
    "Usage:",
    "  guruguru-manga-cli audit-lettering --project <id> --page <pageId> [--panel <panelId>] [--mode gated|all] [--decision-model jev-1.16.0|gemini-decision-2] [--compare] [--width <px>] [--provider fake|comfy] [--fake-decision]",
  ].join("\n"),
  "render-preview": [
    "render-preview — Render a spatial QA preview PNG with blue panel reading-order badges (#1..#N), amber balloon badges (1..M), pawns, balloons, and SFX.",
    "Usage:",
    "  guruguru-manga-cli render-preview --project <id> --page <pageId> --out <pngPath> [--width <px>]",
  ].join("\n"),
  "export-png": [
    "export-png — Export a clean reader-facing 5-layer composited PNG (zero debug wireframes; runs BiRefNet/SAM3 cutout for protrusions).",
    "Usage:",
    "  guruguru-manga-cli export-png --project <id> --page <pageId> --out <pngPath> [--width <px>] [--tone color|grayscale|halftone] [--provider fake|comfy]",
  ].join("\n"),
  "export-psd": [
    "export-psd — Export a PhotoCraft-compatible 5-layer standard PSD (Texts, Balloons, SFX_and_Figures, Panel_Frames, Panels + Paper) at 350dpi or 600dpi.",
    "Usage:",
    "  guruguru-manga-cli export-psd --project <id> --page <pageId> --out <psdPath> [--dpi 350|600] [--width <px>] [--tone color|grayscale|halftone] [--provider fake|comfy]",
  ].join("\n"),
  "export-pdf": [
    "export-pdf — Export all pages in a project as a multi-page viewing PDF.",
    "Usage:",
    "  guruguru-manga-cli export-pdf --project <id> --out <pdfPath> [--width <px>] [--tone color|grayscale|halftone] [--provider fake|comfy]",
  ].join("\n"),
  "export-dialogue": [
    "export-dialogue — Export episode dialogue in strict reading order as plain text (.txt) or structured JSON (.json).",
    "Usage:",
    "  guruguru-manga-cli export-dialogue --project <id> --format txt|json --out <path>",
  ].join("\n"),
  "export-zip": [
    "export-zip — Export a portable .guruguru-manga.zip project archive containing SPEC v0.4 JSON, script, revisions, and assets.",
    "Usage:",
    "  guruguru-manga-cli export-zip --project <id> --out <zipPath>",
  ].join("\n"),
  "import-zip": [
    "import-zip — Safely import a .guruguru-manga.zip project archive with path-traversal and size validation.",
    "Usage:",
    "  guruguru-manga-cli import-zip --in <zipPath> [--project <overrideProjectId>]",
  ].join("\n"),
  projects: [
    "projects — List all manga projects registered in the running server.",
    "Usage:",
    "  guruguru-manga-cli projects [--server <url>]",
  ].join("\n"),
  "get-project": [
    "get-project — Fetch a complete project snapshot (casts, StorySections, pages, slots, revisions).",
    "Usage:",
    "  guruguru-manga-cli get-project --project <id> [--compact]",
  ].join("\n"),
  "commands-log": [
    "commands-log — Inspect the chronological Command API audit trail and diffs for a project.",
    "Usage:",
    "  guruguru-manga-cli commands-log --project <id> [--limit <n>] [--compact]",
  ].join("\n"),
  "update-script": [
    "update-script — Replace a project's .fountain script via Command API and record a unified diff.",
    "Usage:",
    "  guruguru-manga-cli update-script --project <id> --script <fountainPath> [--compact]",
  ].join("\n"),
  "add-pin": [
    "add-pin — Add a critique feedback pin to a panel for localized SAM3/inpaint repair.",
    "Usage:",
    '  guruguru-manga-cli add-pin --project <id> --page <pageId> --expected-version <v> --panel <panelId> --id <pinId> --pos <x,y> --instruction "<text>" [--pawn <pawnId>] [--noun <targetNoun>]',
  ].join("\n"),
  exec: [
    "exec — Execute any raw Command API JSON payload directly as actor=agent (see `bun run cli schema`).",
    "Usage:",
    "  guruguru-manga-cli exec (--json <commandJson> | --file <commandJsonPath>)",
  ].join("\n"),
};

function usageText(): string {
  return [
    "guruguru-manga-cli — Self-Descriptive Agent CLI for guruguru-manga (SPEC v0.4 Command API client)",
    "",
    "Start here (no source reading required):",
    "  bun run cli workflow                 Print the full 12-step .fountain -> PSD/PDF production guide",
    "  bun run cli <subcommand> --help      Detailed flags & copy-paste JSON examples for any subcommand",
    "  bun run cli schema [--command <t>]   Show canonical Command API JSON schemas for `exec`",
    "",
    "Global flags:",
    "  --server <url>             Server base URL (or env GURUGURU_MANGA_SERVER_URL, default http://127.0.0.1:5180)",
    "",
    "Discovery & Planning:",
    "  health",
    "  workflow           [--json]",
    "  schema             [--command <commandType>]",
    "  presets            [--panel-count <1..6>]",
    "  parse-script       (--script <fountainPath> | --project <id>)",
    "  match-layouts      (--json <demandsJson> | --file <path>) [--prefer-diagonal] [--previous <presetId>] [--recent <id1,id2>] [--count <n>]",
    "  projects",
    "  get-project        --project <id>",
    "  get-page           --project <id> --page <pageId>",
    "  commands-log       --project <id> [--limit <n>]",
    "",
    "Project, Cast & Consistency Memory:",
    "  create-project     --title <title> [--id <id>] [--script <fountainPath>] [--dir rtl|ltr]",
    "  update-script      --project <id> --script <fountainPath>",
    "  upsert-cast        --project <id> --id <castId> --name <name> --tier <principal|supporting|mob> [--archetype human|mecha|creature|object] --prompt <text> [--balloon-style <s>] [--telecom-style <s>] [--writing-mode <m>]",
    "  prepare-references --project <id> [--cast <castId>] [--variant <v>] [--role <role>] [--roles <r1,r2>] [--tag <tag>] [--prompt <text>] [--image <pngPath>] [--provider fake|comfy]",
    "  upsert-section     --project <id> (--file <jsonPath> | --id <secId> --title <title> [--location <loc>] [--time <time>] [--order <n>] [--cast-variants <k=v,...>] [--cast-conditions <k=v,...>] [--bg-anchors <k=slotId,...>] [--props <s1,s2>] [--prop-scales <k=v,...>] [--prop-specs <json>] [--style-slot <slotId>])",
    "",
    "Pages, Panels, 2D Stage Pawns, Balloons & SFX:",
    "  create-page        --project <id> [--id <pageId>] [--number <n>] [--section <storySectionId>] [--preset <presetId> | --template <json5Path>]",
    "  update-panel       --project <id> --page <pageId> --expected-version <v> --panel <panelId> [--shot-scale closeup|medium|wide|establishing|none] [--bg-mode scene|effect|blank] [--view-tag <tag|none>] [--scene-note <text|none>] [--crop <x,y,w,h|none>] [--active-props <id1,id2|none|inherit>]",
    "  set-protrusion     --project <id> --page <pageId> --expected-version <v> --panel <panelId> (--edges <top,right,bottom,left> [--margin <m>] [--halo <h>] | --clear)",
    "  split-panel        --project <id> --page <pageId> --expected-version <v> --panel <panelId> (--line <x1,y1,x2,y2> | --angle <deg> [--ratio 0.5] [--axis horizontal|vertical]) [--gutter <g>] [--new-panel-id <id>]",
    "  slide-boundary     --project <id> --page <pageId> --expected-version <v> --boundary <boundaryId> --delta <num>",
    "  slant-boundary     --project <id> --page <pageId> --expected-version <v> --boundary <boundaryId> --angle <-40..40>",
    "  upsert-pawn        --project <id> --page <pageId> --expected-version <v> --panel <panelId> --id <pawnId> --cast <castId> (--bbox <x1,y1,x2,y2> | --panel-bbox <rx1,ry1,rx2,ry2>) --facing <N|NE|E|SE|S|SW|W|NW> [--pose <note>] [--variant <v>] [--elevation <e>] [--held-prop <id>] [--condition <note>] [--allow-breakout]",
    "  add-pin            --project <id> --page <pageId> --expected-version <v> --panel <panelId> --id <pinId> --pos <x,y> --instruction <text> [--pawn <pawnId>] [--noun <noun>]",
    "  auto-balloons      --project <id> --page <pageId> --expected-version <v> --file <jsonPath> [--avoid-zones <jsonOrPath>] [--seed <n>]",
    "  upsert-sfx         --project <id> --page <pageId> --expected-version <v> --id <sfxId> --text <text> (--center <x,y> | --panel <panelId> --panel-center <rx,ry>) --size <w,h> [--stage draft|clean] [--style <s..>] [--orientation <o..>] [--halo-style <h..>] [--color <#hex>] [--halo-color <#hex>] [--halo-width <num>] [--panel <panelId>] [--rotation <deg>]",
    "  render-sfx         --project <id> --page <pageId> --sfx <sfxId> [--stage draft|clean] [--provider fake|comfy]",
    "  exec               (--json <commandJson> | --file <commandJsonPath>)",
    "",
    "Generation, Audit & Deliverables:",
    "  generate-panel     --project <id> --page <pageId> --panel <panelId> [--decision-model gemini-decision-2|jev-1.16.0] [--compare] [--candidates <n>] [--provider fake|comfy]",
    "  rescue-inpaint     --project <id> --page <pageId> --panel <panelId> --mask <pngPath> --instruction <text> [--decision-model <model>] [--provider fake|comfy]",
    "  audit-lettering    --project <id> --page <pageId> [--panel <panelId>] [--mode gated|all] [--decision-model jev-1.16.0|gemini-decision-2] [--compare] [--width <px>] [--provider fake|comfy]",
    "  render-preview     --project <id> --page <pageId> --out <pngPath> [--width <px>]",
    "  export-psd         --project <id> --page <pageId> --out <psdPath> [--dpi 350|600] [--width <px>] [--tone color|grayscale|halftone] [--provider fake|comfy]",
    "  export-png         --project <id> --page <pageId> --out <pngPath> [--width <px>] [--tone color|grayscale|halftone] [--provider fake|comfy]",
    "  export-pdf         --project <id> --out <pdfPath> [--width <px>] [--tone color|grayscale|halftone] [--provider fake|comfy]",
    "  export-dialogue    --project <id> --format txt|json --out <path>",
    "  export-zip         --project <id> --out <zipPath>",
    "  import-zip         --in <zipPath> [--project <overrideId>]",
  ].join("\n");
}

function subcommandHelpText(name: string): string {
  return (
    SUBCOMMAND_HELP[name] ??
    `No dedicated help page for "${name}".\n\n${usageText()}`
  );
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

async function parseJsonOrFile<T>(rawOrPath: string): Promise<T> {
  const trimmed = rawOrPath.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as T;
  }
  const text = await Bun.file(resolve(trimmed)).text();
  return JSON.parse(text) as T;
}

function compactBulkyJsonFields(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(compactBulkyJsonFields);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (
        (k === "fountainSource" || k === "diff") &&
        typeof v === "string" &&
        v.length > 240
      ) {
        out[k] = `[omitted by --compact (${v.length} chars)]`;
      } else {
        out[k] = compactBulkyJsonFields(v);
      }
    }
    return out;
  }
  return value;
}

export async function runAgentCli(ctx: CliRunContext): Promise<number> {
  const rawWriteOut = ctx.stdout ?? ((s: string) => console.log(s));
  const writeErr = ctx.stderr ?? ((s: string) => console.error(s));
  const env = ctx.env ?? (process.env as Record<string, string | undefined>);

  try {
    const { subcommand, positionals, flags } = parseArgv(ctx.argv);
    const compactMode = flags.get("compact") === true;
    const writeOut = (s: string) => {
      if (!compactMode) {
        rawWriteOut(s);
        return;
      }
      try {
        const parsed = JSON.parse(s);
        rawWriteOut(JSON.stringify(compactBulkyJsonFields(parsed), null, 2));
      } catch {
        rawWriteOut(s);
      }
    };
    if (subcommand === "help") {
      const topic = positionals[0];
      writeOut(topic ? subcommandHelpText(topic) : usageText());
      return 0;
    }
    if (flags.get("help") === true) {
      writeOut(subcommandHelpText(subcommand));
      return 0;
    }
    if (subcommand === "workflow") {
      if (flags.get("json") === true) {
        writeOut(JSON.stringify(WORKFLOW_SPEC, null, 2));
      } else {
        writeOut(formatWorkflowText());
      }
      return 0;
    }
    if (subcommand === "schema") {
      const cmdType = optionalStringFlag(flags, "command");
      if (cmdType) {
        const example = COMMAND_SCHEMA_EXAMPLES[cmdType];
        if (!example) {
          throw new Error(
            `Unknown command schema "${cmdType}". Available: ${Object.keys(COMMAND_SCHEMA_EXAMPLES).join(", ")}`,
          );
        }
        writeOut(JSON.stringify(example, null, 2));
      } else {
        writeOut(JSON.stringify(COMMAND_SCHEMA_EXAMPLES, null, 2));
      }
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
        const panelCountRaw = optionalStringFlag(flags, "panel-count");
        const query = panelCountRaw
          ? `?panelCount=${encodeURIComponent(panelCountRaw)}`
          : "";
        const res = await fetch(`${serverUrl}/api/presets${query}`);
        writeOut(JSON.stringify(await res.json(), null, 2));
        return res.ok ? 0 : 1;
      }

      case "parse-script": {
        const scriptPath = optionalStringFlag(flags, "script");
        const projectId = optionalStringFlag(flags, "project");
        if (!scriptPath && !projectId) {
          throw new Error(
            "parse-script requires either --script <fountainPath> or --project <id>",
          );
        }
        const res = scriptPath
          ? await fetch(`${serverUrl}/api/script/parse`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                fountainSource: await Bun.file(resolve(scriptPath)).text(),
              }),
            })
          : await fetch(
              `${serverUrl}/api/projects/${encodeURIComponent(projectId!)}/script/parsed`,
            );
        writeOut(JSON.stringify(await res.json(), null, 2));
        return res.ok ? 0 : 1;
      }

      case "match-layouts": {
        const inlineJson = optionalStringFlag(flags, "json");
        const filePath = optionalStringFlag(flags, "file");
        if (!inlineJson && !filePath) {
          throw new Error(
            "match-layouts requires --json <demandsJson> or --file <path>",
          );
        }
        const raw = await parseJsonOrFile<
          | Array<Record<string, unknown>>
          | {
              demands: Array<Record<string, unknown>>;
              preferDiagonal?: boolean;
              previousLayoutId?: string;
              recentLayoutIds?: string[];
              count?: number;
            }
        >(inlineJson ?? filePath!);
        const payload = Array.isArray(raw) ? { demands: raw } : { ...raw };
        const previous = optionalStringFlag(flags, "previous");
        const recent = optionalStringFlag(flags, "recent");
        const count = optionalStringFlag(flags, "count");
        if (flags.get("prefer-diagonal") === true) {
          payload.preferDiagonal = true;
        }
        if (previous) payload.previousLayoutId = previous;
        if (recent) {
          payload.recentLayoutIds = recent
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        }
        if (count) payload.count = Number(count);

        const res = await fetch(`${serverUrl}/api/layouts/match`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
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

      case "upsert-cast": {
        const projectId = requireStringFlag(flags, "project");
        const id = requireStringFlag(flags, "id");
        const name = requireStringFlag(flags, "name");
        const tierRaw = requireStringFlag(flags, "tier") as CastTier;
        if (
          tierRaw !== "principal" &&
          tierRaw !== "supporting" &&
          tierRaw !== "mob"
        ) {
          throw new Error(
            `--tier must be principal|supporting|mob, got "${tierRaw}"`,
          );
        }
        const appearancePrompt = optionalStringFlag(flags, "prompt") ?? "";
        const archetypeRaw = optionalStringFlag(flags, "archetype");
        let archetype: CastArchetype | undefined;
        if (archetypeRaw) {
          if (!(CAST_ARCHETYPES as readonly string[]).includes(archetypeRaw)) {
            throw new Error(
              `--archetype must be ${CAST_ARCHETYPES.join("|")}, got "${archetypeRaw}"`,
            );
          }
          archetype = archetypeRaw as CastArchetype;
        }
        const balloonStyleRaw = optionalStringFlag(flags, "balloon-style");
        const telecomStyleRaw = optionalStringFlag(flags, "telecom-style");
        const writingModeRaw = optionalStringFlag(flags, "writing-mode");
        let voiceProfile: CastVoiceProfile | undefined;
        if (balloonStyleRaw || telecomStyleRaw || writingModeRaw) {
          voiceProfile = {};
          if (balloonStyleRaw) {
            if (
              !(WORKFLOW_SPEC.enums.balloonStyle as readonly string[]).includes(
                balloonStyleRaw,
              )
            ) {
              throw new Error(
                `--balloon-style must be one of ${WORKFLOW_SPEC.enums.balloonStyle.join("|")}, got "${balloonStyleRaw}"`,
              );
            }
            voiceProfile.balloonStyle =
              balloonStyleRaw as CastBalloonStylePreference;
          }
          if (telecomStyleRaw) {
            if (
              telecomStyleRaw !== "telecom" &&
              telecomStyleRaw !== "machine" &&
              telecomStyleRaw !== "normal"
            ) {
              throw new Error(
                `--telecom-style must be telecom|machine|normal, got "${telecomStyleRaw}"`,
              );
            }
            voiceProfile.telecomStyle = telecomStyleRaw;
          }
          if (writingModeRaw) {
            if (
              writingModeRaw !== "vertical-rl" &&
              writingModeRaw !== "horizontal-tb"
            ) {
              throw new Error(
                `--writing-mode must be vertical-rl|horizontal-tb, got "${writingModeRaw}"`,
              );
            }
            voiceProfile.writingMode = writingModeRaw;
          }
        }
        const { status, body } = await sendAgentCommand(serverUrl, {
          type: "upsert-cast",
          projectId,
          cast: {
            id,
            name,
            tier: tierRaw,
            ...(archetype ? { archetype } : {}),
            appearancePrompt,
            ...(voiceProfile ? { voiceProfile } : {}),
          },
        });
        writeOut(JSON.stringify(body, null, 2));
        return status >= 200 && status < 300 ? 0 : 1;
      }

      case "prepare-references": {
        const projectId = requireStringFlag(flags, "project");
        const castId = optionalStringFlag(flags, "cast");
        const variantId = optionalStringFlag(flags, "variant") ?? "base";
        const role = optionalStringFlag(flags, "role") as
          ReferenceRole | undefined;
        const rolesRaw = optionalStringFlag(flags, "roles");
        const roles = rolesRaw
          ? (rolesRaw
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean) as ReferenceRole[])
          : undefined;
        const tag = optionalStringFlag(flags, "tag");
        const prompt = optionalStringFlag(flags, "prompt");
        const provider = optionalStringFlag(flags, "provider");
        const imagePath = optionalStringFlag(flags, "image");
        const pngBase64 = imagePath
          ? Buffer.from(await Bun.file(resolve(imagePath)).bytes()).toString(
              "base64",
            )
          : undefined;

        const res = await fetch(
          `${serverUrl}/api/projects/${encodeURIComponent(projectId)}/references/prepare`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...(castId ? { castId } : {}),
              variantId,
              ...(role ? { role } : {}),
              ...(roles ? { roles } : {}),
              ...(tag ? { tag } : {}),
              ...(prompt ? { prompt } : {}),
              ...(provider ? { imageProvider: provider } : {}),
              ...(pngBase64 ? { pngBase64 } : {}),
            }),
          },
        );
        writeOut(JSON.stringify(await res.json(), null, 2));
        return res.ok ? 0 : 1;
      }

      case "upsert-section": {
        const projectId = requireStringFlag(flags, "project");
        const filePath = optionalStringFlag(flags, "file");
        let orderIndex = Number(optionalStringFlag(flags, "order") ?? "0");
        type SectionPayload = Extract<
          MangaCommand,
          { type: "upsert-story-section" }
        >["section"];
        let section: SectionPayload;

        if (filePath) {
          const parsed = JSON.parse(
            await Bun.file(resolve(filePath)).text(),
          ) as {
            orderIndex?: number;
            section?: SectionPayload;
            id?: string;
            title?: string;
            locationTag?: string;
            timeOfDayTag?: string;
            castVariants?: Record<string, string>;
            backgroundAnchors?: Record<string, string>;
            propSlotIds?: string[];
            propSpecs?: SectionPayload["propSpecs"];
            castConditions?: Record<string, string>;
            styleSlotId?: string | null;
          };
          if (parsed.orderIndex !== undefined) orderIndex = parsed.orderIndex;
          section = parsed.section ?? {
            id: parsed.id ?? requireStringFlag(flags, "id"),
            title: parsed.title ?? requireStringFlag(flags, "title"),
            locationTag: parsed.locationTag ?? "",
            timeOfDayTag: parsed.timeOfDayTag ?? "",
            castVariants: parsed.castVariants ?? {},
            backgroundAnchors: parsed.backgroundAnchors ?? {},
            propSlotIds: parsed.propSlotIds ?? [],
            propSpecs: parsed.propSpecs ?? {},
            castConditions: parsed.castConditions ?? {},
            styleSlotId: parsed.styleSlotId ?? null,
          };
        } else {
          const id = requireStringFlag(flags, "id");
          const title = requireStringFlag(flags, "title");
          const locationTag = optionalStringFlag(flags, "location") ?? "";
          const timeOfDayTag = optionalStringFlag(flags, "time") ?? "";
          const castVariants = parseKeyValuePairs(
            optionalStringFlag(flags, "cast-variants"),
          );
          const backgroundAnchors = parseKeyValuePairs(
            optionalStringFlag(flags, "bg-anchors"),
          );
          const propsRaw = optionalStringFlag(flags, "props");
          const propSlotIds = propsRaw
            ? propsRaw
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : [];
          const propSpecsRaw = optionalStringFlag(flags, "prop-specs");
          const propSpecs: SectionPayload["propSpecs"] = propSpecsRaw
            ? (JSON.parse(propSpecsRaw) as SectionPayload["propSpecs"])
            : {};
          const propScalePairs = parseKeyValuePairs(
            optionalStringFlag(flags, "prop-scales"),
          );
          for (const [k, scaleNote] of Object.entries(propScalePairs)) {
            propSpecs[k] = {
              ...(propSpecs[k] ?? {}),
              scaleNote,
              unique: propSpecs[k]?.unique ?? true,
            };
          }
          const castConditions = parseKeyValuePairs(
            optionalStringFlag(flags, "cast-conditions"),
          );
          const styleSlotId = optionalStringFlag(flags, "style-slot") ?? null;
          section = {
            id,
            title,
            locationTag,
            timeOfDayTag,
            castVariants,
            backgroundAnchors,
            propSlotIds,
            propSpecs,
            castConditions,
            styleSlotId,
          };
        }

        const { status, body } = await sendAgentCommand(serverUrl, {
          type: "upsert-story-section",
          projectId,
          orderIndex,
          section,
        });
        writeOut(JSON.stringify(body, null, 2));
        return status >= 200 && status < 300 ? 0 : 1;
      }

      case "create-page": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = optionalStringFlag(flags, "id");
        const pageNumberRaw = optionalStringFlag(flags, "number");
        const storySectionId = optionalStringFlag(flags, "section");
        const presetId = optionalStringFlag(flags, "preset");
        const templatePath = optionalStringFlag(flags, "template");
        const externalTemplateJson5 = templatePath
          ? await Bun.file(resolve(templatePath)).text()
          : undefined;

        const { status, body } = await sendAgentCommand(serverUrl, {
          type: "create-page",
          projectId,
          ...(pageId ? { pageId } : {}),
          ...(pageNumberRaw ? { pageNumber: Number(pageNumberRaw) } : {}),
          ...(storySectionId ? { storySectionId } : {}),
          ...(presetId ? { presetId } : {}),
          ...(externalTemplateJson5 ? { externalTemplateJson5 } : {}),
        });
        writeOut(JSON.stringify(body, null, 2));
        return status >= 200 && status < 300 ? 0 : 1;
      }

      case "update-panel": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = requireStringFlag(flags, "page");
        const expectedVersion = Number(
          requireStringFlag(flags, "expected-version"),
        );
        const panelId = requireStringFlag(flags, "panel");
        const shotScaleRaw = optionalStringFlag(flags, "shot-scale");
        const bgModeRaw = optionalStringFlag(flags, "bg-mode");
        const viewTagRaw = optionalStringFlag(flags, "view-tag");
        const sceneNoteRaw = optionalStringFlag(flags, "scene-note");
        const cropRaw = optionalStringFlag(flags, "crop");
        const activePropsRaw = optionalStringFlag(flags, "active-props");

        const cmd: Extract<MangaCommand, { type: "update-panel-attributes" }> =
          {
            type: "update-panel-attributes",
            projectId,
            pageId,
            expectedVersion,
            panelId,
          };
        if (bgModeRaw) {
          if (
            bgModeRaw !== "scene" &&
            bgModeRaw !== "effect" &&
            bgModeRaw !== "blank"
          ) {
            throw new Error(
              `--bg-mode must be scene|effect|blank, got "${bgModeRaw}"`,
            );
          }
          cmd.backgroundMode = bgModeRaw;
        }
        if (shotScaleRaw) {
          if (shotScaleRaw === "none") {
            cmd.shotScale = null;
          } else if (
            shotScaleRaw === "closeup" ||
            shotScaleRaw === "medium" ||
            shotScaleRaw === "wide" ||
            shotScaleRaw === "establishing"
          ) {
            cmd.shotScale = shotScaleRaw;
          } else {
            throw new Error(
              `--shot-scale must be closeup|medium|wide|establishing|none, got "${shotScaleRaw}"`,
            );
          }
        }
        if (viewTagRaw) {
          cmd.viewTag = viewTagRaw === "none" ? null : viewTagRaw;
        }
        if (sceneNoteRaw) {
          cmd.sceneNote = sceneNoteRaw === "none" ? null : sceneNoteRaw;
        }
        if (cropRaw) {
          if (cropRaw === "none") {
            cmd.crop = null;
          } else {
            const [cx, cy, cw, ch] = parseNumberTuple(cropRaw, 4, "crop");
            cmd.crop = { x: cx!, y: cy!, width: cw!, height: ch! };
          }
        }
        if (activePropsRaw) {
          if (activePropsRaw === "inherit") {
            cmd.activePropIds = null;
          } else if (activePropsRaw === "none") {
            cmd.activePropIds = [];
          } else {
            cmd.activePropIds = activePropsRaw
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
          }
        }

        const { status, body } = await sendAgentCommand(serverUrl, cmd);
        writeOut(JSON.stringify(body, null, 2));
        return status >= 200 && status < 300 ? 0 : 1;
      }

      case "set-protrusion": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = requireStringFlag(flags, "page");
        const expectedVersion = Number(
          requireStringFlag(flags, "expected-version"),
        );
        const panelId = requireStringFlag(flags, "panel");
        const clear = flags.get("clear") === true;

        let protrusion: Extract<
          MangaCommand,
          { type: "set-panel-protrusion" }
        >["protrusion"] = null;
        if (!clear) {
          const edgesRaw = requireStringFlag(flags, "edges");
          const allowedEdges = edgesRaw
            .split(",")
            .map((e) => e.trim())
            .filter(Boolean) as ProtrusionEdge[];
          if (
            allowedEdges.length === 0 ||
            allowedEdges.some(
              (e) => !(PROTRUSION_EDGES as readonly string[]).includes(e),
            )
          ) {
            throw new Error(
              `--edges must be a comma-separated subset of ${PROTRUSION_EDGES.join(",")}, got "${edgesRaw}"`,
            );
          }
          const overscanMargin = Number(
            optionalStringFlag(flags, "margin") ?? "0.06",
          );
          const frameKnockoutHalo = Number(
            optionalStringFlag(flags, "halo") ?? "0.008",
          );
          protrusion = {
            allowedEdges,
            overscanMargin,
            frameKnockoutHalo,
          };
        }

        const { status, body } = await sendAgentCommand(serverUrl, {
          type: "set-panel-protrusion",
          projectId,
          pageId,
          expectedVersion,
          panelId,
          protrusion,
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
        const rawLine = optionalStringFlag(flags, "line");
        const rawAngle = optionalStringFlag(flags, "angle");
        if (!rawLine && !rawAngle) {
          throw new Error(
            "split-panel requires either --line <x1,y1,x2,y2> or --angle <deg> [--ratio 0.5] [--axis horizontal|vertical]",
          );
        }

        let lineStart: [number, number];
        let lineEnd: [number, number];
        if (rawLine) {
          const [x1, y1, x2, y2] = parseNumberTuple(rawLine, 4, "line");
          lineStart = [x1!, y1!];
          lineEnd = [x2!, y2!];
        } else {
          const angleDeg = Number(rawAngle);
          if (!Number.isFinite(angleDeg) || Math.abs(angleDeg) > 80) {
            throw new Error(
              `--angle must be a finite number within [-80, 80], got "${rawAngle}"`,
            );
          }
          const ratio = Number(optionalStringFlag(flags, "ratio") ?? "0.5");
          if (!Number.isFinite(ratio) || ratio < 0.1 || ratio > 0.9) {
            throw new Error(
              `--ratio must be within [0.1, 0.9], got "${ratio}"`,
            );
          }
          const axis = optionalStringFlag(flags, "axis") ?? "horizontal";
          if (axis !== "horizontal" && axis !== "vertical") {
            throw new Error(
              `--axis must be horizontal|vertical, got "${axis}"`,
            );
          }
          const page = await fetchPageRecord(serverUrl, projectId, pageId);
          const panel = page.spec.panels.find((p) => p.id === panelId);
          if (!panel) {
            throw new Error(`Panel "${panelId}" not found on page "${pageId}"`);
          }
          const [px1, py1, px2, py2] = panelBounds(panel.shape);
          const pw = px2 - px1;
          const ph = py2 - py1;
          const cx = axis === "vertical" ? px1 + pw * ratio : (px1 + px2) * 0.5;
          const cy =
            axis === "horizontal" ? py1 + ph * ratio : (py1 + py2) * 0.5;
          const theta = (angleDeg * Math.PI) / 180;
          const dx = axis === "horizontal" ? Math.cos(theta) : Math.sin(theta);
          const dy = axis === "horizontal" ? Math.sin(theta) : Math.cos(theta);
          const span = Math.hypot(pw, ph) * 1.25;
          lineStart = [
            Number((cx - dx * span).toFixed(5)),
            Number((cy - dy * span).toFixed(5)),
          ];
          lineEnd = [
            Number((cx + dx * span).toFixed(5)),
            Number((cy + dy * span).toFixed(5)),
          ];
        }

        const gutter = Number(optionalStringFlag(flags, "gutter") ?? "0.02");
        const newPanelId = optionalStringFlag(flags, "new-panel-id");

        const { status, body } = await sendAgentCommand(serverUrl, {
          type: "split-panel",
          projectId,
          pageId,
          expectedVersion,
          panelId,
          ...(newPanelId ? { newPanelId } : {}),
          lineStart,
          lineEnd,
          gutter,
        });
        writeOut(JSON.stringify(body, null, 2));
        return status >= 200 && status < 300 ? 0 : 1;
      }

      case "slide-boundary": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = requireStringFlag(flags, "page");
        const expectedVersion = Number(
          requireStringFlag(flags, "expected-version"),
        );
        const boundaryId = requireStringFlag(flags, "boundary");
        const delta = Number(requireStringFlag(flags, "delta"));
        const { status, body } = await sendAgentCommand(serverUrl, {
          type: "slide-shared-boundary",
          projectId,
          pageId,
          expectedVersion,
          boundaryId,
          delta,
        });
        writeOut(JSON.stringify(body, null, 2));
        return status >= 200 && status < 300 ? 0 : 1;
      }

      case "slant-boundary": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = requireStringFlag(flags, "page");
        const expectedVersion = Number(
          requireStringFlag(flags, "expected-version"),
        );
        const boundaryId = requireStringFlag(flags, "boundary");
        const angleDeg = Number(requireStringFlag(flags, "angle"));
        const { status, body } = await sendAgentCommand(serverUrl, {
          type: "slant-shared-boundary",
          projectId,
          pageId,
          expectedVersion,
          boundaryId,
          angleDeg,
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
        const rawBbox = optionalStringFlag(flags, "bbox");
        const rawPanelBbox = optionalStringFlag(flags, "panel-bbox");
        if (!rawBbox && !rawPanelBbox) {
          throw new Error(
            "upsert-pawn requires either --bbox <x1,y1,x2,y2> or --panel-bbox <rx1,ry1,rx2,ry2>",
          );
        }

        let bbox: [number, number, number, number];
        if (rawBbox) {
          const [bx1, by1, bx2, by2] = parseNumberTuple(rawBbox, 4, "bbox");
          bbox = [bx1!, by1!, bx2!, by2!];
        } else {
          const [rx1, ry1, rx2, ry2] = parseNumberTuple(
            rawPanelBbox!,
            4,
            "panel-bbox",
          );
          const page = await fetchPageRecord(serverUrl, projectId, pageId);
          const panel = page.spec.panels.find((p) => p.id === panelId);
          if (!panel) {
            throw new Error(
              `Panel "${panelId}" not found on page "${pageId}" (available: ${page.spec.panels.map((p) => p.id).join(", ")})`,
            );
          }
          const [px1, py1, px2, py2] = panelBounds(panel.shape);
          const pw = px2 - px1;
          const ph = py2 - py1;
          bbox = [
            Number((px1 + rx1! * pw).toFixed(5)),
            Number((py1 + ry1! * ph).toFixed(5)),
            Number((px1 + rx2! * pw).toFixed(5)),
            Number((py1 + ry2! * ph).toFixed(5)),
          ];
        }

        const facingRaw = requireStringFlag(flags, "facing") as BodyFacing8;
        if (!(BODY_FACING_8 as readonly string[]).includes(facingRaw)) {
          throw new Error(
            `--facing must be one of ${BODY_FACING_8.join(",")}, got "${facingRaw}"`,
          );
        }
        const poseNote = optionalStringFlag(flags, "pose");
        const variantId = optionalStringFlag(flags, "variant") ?? "base";
        const elevationRaw = optionalStringFlag(flags, "elevation") as
          CameraElevation | undefined;
        if (
          elevationRaw &&
          !(CAMERA_ELEVATIONS as readonly string[]).includes(elevationRaw)
        ) {
          throw new Error(
            `--elevation must be one of ${CAMERA_ELEVATIONS.join(",")}, got "${elevationRaw}"`,
          );
        }
        const allowBreakout = flags.get("allow-breakout") === true;
        const heldPropId = optionalStringFlag(flags, "held-prop");
        const conditionNote = optionalStringFlag(flags, "condition");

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
            bbox,
            facing: facingRaw,
            ...(poseNote ? { poseNote } : {}),
            ...(elevationRaw ? { cameraElevation: elevationRaw } : {}),
            allowBreakout,
            ...(heldPropId ? { heldPropId } : {}),
            ...(conditionNote ? { conditionNote } : {}),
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

      case "upsert-sfx": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = requireStringFlag(flags, "page");
        const expectedVersion = Number(
          requireStringFlag(flags, "expected-version"),
        );
        const sfxId = requireStringFlag(flags, "id");
        const text = requireStringFlag(flags, "text");
        const panelId = optionalStringFlag(flags, "panel") ?? null;
        const rawCenter = optionalStringFlag(flags, "center");
        const rawPanelCenter = optionalStringFlag(flags, "panel-center");
        if (!rawCenter && !rawPanelCenter) {
          throw new Error(
            "upsert-sfx requires either --center <x,y> or (--panel <panelId> --panel-center <rx,ry>)",
          );
        }

        let center: [number, number];
        if (rawCenter) {
          const [cx, cy] = parseNumberTuple(rawCenter, 2, "center");
          center = [cx!, cy!];
        } else {
          if (!panelId) {
            throw new Error(
              "upsert-sfx --panel-center requires --panel <panelId>",
            );
          }
          const [rx, ry] = parseNumberTuple(rawPanelCenter!, 2, "panel-center");
          const page = await fetchPageRecord(serverUrl, projectId, pageId);
          const panel = page.spec.panels.find((p) => p.id === panelId);
          if (!panel) {
            throw new Error(`Panel "${panelId}" not found on page "${pageId}"`);
          }
          const [px1, py1, px2, py2] = panelBounds(panel.shape);
          center = [
            Number((px1 + rx! * (px2 - px1)).toFixed(5)),
            Number((py1 + ry! * (py2 - py1)).toFixed(5)),
          ];
        }

        const [sw, sh] = parseNumberTuple(
          requireStringFlag(flags, "size"),
          2,
          "size",
        );
        const stageRaw = optionalStringFlag(flags, "stage") ?? "draft";
        const stage = stageRaw === "clean" ? "clean" : "draft";
        const sfxStyleRaw = optionalStringFlag(flags, "style") ?? "auto";
        if (!(SFX_STYLES as readonly string[]).includes(sfxStyleRaw)) {
          throw new Error(
            `--style must be one of ${SFX_STYLES.join(", ")} (got "${sfxStyleRaw}")`,
          );
        }
        const sfxOrientationRaw =
          optionalStringFlag(flags, "orientation") ?? "auto";
        if (
          !(SFX_ORIENTATIONS as readonly string[]).includes(sfxOrientationRaw)
        ) {
          throw new Error(
            `--orientation must be one of ${SFX_ORIENTATIONS.join(", ")} (got "${sfxOrientationRaw}")`,
          );
        }
        const haloStyleRaw = optionalStringFlag(flags, "halo-style") ?? "auto";
        if (!(SFX_HALO_STYLES as readonly string[]).includes(haloStyleRaw)) {
          throw new Error(
            `--halo-style must be one of ${SFX_HALO_STYLES.join(", ")} (got "${haloStyleRaw}")`,
          );
        }
        const rotationDeg = Number(
          optionalStringFlag(flags, "rotation") ?? "0",
        );
        const rotation = (rotationDeg * Math.PI) / 180;
        const color = optionalStringFlag(flags, "color") ?? "#000000";
        const haloColor = optionalStringFlag(flags, "halo-color") ?? "#ffffff";
        const haloWidthRaw = optionalStringFlag(flags, "halo-width");
        const haloWidth = haloWidthRaw ? Number(haloWidthRaw) : 0.0055;

        const { status, body } = await sendAgentCommand(serverUrl, {
          type: "upsert-sfx",
          projectId,
          pageId,
          expectedVersion,
          sfx: {
            id: sfxId,
            panelId,
            text,
            center,
            size: [sw!, sh!],
            rotation,
            stage,
            fontId: "default",
            sfxStyle: sfxStyleRaw as SfxStyle,
            sfxOrientation: sfxOrientationRaw as SfxOrientation,
            haloStyle: haloStyleRaw as SfxHaloStyle,
            color,
            haloColor,
            haloWidth,
            renderedAssetPath: null,
          },
        });
        writeOut(JSON.stringify(body, null, 2));
        return status >= 200 && status < 300 ? 0 : 1;
      }

      case "render-sfx": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = requireStringFlag(flags, "page");
        const sfxId = requireStringFlag(flags, "sfx");
        const stage = optionalStringFlag(flags, "stage");
        const provider = optionalStringFlag(flags, "provider");
        const res = await fetch(
          `${serverUrl}/api/projects/${encodeURIComponent(projectId)}/pages/${encodeURIComponent(pageId)}/sfx/${encodeURIComponent(sfxId)}/render`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...(stage ? { stage } : {}),
              ...(provider ? { imageProvider: provider } : {}),
            }),
          },
        );
        writeOut(JSON.stringify(await res.json(), null, 2));
        return res.ok ? 0 : 1;
      }

      case "auto-balloons": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = requireStringFlag(flags, "page");
        const expectedVersion = Number(
          requireStringFlag(flags, "expected-version"),
        );
        const itemsPath = resolve(requireStringFlag(flags, "file"));
        const rawParsed = JSON.parse(await Bun.file(itemsPath).text()) as
          | Extract<MangaCommand, { type: "auto-layout-balloons" }>["items"]
          | {
              seed?: number;
              avoidZones?: Extract<
                MangaCommand,
                { type: "auto-layout-balloons" }
              >["avoidZones"];
              items: Extract<
                MangaCommand,
                { type: "auto-layout-balloons" }
              >["items"];
            };

        const items = Array.isArray(rawParsed) ? rawParsed : rawParsed.items;
        let avoidZones = Array.isArray(rawParsed)
          ? []
          : (rawParsed.avoidZones ?? []);
        const avoidFlag = optionalStringFlag(flags, "avoid-zones");
        if (avoidFlag) {
          avoidZones =
            await parseJsonOrFile<
              Extract<
                MangaCommand,
                { type: "auto-layout-balloons" }
              >["avoidZones"]
            >(avoidFlag);
        }
        const seedFlag = optionalStringFlag(flags, "seed");
        const seed = seedFlag
          ? Number(seedFlag)
          : !Array.isArray(rawParsed) && rawParsed.seed !== undefined
            ? rawParsed.seed
            : 1;

        const { status, body } = await sendAgentCommand(serverUrl, {
          type: "auto-layout-balloons",
          projectId,
          pageId,
          expectedVersion,
          seed,
          avoidZones,
          items,
        });
        writeOut(JSON.stringify(body, null, 2));
        return status >= 200 && status < 300 ? 0 : 1;
      }

      case "generate-panel": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = requireStringFlag(flags, "page");
        const panelId = requireStringFlag(flags, "panel");
        const decisionModel = optionalStringFlag(flags, "decision-model");
        const compare = flags.get("compare") === true;
        const candidates = Number(
          optionalStringFlag(flags, "candidates") ?? "1",
        );
        const provider = optionalStringFlag(flags, "provider");

        const res = await fetch(
          `${serverUrl}/api/projects/${encodeURIComponent(projectId)}/pages/${encodeURIComponent(pageId)}/panels/${encodeURIComponent(panelId)}/generate`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...(decisionModel ? { decisionModel } : {}),
              compare,
              candidates,
              ...(provider ? { imageProvider: provider } : {}),
            }),
          },
        );
        writeOut(JSON.stringify(await res.json(), null, 2));
        return res.ok ? 0 : 1;
      }

      case "rescue-inpaint": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = requireStringFlag(flags, "page");
        const panelId = requireStringFlag(flags, "panel");
        const maskPath = resolve(requireStringFlag(flags, "mask"));
        const instruction = requireStringFlag(flags, "instruction");
        const decisionModel = optionalStringFlag(flags, "decision-model");
        const provider = optionalStringFlag(flags, "provider");
        const maskBytes = await Bun.file(maskPath).bytes();

        const res = await fetch(
          `${serverUrl}/api/projects/${encodeURIComponent(projectId)}/pages/${encodeURIComponent(pageId)}/panels/${encodeURIComponent(panelId)}/rescue-inpaint`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              instruction,
              maskPngBase64: Buffer.from(maskBytes).toString("base64"),
              ...(decisionModel ? { decisionModel } : {}),
              ...(provider ? { imageProvider: provider } : {}),
            }),
          },
        );
        writeOut(JSON.stringify(await res.json(), null, 2));
        return res.ok ? 0 : 1;
      }

      case "audit-lettering": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = requireStringFlag(flags, "page");
        const panelId = optionalStringFlag(flags, "panel");
        const mode = optionalStringFlag(flags, "mode");
        const decisionModel = optionalStringFlag(flags, "decision-model");
        const compare = flags.get("compare") === true;
        const width = optionalStringFlag(flags, "width");
        const provider = optionalStringFlag(flags, "provider");
        const useFakeDecision = flags.get("fake-decision") === true;

        const res = await fetch(
          `${serverUrl}/api/projects/${encodeURIComponent(projectId)}/pages/${encodeURIComponent(pageId)}/audit-lettering`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...(panelId ? { panelId } : {}),
              ...(mode === "all" || mode === "gated" ? { mode } : {}),
              ...(decisionModel ? { decisionModel } : {}),
              compare,
              ...(width ? { widthPx: Number(width) } : {}),
              ...(provider ? { imageProvider: provider } : {}),
              ...(useFakeDecision ? { useFakeDecision: true } : {}),
            }),
          },
        );
        writeOut(JSON.stringify(await res.json(), null, 2));
        return res.ok ? 0 : 1;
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
        await writeBinaryFile(outPath, pngBytes);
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

      case "export-psd": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = requireStringFlag(flags, "page");
        const outPath = resolve(requireStringFlag(flags, "out"));
        const dpi = optionalStringFlag(flags, "dpi") ?? "350";
        const width = optionalStringFlag(flags, "width");
        const tone = optionalStringFlag(flags, "tone");
        const provider = optionalStringFlag(flags, "provider");
        const qs = new URLSearchParams({ dpi });
        if (width) qs.set("width", width);
        if (tone) qs.set("tone", tone);
        if (provider) qs.set("provider", provider);

        const res = await fetch(
          `${serverUrl}/api/projects/${encodeURIComponent(projectId)}/pages/${encodeURIComponent(pageId)}/export.psd?${qs.toString()}`,
        );
        if (!res.ok) {
          writeErr(await res.text());
          return 1;
        }
        const psdBytes = new Uint8Array(await res.arrayBuffer());
        await writeBinaryFile(outPath, psdBytes);
        writeOut(
          JSON.stringify(
            {
              ok: true,
              projectId,
              pageId,
              dpi: Number(dpi),
              outPath,
              byteLength: psdBytes.byteLength,
            },
            null,
            2,
          ),
        );
        return 0;
      }

      case "export-png": {
        const projectId = requireStringFlag(flags, "project");
        const pageId = requireStringFlag(flags, "page");
        const outPath = resolve(requireStringFlag(flags, "out"));
        const width = optionalStringFlag(flags, "width") ?? "1200";
        const tone = optionalStringFlag(flags, "tone");
        const provider = optionalStringFlag(flags, "provider");
        const qs = new URLSearchParams({ width });
        if (tone) qs.set("tone", tone);
        if (provider) qs.set("provider", provider);

        const res = await fetch(
          `${serverUrl}/api/projects/${encodeURIComponent(projectId)}/pages/${encodeURIComponent(pageId)}/export.png?${qs.toString()}`,
        );
        if (!res.ok) {
          writeErr(await res.text());
          return 1;
        }
        const pngBytes = new Uint8Array(await res.arrayBuffer());
        await writeBinaryFile(outPath, pngBytes);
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

      case "export-pdf": {
        const projectId = requireStringFlag(flags, "project");
        const outPath = resolve(requireStringFlag(flags, "out"));
        const width = optionalStringFlag(flags, "width");
        const tone = optionalStringFlag(flags, "tone");
        const provider = optionalStringFlag(flags, "provider");
        const qs = new URLSearchParams();
        if (width) qs.set("width", width);
        if (tone) qs.set("tone", tone);
        if (provider) qs.set("provider", provider);
        const query = qs.toString() ? `?${qs.toString()}` : "";

        const res = await fetch(
          `${serverUrl}/api/projects/${encodeURIComponent(projectId)}/export.pdf${query}`,
        );
        if (!res.ok) {
          writeErr(await res.text());
          return 1;
        }
        const pdfBytes = new Uint8Array(await res.arrayBuffer());
        await writeBinaryFile(outPath, pdfBytes);
        writeOut(
          JSON.stringify(
            {
              ok: true,
              projectId,
              outPath,
              byteLength: pdfBytes.byteLength,
            },
            null,
            2,
          ),
        );
        return 0;
      }

      case "export-dialogue": {
        const projectId = requireStringFlag(flags, "project");
        const formatRaw = optionalStringFlag(flags, "format") ?? "txt";
        if (formatRaw !== "txt" && formatRaw !== "json") {
          throw new Error(
            `--format must be "txt" or "json", got "${formatRaw}"`,
          );
        }
        const outPath = resolve(requireStringFlag(flags, "out"));
        const res = await fetch(
          `${serverUrl}/api/projects/${encodeURIComponent(projectId)}/export/dialogue.${formatRaw}`,
        );
        if (!res.ok) {
          writeErr(await res.text());
          return 1;
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        await writeBinaryFile(outPath, bytes);
        writeOut(
          JSON.stringify(
            {
              ok: true,
              projectId,
              format: formatRaw,
              outPath,
              byteLength: bytes.byteLength,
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
        await writeBinaryFile(outPath, zipBytes);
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
          `Unknown subcommand "${subcommand}". Run with --help or \`workflow\` for usage.`,
        );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeErr(
      JSON.stringify({
        ok: false,
        code: "cli-error",
        error: message,
        hint: 'Run "bun run cli <subcommand> --help", "bun run cli workflow --json", or "bun run cli schema" for allowed flags and enum values.',
      }),
    );
    return 1;
  }
}

if (import.meta.main) {
  const exitCode = await runAgentCli({ argv: Bun.argv.slice(2) });
  process.exit(exitCode);
}
