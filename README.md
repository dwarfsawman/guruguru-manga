# guruguru-manga

エージェント主導の漫画ネーム・作画生成と、CLIP STUDIO PAINT / Photoshop での最終仕上げに特化した **Bun 1.5 純正** 漫画制作基盤です。

設計の詳細は [`docs/ADR.md`](docs/ADR.md)（ADR-001〜008）および [`AGENTS.md`](AGENTS.md) を参照してください。

## 開発・実行コマンド（Bun 1.5+）

```powershell
bun install
bun run dev        # Bun.serve 開発サーバー起動 (http://127.0.0.1:5180)
bun run cli --help # エージェント CLI 実行
bun run build:cli  # bun compile --trim による単一 AOT バイナリ生成 (dist/guruguru-manga-cli.exe)
bun run check      # Bun 1.5 内蔵 TypeScript 型チェック
bun test           # 単体テスト + fast-check プロパティ／状態遷移テスト
bun run lint       # Bun 1.5 内蔵 Lint
bun run fmt:check  # Bun 1.5 内蔵 Formatter チェック
```

## ディレクトリ構成（Phase 2 時点）

- `docs/ADR.md` — 次世代アーキテクチャ設計方針（ADR-001〜008）
- `AGENTS.md` — コーディングエージェントおよび開発者向け構造規約
- `fixtures/scripts/` — Fountain 脚本テストデータ（`ALICE_REBOOT_E01.fountain` および軽量コールドオープン抜粋）
- `src/shared/` — DOM・DB 非依存の純粋コアロジック
  - `specV04.ts` — SPEC v0.4 標準 JSON スキーマ（Zod）、外部 JSON5 テンプレート変換、64px キャンバス正規化、2D ポーン投影
  - `commands.ts` — 人間 GUI・エージェント CLI 共通の楽観ロック付き Command API プロトコル
  - `domain.ts` — `PanelSlot` / `ReferenceSlot`、`Revision` 非劣化ロールバック、キャスト Tier ゲート、`StorySection` 10 枚参照コンパイラ
  - `fountain.ts` — 日本語対応 Fountain 脚本パーサ
  - `pageLayout.ts` / `layoutPresets.ts` / `layoutFeatures.ts` / `layoutMatcher.ts` — 等方座標系ページレイアウト・プリセット・特徴量検索
  - `panelShapeEdit.ts` / `panelBezier.ts` / `nameLayoutEdit.ts` — 多角形コマ変形・直線分割・共有ガター／ジャンクション編集
  - `pageObjects.ts` / `balloonShape.ts` / `balloonTailAim.ts` / `textLayout.ts` / `textSvg.ts` / `dialogueAutoLayout.ts` — 縦書き組版・吹き出し SVG 生成・決定的自動配置ソルバー
- `src/server/`
  - `db.ts` — ハイブリッド `bun:sqlite` ストア（`projects`, `story_sections`, `pages.spec_json` + `version`, `slots`, `revisions`, `command_log`, `app_settings`）
  - `commandEngine.ts` — CAS 楽観ロック・幾何/非対称プリフライト検証・`Bun.diff` 差分監査ログ付き Command 実行エンジン & SSE バス
  - `archive.ts` — `Bun.Archive` ZIP 出力とパストラバーサル拒否・展開サイズ上限検証付きインポータ
  - `previewRenderer.ts` — `render-preview` プレビュー PNG/SVG 生成（`native/manga-compositor` サブプロセス連携 + `Bun.Image` ネイティブワイヤーフレーム／サムネイル生成）
  - `server.ts` / `main.ts` — `Bun.serve({ routes })` 配信サーバー
  - `fonts.ts` — `fontkit` システム／ユーザーフォント走査・漫画用フォント優先解決
  - `providers/` — ComfyUI 固定 4 グラフ用 `ImageGenerationProvider`・プラガブル `DecisionProvider` 契約と `fakeProvider`
- `src/cli/`
  - `agentCli.ts` — 共通 Command API クライアント CLI（`bun compile --trim` 単一実行ファイル化対応、外部設定・パス明示注入）
