# guruguru-manga

エージェント主導の漫画ネーム・作画生成と、**PhotoCraft / 標準PSD互換ツール**での最終仕上げに特化した **Bun 1.5 純正** 漫画制作基盤です。

設計の詳細は [`docs/ADR.md`](docs/ADR.md)（ADR-001〜008）および [`AGENTS.md`](AGENTS.md) を、エージェントが `.fountain` 脚本から完パケ PSD / PDF まで自走するための制作手順は [`docs/PLAYBOOK.md`](docs/PLAYBOOK.md) およびワークスペーススキル [`.agents/skills/manga-production/SKILL.md`](.agents/skills/manga-production/SKILL.md) を参照してください。

## 開発・実行コマンド（Bun 1.5+ / Rust）

```powershell
bun install
cargo build --release --manifest-path native/manga-compositor/Cargo.toml
cargo test --manifest-path native/manga-compositor/Cargo.toml
bun run dev          # Bun.serve 開発サーバー起動 (http://127.0.0.1:5180)
bun run cli workflow # 脚本→5層PSD完パケまでの標準制作フロー表示（ソース読解不要）
bun run cli --help   # エージェント CLI サブコマンド一覧（<subcommand> --help / schema 対応）
bun run build:cli  # bun compile --trim による単一 AOT バイナリ生成 (dist/guruguru-manga-cli.exe)
bun run check      # Bun 1.5 内蔵 TypeScript 型チェック
bun test           # 単体・fast-check プロパティ・並行競合・E2E テスト
bun run lint       # Bun 1.5 内蔵 Lint
bun run fmt:check  # Bun 1.5 内蔵 Formatter チェック
```

## ディレクトリ構成

- `docs/ADR.md` — 次世代アーキテクチャ設計方針（ADR-001〜008）
- `docs/PLAYBOOK.md` — `.fountain` 脚本から 5 層 PhotoCraft PSD / PDF / PNG / セリフ出力までのエージェント制作プレイブック（`ALICE//REBOOT` 第 1 話全 22 ページ実績ベース）
- `.agents/skills/manga-production/SKILL.md` — エージェント向け漫画制作ワークスペーススキル
- `AGENTS.md` — コーディングエージェントおよび開発者向け構造規約
- `workflows/` — カスタムノード非依存の ComfyUI 固定 4 グラフテンプレート（`flux3_bbox_gen`, `flux3_inpaint`, `sam3_detect`, `birefnet_cutout`）
- `native/manga-compositor/` — Rust CLI ネイティブ合成・5 層標準 PSD（350/600dpi）・マスク積集合／膨張演算・SFX 白フチ加工・`proptest`・`psd` 読み戻し・`photocraft-cli` ラウンドトリップテスト
- `src/shared/` — DOM・DB 非依存の純粋コアロジック（SPEC v0.4、Command API スキーマ、Slot/Revision/Cast Tier ゲート、Fountain パーサ、幾何・組版・ルビ・縦中横・読み順セリフ出力）
- `src/client/` — フレームワークレス TypeScript UI（Passive View ＋ Chain of Responsibility ＋ 純粋関数 Root HSM Mediator ＋ SSE ペンディングキュー ＋ `fast-check` テスト）
- `src/server/` — ハイブリッド `bun:sqlite` ストア、CAS 楽観ロック CommandEngine、`Bun.serve({ routes })` サーバー、`ComfyImageProvider`、プラガブル `DecisionProvider`（`gemini-decision-2` / `jev-1.16.0` / `--compare`）、`SAM3` 自動修復ループ、5 層 PSD / PNG / PDF / セリフ `.txt`・`.json` エクスポート
- `src/cli/agentCli.ts` — 共通 Command API クライアント CLI（`bun compile --trim` 単一実行ファイル化対応）

## License

This project is released into the public domain under [The Unlicense](LICENSE).

Bundled IBM Plex fonts in `src/client/fonts/` are licensed under the [SIL Open Font License, Version 1.1](src/client/fonts/OFL.txt).
