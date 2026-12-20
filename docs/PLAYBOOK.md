# `guruguru-manga` エージェント漫画制作プレイブック（`.fountain` → 5 層 PhotoCraft PSD / PDF / PNG 完パケ手順書）

このドキュメントは、**実装ソースコードを一切読まずに**、エージェント（または自動化スクリプト）が Fountain 脚本（`.fountain`）から 1 話丸ごとの漫画原稿（PhotoCraft 対応 5 層標準 `.psd`・閲覧用 `.pdf` / `.png`・読み順セリフ `.txt` / `.json`・ポータブル `.guruguru-manga.zip`）を完走するための標準手順書です。

> [!TIP]
> CLI 自体に完全な公開仕様が内蔵されています。実装ファイル（`src/`・`native/`）を読む代わりに、まず以下の 4 コマンドを実行してください。
>
> - `bun run cli workflow --json`（人間向け要約は `bun run cli workflow`）: 全 12 ステップ・全許可列挙値（`.enums`）・サイズ指針・プリセット一覧・サブエージェント委譲規約の単一正本 JSON
> - `bun run cli presets --panel-count <1..6>`: 任意コマ数の内蔵プリセット詳細（`description`, `emphasizedSlotOrder`, `figureSlotOrder`, `areaProfile`, `orderedPanels`）
> - `bun run cli <subcommand> --help`: 各サブコマンドの必須・任意フラグと JSON サンプル
> - `bun run cli schema [--command <type>]`: 生の `Command API` JSON ペイロード仕様

---

## 0. 全体パイプラインと座標系・基本ルール

```mermaid
flowchart LR
  P0["Phase 0\nhealth / workflow"] --> P1["Phase 1\nparse-script\nページ割り・絵コンテ"]
  P1 --> P2["Phase 2\ncreate-project\nupsert-cast\nprepare-references\nupsert-section"]
  P2 --> P3["Phase 3\nmatch-layouts\ncreate-page"]
  P3 --> P4["Phase 4\nupdate-panel\nset-protrusion\nupsert-pawn"]
  P4 --> P5["Phase 5\ngenerate-panel\n(SAM3 顔回避取得)"]
  P5 --> P6["Phase 6\nupsert-sfx → render-sfx\nauto-balloons"]
  P6 --> P7["Phase 7\nrender-preview\nexport-png / psd / pdf\ndialogue / zip\nPhotoCraft 検証"]
```

### 重要規約（ソースを読まずに守るべき 5 原則）

1. **DB・JSON ファイルを直接編集しない**: すべての変更は `Bun.serve` 上の共通 Command API を介する CLI サブコマンド（`--server http://127.0.0.1:5180`、先頭・末尾どちらに置いても可）で行う。
2. **楽観ロック `expectedVersion` を追跡する**: ページ変更系コマンド（`update-panel`, `set-protrusion`, `upsert-pawn`, `upsert-sfx`, `auto-balloons` 等）は毎回 `--expected-version <v>` が必須。成功時のレスポンス `outcome.page.version` を次のコマンドへ引き継ぐ。`generate-panel` / `render-sfx` の直後は `get-page` で最新 `page.version` を再取得すると安全。
3. **SPEC v0.4 座標系と相対ショートハンド**:
   - ページ幅を `1.0` とする等方座標系（B5 比率 `182:257` → 高さ `1.412088`、RTL 読み順）。
   - 手計算のミスを防ぐため、ポーンは `--panel-bbox <rx1,ry1,rx2,ry2>`、SFX は `--panel-center <rx,ry>` の**コマ内相対座標（`0..1`）**を使う。
   - **部分ぶち抜き（`protrusion`）**: `allowBreakout: true` を付けたポーンを許可辺（`allowedEdges`）の外へ少しはみ出させる（例: 上辺ぶち抜きなら `ry1 = -0.18`、右辺なら `rx2 = 1.08`）。これにより `overscanMargin` 帯へ人物・機体が突出し、`Panel_Frames` に非破壊白フチ抜き（`frameKnockoutHalo`）が生成される。
4. **SFX を先に配置・レンダリングしてから `auto-balloons` を呼ぶ**: `auto-layout-balloons` はページ上に登録済みの全 SFX 領域を自動的に回避ゾーン（`avoidZones`）へ組み込むため、`upsert-sfx` → `render-sfx` → `auto-balloons` の順に実行すると「吹き出しが決め擬音を潰す」事故を防げる。
5. **エージェント向けプリフライト制約（HTTP 422）**:
   - `shotScale: "closeup"` のコマは**ポーン最大 1 体**まで（複数人なら `medium` / `wide` を使う）。
   - `generate-panel` 実行直前にのみ **Cast Tier Gate（ADR-006）** が発動する（ネーム・ポーン配置はシート未準備でも可能）。

### 0-1. 許可列挙値（Enum）・サイズ制約リファレンス（`workflow --json` 準拠）

機械可読版は常に `bun run cli workflow --json` の `.enums` / `.dialogueAndSizingGuidelines` から取得できます。

| 項目               | 許可値 / 範囲                                                                                                                                            | 主な使用先                                        |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `readingDirection` | `rtl` \| `ltr`                                                                                                                                           | `create-project --dir`                            |
| `castTier`         | `principal` \| `supporting` \| `mob`                                                                                                                     | `upsert-cast --tier`                              |
| `referenceRole`    | `front_face` \| `full_body` \| `turnaround_front` \| `turnaround_side` \| `turnaround_back` \| `expressions` \| `background_anchor` \| `prop` \| `style` | `prepare-references --role`                       |
| `visualScale`      | `small` \| `medium` \| `large` \| `splash`（任意 `requiredRole: "figure"`）                                                                              | `match-layouts` 需要 JSON                         |
| `shotScale`        | `closeup` \| `medium` \| `wide` \| `establishing`（解除は `none`）                                                                                       | `update-panel --shot-scale`                       |
| `backgroundMode`   | `scene` \| `effect` \| `blank`                                                                                                                           | `update-panel --bg-mode`                          |
| `protrusionEdges`  | `top` \| `right` \| `bottom` \| `left`                                                                                                                   | `set-protrusion --edges`                          |
| `bodyFacing8`      | `N` \| `NE` \| `E` \| `SE` \| `S` \| `SW` \| `W` \| `NW`                                                                                                 | `upsert-pawn --facing`                            |
| `cameraElevation`  | `worm` \| `low` \| `eye` \| `high` \| `bird`                                                                                                             | `upsert-pawn --elevation`                         |
| `semanticKind`     | `dialogue` \| `monologue` \| `narration` \| `sfx`                                                                                                        | `auto-balloons` items                             |
| `balloonStyle`     | `normal` \| `thought` \| `shout` \| `telecom` \| `machine` \| `vo` \| `caption` \| `monitor`                                                             | `auto-balloons` items                             |
| `balloonShape`     | `ellipse` \| `rounded` \| `cloud` \| `jagged` \| `thought` \| `compound` \| `spike` \| `roundRect` \| `caption`                                          | `auto-balloons` items                             |
| `writingMode`      | `vertical-rl` \| `horizontal-tb`                                                                                                                         | `auto-balloons` items                             |
| `sfxStage`         | `draft` \| `clean`                                                                                                                                       | `upsert-sfx` / `render-sfx --stage`               |
| `toneMode`         | `color` \| `grayscale` \| `halftone`                                                                                                                     | `export-png` / `export-psd` / `export-pdf --tone` |
| `decisionModel`    | `gemini-decision-2` \| `jev-1.16.0`                                                                                                                      | `generate-panel` / `rescue-inpaint`               |

**ページ密度・文字サイズ制約**:

- **1 ページのコマ数**: 対応範囲 `1〜6` コマ、推奨 `3〜5` コマ。
- **1 吹き出し文字数**: 推奨 `4〜28` 文字、`34` 文字以上で自動的に連結吹き出し（`compound`）化、1 ページ総文字数上限 `900` 文字。
- **`fontSize`**: 既定 `0.022`、許容範囲 `0.012〜0.2`。未配置（`unplacedBalloonIds` 非空）時の段階縮小順は `0.0185` → `0.016` → `0.014` → `0.012`。
- **背景アンカー既定キー**: `upsert-section --bg-anchors "establishing=<bgSlotId>"`（`default` ではなく `establishing`）。

### 0-2. 内蔵プリセット一覧（1〜6 コマ）と `figure` スロット規約

各コマ数の最新プリセット幾何（`orderedPanels`・`areaProfile`・`emphasizedSlotOrder`・`figureSlotOrder`・`hasBleed`）は `bun run cli presets --panel-count <1..6>` または `bun run cli workflow --json`（`.layoutCatalog`）で確認できます。

| コマ数     | 内蔵候補プリセット（`[bleed]`=裁ち切り、`[figure=#N]`=立ち絵ぶち抜き枠）                                                                                                                                                                                              |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1 コマ** | `builtin:splash`, `builtin:splash-bleed` `[bleed]`                                                                                                                                                                                                                    |
| **2 コマ** | `builtin:two-horizontal`, `builtin:two-vertical`, `builtin:two-bleed-hero-top` `[bleed]`                                                                                                                                                                              |
| **3 コマ** | `builtin:three-horizontal`, `builtin:three-hero-top`, `builtin:three-side-hero`, `builtin:three-hero-bottom`, `builtin:three-bleed-hero-top` `[bleed]`, `builtin:three-bleed-vertical` `[bleed]`, `builtin:three-diagonal`, `builtin:three-figure-left` `[figure=#3]` |
| **4 コマ** | `builtin:four-grid`, `builtin:four-hero-bottom`, `builtin:four-vertical-hero`, `builtin:four-figure-left` `[figure=#4]`, `builtin:four-hero-top`, `builtin:four-vertical-hero-left`, `builtin:four-bleed-hero-top` `[bleed]`                                          |
| **5 コマ** | `builtin:five-panel`, `builtin:five-hero-top`, `builtin:five-hero-middle`, `builtin:five-side-hero-right`, `builtin:five-dense-top`, `builtin:five-bleed-hero-top` `[bleed]`                                                                                          |
| **6 コマ** | `builtin:six-panel`, `builtin:six-hero-right`, `builtin:six-hero-top`, `builtin:six-hero-bottom`, `builtin:six-vertical-hero-right`                                                                                                                                   |

> [!IMPORTANT]
> **`figure` スロット規約（`requiredRole: "figure"`）**:
> `builtin:three-figure-left` と `builtin:four-figure-left` は左端に枠なしの全身立ち絵ぶち抜きスロット（`role: "figure"`）を持ちます。`match-layouts` は需要 JSON の対象コマに `"requiredRole": "figure"` が明示されていない限り、これらを `hardViolation: "figure-slot-unwanted"` で除外します。キャラクター登場の決め全身カット（セリフ少なめ）にのみ `"requiredRole": "figure"` を指定してください。

### 0-3. サブエージェント委譲ポリシー（`src/`・`native/` 読解禁止）

大規模話数で絵コンテ設計・演出・CLI 実行をサブエージェントへ並列委譲する際は、**実装ディレクトリ（`src/`・`native/`）の読解を明示的に禁止**し、公開仕様のみを渡してください。

#### 雛形 A: 読み取り専用・絵コンテ設計サブエージェント向けプロンプト

```text
あなたは漫画の絵コンテ・演出担当です。対象脚本（<script.fountain> の対象シーン）からページ割り・ビート設計 JSON を作成してください。
【厳守制約】
- `src/` および `native/` 配下の実装ソースコードは一切読まないこと。
- 仕様確認が必要な場合は添付の `bun run cli workflow --json` 出力または `docs/PLAYBOOK.md` のみを参照すること。
- 1 ページあたり 3〜5 コマ、各コマの `visualScale` (`small|medium|large|splash`)・`shotScale` (`closeup` はポーン最大 1 体)・`backgroundMode` (`scene|effect|blank`)・`bodyFacing8`・`balloonStyle`・`balloonShape` は公開 Enum に厳密準拠すること。
- 枠なし全身立ち絵スロットを使いたいコマのみ `requiredRole: "figure"` を指定し、セリフ量を抑えること。
```

#### 雛形 B: CLI 実行・仕上げサブエージェント向けプロンプト

```text
あなたは `guruguru-manga` の制作実行担当です。受け取った絵コンテ設計を Agent CLI（`bun run cli ... --server <url>`）のみで実行・出力してください。
【厳守制約】
- `src/` や `native/` の実装ソースコードは一切読まないこと。DB や JSON ファイルを直接書き換えないこと。
- コマンド仕様は `bun run cli workflow --json` / `bun run cli presets --panel-count <1..6>` / `bun run cli <subcommand> --help` / `bun run cli schema` のみで確認すること。
- 404 / 409 / 422 や CLI エラーが発生した場合はソースを探らず、返却 JSON の `code`・`hint`・`recoveryCommands`・`latestPage`・`issues[].{path,expected,received,hint}` に従って自己修復・再実行すること。
```

---

## Phase 0: サーバー起動と稼働環境診断（`health`）

まずサーバーを起動（別ターミナルまたはバックグラウンド）し、`health` でネイティブ合成器・PhotoCraft・画像/判定プロバイダのフォールバック状態を確認する。

```powershell
# 開発サーバー起動 (既定: http://127.0.0.1:5180)
bun run dev

# 稼働診断（ComfyUI や Decision API キーが無い環境で自動 fake フォールバックするかが JSON で返る）
bun run cli health --server http://127.0.0.1:5180
```

`health` レスポンスの読み方:

- `compositorAvailable: true` — Rust `manga-compositor` が利用可能（5 層 PSD / クリーン PNG / PDF / SFX 白フチが動作）。
- `photocraftCliAvailable: true` — `photocraft-cli.exe` が検出済み（PSD ラウンドトリップ検証が可能）。
- `providers.useFakeByDefault: true` — `GEMINI_API_KEY` / `JEV_API_KEY` 未設定または `GURUGURU_USE_FAKE_PROVIDERS=1` のため、`--provider fake`（決定論的ストーリーボード下絵プレート＋モック Decision 監査）へ自動フォールバックする。本番 GPU 環境では `providers.comfyUiReachable` を確認し、ComfyUI 起動下で利用する。

---

## Phase 1: `.fountain` 脚本パースと 1 話分のページ割り設計

```powershell
bun run cli parse-script --script fixtures/scripts/ALICE_REBOOT_E01.fountain
```

`fixtures/scripts/ALICE_REBOOT_E01.fountain` の実測結果:

- `summary.sceneCount`: **16 シーン**
- `summary.totalDialogues`: **231 セリフ**（`《生命維持限界》` 等の角括弧モニター表示は `action` として正しく分離）
- `summary.speakers`: **15 話者**

### 実例: `ALICE//REBOOT` 第 1 話「白いウサギは目を覚ます」（全 22 ページ構成）

| 幕 / パート                              | ページ      | `StorySection` ID                                  | アリス衣装 `variant` | 主な演出・見せ場                                                                        |
| ---------------------------------------- | ----------- | -------------------------------------------------- | -------------------- | --------------------------------------------------------------------------------------- |
| **Cold Open（8 年前・月軌道）**          | `p01`–`p03` | `sec_01_lunar_orbit` / `sec_02_cold_cockpit`       | `young_pilot`        | 宇宙戦・モニター HUD・黒い塔特攻（`p03` 上辺ぶち抜き）＋タイトルカード                  |
| **A パート前半（日常・研究所）**         | `p04`–`p08` | `sec_03_arc_highway` / `sec_04_shido_lab`          | `courier`            | アーク・シティ疾走・シドウ博士と《ミラ》受領・カイン少佐突入（`p07` 上・右ぶち抜き）    |
| **A パート後半（列車戦・アイキャッチ）** | `p09`–`p12` | `sec_05_corridor_maglev`                           | `courier`            | ミラ起動・磁気貨物列車屋根上の死闘・義眼への一撃（`p12` 上辺ぶち抜き）・縦穴落下        |
| **B パート前半（第七格納庫・覚醒前夜）** | `p13`–`p16` | `sec_06_hangar7`                                   | `courier`            | 47% の真実「私の定義」・47 秒の死線・《WHITE RABBIT》浮上（`p16` 上辺ぶち抜き）         |
| **B パート後半（白ウサギ決戦・夕暮れ）** | `p17`–`p21` | `sec_07_rabbit_awakening` / `sec_08_hangar_sunset` | `courier`            | 神経同期 100%・粒子翼・光の杭貫通（`p19` 上・右ぶち抜き＋ハーフトーン対応）・月への決意 |
| **C パート（最高評議会・引き）**         | `p22`       | `sec_09_aegis_council`                             | `courier`            | AEGIS 総裁・`SUBJECT R-02`《RED QUEEN》起動・左下 `END OF EPISODE 1`                    |

> [!NOTE]
> 各ページは **3〜5 コマ（ビート）** にまとめると縦書き吹き出しの可読性とページリズムが安定します（第 1 話実績: 全 22 ページ / 102 コマ / 161 セリフ / 67 SFX / 5 ぶち抜き）。大規模話数では幕ごとにサブエージェントへ絵コンテ JSON 設計を並列委譲するのが有効です。

---

## Phase 2: プロジェクト作成・キャスト登録・参照シート準備・`StorySection` 構築

### 2-1. プロジェクト作成

```powershell
bun run cli create-project `
  --id alice_e01 `
  --title "ALICE//REBOOT 第1話「白いウサギは目を覚ます」" `
  --script fixtures/scripts/ALICE_REBOOT_E01.fountain `
  --dir rtl
```

### 2-2. キャスト登録と Tier ゲート表（ADR-006）

| Tier         | 必須リファレンス（`generate-panel` 直前に検証）                                                            | `prepare-references` の自動展開内容                      | `ALICE//REBOOT` 第 1 話の配役例                                            |
| ------------ | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------- |
| `principal`  | 6 種（`front_face`, `full_body`, `turnaround_front`, `turnaround_side`, `turnaround_back`, `expressions`） | 1 回の実行で指定 `--variant` の 6 シートを一括生成・承認 | `alice`（`young_pilot` / `courier` の 2 バリアント = 12 シート）           |
| `supporting` | 1 種（`full_body`）                                                                                        | 1 回の実行で `full_body` を自動生成・承認                | `mira`, `kain`, `white_rabbit`, `shido`, `red_queen`                       |
| `mob`        | 不要（`appearancePrompt` のみ）                                                                            | スキップ（画像不要）                                     | `beast_weapon`, `black_tower`, `aegis_president`, `aegis_trooper`, `drone` |

```powershell
# 主役（principal）
bun run cli upsert-cast --project alice_e01 --id alice --name "アリス・キサラギ" --tier principal `
  --prompt "short silver-gray hair, sharp determined eyes; young_pilot wears lunar plugsuit, courier wears black leather jacket"

# 準主役（supporting）
bun run cli upsert-cast --project alice_e01 --id white_rabbit --name "WHITE RABBIT" --tier supporting `
  --prompt "sleek 18m white humanoid mecha, twin long rabbit-ear sensor antennae, deep left-chest scar, cyan optics"

# 端役（mob: appearancePrompt 必須・参照画像不要）
bun run cli upsert-cast --project alice_e01 --id drone --name "追跡・戦闘ドローン" --tier mob `
  --prompt "angular matte-black hovering AEGIS combat drone with crimson targeting laser"
```

### 2-3. 参照シート（キャスト・画風・小道具・背景アンカー）の事前生成

```powershell
# Principal は衣装バリアントごとに 1 コマンドずつ実行（各 6 シート自動生成）
bun run cli prepare-references --project alice_e01 --cast alice --variant young_pilot --provider fake
bun run cli prepare-references --project alice_e01 --cast alice --variant courier --provider fake

# Supporting は 1 コマンドで full_body を生成
bun run cli prepare-references --project alice_e01 --cast white_rabbit --variant base --provider fake

# 画風基準（role=style）・重要小道具（role=prop）・視点背景アンカー（role=background_anchor）
# ※ 返却 JSON の prepared[0].slotId を控えて upsert-section へ渡す
bun run cli prepare-references --project alice_e01 --role style --tag seinen_scifi --prompt "high-contrast seinen sci-fi manga ink lineart" --provider fake
bun run cli prepare-references --project alice_e01 --role prop --tag mira_black_cube --prompt "palm-sized seamless black cube with cyan circuit lines" --provider fake
bun run cli prepare-references --project alice_e01 --role background_anchor --tag sec_07_rabbit_awakening --prompt "shattered underground hangar cyan blast light" --provider fake
```

> [!IMPORTANT]
> `--role` に指定できる有効な列挙値は `front_face` | `full_body` | `turnaround_front` | `turnaround_side` | `turnaround_back` | `expressions` | `background_anchor` | `prop` | `style` です（`style_anchor` や `prop_anchor` ではなく **`style`** / **`prop`**）。

### 2-4. `StorySection` 登録（10 枚参照メモリの束ね）

```powershell
bun run cli upsert-section `
  --project alice_e01 `
  --id sec_07_rabbit_awakening `
  --order 6 `
  --title "白ウサギ覚醒・獣型兵器決戦" `
  --location "hangar_7_battlefield" `
  --time "cyan_blast_light" `
  --cast-variants "alice=courier" `
  --bg-anchors "establishing=<bgSlotId>" `
  --props "<miraCubePropSlotId>" `
  --style-slot "<styleSlotId>"
```

> [!IMPORTANT]
> **`--bg-anchors` の既定フォールバックキーは `establishing` です**（`default` ではありません）。`establishing=<bgSlotId>` を設定しておけば、そのセクション内の `backgroundMode: "scene"` な全コマへ背景アンカーが自動注入されます（`effect` / `blank` コマでは ADR-006 規約どおり自動除外）。

---

## Phase 3: 決定論的レイアウト推薦（`match-layouts`）とページ生成（`create-page`）

各ページのビート配列（セリフ文字数・吹き出し数・演出スケール `small` / `medium` / `large`）を JSON にして `match-layouts` へ渡します。

```json
// p19_demands.json
[
  {
    "visualScale": "medium",
    "totalCharacters": 9,
    "balloonCount": 1,
    "maxBalloonCharacters": 9
  },
  {
    "visualScale": "medium",
    "totalCharacters": 11,
    "balloonCount": 2,
    "maxBalloonCharacters": 6
  },
  {
    "visualScale": "large",
    "totalCharacters": 5,
    "balloonCount": 1,
    "maxBalloonCharacters": 5
  }
]
```

```powershell
# --previous に直前ページ、--recent には新しい順（newest-first）の過去レイアウト列を渡す
bun run cli match-layouts --file p19_demands.json --previous builtin:four-bleed-hero-top --recent "builtin:four-bleed-hero-top,builtin:five-dense-top,builtin:five-hero-middle" --count 3
```

レスポンスの読み方:

- `selected[0]`（空なら `fallbackBest`）を採用する。直前ページと同一 ID を絶対に避けたい場合は `selected.find(s => s.layoutId !== prevLayoutId) ?? selected[0]` を選ぶ（第 1 話全 22 ページではこれにより **11 種のレイアウト・連続同グリッド反復 0 回** を達成）。
- **`orderedPanels`** が RTL 読み順（再帰 XY カット済み）の `panelId` 配列を返す。**必ず `beats[i]` を `orderedPanels[i].panelId` に対応付けること。**

```powershell
bun run cli create-page `
  --project alice_e01 `
  --id p19 `
  --number 19 `
  --section sec_07_rabbit_awakening `
  --preset builtin:three-hero-bottom
```

---

## Phase 4: コマ演出・部分ぶち抜き・2D ステージポーン配置

`create-page` の返却値 `outcome.page.version`（通常 `1`）から順に `--expected-version` をインクリメントしながら進めます。

```powershell
# 1. コマ属性（shotScale / backgroundMode / viewTag）
bun run cli update-panel --project alice_e01 --page p19 --expected-version 1 `
  --panel payoff --shot-scale wide --bg-mode effect --view-tag core_pierce_climax

# 2. 見せ場コマの部分ぶち抜き設定（上・右辺の overscanMargin=0.06、白フチ halo=0.008）
bun run cli set-protrusion --project alice_e01 --page p19 --expected-version 2 `
  --panel payoff --edges top,right --margin 0.06 --halo 0.008

# 3. 2D ステージポーン配置（--panel-bbox はコマ内相対 0..1。ぶち抜き対象は許可辺側を負値/-0.18 や 1.08 へ伸ばす）
bun run cli upsert-pawn --project alice_e01 --page p19 --expected-version 3 `
  --panel payoff --id p19_b3_rabbit --cast white_rabbit --variant base `
  --panel-bbox 0.38,-0.18,1.08,0.94 --facing W --elevation low `
  --pose "thrusting shattered right arm into cannon muzzle, blue light stake piercing core" `
  --allow-breakout
```

---

## Phase 5: コマ画像生成（`generate-panel`）と SAM3 顔回避ゾーン回収

ページ内の全コマに対して `generate-panel` を実行し、返却される `detectedFaceAvoidZones` を配列に集約します。

```powershell
bun run cli generate-panel --project alice_e01 --page p19 --panel setup-right --provider fake
bun run cli generate-panel --project alice_e01 --page p19 --panel setup-left  --provider fake
bun run cli generate-panel --project alice_e01 --page p19 --panel payoff      --provider fake
```

> [!TIP]
> ComfyUI + 実 Decision API 環境では `--provider fake` を外し、`--decision-model gemini-decision-2 --compare` を付与すると、`gemini-decision-2` と `jev-1.16.0` の比較監査ログおよび SAM3 自動修復ループ（面積比 1%〜45% ゲート＋非劣化ロールバック）が自動実行されます。

---

## Phase 6: 2 段階 SFX 配置・レンダリング → 吹き出し自動配置（`auto-balloons`）

**重要: 必ず SFX を先に登録・レンダリングしてから `auto-balloons` を実行する**ことで、吹き出しが決め SFX を覆い隠すのを自動回避できます。

### 6-1. SFX 配置 & レンダリング（`draft` / `clean`）

```powershell
# 最新バージョンを念のため取得
bun run cli get-page --project alice_e01 --page p19

# SFX 登録（--panel-center はコマ内相対座標、--rotation は度数）
bun run cli upsert-sfx --project alice_e01 --page p19 --expected-version 7 `
  --id p19_sfx2 --panel payoff --text "ズガァァン" `
  --panel-center 0.28,0.24 --size 0.30,0.13 --stage clean --rotation -16

# 2 段階レンダリング（通常 SFX は --stage draft、決め SFX は --stage clean）
bun run cli render-sfx --project alice_e01 --page p19 --sfx p19_sfx2 --stage clean --provider fake
```

### 6-2. 吹き出し自動配置（`auto-balloons`）

`render-sfx` は内部で Command API を通じて `renderedAssetPath` を保存し `page.version` を進めるため、直後に `get-page` で最新 `version` を取得してから `auto-balloons` を呼びます。

```json
// p19_balloons.json
{
  "seed": 19,
  "avoidZones": [
    {
      "x": 0.52,
      "y": 0.56,
      "width": 0.14,
      "height": 0.12,
      "label": "face:white_rabbit"
    }
  ],
  "items": [
    {
      "id": "p19_d1",
      "panelId": "setup-right",
      "text": "一撃。二撃。三撃。",
      "semanticKind": "narration",
      "balloonStyle": "caption",
      "writingMode": "vertical-rl"
    },
    {
      "id": "p19_d2",
      "panelId": "setup-left",
      "text": "回避不能。",
      "speakerCastId": "mira",
      "speakerLabel": "ミラ",
      "semanticKind": "dialogue",
      "balloonStyle": "telecom",
      "writingMode": "vertical-rl"
    },
    {
      "id": "p19_d3",
      "panelId": "setup-left",
      "text": "回避しない！",
      "speakerCastId": "alice",
      "speakerLabel": "アリス",
      "semanticKind": "dialogue",
      "balloonStyle": "shout",
      "shape": "jagged",
      "writingMode": "vertical-rl"
    },
    {
      "id": "p19_d4",
      "panelId": "payoff",
      "text": "開け――！",
      "speakerCastId": "alice",
      "speakerLabel": "アリス",
      "semanticKind": "dialogue",
      "balloonStyle": "shout",
      "shape": "jagged",
      "writingMode": "vertical-rl"
    }
  ]
}
```

```powershell
bun run cli auto-balloons --project alice_e01 --page p19 --expected-version 9 --file p19_balloons.json
```

#### スタイル・形状・ルビ・座標ヒント早見表

| `balloonStyle`        | 既定の描画形状             | しっぽ                                                                           | 使いどころ                               |
| --------------------- | -------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------- |
| `normal`              | 楕円（34 字以上は連結）    | コマ内話者ポーンの頭へ自動照準（兄弟吹き出し貫通・コマ外・画面外話者は自動抑止） | 通常会話                                 |
| `shout`               | ギザギザ（`jagged`）       | 話者照準（同上）                                                                 | 叫び・決め台詞                           |
| `telecom`             | トゲ（`spike`）            | 画面外通信時は自動抑止                                                           | 無線・通信音声                           |
| `vo`                  | もくもく雲形（`cloud`）    | 常に抑止                                                                         | 回想・天の声・V.O.                       |
| `caption`             | シャープ矩形（`caption`）  | 常に抑止                                                                         | 地の文・タイトルカード・`END OF EPISODE` |
| `monitor` / `machine` | 控えめ角丸（`roundRect`）  | 常に抑止                                                                         | HUD・モニター表示・機械音声              |
| `thought`             | 雲形＋3連小円（`thought`） | 話者方向 3 連丸                                                                  | モノローグ・心の声                       |

- **ルビ記法**: `｜人工衛星《サテライト》` または `漢字《かんじ》` をそのまま `text` に書くと `fontkit` 縦書きルビ＋縦中横で自動組版される。`《生命維持限界》` のような単独二重山括弧は通常括弧のまま保持される。
- **任意位置ヒント**: 最終ページの `END OF EPISODE 1` を RTL 出口の左下に固定したい場合などは、item に `"preferredCenter": [0.22, 1.33]` を指定できる。
- **未配置チェック**: レスポンスの `outcome.unplacedBalloonIds` を必ず確認する。空でなければ `fontSize` を `0.0185` → `0.016` → `0.014` へ段階縮小して再実行し、**未配置 0 件**を保証する。

---

## Phase 7: プレビュー検品・完パケ出力・PhotoCraft ヘッドレス検証

### 7-1. 検品用プレビュー（デバッグ情報付き）と最終出力（クリーン合成）

```powershell
# 検品用プレビュー（青のコマ順バッジ #1..#N・橙の吹き出し順バッジ 1..M・ポーン枠・ぶち抜きガイド付き）
bun run cli render-preview --project alice_e01 --page p19 --width 720 --out outputs/alice-e01/deliverables/p19_preview.png

# 最終閲覧用 PNG（5 層合成・デバッグ枠一切なし。白黒トーン版は --tone halftone）
bun run cli export-png --project alice_e01 --page p19 --width 900 --out outputs/alice-e01/deliverables/p19.png
bun run cli export-png --project alice_e01 --page p19 --width 900 --tone halftone --out outputs/alice-e01/deliverables/p19_halftone.png

# PhotoCraft 対応 5 層標準 PSD（350dpi / 600dpi 選択式）
bun run cli export-psd --project alice_e01 --page p19 --dpi 350 --out outputs/alice-e01/deliverables/p19_350dpi.psd
bun run cli export-psd --project alice_e01 --page p19 --dpi 600 --out outputs/alice-e01/deliverables/p19_600dpi.psd

# 1 話丸ごと閲覧用マルチページ PDF・読み順セリフデータ・ポータブル ZIP
bun run cli export-pdf      --project alice_e01 --width 900 --out outputs/alice-e01/deliverables/ALICE_REBOOT_E01.pdf
bun run cli export-dialogue --project alice_e01 --format txt  --out outputs/alice-e01/deliverables/ALICE_REBOOT_E01_dialogue.txt
bun run cli export-dialogue --project alice_e01 --format json --out outputs/alice-e01/deliverables/ALICE_REBOOT_E01_dialogue.json
bun run cli export-zip      --project alice_e01 --out outputs/alice-e01/deliverables/ALICE_REBOOT_E01.guruguru-manga.zip
```

### 7-2. `photocraft-cli.exe` によるヘッドレス PSD 構造＆描画検証

```powershell
$pc = "C:\Program Files\ArtCraft\PhotoCraft\photocraft-cli.exe"
# 5 層グループ + Paper と warnings=[]・解像度（350/600dpi）を検証
& $pc info --compact outputs/alice-e01/deliverables/p19_350dpi.psd

# GPU 不要のヘッドレスラスタライズで最終 PNG と 1:1 一致を目視確認
& $pc convert --no-gpu outputs/alice-e01/deliverables/p19_350dpi.psd outputs/alice-e01/deliverables/p19_350dpi.psd.png
```

期待されるトップレベルレイヤー構造（上から順）:

1. `Texts`（ルビ・縦中横込み高解像度ラスタライズ文字）
2. `Balloons`（白塗り・枠線・しっぽ独立レイヤー）
3. `SFX_and_Figures`（透過 RGBA 擬音・部分ぶち抜き突出 `protrusion_<panelId>`）
4. `Panel_Frames`（`panel_frames_strokes` 非破壊ノックアウトマスク＋`frame_knockout_halo` 白フチ層）
5. `Panels`（各コマの通常モードグループ＋多角形レイヤーマスク＋オーバースキャン込み原画 `art_<panelId>`）
6. `Paper`（白紙ベース）

---

## トラブルシューティング（自己修復エラーペイロードとリカバリ手順）

すべての HTTP `404` / `409` / `422` レスポンスと CLI 引数エラーには、**ソースコードを読まずに自己修復するための構造化ヒント（`hint`・`recoveryCommands`・`latestPage`・`issues[].{path,expected,received,hint}`）**が自動で付与されます。エラー時は実装コードを開かず、まずレスポンス JSON を読んで以下のとおり対処してください。

| 症状 / HTTP コード                                                       | 返却される自己修復フィールド                                                 | 対処法                                                                                                                                                 |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `409 Conflict` (`version-conflict`)                                      | `currentVersion`, `latestPage`, `hint`                                       | `latestPage.version`（または `get-page`）を読んで `--expected-version` を更新し再試行                                                                  |
| `422` (`cast-tier-gate-failed`)                                          | `hint`, `recoveryCommands[]`, `issues[].{missingRoles,hint,recoveryCommand}` | `recoveryCommands` に記載された `prepare-references`（または `mob` 用 `upsert-cast`）をそのまま実行してから `generate-panel` を再実行                  |
| `422` (`validation-error`: `closeup-crowding` / `degenerate-panel-area`) | `hint`, `issues[].{code,panelId,hint}`                                       | `closeup-crowding` は `update-panel --shot-scale medium`（または `wide`）へ変更するかポーンを 1 体にする                                               |
| `422` (`validation-error`: `invalid-command-schema` / `unknown-preset`)  | `hint`, `issues[].{path,expected,received,hint}`                             | `issues[].expected` の許可値（Enum 一覧またはプリセット ID 一覧）へ修正して再実行（詳細は `workflow --json` / `presets`）                              |
| `404` (`not-found`)                                                      | `hint`                                                                       | `hint` の案内に従い `projects` / `get-project` / `get-page` / `upsert-cast` で対象 ID を確認・作成                                                     |
| `unplacedBalloonIds` が非空（`balloon-unplaced` 診断）                   | `diagnostics[].{balloonId,panelId,details,hint}`                             | 対象 item に `"fontSize": 0.0185`（→ `0.016` → `0.014` → `0.012`）を設定して再実行するか、セリフを分割／SFX 移動／`match-layouts` で別レイアウトへ変更 |
| ぶち抜き（`protrusion`）が枠から出ない                                   | —                                                                            | `allowBreakout` ポーンの `--panel-bbox` を許可辺側へはみ出させる（例: 上辺 `ry1 = -0.18`、右辺 `rx2 = 1.08`）                                          |
| 複数話者コマでセリフが詰まる・読み順が窮屈                               | —                                                                            | `render-preview` で橙の番号バッジ（`1..M`）を確認し、必要に応じて発話 1 番目のポーンを右側に配置するか `preferredCenter` を調整する                    |
| CLI 引数エラー（終了コード 1 / `code: "cli-error"`）                     | `error`, `hint`                                                              | `bun run cli <subcommand> --help` または `bun run cli workflow --json` で必須フラグと許可値を確認                                                      |
