import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ConsultSession } from "@liminalia/agents";
import { DEFAULT_AVOID_ENDINGS, type StoryMap } from "@liminalia/lang";
import type { RuntimeOptions, StageState } from "@liminalia/runtime";
import {
  PLAYTEST_DEFAULT_MAX_RETRIES,
  PLAYTEST_EVAL_AXES,
  PLAYTEST_FINDING_KINDS,
  PLAYTEST_GRADES,
  PLAYTEST_IGNORED_MAX,
  PLAYTEST_PERSONAS,
  PLAYTEST_REACTIONS,
  PLAYTEST_RUNS_KEEP,
  scoreToGrade,
  type PlaytestChatMessage,
  type PlaytestChoice,
  type PlaytestEnding,
  type PlaytestEvalAxis,
  type PlaytestEvaluation,
  type PlaytestFinal,
  type PlaytestGoalStrategy,
  type PlaytestGrade,
  type PlaytestHandoff,
  type PlaytestMode,
  type PlaytestPage,
  type PlaytestPending,
  type PlaytestPersonaKind,
  type PlaytestReaction,
  type PlaytestMemoEdit,
  type PlaytestRetry,
  type PlaytestRun,
  type PlaytestRunDelta,
  type PlaytestRunView,
  type PlaytestScreenNote,
  type PlaytestsState,
  type PlaytestStatus,
  type PlaytestSummary,
  type PlaytestTurn,
  PLAYTEST_GOAL_STRATEGIES,
  PLAYTEST_GUIDE_MAX,
  PLAYTEST_KNOWLEDGE_MAX,
  PLAYTEST_MAX_RETRIES_LIMIT,
  PLAYTEST_MODES,
  PLAYTEST_SCREEN_EXCLUDE_MAX,
} from "@liminalia/editor/playtest-types";
import { chatInstructions, evaluationInstructions, evaluationPrompt, parseEvaluation, readerInstructions } from "../reader/prompt.ts";
import type { ConsultOpen } from "../agents.ts";
import { MEMO_MCP, MEMO_TOOLS, memoUpto } from "../reader/memo.ts";
import { readThrough, type ReadLimits, type ReadLive, type ReadLook, type ReadResume, type ReadThroughResult } from "../reader/run.ts";
import type { StillCamera } from "../shot.ts";
import { StudioError } from "../workspace.ts";
import { writeAtomic } from "../versions.ts";
import { readOrBuildPlaytestNotes, removePlaytestNotes, writePlaytestNotes } from "./notes.ts";

/**
 * AI でテストプレイ（チェックの画面の三つ目の面）の実行と、記録。AI の読者は読み取りだけの会話で、作品を遊ぶ順に読み、
 * 選択肢を自分で選び、読みながらの反応と感想を残す（../reader/run.ts）。一度に動かすのは一つだけ。
 * 記録は .liminalia/playtests.json（手元だけ。画面の覚え書き studio.json とは別のファイル）。実行中の様子は覚えず、終わったときに書く。
 * 失敗、中止のあとは、記録の選び方とやり直しをなぞって早送りし、AI の答えが届いた所の次から再開できる（記録のあとにシナリオを変えても、
 * 同じ所へ戻れれば続けられる）。結末を記録しなかった前の版の、最後までの記録は、バッドエンドなら選択肢から続けられる。
 */

export const PLAYTESTS_FILE = join(".liminalia", "playtests.json");

/** 実行に使うものを渡す口（開発サーバーが渡す。試験は偽のものを渡す）。 */
export interface PlaytestHost {
  /** シナリオの名前、本文、ハッシュ（保存したもの）と、ラベル（ファイルの上から順）。 */
  scripts(): Promise<{ file: string; text: string; hash: string; labels: { name: string; line: number }[] }[]>;
  /** 作品の実行器の設定（projectRuntimeOptions）。 */
  runtime(): Promise<RuntimeOptions>;
  /** はじめからの場所（ファイルか、ファイル#ラベル）。 */
  entry(): Promise<string>;
  /** 作品が足す、選択肢からやり直すエンディング（liminalia.json の playtest.avoidEndings。DEFAULT_AVOID_ENDINGS に足す）。 */
  avoidEndings?(): Promise<readonly string[]>;
  /** 作品が既定で画面を見せない箇所（liminalia.json の playtest.screenExclude。ファイル、ファイル#ラベル、#ラベル）。 */
  screenExclude?(): Promise<readonly string[]>;
  /** 作品の地図（バッドエンドのあと、罠へ分かれた選択肢へ戻るのに使う）。作れなければ、一番新しい選択肢へ戻る。 */
  storyMap?(): Promise<StoryMap>;
  /** 読み取りだけの会話を開く（エージェントの確かめと、選んだ項目の確かめを含む。失敗すれば投げる）。 */
  openConsult(agent: string, o: ConsultOpen): Promise<ConsultSession>;
  now?(): number;
}

/** 画面を見せるときに、舞台の静止画を撮るカメラを開く（開発サーバーが、頼みの来た URL で渡す。はじめて撮るときに開き、実行の終わりに閉じる）。 */
export type PlaytestCamera = () => Promise<StillCamera>;

/** 始めるときに受け取るもの（エージェントは、開発サーバーが確かめて名前を付けたもの）。 */
export interface PlaytestStart {
  start?: string;
  persona: string;
  personaKind: PlaytestPersonaKind;
  agent: PlaytestRun["agent"];
  /** 画面を見せる（ページと選択肢の画面写真を AI に渡す）。 */
  screen?: boolean;
  /** 画面を見せる実行で、画面写真を渡さない箇所（ファイル、ファイル#ラベル、#ラベル）。 */
  screenExclude?: string[];
  /** 画面を見せるときのカメラ（無ければ撮れないので、文だけに戻す）。 */
  camera?: PlaytestCamera;
  /** 攻略メモと、目指すエンディングの場面（PlaytestRun の guide と goal）。 */
  guide?: string;
  goal?: string;
  mode?: PlaytestMode;
  goalStrategy?: PlaytestGoalStrategy;
  maxRetries?: number;
  priorKnowledge?: string;
}

/**
 * 記録に残す実行（舞台の控えを持つ。画面には実行の全部としては渡さず、scene で一つずつ渡す）。
 * scenes は、ページの scene の番号の舞台（遊んでいる様子のプレビューに使う。前の版の記録には無い）。
 */
type StoredRun = PlaytestRun & { scenes?: StageState[] };

/** 記録の続きから再開している実行の、元の記録と、なぞり終えたか（なぞり終えたら ready、なぞれなければ refuse で、再開の頼みに答える）。 */
interface Resuming {
  base: StoredRun;
  caught: boolean;
  /** 記録をなぞり終えた。ended は、選択肢に戻らずに終えた（前の版の最後までの記録が、バッドエンドで終わっていなかった）。 */
  ready(ended: boolean): void;
  refuse(e: Error): void;
}

interface Stored {
  runs: StoredRun[];
  ignored: string[];
}

const STATUSES: readonly PlaytestStatus[] = ["done", "loop", "limit", "cancelled", "failed"];
const SCREEN_NOTES: readonly PlaytestScreenNote[] = ["shot", "agent"];
/** 一つの実行で読む舞台の控えの数の上限（記録のファイルは信用しない）。 */
const SCENES_KEEP = 50_000;
const KINDS: readonly PlaytestPersonaKind[] = [...PLAYTEST_PERSONAS, "custom"];
/** 行が動いたかを探す広さ（元の行の前後）。 */
const MOVE_REACH = 400;
/** 記録のファイルを読む大きさの上限と、書くときに収める大きさ（超えたら古い実行から落とす。最新は残す）。 */
const STORE_READ_MAX = 32 * 1024 * 1024;
const STORE_WRITE_MAX = 24 * 1024 * 1024;

const str = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() !== "" ? v.slice(0, max) : null);
const int = (v: unknown, min = 0): number | null => (typeof v === "number" && Number.isInteger(v) && v >= min ? v : null);
const text = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");

/** 反応の鍵（実行、ページ、種類、文から決まる）。 */
export function reactionId(run: string, page: number, kind: string, body: string): string {
  return createHash("sha256").update(`${run}\0${page}\0${kind}\0${body}`).digest("hex").slice(0, 16);
}

/** 行の場所（ファイルと行）。 */
function cleanPlace(raw: unknown): { file: string; line: number } | null {
  const v = raw as { file?: unknown; line?: unknown } | null;
  const file = str(v?.file, 200);
  const line = int(v?.line, 1);
  return file && line !== null ? { file, line } : null;
}

/** 引き継ぎの良かった所、良くなかった所（ページの番号と理由）。 */
function cleanHandoffSpot(raw: unknown): PlaytestHandoff["best"] {
  const v = raw as Record<string, unknown> | null;
  const page = int(v?.page, 1);
  return v && typeof v === "object" && page !== null ? { page, why: text(v.why, 400) } : null;
}

/** 結末（種類と名前と、選択肢からやり直すものか）。 */
function cleanEnding(raw: unknown): PlaytestEnding | null {
  const v = raw as Record<string, unknown> | null;
  const kind = str(v?.kind, 64);
  if (!v || typeof v !== "object" || !kind) return null;
  const title = str(v.title, 200);
  return { kind, ...(title ? { title } : {}), ...(v.bad === true ? { bad: true as const } : {}) };
}

/** 舞台の控え一つ（形を細かくは見ない。プレイヤーが組み立て直すときに、知らない値は使わない）。 */
function cleanScene(raw: unknown): StageState | null {
  const v = raw as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  if (!v.sprites || typeof v.sprites !== "object" || Array.isArray(v.sprites)) return null;
  if (v.background !== null && typeof v.background !== "string") return null;
  return v as unknown as StageState;
}

/** シナリオ評価（S+〜D ランクと 6 観点スコア）。形が合わなければ null。 */
function cleanEvaluation(raw: unknown): PlaytestEvaluation | null {
  const v = raw as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const at = typeof v.at === "string" && !Number.isNaN(Date.parse(v.at)) ? v.at : null;
  const score = int(v.score, 0);
  if (!at || score === null || score > 100 || !Array.isArray(v.axes)) return null;
  const axes: PlaytestEvalAxis[] = [];
  for (const key of PLAYTEST_EVAL_AXES) {
    const found = (v.axes as unknown[]).find((a) => a && typeof a === "object" && (a as Record<string, unknown>).key === key) as Record<string, unknown> | undefined;
    const s = int(found?.score, 0);
    if (!found || s === null || s > 100) return null;
    const g = PLAYTEST_GRADES.find((x) => x === found.grade) ?? scoreToGrade(s);
    axes.push({ key, score: s, grade: g, comment: text(found.comment, 200) });
  }
  const grade: PlaytestGrade = PLAYTEST_GRADES.find((x) => x === v.grade) ?? scoreToGrade(score);
  const toList = (x: unknown) => (Array.isArray(x) ? (x as unknown[]).flatMap((s) => (typeof s === "string" && s.trim() ? [s.slice(0, 200)] : [])).slice(0, 5) : []);
  return { at, score, grade, summary: text(v.summary, 1000), axes, strengths: toList(v.strengths), improvements: toList(v.improvements) };
}

/** テストプレイ後の AI 読者とのチャット履歴。 */
function cleanChat(raw: unknown): PlaytestChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: PlaytestChatMessage[] = [];
  for (const item of raw) {
    const v = item as Record<string, unknown> | null;
    if (!v || typeof v !== "object") continue;
    const role = v.role === "user" || v.role === "assistant" ? v.role : null;
    const body = str(v.text, 8000);
    const at = typeof v.at === "string" && !Number.isNaN(Date.parse(v.at)) ? v.at : null;
    if (role && body && at) out.push({ role, text: body, at });
  }
  return out.slice(-100);
}

/** 読んだ実行の記録を、形の合うものだけにする（記録のファイルは信用しない）。読めなければ null。 */
function cleanRun(raw: unknown): StoredRun | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id, 64);
  const at = typeof r.at === "string" && !Number.isNaN(Date.parse(r.at)) ? r.at : null;
  const start = str(r.start, 300);
  const status = STATUSES.find((s) => s === r.status);
  const agentRaw = r.agent as Record<string, unknown> | null;
  const agentId = str(agentRaw?.id, 200);
  if (!id || !/^[\w-]+$/.test(id) || !at || !start || !status || !agentId) return null;
  const options = agentRaw?.options && typeof agentRaw.options === "object" && !Array.isArray(agentRaw.options) ? Object.fromEntries(Object.entries(agentRaw.options as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string")) : null;
  const label = str(agentRaw?.label, 200);
  const agent: PlaytestRun["agent"] = { id: agentId, name: str(agentRaw?.name, 200) ?? agentId, ...(options && Object.keys(options).length > 0 ? { options } : {}), ...(label ? { label } : {}) };
  // 舞台の控えは、形の合わないものがあれば全部を捨てる（ページの番号がずれないように）
  const rawScenes = Array.isArray(r.scenes) ? (r.scenes as unknown[]).slice(0, SCENES_KEEP).map(cleanScene) : [];
  const scenes = rawScenes.every((x): x is StageState => x !== null) ? rawScenes : [];
  const pages: PlaytestPage[] = (Array.isArray(r.pages) ? r.pages : []).flatMap((x: unknown) => {
    const p = x as Record<string, unknown> | null;
    const place = cleanPlace(p);
    const n = int(p?.n, 1);
    if (!place || n === null) return [];
    const name = str(p?.name, 200);
    const scene = int(p?.scene);
    return [{ n, ...place, speaker: str(p?.speaker, 200), ...(name ? { name } : {}), text: text(p?.text, 4000), ...(scene !== null && scene < scenes.length ? { scene } : {}), ...(p?.seen === true ? { seen: true as const } : {}) }];
  });
  const reactions: PlaytestReaction[] = (Array.isArray(r.reactions) ? r.reactions : []).flatMap((x: unknown) => {
    const v = x as Record<string, unknown> | null;
    const place = cleanPlace(v);
    const rid = str(v?.id, 64);
    const page = int(v?.page, 1);
    const kind = PLAYTEST_REACTIONS.find((k) => k === v?.kind);
    const body = str(v?.text, 400);
    if (!place || !rid || page === null || !kind || !body) return [];
    return [{ id: rid, page, kind, text: body, ...(typeof v?.hit === "boolean" ? { hit: v.hit } : {}), ...place, source: text(v?.source, 1000) }];
  });
  const choices: PlaytestChoice[] = (Array.isArray(r.choices) ? r.choices : []).flatMap((x: unknown) => {
    const v = x as Record<string, unknown> | null;
    const place = cleanPlace(v);
    const after = int(v?.after);
    const opts = Array.isArray(v?.options) ? (v.options as unknown[]).map((o) => text(o, 400)) : null;
    const picked = int(v?.picked);
    if (!place || after === null || !opts || opts.length === 0 || picked === null || picked >= opts.length) return [];
    const same = str(v?.same, 300);
    return [{ after, ...place, options: opts, picked, reason: text(v?.reason, 400), ...(v?.fallback === true ? { fallback: true as const } : {}), ...(same ? { same } : {}), ...(v?.seen === true ? { seen: true as const } : {}), ...(v?.guided === true ? { guided: true as const } : {}) }];
  });
  const turns: PlaytestTurn[] = (Array.isArray(r.turns) ? r.turns : []).flatMap((x: unknown) => {
    const v = x as Record<string, unknown> | null;
    const from = int(v?.from);
    const to = int(v?.to);
    const interest = v?.interest === null ? null : int(v?.interest);
    return from !== null && to !== null ? [{ from, to, interest: interest !== null && interest <= 4 ? interest : null }] : [];
  });
  const spot = (x: unknown): PlaytestFinal["best"] => {
    const v = x as Record<string, unknown> | null;
    const place = cleanPlace(v);
    const page = int(v?.page, 1);
    const source = typeof v?.source === "string" ? v.source.slice(0, 1000) : null;
    return place && page !== null ? { page, why: text(v?.why, 400), ...place, ...(source !== null ? { source } : {}) } : null;
  };
  const f = r.final as Record<string, unknown> | null;
  const final: PlaytestFinal | null = f && typeof f === "object" && typeof f.overall === "string" ? { overall: f.overall.slice(0, 2000), best: spot(f.best), worst: spot(f.worst), recommend: int(f.recommend) } : null;
  const hashes = r.hashes && typeof r.hashes === "object" && !Array.isArray(r.hashes) ? Object.fromEntries(Object.entries(r.hashes as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string")) : {};
  const uptoRaw = r.upto as { scene?: unknown; next?: unknown } | null;
  const upto = uptoRaw && typeof uptoRaw === "object" ? { scene: str(uptoRaw.scene, 200), next: str(uptoRaw.next, 300) } : null;
  const loop = cleanPlace(r.loop);
  const error = str(r.error, 400);
  const handoffs: PlaytestHandoff[] = (Array.isArray(r.handoffs) ? r.handoffs : []).flatMap((x: unknown) => {
    const v = x as Record<string, unknown> | null;
    const after = int(v?.after);
    const at = int(v?.choices);
    if (after === null || at === null) return [];
    const guesses = (Array.isArray(v?.guesses) ? (v.guesses as unknown[]) : []).flatMap((g) => (typeof g === "string" && g.trim() !== "" ? [g.slice(0, 400)] : [])).slice(0, 20);
    return [{ after, choices: at, summary: text(v?.summary, 4000), feeling: text(v?.feeling, 1000), guesses, best: cleanHandoffSpot(v?.best), worst: cleanHandoffSpot(v?.worst) }];
  });
  const memo = (Array.isArray(r.memo) ? r.memo : []).flatMap((x: unknown, index: number) => {
    const v = x as Record<string, unknown> | null;
    const id = int(v?.id) ?? index + 1;
    const page = int(v?.page);
    const t = text(v?.text, 400);
    return page !== null && t ? [{ id, page, text: t }] : [];
  });
  const memoLog: PlaytestMemoEdit[] = (Array.isArray(r.memoLog) ? r.memoLog : []).flatMap((x: unknown) => {
    const v = x as Record<string, unknown> | null;
    const id = int(v?.id);
    const page = int(v?.page);
    const op = v?.op === "add" || v?.op === "edit" || v?.op === "remove" ? v.op : null;
    if (id === null || page === null || !op) return [];
    return [{ op, id, page, ...(typeof v?.text === "string" ? { text: v.text.slice(0, 400) } : {}), ...(typeof v?.before === "string" ? { before: v.before.slice(0, 400) } : {}) }];
  });
  const retries: PlaytestRetry[] = (Array.isArray(r.retries) ? r.retries : []).flatMap((x: unknown) => {
    const v = x as Record<string, unknown> | null;
    const after = int(v?.after);
    const count = int(v?.choices);
    const back = int(v?.back);
    const ending = cleanEnding(v?.ending);
    if (after === null || count === null || back === null || !ending || back >= choices.length) return [];
    return [{ after, choices: count, ending, at: cleanPlace(v?.at), back }];
  });
  const ending = r.ending === null ? null : cleanEnding(r.ending);
  const screenExclude = cleanScreenExclude(r.screenExclude);
  const screenNote = SCREEN_NOTES.find((x) => x === r.screenNote);
  const evaluation = cleanEvaluation(r.evaluation);
  const chat = cleanChat(r.chat);
  return {
    id,
    at,
    start,
    entry: r.entry === true,
    persona: text(r.persona, 1000),
    personaKind: KINDS.find((k) => k === r.personaKind) ?? "custom",
    agent,
    status,
    ...(error ? { error } : {}),
    ...(r.timeout === true ? { timeout: true as const } : {}),
    ms: int(r.ms) ?? 0,
    ...(r.screen === true ? { screen: true as const } : {}),
    ...(r.screen === true && screenExclude.length > 0 ? { screenExclude } : {}),
    ...(r.screen === true && screenNote ? { screenNote } : {}),
    ...(text(r.guide, PLAYTEST_GUIDE_MAX) ? { guide: text(r.guide, PLAYTEST_GUIDE_MAX) } : {}),
    ...(text(r.goal, 400) ? { goal: text(r.goal, 400) } : {}),
    ...(PLAYTEST_MODES.find((m) => m === r.mode) ? { mode: PLAYTEST_MODES.find((m) => m === r.mode)! } : {}),
    ...(PLAYTEST_GOAL_STRATEGIES.find((s) => s === r.goalStrategy) ? { goalStrategy: PLAYTEST_GOAL_STRATEGIES.find((s) => s === r.goalStrategy)! } : {}),
    ...(int(r.maxRetries, 0) !== null ? { maxRetries: Math.min(PLAYTEST_MAX_RETRIES_LIMIT, int(r.maxRetries, 0)!) } : {}),
    ...(text(r.priorKnowledge, PLAYTEST_KNOWLEDGE_MAX) ? { priorKnowledge: text(r.priorKnowledge, PLAYTEST_KNOWLEDGE_MAX) } : {}),
    ...(upto ? { upto } : {}),
    ...(loop ? { loop } : {}),
    pages,
    reactions,
    choices,
    turns,
    ...(handoffs.length > 0 ? { handoffs } : {}),
    ...(memo.length > 0 ? { memo } : {}),
    ...(memoLog.length > 0 ? { memoLog } : {}),
    ...(retries.length > 0 ? { retries } : {}),
    // 結末は、最後までの記録だけ（null は、プレイを終える命令でない終わり方。前の版の記録には無い）
    ...(status === "done" && (r.ending === null || ending) ? { ending } : {}),
    final,
    ...(evaluation ? { evaluation } : {}),
    ...(chat.length > 0 ? { chat } : {}),
    hashes,
    ...(scenes.length > 0 ? { scenes } : {}),
  };
}

/** 記録のファイルを読む。無い、読めない、大きすぎるものは空として始める。 */
function readStored(path: string): Stored {
  const empty: Stored = { runs: [], ignored: [] };
  try {
    if (!existsSync(path) || statSync(path).size > STORE_READ_MAX) return empty;
    const raw = JSON.parse(readFileSync(path, "utf8")) as { runs?: unknown; ignored?: unknown } | null;
    if (!raw || typeof raw !== "object") return empty;
    const runs = (Array.isArray(raw.runs) ? raw.runs : []).map(cleanRun).filter((r): r is StoredRun => r !== null).slice(0, PLAYTEST_RUNS_KEEP);
    const ignored = (Array.isArray(raw.ignored) ? raw.ignored : []).filter((x): x is string => typeof x === "string" && /^[\w-]{1,64}$/.test(x)).slice(-PLAYTEST_IGNORED_MAX);
    return { runs, ignored };
  } catch {
    // 壊れた記録は、無いものとして始める（テストプレイの記録は作り直せる。制作画面は止めない）
    return empty;
  }
}

/** 渡して答えを待っている区切りを、画面に出す形にする（ページの番号の範囲と、ファイルごとの行の範囲）。 */
function pendingOf(p: NonNullable<ReadLive["pending"]>, next: number): PlaytestPending {
  const places: PlaytestPending["places"] = [];
  for (const page of p.pages) {
    const last = places.at(-1);
    if (last && last.file === page.file) {
      last.from = Math.min(last.from, page.line);
      last.to = Math.max(last.to, page.line);
    } else places.push({ file: page.file, from: page.line, to: page.line });
  }
  return { from: p.pages[0]?.n ?? next, to: p.pages.at(-1)?.n ?? next - 1, places, ...(p.choice ? { choice: { ...p.choice } } : {}), ...(p.final ? { final: true as const } : {}), ...(p.handoff ? { handoff: true as const } : {}) };
}

/** 画面に渡す実行（舞台の控えを除いた写し。配列は浅く写し、要素の structuredClone は省く）。 */
function publicRun(run: StoredRun): PlaytestRun {
  const { scenes: _scenes, ...rest } = run;
  return {
    ...rest,
    pages: [...rest.pages],
    reactions: [...rest.reactions],
    choices: [...rest.choices],
    turns: [...rest.turns],
    ...(rest.handoffs ? { handoffs: [...rest.handoffs] } : {}),
    ...(rest.retries ? { retries: [...rest.retries] } : {}),
    ...(rest.memo ? { memo: [...rest.memo] } : {}),
    ...(rest.memoLog ? { memoLog: [...rest.memoLog] } : {}),
    ...(rest.chat ? { chat: [...rest.chat] } : {}),
    ...(rest.pending ? { pending: { ...rest.pending, places: [...rest.pending.places] } } : {}),
  };
}

/** AI の答えが届いたページの最後（区切りの to の最大。答えを待っていた区切りのページは入らない）。 */
export function answeredUpto(run: Pick<PlaytestRun, "turns">): number {
  let max = 0;
  for (const t of run.turns) if (t.from <= t.to && t.to > max) max = t.to;
  return max;
}

/**
 * 続きから再開できる所。失敗、中止、前の版の上限で中止は、答えの届いたページの次（一つも答えが届いていなければ、再実行と同じなので出さない）。
 * 最後までの記録のうち、エンディングの指定のある命令を通らずに終えたもの（結末を記録しなかった前の版のものも）は、選択肢から
 * （記録をなぞり、いまのシナリオでバッドエンドになれば、まだ選んでいない選択肢から読ませる。あとからエンディングを書き足した作品のため）。
 */
function resumable(run: StoredRun): { page: number } | { choice: true } | null {
  if (run.status === "failed" || run.status === "cancelled" || run.status === "limit") {
    const upto = answeredUpto(run);
    return upto > 0 || run.choices.length > 0 ? { page: upto + 1 } : null;
  }
  if (run.status === "done" && !run.ending && run.choices.length > 0) return { choice: true };
  return null;
}

/** 記録の続きから再開するときの、それまでの記録（実行器が持つ形にする）。ended は、記録が最後まで読んで感想を聞いたものか。 */
function replayOf(run: StoredRun, ended: boolean): ReadResume {
  return {
    pages: run.pages.map((p) => ({ n: p.n, file: p.file, line: p.line, speaker: p.speaker, ...(p.name ? { name: p.name } : {}), text: p.text, ...(p.scene !== undefined ? { scene: p.scene } : {}), ...(p.seen ? { seen: true as const } : {}) })),
    scenes: structuredClone(run.scenes ?? []),
    reactions: run.reactions.map((r) => ({ page: r.page, kind: r.kind, text: r.text, ...(r.hit === undefined ? {} : { hit: r.hit }), file: r.file, line: r.line })),
    choices: run.choices.map((x) => ({ after: x.after, file: x.file, line: x.line, options: [...x.options], picked: x.picked, reason: x.reason, ...(x.fallback ? { fallback: true } : {}), ...(x.same ? { same: x.same } : {}), ...(x.seen ? { seen: true as const } : {}) })),
    turns: run.turns.map((t) => ({ from: t.from, to: t.to, interest: t.interest })),
    handoffs: (run.handoffs ?? []).map((h) => structuredClone(h)),
    retries: (run.retries ?? []).map((x) => structuredClone(x)),
    memo: (run.memo ?? []).map((m) => ({ ...m })),
    memoLog: (run.memoLog ?? []).map((e) => ({ ...e })),
    ...(ended ? { ended: true } : {}),
  };
}

/**
 * 読書メモの道具（../reader/memo-mcp.mjs）と、それに渡す一時のファイル。道具のファイルが無い所（ブラウザ版など）と、置き場所を作れない所では null
 * （読者は答えの JSON で読書メモを書き換える）。
 */
function memoToolFor(id: string): { script: string; dir: string; file: string } | null {
  if (typeof process === "undefined" || !process.versions?.node) return null;
  try {
    const script = fileURLToPath(new URL("../reader/memo-mcp.mjs", import.meta.url));
    if (!existsSync(script)) return null;
    const dir = join(tmpdir(), `liminalia-memo-${id.replace(/[^\w-]/g, "_")}-${randomUUID().slice(0, 8)}`);
    mkdirSync(dir, { recursive: true });
    return { script, dir, file: join(dir, "memo.json") };
  } catch {
    // 道具を使えなければ、答えの JSON だけで読書メモを扱う
    return null;
  }
}

/** 画面を見ない箇所の配列を整える（空を除き重複を外して上限件数まで）。 */
export function cleanScreenExclude(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().slice(0, 200);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= PLAYTEST_SCREEN_EXCLUDE_MAX) break;
  }
  return out;
}

/** そのページが screenExclude（ファイル、ファイル#ラベル、#ラベル）に当たるか。 */
export function matchesScreenExclude(
  page: { file: string; line: number },
  excludes: readonly string[],
  labels: ReadonlyMap<string, readonly { name: string; line: number }[]>,
): boolean {
  if (excludes.length === 0) return false;
  let cachedScene: string | null | undefined;
  const currentScene = (): string | null => {
    if (cachedScene === undefined) cachedScene = sceneOf(labels.get(page.file) ?? [], page.line)?.name ?? null;
    return cachedScene;
  };
  for (const raw of excludes) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry.startsWith("#")) {
      const label = entry.slice(1).trim();
      if (label && currentScene() === label) return true;
      continue;
    }
    const hash = entry.indexOf("#");
    if (hash >= 0) {
      const file = entry.slice(0, hash).trim().replace(/\.lim$/i, "");
      const label = entry.slice(hash + 1).trim();
      if (file === page.file && label && currentScene() === label) return true;
      continue;
    }
    const file = entry.replace(/\.lim$/i, "");
    if (file === page.file) return true;
  }
  return false;
}

/** その行を含むシーン（その行より上で一番近いラベル）。 */
function sceneOf(labels: readonly { name: string; line: number }[], line: number): { name: string; line: number } | null {
  let found: { name: string; line: number } | null = null;
  for (const l of labels) if (l.line <= line && (!found || l.line >= found.line)) found = l;
  return found;
}

/** 再開した実行が、元の記録より先へ進んだか（答えの届いた区切りか、選んだ選択肢が増えた）。 */
function progressed(run: Pick<PlaytestRun, "turns" | "choices">, base: Pick<PlaytestRun, "turns" | "choices">): boolean {
  return run.turns.length > base.turns.length || run.choices.length > base.choices.length;
}

/** 記録に残す実行の数（新しい順の大きさ sizes と、ほかの中身の大きさ extra から、max に収まるまで古いものを落とす。最新の一つは残す）。 */
export function runsWithin(sizes: readonly number[], extra: number, max: number): number {
  let total = sizes.reduce((a, b) => a + b, extra);
  let keep = sizes.length;
  while (keep > 1 && total > max) total -= sizes[--keep]!;
  return keep;
}

/** 元の行の中身（source）が、いまどの行にあるか。同じ行ならその行、近くに動いていれば動いた先、無ければ null。 */
export function locateLine(lines: readonly string[], line: number, source: string): number | null {
  if (lines[line - 1] === source) return line;
  if (source.trim() === "") return null;
  for (let d = 1; d <= MOVE_REACH; d++) {
    if (lines[line - 1 - d] === source) return line - d;
    if (lines[line - 1 + d] === source) return line + d;
  }
  return null;
}

export class PlaytestRunner {
  private stored: Stored;
  /** 動いている実行（画面は、その様子を記録と同じ形で読む）。再開した実行は、元の記録と同じ id で動く。 */
  private live: StoredRun | null = null;
  /** 動いている実行の中身が変わるたびに増える番号（変化の無い読み直しと全量送信を省く）。 */
  private liveRev = 0;
  /** 実行中に後から seen（画面写真を渡した印）が付いたページ番号。 */
  private liveSeen = new Set<number>();
  /** 動いている実行の時間の数え始めと、それまでの時間（再開した実行は、控えまでの時間から数える。一時停止中は began が null）。 */
  private clock: { began: number | null; base: number } | null = null;
  /** 一時停止中か。pauseWaiters は一時停止の解除または中止を待っている解決関数。 */
  private paused = false;
  private pauseWaiters: (() => void)[] = [];
  private stop: AbortController | null = null;
  private job: Promise<void> = Promise.resolve();
  private readonly closing = new AbortController();
  private readonly root: string;
  private readonly path: string;
  /** テストプレイ後の AI 読者チャット用セッション（記録 id ごとに再利用）。 */
  private readonly chatSessions = new Map<string, { session: ConsultSession; busy: boolean }>();

  constructor(
    root: string,
    private readonly host: PlaytestHost,
    private readonly limits: Partial<ReadLimits> = {},
  ) {
    this.root = root;
    this.path = join(root, PLAYTESTS_FILE);
    this.stored = readStored(this.path);
  }

  /** 画面に出す今の状態（新しい順。動いている実行が先頭）。 */
  state(): PlaytestsState {
    const ignored = new Set(this.stored.ignored);
    const live = this.live;
    // 再開した実行は、元の記録の代わりに出す（同じ id が二つ並ばないように）
    const runs = [...(live ? [live] : []), ...this.stored.runs.filter((r) => r.id !== live?.id)].map((r) => this.summary(r, ignored));
    return { runs, ignored: [...this.stored.ignored], running: live?.id ?? null };
  }

  /** 一つの実行の全部と、いまのシナリオとの違い（動いている実行は、それまでの分）。無ければ 404。 */
  async view(id: string): Promise<PlaytestRunView> {
    if (this.live?.id === id) return { ...publicRun(this.live), changed: false, stale: [], moved: {}, finalMoved: {}, rev: this.liveRev };
    const run = this.stored.runs.find((r) => r.id === id);
    if (!run) throw new StudioError(404, "そのテストプレイの記録はありません");
    const scripts = await this.host.scripts();
    const now = new Map(scripts.map((s) => [s.file, s] as const));
    const changedFiles = new Set(Object.entries(run.hashes).flatMap(([file, hash]) => (now.get(file)?.hash === hash ? [] : [file])));
    const stale: string[] = [];
    const moved: Record<string, number> = {};
    const lines = new Map<string, string[]>();
    /** いまのファイルの行（無ければ null）。 */
    const linesOf = (file: string): string[] | null => {
      const current = now.get(file);
      if (!current) return null;
      let split = lines.get(file);
      if (!split) lines.set(file, (split = current.text.split(/\r?\n/)));
      return split;
    };
    for (const r of run.reactions) {
      if (!changedFiles.has(r.file)) continue;
      const split = linesOf(r.file);
      const at = split ? locateLine(split, r.line, r.source) : null;
      if (at === null) stale.push(r.id);
      else if (at !== r.line) moved[r.id] = at;
    }
    // 感想の場所も、行が動いていればいまの行へ（中身が変わった、無くなったものは、元の行のまま）
    const finalMoved: PlaytestRunView["finalMoved"] = {};
    for (const key of ["best", "worst"] as const) {
      const spot = run.final?.[key];
      if (!spot || spot.source === undefined || !changedFiles.has(spot.file)) continue;
      const split = linesOf(spot.file);
      const at = split ? locateLine(split, spot.line, spot.source) : null;
      if (at !== null && at !== spot.line) finalMoved[key] = at;
    }
    return { ...publicRun(run), changed: changedFiles.size > 0, stale, moved, finalMoved };
  }

  /**
   * 実行中の増分取得（since より後に増えた要素だけを返す）。実行が終わっているか、配列が巻き戻っていれば全量（PlaytestRunView）を返す。
   */
  async viewDelta(
    id: string,
    since: { pages: number; reactions: number; choices: number; turns: number; handoffs: number; retries: number; memoEdits?: number; rev?: number },
  ): Promise<PlaytestRunView | PlaytestRunDelta> {
    const live = this.live;
    const handoffs = live?.handoffs ?? [];
    const retries = live?.retries ?? [];
    const memoLog = live?.memoLog ?? [];
    const memoEdits = since.memoEdits ?? memoLog.length;
    if (
      !live ||
      live.id !== id ||
      since.pages > live.pages.length ||
      since.reactions > live.reactions.length ||
      since.choices > live.choices.length ||
      since.turns > live.turns.length ||
      since.handoffs > handoffs.length ||
      since.retries > retries.length ||
      memoEdits > memoLog.length
    ) {
      return this.view(id);
    }
    const ms = this.elapsedMs(live.ms);
    const liveStatus: "running" | "paused" = live.status === "paused" ? "paused" : "running";
    if (since.rev !== undefined && since.rev === this.liveRev && memoEdits === memoLog.length) {
      return {
        delta: true,
        id: live.id,
        rev: this.liveRev,
        ms,
        status: liveStatus,
        ...(live.screenNote ? { screenNote: live.screenNote } : {}),
        pending: live.pending ?? null,
        pages: [],
        reactions: [],
        choices: [],
        turns: [],
        handoffs: [],
        retries: [],
      };
    }
    const seenPages: number[] = [];
    for (const n of this.liveSeen) if (n <= since.pages) seenPages.push(n);
    return {
      delta: true,
      id: live.id,
      rev: this.liveRev,
      ms,
      status: liveStatus,
      ...(live.screenNote ? { screenNote: live.screenNote } : {}),
      pending: live.pending ?? null,
      pages: live.pages.slice(since.pages),
      ...(seenPages.length > 0 ? { seenPages } : {}),
      reactions: live.reactions.slice(since.reactions),
      choices: live.choices.slice(since.choices),
      turns: live.turns.slice(since.turns),
      handoffs: handoffs.slice(since.handoffs),
      retries: retries.slice(since.retries),
      ...(memoEdits < memoLog.length ? { memo: live.memo ?? [], memoLog: memoLog.slice(memoEdits) } : {}),
    };
  }

  /** 実行の舞台の控え一つ（遊んでいる様子のプレビュー。ページの scene の番号）。無ければ 404。 */
  scene(id: string, index: number): StageState {
    const run = this.live?.id === id ? this.live : this.stored.runs.find((r) => r.id === id);
    const scene = run?.scenes?.[index];
    if (!scene) throw new StudioError(404, "その画面の記録はありません");
    return scene;
  }

  /** 実行を始める（待たずに返す。終わると記録に入る）。ほかの実行が動いていれば始めない。 */
  async start(o: PlaytestStart): Promise<{ started: true; id: string } | { started: false; reason: "busy" }> {
    if (this.live) return { started: false, reason: "busy" };
    const began = this.now();
    const id = randomUUID().slice(0, 12);
    // 先に動いている実行として置く（始める支度の途中で、二つ目を始めないように）
    const screenExclude = o.screen ? cleanScreenExclude(o.screenExclude) : [];
    const run: StoredRun = {
      id, at: new Date(began).toISOString(), start: o.start ?? "", entry: !o.start,
      persona: o.persona, personaKind: o.personaKind, agent: o.agent, status: "running", ms: 0,
      ...(o.screen ? { screen: true as const } : {}),
      ...(o.screen && screenExclude.length > 0 ? { screenExclude } : {}),
      ...(o.guide ? { guide: o.guide } : {}),
      ...(o.goal ? { goal: o.goal } : {}),
      ...(o.mode ? { mode: o.mode } : {}),
      ...(o.goalStrategy ? { goalStrategy: o.goalStrategy } : {}),
      ...(o.maxRetries !== undefined ? { maxRetries: o.maxRetries } : (o.mode ?? (o.goal ? "goal" : "blind")) === "blind" ? { maxRetries: PLAYTEST_DEFAULT_MAX_RETRIES } : {}),
      ...(o.priorKnowledge ? { priorKnowledge: o.priorKnowledge } : {}),
      pages: [], reactions: [], choices: [], turns: [], final: null, hashes: {},
    };
    this.launch(run, null, o.camera);
    return { started: true, id };
  }

  /**
   * 失敗、中止、前の版の上限で中止の実行を、AI の答えが届いた所の次から再開する（結末を記録しなかった前の版の最後までの記録は、バッドエンドなら選択肢から）。
   * 記録の選び方をなぞって早送りし、なぞり終えて読者に聞きはじめる所まで来たら返す。なぞった所が記録とずれたら（シナリオを変えて、同じ所へ戻れない）、
   * 元の記録はそのままにして 409 で断る。再開できない記録も 409。
   * 元の記録は、再開した実行が先へ進んだとき（答えが届いた、最後まで読んだ、繰り返しで中止した）だけ置き換え、そうでなければ元のまま残す。
   */
  async resume(id: string, o: { camera?: PlaytestCamera } = {}): Promise<{ started: true; id: string; ended?: true } | { started: false; reason: "busy" }> {
    if (this.live) return { started: false, reason: "busy" };
    const base = this.stored.runs.find((r) => r.id === id);
    if (!base) throw new StudioError(404, "そのテストプレイの記録はありません");
    if (!resumable(base)) throw new StudioError(409, "再開できる所がありません。再実行してください");
    // 答えの届いた所までの記録で動き始める（終わり方、感想、ハッシュは、再開した実行のものにする）
    const copy = structuredClone(base);
    const upto = answeredUpto(copy);
    const handoffs = (copy.handoffs ?? []).filter((h) => h.after <= upto);
    const retries = (copy.retries ?? []).filter((x) => x.after <= upto);
    const run: StoredRun = {
      id: copy.id,
      at: copy.at,
      start: copy.start,
      entry: copy.entry,
      persona: copy.persona,
      personaKind: copy.personaKind,
      agent: copy.agent,
      status: "running",
      ms: copy.ms,
      ...(copy.screen ? { screen: true as const } : {}),
      ...(copy.screen && copy.screenExclude?.length ? { screenExclude: [...copy.screenExclude] } : {}),
      ...(copy.screen && copy.screenNote ? { screenNote: copy.screenNote } : {}),
      ...(copy.guide ? { guide: copy.guide } : {}),
      ...(copy.goal ? { goal: copy.goal } : {}),
      ...(copy.mode ? { mode: copy.mode } : {}),
      ...(copy.goalStrategy ? { goalStrategy: copy.goalStrategy } : {}),
      ...(copy.maxRetries !== undefined ? { maxRetries: copy.maxRetries } : {}),
      ...(copy.priorKnowledge ? { priorKnowledge: copy.priorKnowledge } : {}),
      pages: copy.pages.slice(0, upto),
      reactions: copy.reactions.filter((x) => x.page <= upto),
      choices: copy.choices,
      turns: copy.turns,
      ...(handoffs.length > 0 ? { handoffs } : {}),
      ...(retries.length > 0 ? { retries } : {}),
      // 読書メモは、答えの届いた所までの書き換えをなぞって戻す
      ...(() => {
        const log = copy.memoLog ?? (copy.memo ?? []).map((m) => ({ ...m, op: "add" as const }));
        const at = memoUpto(log, upto);
        return at.log.length > 0 ? { memo: at.memo, memoLog: at.log } : {};
      })(),
      final: null,
      hashes: {},
      ...(copy.scenes ? { scenes: copy.scenes } : {}),
    };
    let ready!: (ended: boolean) => void;
    let refuse!: (e: Error) => void;
    const caught = new Promise<boolean>((done, fail) => {
      ready = done;
      refuse = fail;
    });
    const resuming: Resuming = { base, caught: false, ready: (ended) => ready(ended), refuse: (e) => refuse(e) };
    this.launch(run, resuming, o.camera);
    const ended = await caught;
    return { started: true, id, ...(ended ? { ended: true as const } : {}) };
  }

  /** 動いている実行を一時停止する（次の区切りの前で待ち、経過時間も止める）。実行中でなければ何もしない。 */
  pause(id?: string): void {
    if (!this.live || (id && this.live.id !== id) || this.paused || this.live.status !== "running") return;
    if (this.clock && this.clock.began !== null) {
      this.clock.base += Math.max(0, this.now() - this.clock.began);
      this.clock.began = null;
      this.live.ms = this.clock.base;
    }
    this.paused = true;
    this.live.status = "paused";
    this.liveRev++;
  }

  /** 一時停止中の実行を再開する（同じ AI セッションのまま続きから進める）。一時停止中でなければ何もしない。 */
  unpause(id?: string): void {
    if (!this.live || (id && this.live.id !== id) || !this.paused) return;
    this.paused = false;
    this.live.status = "running";
    if (this.clock && this.clock.began === null) this.clock.began = this.now();
    this.liveRev++;
    this.wakePaused();
  }

  /** 動いている実行を止める（一時停止中でも即座に中止し、届いた分の反応は残す）。動いていなければ何もしない。 */
  cancel(id?: string): void {
    if (!this.live || (id && this.live.id !== id)) return;
    this.paused = false;
    this.wakePaused();
    this.stop?.abort();
  }

  private wakePaused(): void {
    const waiters = this.pauseWaiters.splice(0);
    for (const wake of waiters) wake();
  }

  private waitIfPaused(signal: AbortSignal): Promise<void> {
    if (!this.paused || signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        signal.removeEventListener("abort", done);
        const idx = this.pauseWaiters.indexOf(done);
        if (idx >= 0) this.pauseWaiters.splice(idx, 1);
        resolve();
      };
      this.pauseWaiters.push(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  /** 実行を動いているものとして置き、裏で動かす（終わると記録に入る）。resume は、記録の続きから再開するときの元の記録。 */
  private launch(run: StoredRun, resume: Resuming | null, camera?: PlaytestCamera): void {
    const began = this.now();
    this.live = run;
    this.liveRev++;
    this.liveSeen.clear();
    this.paused = false;
    this.pauseWaiters = [];
    this.clock = { began, base: run.ms };
    const stop = new AbortController();
    this.stop = stop;
    this.job = this.run(run, began, AbortSignal.any([stop.signal, this.closing.signal]), resume, camera).then(
      () => this.finish(run, resume),
      (e: unknown) => {
        run.status = "failed";
        run.error = (e instanceof Error ? e.message : String(e)).slice(0, 400);
        this.finish(run, resume);
      },
    );
  }

  /** 記録を消す（動いている実行は消せない）。 */
  remove(id: string): void {
    if (this.live?.id === id) throw new StudioError(409, "動いているテストプレイは消せません。先に中止してください");
    const rest = this.stored.runs.filter((r) => r.id !== id);
    if (rest.length === this.stored.runs.length) throw new StudioError(404, "そのテストプレイの記録はありません");
    this.stored.runs = rest;
    this.closeChatSession(id);
    removePlaytestNotes(this.root, id);
    this.save();
  }

  /**
   * テストプレイの蓄積型読書ノートにもとづき、AI による多観点シナリオ評価（S+〜D ランクと 6 観点レーダーチャート）を作成する。
   */
  async evaluate(id: string): Promise<PlaytestEvaluation> {
    if (this.live?.id === id) throw new StudioError(409, "実行中のテストプレイは評価できません。終わってから実行してください");
    const run = this.stored.runs.find((r) => r.id === id);
    if (!run) throw new StudioError(404, "そのテストプレイの記録はありません");
    const notes = readOrBuildPlaytestNotes(this.root, run);
    const session = await this.host.openConsult(run.agent.id, {
      instructions: evaluationInstructions(run.persona),
      ...(run.agent.options ? { options: run.agent.options } : {}),
    });
    try {
      const res = await session.ask(evaluationPrompt(notes), { signal: this.closing.signal });
      if (res.reason !== "done") throw new StudioError(502, res.error ?? "シナリオ評価を受け取れませんでした");
      const evaluated = parseEvaluation(res.text, new Date(this.now()).toISOString());
      if (!evaluated) throw new StudioError(502, "シナリオ評価の結果を読み取れませんでした");
      run.evaluation = evaluated;
      this.save();
      return evaluated;
    } finally {
      await session.close().catch(() => {
        // セッション終了時のエラーは評価結果に影響しない
      });
    }
  }

  /**
   * テストプレイ後の AI 読者とチャットする（蓄積型読書ノートを記憶として渡し、同じ記録では会話を継続する）。
   */
  async chat(id: string, message: string): Promise<{ reply: PlaytestChatMessage; chat: PlaytestChatMessage[] }> {
    const trimmed = message.trim();
    if (!trimmed) throw new StudioError(400, "メッセージを送ってください");
    if (this.live?.id === id) throw new StudioError(409, "実行中のテストプレイとは話せません。終わってから話しかけてください");
    const run = this.stored.runs.find((r) => r.id === id);
    if (!run) throw new StudioError(404, "そのテストプレイの記録はありません");
    let holder = this.chatSessions.get(id);
    if (holder?.busy) throw new StudioError(409, "前の返事を待っています");
    let prompt = trimmed;
    if (!holder) {
      // 他に開いているチャットセッションは 2 つまでに抑えてメモリ節約
      if (this.chatSessions.size >= 2) {
        const oldest = this.chatSessions.keys().next().value;
        if (oldest && oldest !== id) this.closeChatSession(oldest);
      }
      const notes = readOrBuildPlaytestNotes(this.root, run);
      const session = await this.host.openConsult(run.agent.id, {
        instructions: chatInstructions(run.persona, notes),
        ...(run.agent.options ? { options: run.agent.options } : {}),
      });
      holder = { session, busy: false };
      this.chatSessions.set(id, holder);
      // 以前のやり取りがあれば直近 6 往復を添えて文脈を引き継ぐ
      const prev = (run.chat ?? []).slice(-12);
      if (prev.length > 0) {
        const history = prev.map((m) => `${m.role === "user" ? "作者" : "あなた"}: ${m.text}`).join("\n");
        prompt = `これまでの会話の続きです。\n${history}\n\n作者の新しい質問:\n${trimmed}`;
      }
    }
    holder.busy = true;
    try {
      const res = await holder.session.ask(prompt, { signal: this.closing.signal });
      if (res.reason !== "done" || !res.text.trim()) {
        // セッションが壊れていれば次回開き直す
        this.closeChatSession(id);
        throw new StudioError(502, res.error ?? "AI から返事を受け取れませんでした");
      }
      const at = new Date(this.now()).toISOString();
      const userMsg: PlaytestChatMessage = { role: "user", text: trimmed.slice(0, 4000), at };
      const reply: PlaytestChatMessage = { role: "assistant", text: res.text.trim().slice(0, 8000), at };
      run.chat = [...(run.chat ?? []), userMsg, reply].slice(-100);
      this.save();
      return { reply, chat: [...run.chat] };
    } finally {
      holder.busy = false;
    }
  }

  /** チャット履歴とセッションをリセットする。 */
  resetChat(id: string): void {
    const run = this.stored.runs.find((r) => r.id === id);
    if (!run) throw new StudioError(404, "そのテストプレイの記録はありません");
    this.closeChatSession(id);
    delete run.chat;
    this.save();
  }

  private closeChatSession(id: string): void {
    const holder = this.chatSessions.get(id);
    if (!holder) return;
    this.chatSessions.delete(id);
    void holder.session.close().catch(() => {
      // 終了時のエラーは無視
    });
  }

  /** 反応を無視する（無視を外すなら on を false に）。無視した鍵は PLAYTEST_IGNORED_MAX 件まで覚える。 */
  ignore(reaction: string, on: boolean): void {
    if (!/^[\w-]{1,64}$/.test(reaction)) throw new StudioError(400, "reaction を送ってください");
    const rest = this.stored.ignored.filter((x) => x !== reaction);
    this.stored.ignored = (on ? [...rest, reaction] : rest).slice(-PLAYTEST_IGNORED_MAX);
    this.save();
  }

  /** 動いている実行が終わるのを待つ（試験と、開発サーバーを閉じるとき）。 */
  settled(): Promise<void> {
    return this.job;
  }

  /** 動いている実行を止め、終わるのを待つ（開発サーバーを閉じるとき）。 */
  async close(): Promise<void> {
    this.paused = false;
    this.wakePaused();
    this.closing.abort();
    for (const id of [...this.chatSessions.keys()]) this.closeChatSession(id);
    await this.job;
  }

  // ---- ここから中 ----

  private now(): number {
    return this.host.now?.() ?? Date.now();
  }

  private elapsedMs(fallback: number): number {
    const clock = this.clock;
    if (!clock) return fallback;
    return clock.began !== null ? clock.base + Math.max(0, this.now() - clock.began) : clock.base;
  }

  private save(): void {
    try {
      // 大きすぎる記録は次に読めない（STORE_READ_MAX を超えるファイルは空として始める）ので、収まるまで古い実行から落とす（最新は残す）
      const sizes = this.stored.runs.map((r) => Buffer.byteLength(JSON.stringify(r)));
      const keep = runsWithin(sizes, Buffer.byteLength(JSON.stringify(this.stored.ignored)), STORE_WRITE_MAX);
      if (keep < this.stored.runs.length) this.stored.runs = this.stored.runs.slice(0, keep);
      writeAtomic(this.path, `${JSON.stringify(this.stored)}\n`);
    } catch (e) {
      // 覚えられなくても、実行の結果は画面に出す（次に書けたときに残る）
      console.error(e);
    }
  }

  private summary(r: StoredRun, ignored: ReadonlySet<string>): PlaytestSummary {
    const last = r.pages.at(-1);
    const active = r.status === "running" || r.status === "paused";
    const isLive = active && this.live === r;
    const resume = active ? null : resumable(r);
    return {
      id: r.id,
      at: r.at,
      start: r.start,
      entry: r.entry,
      persona: r.persona,
      personaKind: r.personaKind,
      agent: r.agent,
      status: r.status,
      ...(r.error ? { error: r.error } : {}),
      ...(r.timeout ? { timeout: true as const } : {}),
      ms: isLive ? this.elapsedMs(r.ms) : r.ms,
      ...(r.upto ? { upto: r.upto } : {}),
      ...(r.loop ? { loop: r.loop } : {}),
      ...(r.screen ? { screen: true as const } : {}),
      ...(r.screen && r.screenExclude?.length ? { screenExclude: [...r.screenExclude] } : {}),
      ...(r.screen && r.screenNote ? { screenNote: r.screenNote } : {}),
      ...(r.guide ? { guide: r.guide } : {}),
      ...(r.goal ? { goal: r.goal } : {}),
      ...(r.mode ? { mode: r.mode } : {}),
      ...(r.goalStrategy ? { goalStrategy: r.goalStrategy } : {}),
      ...(r.maxRetries !== undefined ? { maxRetries: r.maxRetries } : {}),
      ...(r.priorKnowledge ? { hasPriorKnowledge: true as const } : {}),
      ...(r.status === "done" && r.ending ? { ending: r.ending } : {}),
      pages: r.pages.length,
      findings: r.reactions.filter((x) => PLAYTEST_FINDING_KINDS.includes(x.kind) && !ignored.has(x.id)).length,
      ...(resume ? ("page" in resume ? { resumeFrom: resume.page } : { resumeChoice: true as const }) : {}),
      ...(isLive ? { rev: this.liveRev } : {}),
      last: last ? { file: last.file, line: last.line } : null,
    };
  }

  /**
   * 実行を記録に入れる。再開した実行（resume.base が元の記録）は、先へ進んだとき（答えが届いた、最後まで読んだ、繰り返しで中止した）だけ元と置き換える。
   * 先へ進まなかったとき（止めた、また失敗した）は、読んだ分は元の記録のまま残し、終わり方（中止か失敗と、その理由）だけを今回のものにする
   * （元が最後までの記録なら、感想ごと元のまま）。記録をなぞり切れなかったときは、元の記録に触れない（再開の頼みに断りを返す）。
   */
  private finish(run: StoredRun, resume: Resuming | null): void {
    if (run.status === "running" || run.status === "paused") run.status = "failed";
    delete run.pending;
    const base = resume?.base ?? null;
    // 断りの文は、どこで記録と合わなくなったか（画面は「テストプレイを再開できませんでした（…）」と出す）
    if (resume && !resume.caught) resume.refuse(new StudioError(409, run.status === "cancelled" ? "中止しました" : (run.error ?? "記録の終わりまで進めません")));
    else if (!base) this.stored.runs = [run, ...this.stored.runs.filter((r) => r.id !== run.id)].slice(0, PLAYTEST_RUNS_KEEP);
    else if (run.status === "done" || run.status === "loop" || progressed(run, base)) this.stored.runs = this.stored.runs.map((r) => (r.id === run.id ? run : r));
    else if (base.status !== "done") {
      base.status = run.status;
      if (run.error) base.error = run.error;
      else delete base.error;
      if (run.timeout) base.timeout = true;
      else delete base.timeout;
    }
    this.live = null;
    this.clock = null;
    this.paused = false;
    this.wakePaused();
    this.stop = null;
    this.save();
    // 終わった記録の蓄積型読書ノートを .liminalia/playtest-notes/<id>.md に書き出す
    const saved = this.stored.runs.find((r) => r.id === run.id);
    if (saved) {
      try {
        writePlaytestNotes(this.root, saved);
      } catch (e) {
        console.error(e);
      }
    }
  }

  /**
   * 一回分を動かす。読んだ分は、知らせが来るたびに run へ写す（画面は実行中も読める）。
   * resume があれば、記録の続きから再開する（run の記録は、答えの届いた所までのもの。はじめから記録をなぞって早送りする）。
   */
  private async run(run: StoredRun, began: number, signal: AbortSignal, resume: Resuming | null, openCamera?: PlaytestCamera): Promise<void> {
    const scripts = await this.host.scripts();
    const from = resume ? replayOf(run, resume.base.status === "done") : undefined;
    /** 時間は、再開した実行なら元の記録の時間から数える。 */
    const base = run.ms;
    // 実行は始めたときのシナリオで読む（読んだ行の中身と、あとで変わったかを見るハッシュが、読んだものと合うように）
    const texts = new Map(scripts.map((s) => [s.file, s.text] as const));
    const lines = new Map(scripts.map((s) => [s.file, s.text.split(/\r?\n/)] as const));
    const labels = new Map(scripts.map((s) => [s.file, s.labels] as const));
    if (!run.start) run.start = await this.host.entry();
    const runtime = await this.host.runtime();
    const extra = (await this.host.avoidEndings?.()) ?? [];
    const projectScreenExclude = (await this.host.screenExclude?.()) ?? [];
    const allScreenExclude = cleanScreenExclude([...projectScreenExclude, ...(run.screenExclude ?? [])]);
    // 地図を作れなくても、読み通しは続ける（バッドエンドのあとは一番新しい選択肢へ戻る）
    const map = await this.host.storyMap?.().catch((e: unknown) => {
      console.warn(e);
      return undefined;
    });
    if (signal.aborted) {
      run.status = "cancelled";
      return;
    }
    const ids = new Set<string>(run.reactions.map((r) => r.id));
    const copy = (live: ReadLive) => {
      const scenes = (run.scenes ??= []);
      for (let i = scenes.length; i < live.scenes.length; i++) scenes.push(live.scenes[i]!);
      if (scenes.length === 0) delete run.scenes;
      for (let i = run.pages.length; i < live.pages.length; i++) {
        const p = live.pages[i]!;
        run.pages.push({ n: p.n, file: p.file, line: p.line, speaker: p.speaker, ...(p.name ? { name: p.name } : {}), text: p.text, ...(p.scene !== undefined ? { scene: p.scene } : {}), ...(p.seen ? { seen: true as const } : {}) });
      }
      // 画面写真を渡した印は、区切りを渡すときに付く（そのページは、引き継ぎの知らせで先に写していることがある）
      for (const p of live.pending?.pages ?? []) {
        const mine = run.pages[p.n - 1];
        if (p.seen && mine && mine.n === p.n && !mine.seen) {
          mine.seen = true;
          this.liveSeen.add(mine.n);
        }
      }
      for (let i = run.reactions.length; i < live.reactions.length; i++) {
        const r = live.reactions[i]!;
        let id = reactionId(run.id, r.page, r.kind, r.text);
        // 同じページに同じ文の反応が二つあれば、二つ目に印を足して分ける
        for (let k = 2; ids.has(id); k++) id = reactionId(run.id, r.page, r.kind, `${r.text}\0${k}`);
        ids.add(id);
        run.reactions.push({ id, page: r.page, kind: r.kind, text: r.text, ...(r.hit === undefined ? {} : { hit: r.hit }), file: r.file, line: r.line, source: lines.get(r.file)?.[r.line - 1] ?? "" });
      }
      for (let i = run.choices.length; i < live.choices.length; i++) {
        const c = live.choices[i]!;
        run.choices.push({ after: c.after, file: c.file, line: c.line, options: [...c.options], picked: c.picked, reason: c.reason, ...(c.fallback ? { fallback: true as const } : {}), ...(c.same ? { same: c.same } : {}), ...(c.seen ? { seen: true as const } : {}), ...(c.guided ? { guided: true as const } : {}) });
      }
      for (let i = run.turns.length; i < live.turns.length; i++) {
        const t = live.turns[i]!;
        run.turns.push({ from: t.from, to: t.to, interest: t.interest });
      }
      const handoffs = (run.handoffs ??= []);
      const prevHandoffs = handoffs.length;
      for (let i = handoffs.length; i < live.handoffs.length; i++) handoffs.push(structuredClone(live.handoffs[i]!));
      if (handoffs.length === 0) delete run.handoffs;
      // 引き継ぎが増えるたびに蓄積型読書ノートファイルを更新する
      if (handoffs.length > prevHandoffs) {
        try {
          writePlaytestNotes(this.root, run);
        } catch (e) {
          console.error(e);
        }
      }
      const retries = (run.retries ??= []);
      for (let i = retries.length; i < live.retries.length; i++) retries.push(structuredClone(live.retries[i]!));
      if (retries.length === 0) delete run.retries;
      // 読書メモは、上限を越えると古いものから捨てるので、写し直す
      if (live.memo.length > 0) run.memo = live.memo.map((m) => ({ ...m }));
      else delete run.memo;
      if (live.memoLog.length > 0) run.memoLog = live.memoLog.map((e) => ({ ...e }));
      else delete run.memoLog;
      if (live.pending) run.pending = pendingOf(live.pending, live.pages.length + 1);
      else delete run.pending;
      run.ms = this.elapsedMs(base + Math.max(0, this.now() - began));
      this.liveRev++;
    };
    // 画面を見せる（前に文だけに戻した記録の再開では、文だけで続ける）。カメラは、はじめて撮るときに開き、実行の終わりに閉じる
    let camera: Promise<StillCamera> | null = null;
    const look: ReadLook | null =
      run.screen && !run.screenNote
        ? {
            async shoot(stage) {
              if (!openCamera) throw new Error("スクリーンショットを撮れません");
              camera ??= openCamera();
              return (await camera).shoot(stage);
            },
          }
        : null;
    // 読者に渡す読書メモの道具（渡せなければ、答えの JSON で書き換える）
    const memoTool = memoToolFor(run.id);
    const result: ReadThroughResult = await readThrough({
      open: () =>
        this.host.openConsult(run.agent.id, {
          instructions: readerInstructions(run.persona, { guide: run.guide, goal: Boolean(run.goal), priorKnowledge: run.priorKnowledge }),
          ...(run.agent.options ? { options: run.agent.options } : {}),
          ...(memoTool ? { mcp: { name: MEMO_MCP, script: memoTool.script, args: [memoTool.file], tools: MEMO_TOOLS } } : {}),
        }),
      ...(memoTool ? { memoFile: memoTool.file } : {}),
      loadSource: async (file) => {
        const t = texts.get(file);
        if (t === undefined) throw new Error(`${file}.lim がありません`);
        return t;
      },
      runtime,
      ...(map ? { map } : {}),
      sources: texts,
      start: run.start,
      ...(run.goal ? { goal: run.goal } : {}),
      ...(run.mode ? { mode: run.mode } : {}),
      ...(run.goalStrategy ? { goalStrategy: run.goalStrategy } : {}),
      ...(run.maxRetries !== undefined ? { maxRetries: run.maxRetries } : {}),
      ...(from ? { resume: from } : {}),
      ...(extra.length > 0 ? { avoidEndings: [...DEFAULT_AVOID_ENDINGS, ...extra] } : {}),
      limits: this.limits,
      signal,
      waitIfPaused: () => this.waitIfPaused(signal),
      onLive: copy,
      onCaughtUp: (ended) => {
        if (!resume) return;
        resume.caught = true;
        resume.ready(ended);
      },
      ...(look
        ? {
            look,
            ...(allScreenExclude.length > 0 ? { screenExclude: (p: { file: string; line: number }) => matchesScreenExclude(p, allScreenExclude, labels) } : {}),
            onScreenNote: (note: PlaytestScreenNote) => {
              run.screenNote = note;
              this.liveRev++;
              // 以後は撮らないので、カメラを閉じる
              const c = camera as Promise<StillCamera> | null;
              camera = null;
              if (c) void c.then((x) => x.close(), () => undefined);
            },
          }
        : {}),
    }).finally(() => {
      const c = camera as Promise<StillCamera> | null;
      if (c) void c.then((x) => x.close(), () => undefined);
      if (memoTool) rmSync(memoTool.dir, { recursive: true, force: true });
    });
    run.status = result.status;
    if (result.error) run.error = result.error.slice(0, 400);
    // 記録をなぞり切れなかった（元の記録はそのまま）
    if (resume && !resume.caught) return;
    copy({ pages: result.pages, scenes: result.scenes, reactions: result.reactions, choices: result.choices, turns: result.turns, handoffs: result.handoffs, retries: result.retries, memo: result.memo, memoLog: result.memoLog, pending: null });
    if (result.loop) run.loop = { ...result.loop };
    if (result.timeout) run.timeout = true;
    if (result.status === "done") run.ending = result.ending ? { ...result.ending } : null;
    run.ms = this.elapsedMs(base + result.ms);
    const where = (page: number) => run.pages[page - 1];
    const spot = (s: { page: number; why: string } | null): PlaytestFinal["best"] => {
      const p = s ? where(s.page) : undefined;
      return s && p ? { page: s.page, why: s.why, file: p.file, line: p.line, source: lines.get(p.file)?.[p.line - 1] ?? "" } : null;
    };
    run.final = result.final ? { overall: result.final.overall, best: spot(result.final.best), worst: spot(result.final.worst), recommend: result.final.recommend } : null;
    // 前の版の最後までの記録をなぞって、同じ終わりに着いた（聞くことが無かった）ときは、元の感想のまま
    if (resume && !run.final && !progressed(run, resume.base)) run.final = resume.base.final;
    // 読んだファイルのハッシュだけ残す（読んでいないファイルを変えても、このテストプレイの結果は変わらない）。再開した実行は、元の記録で読んだファイルの
    // ハッシュを元のままにする（あとで変えた行に付いた前の反応を、変更済みとして見せる）
    const read = new Set([...run.pages.map((p) => p.file), ...run.choices.map((c) => c.file)]);
    run.hashes = { ...Object.fromEntries(scripts.filter((s) => read.has(s.file)).map((s) => [s.file, s.hash] as const)), ...(resume?.base.hashes ?? {}) };
    const last = run.pages.at(-1);
    if (last) {
      const list = labels.get(last.file) ?? [];
      const scene = sceneOf(list, last.line);
      const next = list.find((l) => l.line > last.line) ?? null;
      run.upto = { scene: scene?.name ?? null, next: next ? `${last.file}#${next.name}` : null };
    }
  }
}
