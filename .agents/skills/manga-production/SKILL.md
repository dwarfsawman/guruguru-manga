---
name: manga-production
description: Produce complete manga episodes from .fountain scripts to 5-layer PhotoCraft PSD, PDF, PNG, and reading-order dialogue files in guruguru-manga strictly via its self-descriptive Agent CLI without reading implementation source files.
---

# `guruguru-manga` Manga Production Skill

Use this skill whenever the user asks to storyboard, generate, audit, or export manga pages/episodes from a `.fountain` script in `guruguru-manga`.

## Golden Rule: Zero Source-Code Reading (`src/` and `native/` Forbidden)

**NEVER** read, grep, or inspect files under `src/` or `native/` to figure out CLI flags, enum values, layout presets, sizing rules, or error causes — neither in the primary agent nor in any delegated subagent. Always use the complete built-in public spec first:

- `bun run cli workflow --json` (complete machine-readable spec: 12 steps, `.enums`, `.dialogueAndSizingGuidelines`, `.layoutCatalog`, `.subagentDelegationPolicy`; human text via `bun run cli workflow`)
- `bun run cli presets --panel-count <1..6>` (live built-in presets with `description`, `emphasizedSlotOrder`, `figureSlotOrder`, `hasBleed`, `areaProfile`, and reading-order `orderedPanels`)
- `bun run cli <subcommand> --help`
- `bun run cli schema [--command <type>]`
- Full cookbook, prompt templates & worked 22-page `ALICE//REBOOT` Episode 1 reference: [`docs/PLAYBOOK.md`](../../../docs/PLAYBOOK.md)

## Allowed Enums & Constraints Cheatsheet (Matches `workflow --json`)

- `readingDirection`: `rtl | ltr` · `castTier`: `principal | supporting | mob` · `castArchetype`: `human | mecha | creature | object` · `telecomStyle`: `telecom | machine | normal`
- `referenceRole`: `front_face | full_body | turnaround_front | turnaround_side | turnaround_back | expressions | background_anchor | prop | style` (note: `style` / `prop`, NOT `style_anchor` / `prop_anchor`)
- `visualScale` (`match-layouts`): `small | medium | large | splash` · optional `preferredAspect: "wide"|"tall"|"square"|"any"` · optional `preferDiagonal: true` (or CLI `--prefer-diagonal` to favor the 9 built-in diagonal/insert presets across 2..6 panels) · optional `requiredRole: "figure"` (**required** for `match-layouts` to select `builtin:three-figure-left` / `builtin:four-figure-left`, otherwise rejected as `figure-slot-unwanted`) · optional `protrusionEdges: ["top"|"right"|"bottom"|"left"]` (prefers slots with interior edge clearance)
- `shotScale`: `closeup | medium | wide | establishing` (clear via `none`; `closeup` allows **at most 1 pawn** for `actor=agent`; avoid tall full-body pawns in `closeup` without `--crop`)
- `backgroundMode`: `scene | effect | blank` (`effect` / `blank` auto-omit StorySection background anchors)
- `protrusionEdges`: `top | right | bottom | left` · `bodyFacing8`: `N | NE | E | SE | S | SW | W | NW` · `cameraElevation`: `worm | low | eye | high | bird`
- `semanticKind`: `dialogue | monologue | narration | sfx` · `writingMode`: `vertical-rl | horizontal-tb`
- `balloonStyle`: `normal | thought | shout | telecom | machine | vo | caption | monitor`
- `balloonShape`: `ellipse | rounded | cloud | jagged | thought | compound | spike | roundRect | caption`
- `sfxStage`: `draft | clean` · `sfxStyle`: `auto | impact | sharp | electronic | rumble | subtle` · `sfxOrientation`: `auto | horizontal | vertical` · `sfxHaloStyle`: `auto | solid | thin_invert | soft_glow | none` · `toneMode`: `color | grayscale | halftone` · `decisionModel`: `gemini-decision-2 | jev-1.16.0` (OpenRouter `OPENROUTER_API_KEY` auto-enables `jev-1.16.0`)
- **Sizing, free-form layouts & continuity**: 1–6 panels/page (3–5 recommended); use `match-layouts --prefer-diagonal`, `split-panel --angle <-45..45> [--ratio 0.5]`, `slide-boundary`, and `slant-boundary` (using `get-page` `.sharedBoundaries`) for dynamic pacing; 4–28 chars/balloon sweet spot (auto-`compound` >= 34 chars, Japanese Bunsetsu DP line breaking + Hiragana-only implicit Han ruby `漢字《ひらがな》` vs explicit pipe `｜親文字《カタカナ/英字》`, automatic sibling font harmonization & outer margin overhang); set `--archetype`/`--balloon-style`/`--telecom-style`/`--writing-mode` on `upsert-cast` for scoped audits & consistent speaker styling; practice SFX subtraction (`<= max(3, ceil(panels * 0.65))` per page) and trust `auto` acoustic styles/dark-backdrop halos + automatic face/torso-centerline nudging; keep protrusions either gutter-contained or deeply overlapping (`>= 0.06`, never shallow `< 0.045` neighbor slivers); scope props per panel via `update-panel --active-props <id1,id2|none|inherit>` and `--scene-note <text|none>` (scenery focus, max 400 chars), plus `upsert-pawn --held-prop` / `--condition` (max 200 chars), and `upsert-section --cast-conditions` & `--prop-scales` (up to 12 section prop slots, max 2 compiled per panel); `--bg-anchors` default fallback key is `establishing=<bgSlotId>`; `upsert-cast --prompt` supports `"shared traits; variantA: ...; variantB: ..."`; pass `--compact` to suppress bulky diffs/fountainSource and `--provider comfy` for live ComfyUI GPU.

## Subagent Delegation & Self-Healing Error Recovery

- **Subagent Rule**: Whenever delegating storyboarding, directing, or CLI execution to subagents, **explicitly forbid inspecting `src/` or `native/`** in the subagent brief and supply `bun run cli workflow --json` output or [`docs/PLAYBOOK.md`](../../../docs/PLAYBOOK.md) as their sole specification (templates are in `docs/PLAYBOOK.md` §0-3).
- **Self-Healing Loop**: On any HTTP `404` / `409` / `422` or `cli-error` response, **do not inspect source files**. Read the structured JSON fields directly:
  - `409 version-conflict` -> inspect `latestPage.version` / `hint` and retry with `--expected-version <currentVersion>`.
  - `422 cast-tier-gate-failed` -> run every command in `recoveryCommands` (`prepare-references` / `upsert-cast`), then retry `generate-panel`.
  - `422 validation-error` -> inspect `hint` and `issues[].{path,expected,received,hint}` (e.g., allowed enums, preset IDs, or `--shot-scale medium` for `closeup-crowding`).
  - `balloon-unplaced` diagnostic -> inspect `diagnostics[].{balloonId,panelId,details,hint}` and retry `auto-balloons` with smaller `fontSize` (`0.0185 -> 0.016 -> 0.014 -> 0.012`), split text, or re-match layout.

## Standard Production Procedure (Strictly via Command API / CLI)

1. **Environment & Health Check (Phase 0)**
   - Ensure the server is running (`bun run dev` or `startMangaServer`) and run `bun run cli health --server <url>`.
   - Check `compositorAvailable`, `photocraftCliAvailable`, and `providers.useFakeByDefault` (offline environments automatically fall back to `--provider fake`).
2. **Parse Script & Budget Pages (Phase 1)**
   - Run `bun run cli parse-script --script <path.fountain>` to get scenes, dialogue counts, and unique speakers.
   - Plan 3–5 beats per page (for full episodes, delegate act-by-act storyboarding in parallel to subagents).
3. **Bootstrap Project, Casts, References & StorySections (Phase 2)**
   - `create-project --id <id> --title "<title>" --script <path.fountain> --dir rtl`
   - `upsert-cast` for every character (`principal`, `supporting`, `mob` — all need `--prompt`).
   - `prepare-references` for every `principal` (once per costume `--variant` -> auto-generates 6 sliced roles), every `supporting` (1 `full_body`), plus `--role style`, `--role prop`, and per-section `--role background_anchor`.
   - `upsert-section` binding `--cast-variants "<cast>=<variant>"`, `--bg-anchors "establishing=<bgSlotId>"` (**key must be `establishing`**), `--props`, and `--style-slot`.
4. **Per-Page Staging, Generation, SFX & Balloons (Phases 3–6)**
   - `match-layouts --file <demands.json> [--prefer-diagonal] --previous <last> --recent <newestFirstCsv>` -> map `beats[i]` strictly to `orderedPanels[i].panelId` (RTL XY-cut order). Prefer a non-repeating preset from `selected`. For custom cuts, use `split-panel --angle <deg> [--ratio 0.5]`, `slide-boundary`, or `slant-boundary` after `create-page`.
   - `create-page --project <id> --id <pageId> --number <n> --section <secId> --preset <layoutId>`
   - Track `--expected-version` (`outcome.page.version`) across:
     - `update-panel` (`--shot-scale`, `--bg-mode`, `--view-tag`, `--crop`, `--active-props <ids|none|inherit>`; remember `closeup` allows **at most 1 pawn** for `actor=agent`).
     - `set-protrusion` (`--edges top[,right,...] --margin 0.06 --halo 0.008`) on climax beats (avoid shallow `< 0.045` neighbor overlaps).
     - `upsert-pawn` using `--panel-bbox <rx1,ry1,rx2,ry2>` (plus optional `--held-prop`, `--condition`). For `allowBreakout` pawns on `protrusion` panels, extend the breakout edge outside `0..1` (e.g. `ry1=-0.18` for `"top"`, `rx2=1.08` for `"right"`) so the figure visibly pops over the frame with a white knockout halo.
   - `generate-panel` on every panel in the page, accumulating `detectedFaceAvoidZones`.
   - **SFX BEFORE Balloons**: `get-page` for latest `version`, run `upsert-sfx --panel-center ... [--style auto|impact|sharp|electronic|rumble|subtle] [--halo-style auto|...]` + `render-sfx --stage draft|clean`, then `get-page` again and run `auto-balloons --file <balloons.json>`. The solver automatically retries font scaling (`0.022 -> 0.0125`) and guided RTL anchors when reading-order reversals, overcrowding (`>= 48%`), or SFX/head overlaps occur. Inspect `outcome.diagnostics` warnings (`sfx-subject-nudged`, `sfx-overcrowding`, `balloon-face-overlap`, `balloon-sfx-overlap`, `balloon-reading-order-reversal`, `panel-overcrowded`, `mixed-system-writing-mode`, `monotonous-page-staging`, `closeup-fullbody-mismatch`, `protrusion-shallow-neighbor-overlap`).
   - Verify `outcome.unplacedBalloonIds` is `[]` and no unresolved `balloon-reading-order-reversal` or `panel-overcrowded` warnings remain (if overcrowding persists after auto-shrinking, split/shorten text or pick a wider preset).
5. **Visual QA & Deliverables Export (Phase 7)**
   - Run `audit-lettering --project <id> --page <pageId> --mode gated --decision-model jev-1.16.0` for 0-cost geometric 3-zone gating + Before/After 2-image Decision API checks (catches SAM3/mecha face/head occlusion, art over-occlusion, and multi-cast speaker misattribution on yellow/red panels while skipping clear green panels).
   - Export `render-preview` (includes blue `#1..#N` panel badges and amber `1..M` balloon order badges), clean `export-png` (plus optional `--tone halftone`), `export-psd --dpi 350|600`, `export-pdf`, `export-dialogue --format txt|json`, and `export-zip`.
   - Verify exported 5-layer PSDs via `photocraft-cli.exe info --compact` (`Texts`, `Balloons`, `SFX_and_Figures`, `Panel_Frames`, `Panels`, `Paper`, `warnings: []`) and `photocraft-cli.exe convert --no-gpu`.
   - Perform visual inspection (or delegate Visual QA to subagents) on rendered PNGs, PSD converts, and `dialogue.txt` to catch any remaining layout or lettering issues.
