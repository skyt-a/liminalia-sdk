import type { CharacterAsk, ConsultResult } from "@liminalia/agents";
import type { Script, StoryMap } from "@liminalia/lang";
import type { RuntimeOptions } from "@liminalia/runtime";
import { extractLim, lintProposal, withoutFence } from "../../model/lim-lines.ts";
import { speakerLines } from "../speaker-lines.ts";
import type { StudioWorkspace } from "../workspace.ts";
import { ancestorFiles, answerLines, characterInstructions, routeTo, storyStop, storyUntil, type CharacterBrief } from "./prompt.ts";

/**
 * キャラクターに聞くの材料（相談の ConsultService が使う）。話の範囲までの話を遊ぶ順に集め、キャラクターの定義とメモ、台詞と合わせて、
 * その人物として答える会話の前置きにする。答えは、その人物の台詞の並びとして受け取る（案の行は、作者が回答の行から選ぶ）。
 */

/** キャラクターに聞くが、作品から受け取るもの。 */
export interface CharacterSource {
  /** 制作画面の覚え書き（キャラクター ID → メモ。.liminalia/studio.json の castNotes）。 */
  notes(): Readonly<Record<string, string>>;
  /** 話者の台詞（ファイルの名前順、行の順）。 */
  says(speakers: ReadonlySet<string>): readonly { file: string; line: number; text: string }[];
  /** そのファイルを読み解いたもの（無ければ null）。 */
  script(file: string): Script | null;
  /** 保存したシナリオの本文。 */
  loadSource(file: string): Promise<string>;
  runtime(): RuntimeOptions;
  /** 「はじめから」の始まり（liminalia.json の entry）。 */
  start(): string;
  /** シナリオが変わるたびに増える数（届くかの確かめを覚えておく鍵）。 */
  revision(): number;
  /** 分岐の地図（ルート探索のガイドと、フォールバック時の前章遡りに使う）。 */
  storyMap?(): StoryMap;
}

/** 作業場から、キャラクターに聞くの材料を作る（本文は保存したもの。メモは .liminalia/studio.json の castNotes）。 */
export function workspaceCharacterSource(ws: StudioWorkspace, notes: () => Readonly<Record<string, string>>): CharacterSource {
  const has = (file: string) => ws.files().includes(file);
  return {
    notes,
    says: (speakers) => speakerLines(ws, speakers).map(({ file, line, text }) => ({ file, line, text })),
    script: (file) => (has(file) ? ws.script(file).script : null),
    loadSource: async (file) => {
      if (!has(file)) throw new Error(`${file}.lim がありません`);
      return ws.script(file).text;
    },
    runtime: () => ws.runtimeOptions(),
    start: () => ws.readConfig().entry || ws.project.config.entry,
    revision: () => ws.scenarioRevision,
    storyMap: () => ws.storyMap(),
  };
}

/** 話の範囲の止め所（その行か、後ろの命令の行。無ければ null）。 */
function stopOf(src: CharacterSource, until: { file: string; line: number }) {
  const script = src.script(until.file);
  return script ? storyStop(script, until.line) : null;
}

/** 話の範囲の行に、はじめから届くか（届く道筋を探す。命令の無い行は、後ろの命令の行）。 */
export async function reaches(src: CharacterSource, until: { file: string; line: number }, signal?: AbortSignal): Promise<boolean> {
  const stop = stopOf(src, until);
  if (!stop) return false;
  const map = src.storyMap?.();
  return (await routeTo({ loadSource: (f) => src.loadSource(f), runtime: src.runtime(), start: src.start(), stop, ...(map ? { map } : {}), ...(signal ? { signal } : {}) })) !== null;
}

/**
 * キャラクターとして答える会話の材料。話の範囲があれば、そこまでの話（遊ぶ順）を集め、台詞はその話の中で言ったものだけにする。
 * 話の範囲の行に届かなければ null。display は表示名（キャラクター ID と違うときだけ）。
 */
export async function characterBrief(src: CharacterSource, ask: CharacterAsk, display: string | undefined, signal?: AbortSignal): Promise<CharacterBrief | null> {
  const memo = src.notes()[ask.id] ?? "";
  const all = src.says(new Set(ask.speakers));
  const speakers = ask.speakers.length > 0 ? ask.speakers : undefined;
  if (!ask.until) return { id: ask.id, ...(display ? { display } : {}), ...(speakers ? { speakers } : {}), memo, says: all, story: null };
  const stop = stopOf(src, ask.until);
  if (!stop) return null;
  const map = src.storyMap?.();
  const story = await storyUntil({ loadSource: (f) => src.loadSource(f), runtime: src.runtime(), start: src.start(), stop, ...(map ? { map } : {}), ...(signal ? { signal } : {}) });
  if (!story) return null;
  const heard = new Set(story.map((p) => `${p.file}:${p.line}`));
  const heardSays = all.filter((s) => heard.has(`${s.file}:${s.line}`));
  // フォールバックで直近ファイル群のみ読んだ場合でも、静的グラフ上の先祖ファイルの台詞から口調の手がかりを補う
  const says = heardSays.length > 0 || !map
    ? heardSays
    : (() => {
        const prior = new Set(ancestorFiles(map, src.start(), stop.file));
        return all.filter((s) => (s.file === stop.file ? s.line < stop.line : prior.has(s.file)));
      })();
  return { id: ask.id, ...(display ? { display } : {}), ...(speakers ? { speakers } : {}), memo, says, story };
}

/** 前置きの文（characterInstructions。ここから使う）。 */
export { characterInstructions };

/**
 * 答えを、結果にする（台詞の並びと、聞いた行があるときの ```lim の修正提案）。
 * text は、前の版の画面と記録の読み手のために、台詞をかぎかっこでくくって並べたもの。台詞も案も無ければ null。
 */
export function characterResult(
  answer: string,
  names: readonly string[],
  options?: { ranged?: boolean; speakers?: readonly string[]; commands?: ReadonlySet<string>; assets?: ReadonlySet<string> },
): ConsultResult | null {
  const lim = options?.ranged ? extractLim(answer, { explicit: true }) : "";
  if (lim) {
    const say = answerLines(withoutFence(answer, { explicit: true }), names);
    const warnings = options?.speakers && options?.commands && options?.assets ? lintProposal(lim, options.speakers, options.commands, options.assets) : [];
    return { kind: "lim", text: say.map((l) => `「${l}」`).join("\n"), lim, issues: [], warnings, review: null, say };
  }
  const say = answerLines(answer, names);
  if (say.length === 0) return null;
  return { kind: "text", text: say.map((l) => `「${l}」`).join("\n"), lim: "", issues: [], warnings: [], review: null, say };
}
