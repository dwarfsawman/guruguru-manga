/**
 * 漫画レイアウト・台詞・フォント走査で共有する最小リーフ型定義。
 * 旧リポジトリの肥大化した `apiTypes.ts` / `mangaPlanV2.ts`（`Round` 依存を含む）から
 * 純粋コアが必要とする型のみを抽出したもの（ADR-001）。
 */

export const MANGA_VISUAL_SCALES = [
  "small",
  "medium",
  "large",
  "splash",
] as const;
export type MangaVisualScale = (typeof MANGA_VISUAL_SCALES)[number];

export type DialogueSemanticKind =
  "dialogue" | "monologue" | "narration" | "sfx";
export type DialogueBalloonStyle =
  | "normal"
  | "shout"
  | "telecom"
  | "machine"
  | "vo"
  | "thought"
  | "caption"
  | "monitor"
  | "sfx";

export interface FontSummary {
  id: string;
  familyName: string;
  subfamilyName: string;
  source: "system" | "user";
}
