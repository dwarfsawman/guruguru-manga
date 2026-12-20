# AGENTS.md — `guruguru-manga` Architecture & Coding Rules

このリポジトリは ADR-001〜008（[`docs/ADR.md`](docs/ADR.md)）に基づく、エージェント主導の漫画制作と **PhotoCraft / 標準PSD互換ツール** での最終仕上げに特化した **Bun 1.5 純正アプリケーション** です。すべての開発者およびコーディングエージェントは以下の構造規約を厳守してください。

> **漫画制作の実務手順（ソース読解不要）**: `.fountain` 脚本から 5 層 PhotoCraft PSD / PDF / PNG / セリフデータまでの標準 CLI 手順は [`docs/PLAYBOOK.md`](docs/PLAYBOOK.md)、ワークスペーススキル [`.agents/skills/manga-production/SKILL.md`](.agents/skills/manga-production/SKILL.md)、および内蔵コマンド `bun run cli workflow` を参照してください。

---

## 1. ドメイン原則（ADR-001 / ADR-006）

- **`Round` / `IterationTree` / `Gallery` の禁止**: 旧 `guruguru` の汎用単枚生成概念（`Round`）は一切持ち込まない。生成単位は **`Slot`**（本編コマ用の `PanelSlot` と事前シート用の `ReferenceSlot`）に統一する。
- **Slot 内軽量履歴 `Revision`**: 各 Slot の内部にのみ親子履歴 `Revision`（`id`, `slotId`, `parentId`, `kind: 'txt2img' | 'inpaint' | 'cutout'`, `imagePath`, `maskPath`, `auditScore`, `isActive`）を持たせ、局所 Inpaint 劣化時の親ロールバックと候補比較を担保する。
- **ブラウザ内重厚ペイント・WASM推論の禁止**: `WebSAM`, `CIGPose`, `Paint`, `Mosaic`, `PasteObject`, `@mediapipe/*`, `onnxruntime-web` 等は導入しない。ピクセル加筆や色調補正はエクスポート後の PSD（PhotoCraft 等）上で行う。ブラウザ GUI は「空間レイアウト編集（多角形コマ・吹き出し・2Dステージポーン）」「候補検品・ダメ出しピン」「SAM3 自動抽出外れ救済用の軽量 `maskCanvas`」に限定する。

---

## 2. Bun 1.5 純正ツールチェインと Rust CLI 分離・自動検証（ADR-002）

- **パッケージ管理・実行**: 常に `bun`（`>= 1.5.0`）を使用する（`npm` / `yarn` / `pnpm` 禁止）。
- **検証コマンド**:
  - 型検査: `bun run check`（内蔵 `bun check`）
  - 静的解析: `bun run lint`（内蔵 `bun lint`）
  - 整形: `bun run fmt` / `bun run fmt:check`（内蔵 `bun fmt`）
  - 単体・プロパティ・並行結合テスト: `bun test`
  - Rust ネイティブ検証: `cargo test --manifest-path native/manga-compositor/Cargo.toml`
  - Rust バイナリビルド: `cargo build --release --manifest-path native/manga-compositor/Cargo.toml`
- **ランタイム標準 API の優先利用**:
  - ZIP 生成・展開: `new Bun.Archive(files, { format: "zip" })`（外部 ZIP 展開時は必ずパストラバーサル拒否・展開サイズ上限を TS 側で検証する。`jszip` や旧 `guruzip-archive` は使わない）
  - 外部 JSON5 テンプレート読込: `Bun.JSON5.parse`（`json5` パッケージは使わない。また内部保存・出力は必ず標準 JSON とする）
  - サムネイル・監査用縮小画像: `Bun.Image`（`sharp` は使わない）
  - 構造差分・脚本改稿差分: `Bun.diff`
  - データベース: `bun:sqlite`
  - 配信サーバー: `Bun.serve({ routes })`（開発時は明示的に `development: true`）
  - エージェント CLI 単一バイナリ化: `bun compile --trim`（設定・外部アセットパスはバイナリ外から明示注入）
- **ネイティブ処理の分離（`native/manga-compositor`）**:
  - 高解像度 SVG/文字パスラスタライズ、部分ぶち抜き・白フチ膨張（Dilate）マスク演算、プレビュー PNG 合成、PhotoCraft / 標準 PSD 互換 5 層 PSD 生成（および白黒トーン後処理オプション）は単一の Rust CLI バイナリ `native/manga-compositor` に分離する。
  - `bun:ffi` によるインプロセス結合は避け、JSON マニフェスト＋一時ファイルパスによるサブプロセス呼び出しとする。
  - **Rust ネイティブ層の自動テスト規約**:
    - `proptest` でマスク積集合・膨張（Dilate）演算に対し任意寸法（奇数幅・極小サイズ・キャンバス端 0px 境界接触）でのパニック非発生と幾何不変条件（`元マスク ⊆ 膨張マスク`, `積集合 ⊆ 各入力マスク`, `radius = 0` 一致）を検証する。
    - 独立した Rust `psd` パーサクレートによる構造読み戻し検証に加え、`photocraft-cli`（`info` / `convert --no-gpu`）でのヘッドレス読込・ラスタライズ整合検証を自動テストに組み込む。

---

## 3. フロントエンド UI アーキテクチャ規約（ADR-003）

- **フレームワークレス TypeScript**: React / Preact / Vue 等の外部 UI フレームワークは導入しない。
- **単一階層と Passive View**:
  - すべての UI コンポーネントは `Root` を頂点とする単一ツリー下に配置する。
  - 各 View は `PassiveView<TParams>` として実装し、**内部状態や非同期通信（`fetch` 等）を一切持たない**。渡された描画パラメータを DOM / SVG 属性 / Canvas ストロークへ細粒度反映する責務のみを持つ。
- **Chain of Responsibility（CoR）**:
  - 下位 View で発火した DOM イベントは CoR パターンで親へバブリングさせ、中間ノードは階層コンテキスト（`pageId`, `slotId`, `pawnId` 等）を付与して `Root` まで中継するだけに徹する。
- **純粋関数 Root HSM Mediator**:
  - `Root` に配置した単一の階層型ステートマシン（HSM）Mediator が全イベントを裁定する。
  - 状態遷移は副作用を分離した純粋関数 `(state, event) => { nextState, viewPatches, effects }` として実装する。
  - `DraggingGizmo` や `BrushingMask` などの連続操作ステート中は、サーバーからの SSE 更新イベントを内部ペンディングキューへ保留し、`pointerup` と保存確定後に合流・競合解決させる。
- **プロパティベーステスト**:
  - Root HSM Mediator および `src/shared/` の幾何・組版・読み順ロジックには `fast-check`（`fc.property` / `fc.commands`）を用いたランダム操作列テストを `bun test` で実装する。

---

## 4. SPEC v0.4 単一空間正本と共通 Command API（ADR-004）

- **単一正本**: ページ空間レイアウトの正本は `src/shared/specV04.ts`（Zod スキーマ）で定義した **SPEC v0.4 標準 JSON** に一本化する。
  - 等方座標系（`page-width = 1`, `x ∈ [0, 1]`, `y ∈ [0, page.height]`, 断ち切り許容 `PANEL_BLEED_OVERSHOOT`）
  - 多角形コマ・非破壊クロップ・2D ステージポーン `subjects`（正規化 BBox ＋ 8 方向向きダイヤル ＋ 自然言語ポーズメモ ＋ 予約カメラ仰角）・指示ピン `feedbackPins`・部分ぶち抜き `protrusion` を統合管理する。
- **共通 Command API の強制と同時実行保証**:
  - 人間の GUI ドロップ確定時も、エージェントの CLI 操作時も、すべて `Bun.serve` 上の同一 **Command API**（楽観ロック `expectedVersion` ＋ 幾何・RTL 読み順バリデーション付き）を経由させる。DB や JSON ファイルの直接書き換えは禁止する。
  - 単一トランザクション（`BEGIN IMMEDIATE`）＋条件付き `UPDATE ... WHERE id = ? AND version = ?` により非同期境界をまたぐ TOCTOU を防止する。競合時は 1 件のみ `200 OK`（`version + 1`）となり、他方は最新ページ状態 `latestPage` を含む `409 Conflict` を返す。
  - 幾何／プリフライトバリデーション失敗（`422`）時は `pages.spec_json`・`slots`・`command_log`・SSE 配信のすべてを完全ロールバック／未送出とし、同一 `expectedVersion` の `Promise.all` 並行競合・ロールバック結合テストを `bun test` で維持する。

---

## 5. ComfyUI 固定 4 グラフ・一貫性メモリ・Decision 監査・PhotoCraft 対応 5 層 PSD（ADR-005〜008）

- **ComfyUI ダム・ドライバ化**: 動的ワークフロー生成（旧 `workflow*.ts`）は禁止。12GB VRAM を ComfyUI に専有させ、カスタムノードなしの固定 JSON テンプレート 4 本（`flux3_bbox_gen`, `flux3_inpaint`, `sam3_detect`, `birefnet_cutout`）のみを使用する。CI・単体テストは `fakeProvider` で GPU なし完結させる。
- **キャスト Tier ゲートと 10 枚参照枠**: 本編生成直前にのみ Tier 別ゲート（`principal`: 顔・全身・個別スライス三面図・表情、`supporting`: 全身 1 枚、`mob`: テキストのみ）を適用し、`StorySection` メモリから決定論的に最大 10 枚（登場キャスト最大 4 ＋ 視点背景 1［`effect`/`blank` 時は除外］＋ 小道具最大 2 ＋ 画風基準 1）をコンパイルする。
- **プラガブル `DecisionProvider`**: `gemini-decision-2` と `jev-1.16.0` を `noul` / `choice` / `score` 統一契約で全判定タスク（コマ視覚監査・ビート属性分類・ダメ出しピン修復分岐）にわたって切り替え・`--compare` 並列記録可能にし、質問メタデータの修復名詞から生成 LLM を介さず `sam3_detect` → 面積比検証（1%〜45%）→ `flux3_inpaint` → 非劣化判定（親スコア未満なら自動ロールバック）へ直結する。同時に `sam3_detect` で得た実際の顔 BBox を `dialogueAutoLayout` の顔回避ゾーンへフィードバックする。
- **出力形式（PhotoCraft / 標準 PSD 特化）**: `.pptx` / `.ora` / `.clip` およびクリスタ固有ワークアラウンドは作らない。閲覧用 `.pdf` / `.png` と、編集用の PhotoCraft 互換 **5 層標準 `.psd`（350dpi / 600dpi 選択式: `Texts`［`fontkit` でルビ・縦中横ごと高解像度ラスタライズ］, `Balloons`［白塗り＋枠線＋しっぽ独立］, `SFX_and_Figures`［透過 RGBA 擬音・立ち絵・部分ぶち抜き突出］, `Panel_Frames`［`frameKnockoutHalo` 膨張の非破壊レイヤーマスク＋白フチ層］, `Panels`［通常モードグループ＋多角形レイヤーマスク＋オーバースキャン込みフル原画］＋ `Paper`）＋ 読み順セリフデータ（`.txt` / `.json`）** に集中する。
