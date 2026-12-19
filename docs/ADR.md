# AI漫画生成 次世代アーキテクチャ設計方針（ADR-001〜008）

## ADR-001: 漫画特化新リポジトリのクリーンスタートと汎用 `Round` 概念の廃止

- **Status**: Accepted (2026-12-19)
- **Context**: 既存の `dwarfsawman/guruguru` は単枚イラスト・CG集の反復生成基盤（`Round` / `IterationTree`）の上に漫画機能を積層した構造であり、`Round <-> Panel` 間の変換グルー層（`panelAssignments.ts`, `scriptMangaMaterialize.ts` 等）や、人間向けのブラウザ内ペイント・WASM推論コード（`websam/`, `pose/`, `pasteObject` 等）が約350KB以上混在している。後方互換性が不要な単一ユーザー環境において、エージェント主導の漫画制作と外部ペイントソフト（CLIP STUDIO PAINT / Photoshop）での最終仕上げに最適化したスリムな構造へ再編したい。
- **Decision**:
  - `guruguru` をフォークして削るのではなく、Bun 1.5 ベースの**漫画特化・新規リポジトリ**を立ち上げる。
  - 旧リポジトリからは、DOMや `Round` に依存しない純粋ロジック（`fountain.ts`, `dialogueAutoLayout.ts`, `balloonShape.ts`, `layoutPresets.ts`, `panelShapeEdit.ts`, `nameLayoutEdit.ts`, `fonts.ts`, および `providers/` の抽象契約）のみを選別移植する。
  - 汎用 `Round` と独立した `IterationTree` / `Gallery` 画面は廃止し、生成単位を **Slot（本編用の `PanelSlot` と事前準備用の `ReferenceSlot`）** に統一する。
  - 各 Slot の内部にのみ軽量な親子履歴 **`Revision`**（`id`, `slotId`, `parentId`, `kind: 'txt2img' | 'inpaint' | 'cutout'`, `imagePath`, `maskPath`, `auditScore`, `isActive`）を持たせ、Inpaint 失敗時のロールバックと候補比較を担保する。
  - ブラウザ側の `WebSAM`、`CIGPose`、`Paint`、`Mosaic`、`PasteObject` は廃止し、GUIは「空間レイアウト編集（コマ変形・吹き出し・ポーン配置）」「候補検品・エージェントへの指示出し」「`SAM3` 自動抽出外れを救済する軽量マスクブラシ（`maskCanvas`）」に限定する。
- **Consequences**: データ変換の二重管理とブラウザWASM保守コストが解消される一方、ピクセル単位の直接加筆や色調補正はエクスポート後のPSD上で行う運用に一本化される。

---

## ADR-002: Bun 1.5 純正基盤への統合と `native/manga-compositor`（Rust CLI）の責務分離

- **Status**: Accepted (2026-12-19)
- **Context**: 旧リポジトリでは当時のランタイム制限を補うため、ZIP処理用の `native/guruzip-archive`（Rust）や独自ビルド・ホットリロード・チェック用スクリプト群（`scripts/dev-hot.mjs`, `build.mjs`, `check.mjs`）を抱えていた。Bun 1.5 のリリースによりインフラ層の純正化が可能になった一方、印刷解像度（350〜600dpi）の多層PSD構築やモルフォロジー膨張演算はランタイム標準外である。
- **Decision**:
  - **インフラ・ツールチェインの Bun 1.5 純正化**:
    - プロジェクトアーカイブのZIP生成・展開は `new Bun.Archive(files, { format: "zip" })` に移行し、`guruzip-archive` を廃止する（外部ZIP展開時のパストラバーサル拒否・サイズ上限検証はTS側で実装する）。
    - 開発・配信サーバーは `Bun.serve({ routes })`（開発時は明示的に `development: true` を付与）、静的解析・整形は内蔵の `bun check`・`bun lint`・`bun fmt` に統一し、独自ビルドスクリプト群を廃止する。
    - サムネイルや監査用縮小画像の生成には `Bun.Image`、脚本改稿や仕様JSONの構造差分記録には `Bun.diff`、エージェント用CLIの単一実行ファイル化には `bun compile --trim`（設定・外部アセットパスはバイナリ外から明示注入）を使用する。
  - **漫画特化ネイティブ処理の局所 Rust CLI 化**:
    - `native/manga-compositor` として単一の Rust CLI バイナリを新設し、① SVG/文字パスの高解像度ラスタライズ（`resvg` / `tiny-skia` 等）、② 部分ぶち抜き・白フチ用のマスク積集合・膨張（Dilate）演算、③ エージェント確認用プレビューPNG合成、④ レイヤー分けPSDバイナリ生成（および白黒トーン後処理オプション）のみを担当させる。
    - `bun:ffi` によるインプロセス結合は避け、JSONマニフェスト＋一時ファイルパスを介したサブプロセス呼び出しでJSヒープ圧迫とクラッシュ伝播を防ぐ。
- **Consequences**: 日常のコード修正・テストは Bun 1.5 単体で高速に完結しつつ、数百MB規模の高解像度原稿書き出し時もサーバー本体のメモリ消費を低く抑えられる（開発環境には `cargo` ツールチェインのみ引き続き必要となる）。

---

## ADR-003: フロントエンドUIアーキテクチャ（Passive View ＋ CoR ＋ 純粋関数 Root HSM Mediator）

- **Status**: Accepted (2026-12-19)
- **Context**: 旧クライアント実装では多数のコントローラが分散して状態と非同期保存を操作していたため、通信完了タイミングと画面遷移が重なった際の保存消失エッジケースや描画遅延が発生しやすかった。また、裏で稼働するエージェントからのSSE更新通知と人間のドラッグ操作が衝突した際の整合性を保証する必要がある。
- **Decision**:
  - React / Preact 等の外部UIフレームワークは導入せず、フレームワークレスの TypeScript で以下の構造規約を強制する（`AGENTS.md` にも明記する）。
  - **単一階層と Passive View**: すべてのUIコンポーネントを `Root` を頂点とする階層構造下に置く。各コンポーネントは MVP パターンの Passive View（`PassiveView<TParams>`）として内部状態や通信処理を一切持たず、渡された描画パラメータのDOM/SVG属性・Canvasストロークへの細粒度反映のみを行う。
  - **Chain of Responsibility（CoR）**: 下位Viewで発火したDOMイベントは CoR パターンで親階層へバブリングさせ、中間ノードは階層コンテキスト（`pageId`, `slotId`, `pawnId` 等）をイベントへ付与して `Root` まで中継する役割に徹する。
  - **純粋関数 Root HSM Mediator**: `Root` に配置した単一の階層型ステートマシン（HSM）Mediator が全イベントを裁定する。状態遷移は副作用を分離した純粋関数 `(state, event) => { nextState, viewPatches, effects }` として実装し、`DraggingGizmo` や `BrushingMask` などの連続操作ステート中はサーバーからのSSE更新イベントを内部ペンディングキューに保留し、`pointerup` と保存確定後に合流・競合解決させる。
  - **プロパティベーステストによる検証**: Lean 4 等の外部証明系は導入せず、Root HSM Mediator および `src/shared/` の幾何・読み順ロジックに対して `fast-check`（`fc.property` / `fc.commands`）を用いたランダム操作列テストを `bun test` で実行し、最小反例の自動検出と回帰防止を行う。
- **Consequences**: コーディングエージェントによるUI実装の規律が型レベルで維持され、60fpsのギズモ操作と非同期通信の競合をDOMなしの単体テストで網羅的に検証できるようになる。

---

## ADR-004: SPEC v0.4 単一空間正本・2Dステージ・ポーン・サーバー集約 Command API

- **Status**: Accepted (2026-12-19)
- **Context**: 旧リポジトリでは `MangaPlanV2`、`db.ts` のページ表現、`.guruguru-layout.json5`（SPEC v0.3）の3層が並存していた。また、人間が関節座標を直接編集する2DボーンUIは操作負荷が高く、LLMによる2D関節数値生成もパース破綻を招きやすかった。
- **Decision**:
  - **SPEC v0.4 標準JSONへの一本化**: ページ空間レイアウトの正本を `src/shared/` のスキーマ（Zod / TypeBox）で定義した **SPEC v0.4 標準JSON** に統一する（外部テンプレート読込時のみ `Bun.JSON5.parse` を許容し、内部保存・出力はすべて標準JSONとする）。SPEC v0.3 の等方座標系（`page-width = 1`）・多角形コマ・断ち切り仕様を継承したうえで、新たに2Dステージ・ポーン配列 `subjects`、指示ピン `feedbackPins`、部分ぶち抜き定義 `protrusion` を正式フィールドとして組み込む。
  - **2Dステージ・ポーン（空間・演技指示ギズモ）**: 2D関節や3D素体エディタは持たず、コマ上のキャラクター配置を **「正規化BBox ＋ 8方向の体の向きダイヤル ＋ 自然言語のダメ出しピン」** で表現する（将来の拡張用に任意のカメラ仰角フィールドのみスキーマ上予約する）。ポーンの大幅な位置・サイズ変更は新規 `txt2img` 再生成へ、位置固定のまま打たれた部位ダメ出しピンは `SAM3` 局所 `inpaint` へとルーティングする。
  - **ハイブリッド `bun:sqlite` と共通 Command API**: `bun:sqlite` では `projects`, `story_sections`, `slots`, `revisions`, `command_log` をRDBテーブルとし、ページ空間データは楽観ロック `version` 列つきの `pages.spec_json` に格納する。人間のGUI操作（多角形コマ頂点移動・斜め分割・ガタースライド・ポーン移動）のドロップ確定時も、外部エージェントの AOT CLI 操作時も、すべて `Bun.serve` 上の同一 **Command API**（`expectedVersion` と幾何・RTL読み順バリデーション付き）を経由させ、ファイルやDBの直接書き換えを禁止する。エージェントが空間配置を目視確認できるよう、`manga-compositor` を呼んで軽量PNGを返す `render-preview` コマンドを標準提供する。
- **Consequences**: 人間による自由な多角形コマ変形とエージェントのCLI操作が変換ロスなく同じJSON正本上で同期し、非破壊トリミング枠として生成済み原画とも整合する。

---

## ADR-005: 12GB VRAM 専有の ComfyUI「ダム・ドライバ化」と `FLUX 3 Image Klein` 単一常駐構成

- **Status**: Accepted (2026-12-19)
- **Context**: RTX 4070 SUPER（12GB VRAM）環境において最新モデルを高速周回させるには ComfyUI の動的VRAMオフロードと `int8_convrot` カーネルが有利である一方、旧リポジトリの動的グラフ生成コード（`workflow*.ts` 約80KB）やサードパーティ製カスタムノード依存は大きな保守負債となっていた。また、複数系統の大型拡散モデルを1コマごとに切り替えるとVRAMスラッシングが生じる。
- **Decision**:
  - **LLM/VLM の外部分離と VRAM 専有**: 12GB VRAM は ComfyUI の描画・セグメンテーション推論に専有させ、重い `9B Prompt Upsampler` やローカルVLMはVRAMに載せず外部APIで処理する。
  - **動的グラフ構築の全廃と固定4グラフ化**: `workflow*.ts` 群を廃止し、ComfyUI には以下の**分岐なし固定JSONテンプレート4本のみ**を配置する。
    1. `flux3_bbox_gen`: `FLUX 3 Image Klein`（`sd_int8_convrot` ＋ `qwen3vl_4b_int8_convrot`、16ステップ蒸留系想定）によるマルチリファレンス（最大10枚）＋ポーンBBox空間指定生成。
    2. `flux3_inpaint`: 元画像＋外部生成マスクPNGによる局所編集。
    3. `sam3_detect`: ComfyUI標準組み込みノードによる「テキスト名詞＋対象ポーンBBox制限」からのマスクPNG＆検出BBox取得（インペイントとは別グラフに分離）。
    4. `birefnet_cutout`: 立ち絵・部分ぶち抜き用の高精度前景マッティング。
  - **キャンバス正規化と Rust 後処理**: 極端な縦長・斜め・オーバースキャンコマは、TypeScript側で約1MP予算内・64px倍数の安全なキャンバス寸法へスナップし、ポーンBBoxを生成キャンバス座標へ再投影してから投入する。白黒トーン仕上げや擬音の透過アルファ抽出は別モデルをロードせず `native/manga-compositor` の後処理パスで実行する。
- **Consequences**: ベース生成から局所修復までのループ中に大型拡散モデルのアンロード待ちが発生しなくなり、GPUなし環境でのCIテストも `fakeProvider` のモック差し替えだけで完結する。

---

## ADR-006: キャスト Tier 別リファレンスゲートと視点タグ付き `Story Section Memory`

- **Status**: Accepted (2026-12-19)
- **Context**: ページをまたぐ空間・衣装のリセットや、横顔・背面ショットでのキャラクター別人化を防ぎたい一方、数コマしか出ないモブにまで事前シート生成を強制したり、会話の切り返し（逆アングル）や感情背景コマにまで同一の室内背景画像を注入したりすると制作フローと演出が破綻する。
- **Decision**:
  - **キャスト Tier 別ゲート（本編画像生成直前にのみ適用）**: 脚本からのネーム・2Dポーン配置まではシート未完でも先行可能とし、本編コマの ComfyUI 投入直前に以下のゲートを適用する。
    - `principal`（主要キャスト）: 状態（`base` / `variant`）ごとに「正面顔」「全身」「**正面・横・背面に個別スライス済みの三面図 `ReferenceSlot`**」「表情シート」の完備を必須とする。
    - `supporting`（準主要）: 全身 `ReferenceSlot` 1枚のみ必須。
    - `mob`（端役）: シート不要（構造化テキスト記述のみ）。
  - **視点タグ付き `Story Section Memory` と10枚参照枠の決定論的配分**: 脚本を場所・時間帯・衣装状態が連続する `StorySection` に分割し、キャストの現在 `variant` ID、視点別背景アンカー（`establishing` 全景、`reverse` 対向視点など）、重要小道具（最大2点）を保持する。コマ生成時は2Dポーンの8方向リングに最も近い向きの単体クロップ参照画像1枚を自動選択し、`FLUX 3 Klein` の最大10枚枠を `登場キャスト（各1枚・最大4）＋ 該当視点の背景（1枚、backgroundMode: 'effect' | 'blank' 時は自動除外）＋ 重要小道具（最大2）＋ 画風基準（1）` の優先順でコンパイルする。
  - **非対称プリフライト検証**: 「クローズアップコマは原則1人のみ」等の過密防止ルールは、エージェントの自動ネーム生成時にのみハード制約（自動分割・再計画）として課し、人間のGUI編集時は非ブロッキングの警告表示にとどめる。
- **Consequences**: 三面図シートの複数立ち姿混入や切り返し時の背景矛盾を抑えながら、主要キャラの背面・横顔の一貫性を維持しやすくなる。

---

## ADR-007: プラガブル `DecisionProvider`（`jev-1.16.0` / `gemini-decision-2`）と `SAM3` 直結自動修復ループ

- **Status**: Accepted (2026-12-19)
- **Context**: ローカルVLMによるJSON生成監査はVRAM競合と遅延を招いていた。2026年12月時点で、マルチモーダル画像採点に正式対応する `gemini-decision-2` と、LTSafe長期サポートかつ高速・低単価（ただし画像入力は現時点で試験的 Danger-Zone 扱い）の `jev-1.16.0` が利用可能であり、実データでの精度・速度を比較検証できる構成が望ましい。
- **Decision**:
  - **完全差し替え・並列比較可能な `DecisionProvider` 抽象**: 共有コンテキスト（画像群＋テキスト）に対して `noul`（二値確率）・`choice`（選択肢確率）・`score`（連続スコア）のバッチ質問を投げる統一インターフェースを定義する。設定およびCLIフラグで **`gemini-decision-2` と `jev-1.16.0` を全判定タスク（コマ視覚監査・ビート属性分類・ダメ出しピンからの修復分岐）にわたって自由に切り替え可能**にし、同一入力に対する両モデルの出力確率を並べて記録する `--compare` モードを備える。確率分布の差を吸収するため、採否しきい値プロファイルはモデルIDごとに分離管理する。
  - **質問メタデータ直結の `SAM3` 局所修復**: 視覚監査では `face_visible`（後ろ姿での顔採点除外用）、`hair_and_face_match`、`outfit_match`、各 `mustNotChange` 項目、`no_fake_text`、`hands_ok` 等を1リクエストで並列評価する。各質問定義にあらかじめ修復ターゲット名詞（`"hand"`, `"face"`, `"text"` 等）を紐づけておき、全体構図が合格で特定項目のみ低確率の場合は生成LLMを介さず `sam3_detect`（対象ポーンBBox＋名詞）を呼び出す。返却マスクの面積比が妥当範囲（初期目安としてコマ面積の1%〜45%など調整可能な範囲）に収まる場合のみ `flux3_inpaint` を実行し、同時に `sam3_detect` で得た実際の顔BBoxを `dialogueAutoLayout` の吹き出し顔回避ゾーンへフィードバックする。
  - **非劣化ロールバックと有限停止**: Inpaint 後の再監査スコアが親 `Revision` を下回った場合は親へ自動ロールバックする。規定リトライ上限（例：全体リロール2回・局所Inpaint 2回）で基準に達しない場合は最良スコアの `Revision` を維持したまま `awaiting_review` ステートへ停止させ、人間の軽量マスクブラシまたはポーン修正ゲートへ委ねる。
- **Consequences**: ComfyUI のモデルをVRAMに載せたまま1秒未満オーダーでの Best-of-N 選抜と局所修復を回せるようになり、`jev-1.16` 系ビジョン性能の今後の改善にも設定変更のみで追従できる。

---

## ADR-008: 部分ぶち抜き合成・2段階透過擬音・クリスタ互換5層PSDエクスポート仕様

- **Status**: Accepted (2026-12-19)
- **Context**: 旧 `.pptx` / `.ora` 出力は実制作で使われておらず保守コストのみが残っていた。最終仕上げに使う CLIP STUDIO PAINT では「外部PSD読込時にテキストレイヤーがラスタライズされる」「通過フォルダにクリッピングマスクを掛けられない」という仕様があり、さらに `ag-psd` 等のJSライブラリには縦書きテキスト書き出し時の破損リスクがある。
- **Decision**:
  - **出力形式の集約**: `.pptx` と `.ora` を廃止し、閲覧・共有用は `.pdf` / `.png`、編集用は `native/manga-compositor`（Rust）が出力する **レイヤー分け `.psd`（350dpi / 600dpi 選択式）＋ 読み順セリフ一覧 `.txt`** に集中する（将来的な `.clip` 直接出力は `manga-compositor` の拡張サブコマンド候補として分離しておく）。
  - **部分ぶち抜き（`protrusion`）の非破壊合成**: `protrusion.allowedEdges` が指定されたコマは `overscanMargin` 分だけ広げた拡張キャンバスで画像生成する。複数人コマでは `sam3_detect`（`allowBreakout: true` のポーン拡張領域）と `birefnet_cutout` のマスク積集合をとり、さらに「許可された辺の枠外拡張帯」との積集合だけを上層前景として切り出すことで、下辺等の通常クリップを維持したまま拳や頭部だけを枠外へ突出させる。
  - **擬音（SFX）の2段階生成**: ネーム・プレビュー段階ではGPUを使わず `fontkit` 文字パス＋Rust白フチ加工で即時配置し、清書指定時のみプレーン文字画像をガイドにした `FLUX 3 Klein` 変形＋Rustアルファ抽出・白フチ付与で透過RGBAレイヤー化する。
  - **クリスタ／Photoshop両対応の5層PSD構造（上→下）**:
    1. `Texts`: `fontkit` でルビごと高解像度ラスタライズした個別セリフ画像レイヤー（クリスタEXのストーリーエディター等へ貼り替えやすいセリフ `.txt` を別添）。
    2. `Balloons`: 吹き出しごとの白塗り＋枠線＋しっぽ独立レイヤー。
    3. `SFX_and_Figures`: 透過RGBA擬音、全身立ち絵（`role: 'figure'`）、および部分ぶち抜き突出パーツ。
    4. `Panel_Frames`: コマフォルダから独立させた枠線レイヤー。ぶち抜き交差部の白フチ抜き（`frameKnockoutHalo` の膨張領域）はピクセル消去ではなく**枠線レイヤーへのレイヤーマスク（＋白フチ層）**として非破壊適用する。
    5. `Panels` ＋ `Paper`: 通過モードではなく**合成モード「通常」の各コマフォルダ自体に多角形コマ形状のレイヤーマスク**を付与し、内部にはトリミング前のフル原画を格納する。
- **Consequences**: クリスタとPhotoshopの双方で文字崩れやマスク外れを起こさず開くことができ、仕上げ時にマスク連結を外すだけでコマ内原画のスライド再調整やぶち抜き枠線の微修正を非破壊で行える。

---

## 実装着手順序（依存グラフ順）

1. **Phase 1（新リポジトリ骨格と純粋コア移植）**: Bun 1.5 初期化、`src/shared/` への SPEC v0.4 スキーマ定義および旧リポジトリからの幾何・組版・Fountainパーサ移植、`fast-check` 導入。
2. **Phase 2（DB・Command API・AOT CLI）**: ハイブリッド `bun:sqlite`（`pages.spec_json` ＋ `slots` / `revisions`）、楽観ロック付き Command API、`Bun.Archive` ZIP保存、`bun compile --trim` によるエージェントCLI構築。
3. **Phase 3（ビューワーUIと `native/manga-compositor` 先行構築）**: Passive View ＋ CoR ＋ Root HSM Mediator による空間ビューワー（多角形コマ編集・2Dポーン・軽量マスクブラシ）と、Rust 側のプレビュー合成・5層PSD出力の開通（ここまでを `fakeProvider` でGPUなし検証）。
4. **Phase 4（ComfyUI 固定4グラフと一貫性メモリ接続）**: `FLUX 3 Klein INT8`・`SAM3`・`BiRefNet` の固定グラフ接続、キャストTier別ゲート（スライス三面図）、視点付き `Story Section Memory` コンパイラの実装。
5. **Phase 5（プラガブル Decision 監査・自動修復・ぶち抜き／擬音仕上げ）**: `gemini-decision-2` / `jev-1.16.0` の `DecisionProvider`（`--compare` 対応）と `SAM3` 直結局所修復ループ、部分ぶち抜きマスク演算・清書SFXの統合。
