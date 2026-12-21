/**
 * ページ単位の台本ビュー・全話タイムライン（`guruguru` の NameStudio / Chronicle 相当）を構築する共有純ロジック。
 *
 * - `project.fountainSource` を `parseFountain` で解析し、各ページの吹き出しテキスト（ルビ除去・句読点正規化）と
 *   単調アラインメントして「このページの原作脚本抜粋（柱・ト書き・セリフ）」を算出する。
 * - 脚本未登録や新規挿入ページでも破綻しないよう、`page.spec` 由来のコマ別ネーム・台詞・SFX 構成も併せて返す。
 * - Node / Bun 固有 API を使わないため、ブラウザバンドル (`target: "browser"`) とテストの双方でそのまま動作する。
 */
import type {
  PageRecord,
  ProjectSnapshot,
  StorySectionRecord,
} from "./commands";
import {
  parseFountain,
  type FountainElement,
  type FountainScene,
} from "./fountain";
import type { SpecBalloonV04, SpecPanelV04, SpecSfxV04 } from "./specV04";
import { stripRubyAnnotations } from "./textLayout";

export interface IndexedFountainBlock {
  globalIndex: number;
  sceneIndex: number;
  heading: string;
  element: FountainElement;
  pageId: string | null;
  pageNumber: number | null;
}

export interface FountainSceneExcerpt {
  sceneIndex: number;
  heading: string;
  blocks: IndexedFountainBlock[];
}

export interface FountainSceneTimelineEntry {
  sceneIndex: number;
  heading: string;
  blocks: IndexedFountainBlock[];
  pageIds: string[];
  pageNumbers: number[];
  pageRangeLabel: string;
}

export interface PagePanelScriptEntry {
  panelId: string;
  order: number;
  shotScale: SpecPanelV04["shotScale"] | null;
  backgroundMode: SpecPanelV04["backgroundMode"];
  viewTag: string | null;
  protrusionEdges: string[];
  subjects: Array<{
    pawnId: string;
    castId: string;
    castName: string;
    variantId: string;
    facing: string;
    poseNote: string | null;
    allowBreakout: boolean;
  }>;
  balloons: Array<{
    id: string;
    order: number;
    speaker: string;
    text: string;
    plainText: string;
    shape: SpecBalloonV04["shape"];
    writingMode: SpecBalloonV04["writingMode"];
  }>;
  sfx: Array<{
    id: string;
    text: string;
    stage: SpecSfxV04["stage"];
  }>;
  pinCount: number;
  unresolvedPinCount: number;
}

export interface PageScriptSlice {
  pageId: string;
  pageNumber: number;
  presetTitle: string;
  storySection: StorySectionRecord | null;
  panels: PagePanelScriptEntry[];
  unassignedBalloons: Array<{
    id: string;
    order: number;
    speaker: string;
    text: string;
    plainText: string;
  }>;
  fountainExcerpts: FountainSceneExcerpt[];
}

export interface ProjectScriptIndex {
  titlePage: Record<string, string>;
  hasFountainSource: boolean;
  scenes: FountainSceneTimelineEntry[];
  byPageId: Record<string, PageScriptSlice>;
}

const NORMALIZE_NOISE_RE =
  /[\s\u3000「」『』《》【】()（）[\]・、。，．！？!?…―—ｰ\-/／:：;；"'""'']/g;

/** ルビ記法と記号・空白を取り除いて台詞比較用の正規化文字列を作る。 */
export function normalizeScriptMatchText(raw: string): string {
  const plain = stripRubyAnnotations(raw);
  return plain.replace(NORMALIZE_NOISE_RE, "").toLowerCase();
}

function bigramOverlapScore(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) return 0;
  const setA = new Set<string>();
  for (let i = 0; i < a.length - 1; i += 1) {
    setA.add(a.slice(i, i + 2));
  }
  let shared = 0;
  const setB = new Set<string>();
  for (let i = 0; i < b.length - 1; i += 1) {
    const gram = b.slice(i, i + 2);
    if (setB.has(gram)) continue;
    setB.add(gram);
    if (setA.has(gram)) shared += 1;
  }
  const denom = Math.min(setA.size, setB.size);
  return denom > 0 ? shared / denom : 0;
}

function textsMatch(balloonNorm: string, blockNorm: string): boolean {
  if (!balloonNorm || !blockNorm) return false;
  if (balloonNorm === blockNorm) return true;
  if (
    balloonNorm.length >= 4 &&
    (blockNorm.includes(balloonNorm) || balloonNorm.includes(blockNorm))
  ) {
    return true;
  }
  if (balloonNorm.length >= 6 && blockNorm.length >= 6) {
    return bigramOverlapScore(balloonNorm, blockNorm) >= 0.58;
  }
  return false;
}

function flattenScenes(
  scenes: readonly FountainScene[],
): IndexedFountainBlock[] {
  const blocks: IndexedFountainBlock[] = [];
  let globalIndex = 0;
  scenes.forEach((scene, sceneIndex) => {
    for (const element of scene.elements) {
      blocks.push({
        globalIndex,
        sceneIndex,
        heading: scene.heading,
        element,
        pageId: null,
        pageNumber: null,
      });
      globalIndex += 1;
    }
  });
  return blocks;
}

function blockMatchText(el: FountainElement): string {
  if (el.type === "dialogue") {
    return normalizeScriptMatchText(el.text);
  }
  if (el.type === "action") {
    return normalizeScriptMatchText(el.text);
  }
  return "";
}

function formatPageRange(pageNumbers: readonly number[]): string {
  if (pageNumbers.length === 0) return "";
  const min = pageNumbers[0]!;
  const max = pageNumbers[pageNumbers.length - 1]!;
  return min === max ? `P${min}` : `P${min}–P${max}`;
}

function groupBlocksByScene(
  blocks: readonly IndexedFountainBlock[],
): FountainSceneExcerpt[] {
  const excerpts: FountainSceneExcerpt[] = [];
  for (const block of blocks) {
    const last = excerpts[excerpts.length - 1];
    if (last && last.sceneIndex === block.sceneIndex) {
      last.blocks.push(block);
    } else {
      excerpts.push({
        sceneIndex: block.sceneIndex,
        heading: block.heading,
        blocks: [block],
      });
    }
  }
  return excerpts;
}

function buildPagePanels(
  page: PageRecord,
  castNameById: ReadonlyMap<string, string>,
): {
  panels: PagePanelScriptEntry[];
  unassignedBalloons: PageScriptSlice["unassignedBalloons"];
} {
  const orderedPanels = [...page.spec.panels].sort((a, b) => a.order - b.order);
  const balloonsByPanel = new Map<string, SpecBalloonV04[]>();
  const unassignedBalloons: PageScriptSlice["unassignedBalloons"] = [];

  for (const balloon of [...page.spec.balloons].sort(
    (a, b) => a.order - b.order,
  )) {
    if (balloon.panelId) {
      const list = balloonsByPanel.get(balloon.panelId) ?? [];
      list.push(balloon);
      balloonsByPanel.set(balloon.panelId, list);
    } else {
      const speaker =
        balloon.speakerLabel ||
        (balloon.speakerCastId
          ? (castNameById.get(balloon.speakerCastId) ?? balloon.speakerCastId)
          : "");
      unassignedBalloons.push({
        id: balloon.id,
        order: balloon.order,
        speaker,
        text: balloon.text,
        plainText: stripRubyAnnotations(balloon.text),
      });
    }
  }

  const sfxByPanel = new Map<string, SpecSfxV04[]>();
  for (const sfx of page.spec.sfx) {
    if (!sfx.panelId) continue;
    const list = sfxByPanel.get(sfx.panelId) ?? [];
    list.push(sfx);
    sfxByPanel.set(sfx.panelId, list);
  }

  const panels: PagePanelScriptEntry[] = orderedPanels.map((panel) => {
    const panelBalloons = (balloonsByPanel.get(panel.id) ?? []).map((b) => ({
      id: b.id,
      order: b.order,
      speaker:
        b.speakerLabel ||
        (b.speakerCastId
          ? (castNameById.get(b.speakerCastId) ?? b.speakerCastId)
          : ""),
      text: b.text,
      plainText: stripRubyAnnotations(b.text),
      shape: b.shape,
      writingMode: b.writingMode,
    }));
    const panelSfx = (sfxByPanel.get(panel.id) ?? []).map((s) => ({
      id: s.id,
      text: s.text,
      stage: s.stage,
    }));
    const unresolvedPinCount = panel.feedbackPins.filter(
      (pin) => !pin.resolved,
    ).length;

    return {
      panelId: panel.id,
      order: panel.order,
      shotScale: panel.shotScale ?? null,
      backgroundMode: panel.backgroundMode,
      viewTag: panel.viewTag ?? null,
      protrusionEdges: panel.protrusion?.allowedEdges ?? [],
      subjects: panel.subjects.map((sub) => ({
        pawnId: sub.id,
        castId: sub.castId,
        castName: castNameById.get(sub.castId) ?? sub.castId,
        variantId: sub.variantId,
        facing: sub.facing,
        poseNote: sub.poseNote ?? null,
        allowBreakout: sub.allowBreakout,
      })),
      balloons: panelBalloons,
      sfx: panelSfx,
      pinCount: panel.feedbackPins.length,
      unresolvedPinCount,
    };
  });

  return { panels, unassignedBalloons };
}

/**
 * プロジェクト全体の Fountain 脚本と各ページ (`p01`..`pN`) を単調対応付けし、
 * 「このページの台本」と「全話脚本タイムライン」を構築する。
 */
export function buildProjectScriptIndex(
  snapshot: ProjectSnapshot,
): ProjectScriptIndex {
  const source = snapshot.project.fountainSource ?? "";
  const hasFountainSource = source.trim().length > 0;
  const parsed = hasFountainSource
    ? parseFountain(source)
    : { doc: { titlePage: {}, scenes: [] }, warnings: [] };

  const blocks = flattenScenes(parsed.doc.scenes);
  const blockNorms = blocks.map((b) => blockMatchText(b.element));

  const orderedPages = [...snapshot.pages].sort(
    (a, b) => a.pageNumber - b.pageNumber,
  );
  const sectionById = new Map(
    snapshot.storySections.map((sec) => [sec.id, sec]),
  );
  const castNameById = new Map(
    snapshot.project.casts.map((cast) => [cast.id, cast.name]),
  );

  // Step 1: 各ページの吹き出しを Fountain ブロック列に対して単調探索してアンカー範囲を求める
  const pageMatches: Array<{
    page: PageRecord;
    firstIdx: number | null;
    lastIdx: number | null;
  }> = [];

  let cursor = 0;
  for (const page of orderedPages) {
    const balloons = [...page.spec.balloons].sort((a, b) => a.order - b.order);
    let firstIdx: number | null = null;
    let lastIdx: number | null = null;

    for (const balloon of balloons) {
      const bNorm = normalizeScriptMatchText(balloon.text);
      if (bNorm.length < 2) continue;
      // まず近いウィンドウ (65 ブロック) 内で dialogue 優先探索し、無ければ action (モニター表示等) も探索
      const searchEnd = Math.min(blocks.length, cursor + 65);
      let found: number | null = null;

      for (let i = cursor; i < searchEnd; i += 1) {
        if (blocks[i]!.element.type !== "dialogue") continue;
        if (textsMatch(bNorm, blockNorms[i]!)) {
          found = i;
          break;
        }
      }
      if (found === null) {
        for (let i = cursor; i < searchEnd; i += 1) {
          if (blocks[i]!.element.type !== "action") continue;
          if (textsMatch(bNorm, blockNorms[i]!)) {
            found = i;
            break;
          }
        }
      }
      // 近い範囲に無ければ少し広げて (140 ブロック) dialogue のみ再探索
      if (found === null && searchEnd < blocks.length) {
        const wideEnd = Math.min(blocks.length, cursor + 140);
        for (let i = searchEnd; i < wideEnd; i += 1) {
          if (blocks[i]!.element.type !== "dialogue") continue;
          if (textsMatch(bNorm, blockNorms[i]!)) {
            found = i;
            break;
          }
        }
      }

      if (found !== null) {
        if (firstIdx === null) firstIdx = found;
        lastIdx = found;
        // 1 つの Fountain セリフが複数吹き出しに分割されているケースを許容するため cursor は found に留める
        cursor = found;
      }
    }

    if (lastIdx !== null) {
      cursor = Math.min(blocks.length, lastIdx + 1);
    }
    pageMatches.push({ page, firstIdx, lastIdx });
  }

  // Step 2: 前後ページのアンカー間にあるト書き・柱も含めて連続スパンを各ページへ割り当てる
  const pageSpans = new Map<string, [number, number] | null>();
  let prevEnd = -1;

  for (let pIdx = 0; pIdx < pageMatches.length; pIdx += 1) {
    const entry = pageMatches[pIdx]!;
    const { page, firstIdx, lastIdx } = entry;
    if (blocks.length === 0) {
      pageSpans.set(page.id, null);
      continue;
    }

    if (firstIdx !== null && lastIdx !== null) {
      const start = Math.max(0, prevEnd + 1);
      // 前のページと同一ブロックを共有した場合でも少なくとも firstIdx を含める
      const spanStart = start <= firstIdx ? start : firstIdx;
      // 最終ページなら末尾のト書き・トランジションも取り込む
      const spanEnd =
        pIdx === pageMatches.length - 1
          ? blocks.length - 1
          : Math.max(spanStart, lastIdx);

      pageSpans.set(page.id, [spanStart, spanEnd]);
      prevEnd = Math.max(prevEnd, spanEnd);
    } else {
      // 台詞マッチが無い無言ページ: 次ページの firstIdx 手前の隙間ブロックがあれば割り当てる
      const nextMatched = pageMatches
        .slice(pIdx + 1)
        .find((m) => m.firstIdx !== null);
      const start = prevEnd + 1;
      const limit =
        nextMatched && nextMatched.firstIdx !== null
          ? nextMatched.firstIdx - 1
          : blocks.length - 1;
      if (start <= limit && start < blocks.length) {
        // 複数無言ページが連続しても全部食わないよう最大 6 ブロックまで割り当て
        const spanEnd = Math.min(limit, start + 5);
        pageSpans.set(page.id, [start, spanEnd]);
        prevEnd = spanEnd;
      } else {
        pageSpans.set(page.id, null);
      }
    }
  }

  // Step 3: ブロックに所有 pageId / pageNumber を刻印し、ページ別抜粋と全話タイムラインを生成
  const byPageId: Record<string, PageScriptSlice> = {};
  for (const page of orderedPages) {
    const span = pageSpans.get(page.id) ?? null;
    const ownedBlocks: IndexedFountainBlock[] = [];
    if (span) {
      const [start, end] = span;
      for (let i = start; i <= end && i < blocks.length; i += 1) {
        const block = blocks[i]!;
        if (block.pageId === null) {
          block.pageId = page.id;
          block.pageNumber = page.pageNumber;
        }
        ownedBlocks.push(block);
      }
    }

    const { panels, unassignedBalloons } = buildPagePanels(page, castNameById);
    const section = page.storySectionId
      ? (sectionById.get(page.storySectionId) ?? null)
      : null;

    byPageId[page.id] = {
      pageId: page.id,
      pageNumber: page.pageNumber,
      presetTitle: page.spec.metadata?.title ?? page.id,
      storySection: section,
      panels,
      unassignedBalloons,
      fountainExcerpts: groupBlocksByScene(ownedBlocks),
    };
  }

  const scenes: FountainSceneTimelineEntry[] = parsed.doc.scenes.map(
    (scene, sceneIndex) => {
      const sceneBlocks = blocks.filter((b) => b.sceneIndex === sceneIndex);
      const pageIdSet = new Set<string>();
      const pageNumSet = new Set<number>();
      for (const b of sceneBlocks) {
        if (b.pageId) pageIdSet.add(b.pageId);
        if (b.pageNumber !== null) pageNumSet.add(b.pageNumber);
      }
      const pageNumbers = [...pageNumSet].sort((a, b) => a - b);
      const pageIds = [...pageIdSet];
      return {
        sceneIndex,
        heading: scene.heading,
        blocks: sceneBlocks,
        pageIds,
        pageNumbers,
        pageRangeLabel: formatPageRange(pageNumbers),
      };
    },
  );

  return {
    titlePage: parsed.doc.titlePage,
    hasFountainSource,
    scenes,
    byPageId,
  };
}
