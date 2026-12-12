import { providerStopReason, type ConsultSession } from "@liminalia/agents";
import type { PromptAttachment } from "@liminalia/editor/agent-types";
import { PLAYTEST_DEFAULT_MAX_RETRIES, PLAYTEST_MAX_RETRIES_LIMIT, type PlaytestGoalStrategy, type PlaytestMode } from "@liminalia/editor/playtest-types";
import { DEFAULT_AVOID_ENDINGS, endingMatches, endingRef, type StoryMap } from "@liminalia/lang";
import { Runtime, type RunResult, type RuntimeOptions, type SaveData, type StageState } from "@liminalia/runtime";
import { safeJson } from "../../model/lim-lines.ts";
import { stillOf } from "../../model/playtest-still.ts";
import { backGuide, type BackGuide } from "./back-guide.ts";
import { MemoBook, type ReadMemo, type ReadMemoEdit } from "./memo.ts";
export type { ReadMemo, ReadMemoEdit } from "./memo.ts";
import { buildAccumulatedHandoff } from "../playtest/notes.ts";
import { choosePrompt, chooseAgainPrompt, finalPrompt, formatPages, handoffPrompt, lookNote, MEMO_TOOLS_NOTE, parseChoice, parseFinal, parseSummary, parseTurn, readPrompt, rejoinPrompt, retryPrompt, summaryPrompt, type FinalAnswer, type Handoff, type Reaction } from "./prompt.ts";
import { ReaderHost, type HostMark, type ReadOption, type ReadPage } from "./reader-host.ts";
import { solveGoalRoute, type SolvedRoute } from "./route-solver.ts";

/**
 * AI でテストプレイの一回分。作品を画面なしで流し、区切りと選択肢ごとに読者（読み取りだけの AI の会話）へ渡す。
 * 読者が選んだ選択肢で先へ進み、最後に感想を聞く。読む量に上限は無く、作品の終わりまで読む。
 * 会話が長くなったら、読者にここまでのあらすじと予想を書かせ、新しい会話のはじめに渡して続ける（会話の引き継ぎ）。
 * バッドエンド（避けるエンディング）になったら、遊ぶ人と同じように、選択肢のセーブを読み込んで、まだ選んでいない選択肢を選び直す（やり直し）。
 * 記録の続きから再開するときは、記録の選び方とやり直しをなぞって（AI に聞かずに）早送りし、答えの届いた所の次から読ませる（resume）。
 * 止めるのは、同じ所を繰り返していたとき（新しい行が出ない、ページを出さない命令が続く、本文の無い選択肢の輪）と、失敗したときだけ。
 * 画面を見せるとき（look）は、区切りごとに、舞台が変わったページと選択肢が出たときの画面を撮って頼みに添える。
 */

export interface ReadLimits {
  /** 一度に読ませる字数の目安。 */
  chunk: number;
  /** 一回の問い合わせの時間の上限（ミリ秒）。 */
  turn: number;
  /** 新しい行を読まないまま、続けて読んでよいページの数（超えたら繰り返しで中止）。 */
  idle: number;
  /** ページを出さないまま進めてよい命令の数（超えたら繰り返しで中止）。 */
  steps: number;
  /**
   * 一回の実行で進めてよい命令の数（実行器の maxSteps。超えたら繰り返しで中止）。長い作品を読み切れる大きさにし、
   * 命令を数えない輪（プラグインの選ぶ画面が自分で進み続けるもの）でも、いつかは止まるように有限にする。
   */
  maxSteps: number;
  /** 一つの会話で渡す字数の目安（頼みと答えの字数の合計。超えたら、次の区切りから新しい会話に引き継ぐ）。 */
  talk: number;
  /** 答えが流れはじめてから、次の字が届かないまま待つ時間の上限（ミリ秒。越えたら、通信が詰まって止まったとみなして頼み直す）。 */
  stall: number;
  /** 答えが止まったか届かなかったとき、頼み直す回数（越えたら失敗）。 */
  retries: number;
  /** 頼み直す前に待つ時間（ミリ秒。n 回目は n 倍）。 */
  retryWait: number;
  /** 止めてから、会話が応えるのを待つ時間（ミリ秒。応えなければ、その会話は閉じ、新しい会話で頼み直す）。 */
  grace: number;
  /** 一回のテストプレイで読者（AI）へ問い合わせてよい回数の上限（循環や巨大分岐での無制限リクエスト暴走を防ぐ）。 */
  maxAsks: number;
  /** 連続する問い合わせのあいだに空ける待ち時間（ミリ秒。0 なら待たない）。 */
  turnGap: number;
}

export const READ_LIMITS: ReadLimits = { chunk: 3000, turn: 4 * 60_000, idle: 1000, steps: 1_000_000, maxSteps: 5_000_000, talk: 60_000, stall: 90_000, retries: 3, retryWait: 15_000, grace: 15_000, maxAsks: 400, turnGap: 0 };

/** 一つの区切りに添える画面写真の数の上限（選択肢が出たときの画面を含む）。 */
export const LOOK_PER_TURN = 3;
/** 画面写真一枚を、会話の長さ（ReadLimits.talk）で何字と数えるか。 */
const LOOK_TALK = 1500;

/** 新しい会話で頼み直すときに渡す、直前に読んだページの字数の上限（それより前は、書き残したことに任せる）。 */
const REJOIN_PAGES_MAX = 20_000;

/** 会話の引き継ぎ一つ。after は引き継いだときに読み終えていたページの数、choices はそのときの選択肢の数（記録の中の位置）。 */
export type ReadHandoff = Handoff & { after: number; choices: number };

/** 選択肢の頼みと新しい会話のはじめに渡す、読書メモの字数の上限（道具で引ける会話では短くする）。 */
const MEMO_CHOICE_CHARS = 2500;
const MEMO_HANDOFF_CHARS = 6000;
/** 同じ選択肢が出直したときに知らせる、前に選んだものの数。 */
const EARLIER_MAX = 6;

/** 読者の会話（読み取りだけの相談。一度に一つの問い合わせ）。images は、添えた画像を画像として受け取れるか。 */
export type ReaderSession = Pick<ConsultSession, "ask" | "close" | "images" | "tools">;

/** 画面を見せる（読者に画面写真を添える）。shoot は、舞台（本文を入れたもの）を撮って JPEG を返す。撮れなければ投げる。 */
export interface ReadLook {
  shoot(stage: StageState): Promise<Uint8Array>;
}

/** 画面を見せるで始めて、文だけに戻した理由（shot は撮れなかった、agent はエージェントが画像を受け取れない）。 */
export type ReadScreenNote = "shot" | "agent";

/**
 * 区切りのうち、画面写真を添えるページ。舞台が前のページから変わったページで（last は前に見せた舞台の番号。無ければ、はじめのページも変わったものとする）、
 * 多ければ、はじめと終わりを含めて間を空けて max まで選ぶ。舞台の控えの無いページと、exclude が true を返すページは選ばない。
 */
export function lookPages(pages: readonly ReadPage[], last: number | null, max = LOOK_PER_TURN, exclude?: (page: ReadPage) => boolean): ReadPage[] {
  const changed: ReadPage[] = [];
  let prev = last;
  for (const p of pages) {
    if (p.scene === undefined) continue;
    if (exclude?.(p)) continue;
    if (p.scene !== prev) changed.push(p);
    prev = p.scene;
  }
  if (changed.length <= max) return changed;
  if (max <= 1) return changed.slice(0, Math.max(0, max));
  return Array.from({ length: max }, (_, i) => changed[Math.round((i * (changed.length - 1)) / (max - 1))]!);
}

export interface ReadChoice {
  /** 選択肢の直前に読んだページの番号（選択肢から始まれば 0）。 */
  after: number;
  file: string;
  line: number;
  options: string[];
  picked: number;
  reason: string;
  /** 読者の答えが読めず、選べる最初の選択肢で進めた。 */
  fallback?: boolean;
  /** どの選択肢も同じ所へ進む（実行器が見つけた機械の指摘。読者の反応ではない）。その行き先（ファイル#ラベル）。 */
  same?: string;
  /** 読者に、この選択肢の画面写真を渡した。 */
  seen?: true;
  /** 指定エンディングへのルート誘導で自動的に選ばれた選択肢。 */
  guided?: true;
}

export interface ReadTurn {
  /** この区切りで渡した最初と最後のページ（ページを渡さなかった区切りは from が to より大きい）。 */
  from: number;
  to: number;
  /** 続きを読みたいと思った強さ（0〜4）。答えが読めなければ null。 */
  interest: number | null;
  /** 答えが読めなかった。 */
  unread?: boolean;
}

export type PlacedReaction = Reaction & { file: string; line: number };

/** 渡して答えを待っている区切り（ページと、選択肢ならその場所）。 */
export interface ReadPending {
  pages: ReadPage[];
  choice: { file: string; line: number } | null;
  /** 最後の感想を聞いている。 */
  final?: true;
  /** 会話の引き継ぎ（ここまでのことを書かせている）。 */
  handoff?: true;
}

/** 実行中の様子（区切りを渡すたび、答えを受け取るたびに知らせる）。並びは実行が持つもので、受け取った側は写して使う。 */
export interface ReadLive {
  pages: readonly ReadPage[];
  /** 舞台の控え（ReadPage.scene の番号）。足すだけで、前の控えは変えない。 */
  scenes: readonly StageState[];
  reactions: readonly PlacedReaction[];
  choices: readonly ReadChoice[];
  turns: readonly ReadTurn[];
  handoffs: readonly ReadHandoff[];
  retries: readonly ReadRetry[];
  /** 読書メモ（いまの中身）と、その書き換えの出来事（読んだ順）。 */
  memo: readonly ReadMemo[];
  memoLog: readonly ReadMemoEdit[];
  pending: ReadPending | null;
}

/** 作品が終わった結末（プレイを終える命令の ending= と title=）。bad は、選択肢からやり直す結末（避けるエンディング）に当たる。 */
export interface ReadEnding {
  kind: string;
  title?: string;
  bad?: true;
  /** 目指すエンディングを決めて読んだとき、それとは別の結末だった（bad も付く。選択肢へ戻ってやり直す）。 */
  missed?: true;
}

/** バッドエンドからのやり直し一つ。 */
export interface ReadRetry {
  /** バッドエンドになったときに読み終えていたページの数（そのページのあとに出す）。 */
  after: number;
  /** そのときの選択肢の数（同じページのあとの選択肢との前後）。 */
  choices: number;
  ending: ReadEnding;
  /** 結末の命令の場所。 */
  at: { file: string; line: number } | null;
  /** 戻った選択肢（choices の番号。その選択肢で前に選んだもの）。 */
  back: number;
}

export interface ReadThroughResult {
  /** 読み終えたか（作品が自分で止まったときも含む）、同じ所を繰り返していたので止めたか、止められたか、失敗したか。 */
  status: "done" | "loop" | "cancelled" | "failed";
  /** 繰り返しで止めた所。 */
  loop?: { file: string; line: number };
  error?: string;
  /** 失敗が、一回の問い合わせの時間の上限を越えたことによる（画面は「（エージェント）の回答がタイムアウトしました」と出す）。 */
  timeout?: true;
  pages: ReadPage[];
  scenes: StageState[];
  reactions: PlacedReaction[];
  choices: ReadChoice[];
  turns: ReadTurn[];
  handoffs: ReadHandoff[];
  retries: ReadRetry[];
  memo: ReadMemo[];
  memoLog: ReadMemoEdit[];
  /** 作品がプレイを終える命令で終わったときの結末（それ以外の終わり方は null）。 */
  ending: ReadEnding | null;
  /** 記録の続きから再開したとき、記録をなぞり終えたか（なぞる途中で記録とずれたり失敗したりしたら false）。 */
  caughtUp?: boolean;
  final: FinalAnswer | null;
  ms: number;
}

/**
 * 記録の続きからの再開。記録は答えの届いた所までのもの（ページ、反応、選択肢、区切り、引き継ぎ、やり直し）。
 * はじめから、記録の選択肢とやり直しのとおりに早送りし、記録のページの次から読者に聞く。なぞったページと選択肢が記録と違う所に出たら、ずれたとして止める。
 */
export interface ReadResume {
  pages: ReadPage[];
  /** 元の実行の舞台の控え（pages の scene の番号のもの）。 */
  scenes: StageState[];
  reactions: PlacedReaction[];
  choices: ReadChoice[];
  turns: ReadTurn[];
  handoffs: ReadHandoff[];
  retries: ReadRetry[];
  /** 読書メモと、その書き換えの出来事（前の版の記録には無い）。 */
  memo?: ReadMemo[];
  memoLog?: ReadMemoEdit[];
  /** 記録が、作品の終わりまで読んで感想を聞いたもの（なぞって同じ終わりに着いたら、聞くことは無い）。 */
  ended?: boolean;
}

export interface ReadThroughRun {
  /** 読者の会話を開く（前置きは readerInstructions）。はじめと、会話を引き継ぐたびに開く（閉じるのは読み通しの側）。 */
  open(): Promise<ReaderSession>;
  loadSource(file: string): Promise<string>;
  loadData?(name: string): Promise<unknown>;
  /** 作品の実行器の設定（projectRuntimeOptions）。 */
  runtime: RuntimeOptions;
  /** 始める場所（ファイルか、ファイル#ラベル）。再開するときも、ここから早送りする。 */
  start: string;
  /** 記録の続きから再開する。 */
  resume?: ReadResume;
  /** 選択肢からやり直すエンディング（種類か、名前に含む文字。@liminalia/lang の endingMatches）。省けば DEFAULT_AVOID_ENDINGS。 */
  avoidEndings?: readonly string[];
  /** 作品の地図（バッドエンドのあと、罠へ分かれた選択肢へ戻るのに使う。back-guide.ts）。省けば一番新しい選択肢へ戻る。 */
  map?: StoryMap;
  /**
   * 目指すエンディング（そのエンディングで終わる場面の、地図の場面の名前）。ほかの結末（プレイを終える命令）になったら、バッドエンドと同じく選択肢へ戻る。
   * 地図に無い場面なら使わない。地図が無ければ、ファイルの名前で比べる。
   */
  goal?: string;
  /** テストプレイのモード（blind: 初見プレイ、goal: 指定エンディング到達）。省くと goal の有無で決まる。 */
  mode?: PlaytestMode;
  /** 指定エンディングモードの選択肢の扱い（fixed: ルート固定、hybrid: 必須分岐だけ誘導）。省くと fixed。 */
  goalStrategy?: PlaytestGoalStrategy;
  /** 初見プレイモードでのバッドエンドやり直し上限回数（0 でやり直しなし、省略時は PLAYTEST_DEFAULT_MAX_RETRIES）。 */
  maxRetries?: number;
  /** シナリオの本文マップ（静的 @set 依存解析とヘッドレス経路探索に使う）。 */
  sources?: ReadonlyMap<string, string>;
  /** 読書メモの道具（memo-mcp.mjs）に渡すファイル。道具を渡せた会話では、頼むたびにここへ書き、答えが届いたら読み戻す。 */
  memoFile?: string;
  limits?: Partial<ReadLimits>;
  signal?: AbortSignal;
  /** 区切りを渡すたび、答えを受け取るたびに（画面の進み具合と、読んだ順の記録）。再開したときは、記録をなぞり終えてから。 */
  onLive?(live: ReadLive): void;
  /** 再開したとき、記録をなぞり終えて、読者に聞きはじめる所まで来た。ended は、記録の終わりまでなぞって作品も終わり、選択肢に戻らずに終える（読者に聞くことは無い）。 */
  onCaughtUp?(ended: boolean): void;
  /** 画面を見せる（区切りごとに画面写真を添える）。エージェントが画像を受け取れないときと、撮れなかったときは、そこから文だけで続け、onScreenNote で知らせる。 */
  look?: ReadLook;
  /** 画面を見せる実行で、画面写真を渡さないページか判定する（true を返したページと選択肢ではスクリーンショットを撮らない）。 */
  screenExclude?: (page: ReadPage) => boolean;
  /** 一時停止中に、再開または中止まで待つ。 */
  waitIfPaused?: () => Promise<void>;
  onScreenNote?(note: ReadScreenNote): void;
}

class Cancelled extends Error {}
class Timeout extends Error {}
/** 再開するとき、なぞったページや選択肢が記録と違う所に出た（記録のあとでシナリオを変えたなど）。 */
class Diverged extends Error {}

/**
 * 選択肢の所の控え（バッドエンドのあと、ここへ戻る）。choice は、ここで選んだもの（記録の選択肢の番号）、tried は、ここで選んだことのあるもの。
 * same は、どれを選んでも同じ所へ進む選択肢（戻っても変わらないので、戻らない）。
 */
interface Mark {
  save: SaveData;
  host: HostMark;
  at: { file: string; line: number } | null;
  /** 選択肢の直前に読んだページの番号（選択肢から始まれば 0）。戻ったときの、選択肢が出る直前の画面に使う。 */
  before: number;
  options: ReadOption[];
  choice: number;
  tried: Set<number>;
  same: boolean;
  /** 控えを取ったときの歩みの番号（地図の手がかりがあるとき。back-guide.ts）。 */
  step?: number;
}

/** 読めない答え（JSON でない）がこれだけ続いたら止める。 */
const UNREADABLE_MAX = 3;

/** ログイン切れ・サブスクリプション利用不可・レート制限・アカウント制限は、リトライや新規セッション再接続をせず即座に止める。 */
function accessError(detail: string): string | null {
  return providerStopReason(detail)?.message ?? null;
}

/** 一回の頼みの結果。dead は、止めても会話が応えなかった（エージェントが終わっていた、固まった）。 */
type AskAttempt = { text: string; reason: "done" | "cancelled" | "failed" | "refused" | "limit" | "dead"; error?: string };

/** ms だけ待つ（止めたら、すぐ戻る）。 */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((done) => {
    if (signal?.aborted) return done();
    const end = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", end);
      done();
    };
    const timer = setTimeout(end, ms);
    signal?.addEventListener("abort", end);
  });
}

/** 頼みの終わりに、画面写真の案内を足す。 */
const withLook = (prompt: string, note: string): string => (note ? `${prompt}\n\n${note}` : prompt);

/** 引き継ぎの答えが空だったとき（それでも新しい会話で続ける）。 */
const NO_HANDOFF: Handoff = { summary: "", feeling: "", guesses: [], best: null, worst: null };

export async function readThrough(o: ReadThroughRun): Promise<ReadThroughResult> {
  const limits = { ...READ_LIMITS, ...o.limits };
  const began = Date.now();
  const from = o.resume;
  const seen = new Set<number>((from?.pages ?? []).map((p) => p.n));
  const reactions: PlacedReaction[] = [...(from?.reactions ?? [])];
  const choices: ReadChoice[] = [...(from?.choices ?? [])];
  const turns: ReadTurn[] = [...(from?.turns ?? [])];
  const handoffs: ReadHandoff[] = [...(from?.handoffs ?? [])];
  const book = new MemoBook(from?.memo ?? [], from?.memoLog ?? []);
  /** 読書メモの道具の案内を渡した会話。 */
  const noted = new WeakSet<ReaderSession>();
  let pending: ReadPending | null = null;
  let session: ReaderSession | null = null;
  /** いまの会話で渡した字数（頼みと答え）と、問い合わせの数。 */
  let talked = 0;
  let asked = 0;
  const retries: ReadRetry[] = [...(from?.retries ?? [])];
  const avoid = o.avoidEndings ?? DEFAULT_AVOID_ENDINGS;
  /** 次の問い合わせの前に付ける文（新しい会話のはじめに渡す引き継ぎ。再開したときは、記録をなぞり終えたときに作る）。 */
  let prefix: string | null = null;
  /** いまの会話を、前の会話からの引き継ぎで始めたか（あらすじを、引き継いだ分も含めて書かせる）。 */
  let carried = false;
  /** 区切りの始まりで、その区切りから新しい会話で読ませると決めたとき、そのときに渡し終えていたページの数。 */
  let turnover: { pages: number } | null = null;
  /** 記録をなぞっているか（再開したとき）。なぞった選択肢とやり直しの数と、記録と同じ所に出たと確かめたページの数。 */
  let replaying = from !== undefined;
  let replayed = 0;
  let replayedRetries = 0;
  /** 選択肢の所の控え（読んだ順。戻ると、それより後のものは捨てる）。 */
  const marks: Mark[] = [];
  /** バッドエンドのあと、戻った選択肢（出直した選択肢で使う）。 */
  let again: { mark: Mark; ending: ReadEnding } | null = null;
  /** 画面写真を添えているか（エージェントが受け取れない、撮れなかったら、文だけに戻す）と、いまの会話で最後に見せた舞台の番号。 */
  let looking = o.look !== undefined;
  let lastLook: number | null = null;

  /** バッドエンドのあと戻る選択肢の手がかり（地図があるときだけ。作るのは結末の種類が分かってから）。 */
  let guide: BackGuide | null = null;
  /** 指定エンディングモードで事前に解いたヘッドレス到達ルートと、現在の参照位置。 */
  let solvedRoute: SolvedRoute | null = null;
  let solvedCursor = 0;
  /** 同一箇所（file:line + 選択肢一覧）の誤答ループで既に試した番号（連続して戻ったときに同じ不正解を除外する）。 */
  let repeatSpot: { key: string; tried: Set<number> } | null = null;
  const reader: ReaderHost = new ReaderHost(
    { loadSource: o.loadSource, ...(o.loadData ? { loadData: o.loadData } : {}) },
    {
      begin: () => begin(),
      read: (pages) => read(pages),
      choose: (pages, options, at, same) => choose(pages, options, at, same),
    },
    { chunk: limits.chunk, idle: limits.idle, steps: limits.steps },
  );
  const runtime = new Runtime(reader, {
    ...o.runtime,
    onError: "continue",
    maxSteps: limits.maxSteps,
    onStep: (at) => {
      o.runtime.onStep?.(at);
      reader.step(at);
      guide?.step(at);
    },
  });
  reader.onLimit = () => runtime.stop();
  reader.where = () => runtime.at;
  // 記録をなぞっているあいだは舞台を控えない（なぞり終えたら、記録の舞台の控えの続きに足す）
  if (!replaying) reader.stageNow = () => runtime.state.stage;
  reader.endingOf = (name, args) => (runtime.registry.get(name)?.ends === true ? endingRef(args.ending, args.title, runtime.endingKinds) : null);
  if (from) {
    const target = from.pages.at(-1) ?? null;
    const afterLastChoice = from.choices.length > 0 ? from.pages.length - from.choices.at(-1)!.after : from.pages.length;
    const samePage = (a: ReadPage, b: ReadPage): boolean => {
      if (a.file !== b.file) return false;
      if (a.line === b.line) return true;
      const at = a.text.trim();
      const bt = b.text.trim();
      return at !== "" && at === bt;
    };
    reader.replayDone = (lastPage, count) => {
      if (replayed < from.choices.length || replayedRetries < from.retries.length) return false;
      if (!target) return count >= from.pages.length;
      if (!lastPage) return false;
      // 前の章でページ数が増減していた場合は、最後のページと同じファイル・行または本文で合わせる
      if (samePage(lastPage, target)) {
        const sinceChoice = from.choices.length > 0 ? count - replayedChoicePages : count;
        if (Math.abs(sinceChoice - afterLastChoice) <= Math.max(20, Math.ceil(afterLastChoice * 0.25))) return true;
      }
      // ページ数もファイルも一致していればその場で追いついたとみなす（本文の言い換えも許す）
      if (count === from.pages.length && lastPage.file === target.file) return true;
      return false;
    };
    reader.onCaughtUp = () => catchUp();
  }

  const live = () => {
    if (!replaying) o.onLive?.({ pages: reader.readPages, scenes: reader.scenes, reactions, choices, turns, handoffs, retries, memo: book.items, memoLog: book.log, pending });
  };
  /** 一時停止していれば再開か中止まで待つ。 */
  const checkPause = async (): Promise<void> => {
    if (o.signal?.aborted) throw new Cancelled();
    if (o.waitIfPaused) await o.waitIfPaused();
    if (o.signal?.aborted) throw new Cancelled();
  };
  /** 画面写真をやめて、文だけで続ける（一度だけ知らせる）。 */
  const stopLooking = (note: ReadScreenNote) => {
    if (!looking) return;
    looking = false;
    o.onScreenNote?.(note);
  };
  /** 読者の会話を開く（画面を見せるのに、エージェントが画像を受け取れなければ、文だけに戻す）。 */
  const openSession = async (): Promise<ReaderSession> => {
    const s = await o.open();
    if (looking && s.images !== true) stopLooking("agent");
    return s;
  };
  /**
   * 区切りに添える画面写真を撮る（画面を見せるときだけ）。choice は、選択肢が出たときの画面に使うページ（区切りの最後のページなら、その一枚を兼ねる）。
   * 撮れたページには seen を付けて知らせる。撮れなければ、文だけに戻し、撮れた分だけを添える。
   */
  const shots = async (pages: readonly ReadPage[], choice: ReadPage | null): Promise<{ files: PromptAttachment[]; note: string; choice: boolean }> => {
    const look = o.look;
    if (!looking || !look) return { files: [], note: "", choice: false };
    const exclude = o.screenExclude;
    const choicePage = choice && !exclude?.(choice) ? choice : null;
    // 会話を先に開く（再開したときは、ここで初めて開く）。画像を受け取れない会話なら、撮らずに文だけに戻す
    session ??= await openSession();
    if (!looking) return { files: [], note: "", choice: false };
    const want: { page: ReadPage; asPage: boolean; asChoice: boolean }[] = lookPages(pages, lastLook, choicePage?.scene !== undefined ? LOOK_PER_TURN - 1 : LOOK_PER_TURN, exclude).map((page) => ({ page, asPage: true, asChoice: false }));
    if (choicePage?.scene !== undefined) {
      const tail = want.at(-1);
      if (tail?.page === choicePage) tail.asChoice = true;
      else want.push({ page: choicePage, asPage: pages.at(-1) === choicePage, asChoice: true });
    }
    const taken: typeof want = [];
    const files: PromptAttachment[] = [];
    for (const x of want) {
      const scene = reader.scenes[x.page.scene!];
      if (!scene) continue;
      let jpeg: Uint8Array;
      try {
        jpeg = await look.shoot(stillOf(scene, x.page));
      } catch (e) {
        console.warn(`スクリーンショットを撮れないので、文だけで続けます: ${e instanceof Error ? e.message : String(e)}`);
        stopLooking("shot");
        break;
      }
      if (o.signal?.aborted) throw new Cancelled();
      taken.push(x);
      files.push({ name: `page-${x.page.n}.jpg`, kind: "image", mimeType: "image/jpeg", bytes: jpeg.byteLength, data: Buffer.from(jpeg).toString("base64") });
      lastLook = x.page.scene!;
    }
    if (taken.length === 0) return { files: [], note: "", choice: false };
    for (const x of taken) if (x.asPage) x.page.seen = true;
    live();
    return { files, note: lookNote(taken.map((x) => ({ page: x.page.n, ...(x.asChoice ? { choice: true } : {}) }))), choice: taken.some((x) => x.asChoice) };
  };
  /** 区切りを渡す（答えを待つあいだ、画面は「思考中」を出す）。 */
  const sending = (pages: readonly ReadPage[], choice: { file: string; line: number } | null, final = false) => {
    pending = { pages: [...pages], choice, ...(final ? { final: true as const } : {}) };
    live();
  };
  /**
   * 一回頼む。時間の上限を越えたときと、答えが流れはじめてから止まったとき（通信の詰まり）は止めて cancelled を返す。
   * 止めても会話が応えなければ（エージェントが終わっていた、固まった）、待たずに dead を返す。
   */
  const askOnce = (current: ReaderSession, text: string, files: readonly PromptAttachment[]): Promise<AskAttempt> =>
    new Promise<AskAttempt>((resolve) => {
      const ac = new AbortController();
      let settled = false;
      let stall: ReturnType<typeof setTimeout> | undefined;
      let grace: ReturnType<typeof setTimeout> | undefined;
      const finish = (r: AskAttempt) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(stall);
        clearTimeout(grace);
        o.signal?.removeEventListener("abort", stop);
        resolve(r);
      };
      const stop = () => {
        if (ac.signal.aborted) return;
        ac.abort();
        grace = setTimeout(() => finish({ text: "", reason: "dead" }), limits.grace);
      };
      // 字が届くたびに、止まったとみなすまでの時間を測り直す（流れはじめる前は、時間の上限だけで待つ）
      const moved = () => {
        clearTimeout(stall);
        stall = setTimeout(stop, limits.stall);
      };
      o.signal?.addEventListener("abort", stop);
      const timer = setTimeout(stop, limits.turn);
      current.ask(text, { signal: ac.signal, onProgress: moved, ...(files.length > 0 ? { attachments: files } : {}) }).then(finish, (e: unknown) => finish({ text: "", reason: "failed", error: e instanceof Error ? e.message : String(e) }));
    });
  /**
   * 新しい会話のはじめに付ける文（前の会話で読者が書き残したことと、そのあとに読んだページ。before のページより前の、答えたもの）。
   * resumed は、記録の続きから再開するとき。
   */
  const recall = (before: number, resumed: boolean): string => {
    const h = handoffs.at(-1);
    const read = reader.readPages.filter((p) => p.n > (h?.after ?? 0) && p.n < before && seen.has(p.n));
    // 直前のページから、字数の上限までさかのぼる
    let size = 0;
    let first = read.length;
    while (first > 0 && size + formatPages([read[first - 1]!]).length <= REJOIN_PAGES_MAX) size += formatPages([read[--first]!]).length;
    const handoffText = handoffs.length > 1 && h ? buildAccumulatedHandoff(handoffs, h.after) : undefined;
    const notes = book.text(MEMO_HANDOFF_CHARS);
    const text = [rejoinPrompt(h ?? null, read.slice(first), first > 0, resumed, handoffText), ...(notes ? [notes] : [])].join("\n\n");
    carried = h !== undefined || read.length > 0;
    talked = text.length;
    asked = 0;
    return text;
  };
  /** 応えなくなった会話を閉じ、新しい会話を開く（前の会話で読者が書き残したことと、そのあとに読んだページを、次の頼みの前に付ける）。 */
  const rejoin = async (): Promise<string> => {
    const old = session;
    session = null;
    // 応えない会話は待たずに閉じる（閉じるときの失敗は扱わない）
    void old?.close().catch(() => undefined);
    session = await openSession();
    return recall(pending?.pages[0]?.n ?? Number.POSITIVE_INFINITY, false);
  };
  /**
   * 答えが JSON として読めたかを数える。読めない答えが続いたら、読者がいない（エージェントの誤りの文が届いている）とみなして止める。
   * 読めないまま進めると、選択肢は先頭を選び続け、反応も残らないまま最後まで流れてしまう。ログインの誤りの文なら、すぐ止める。
   */
  let garbled = 0;
  const heard = (text: string): boolean => {
    const v = safeJson(text);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      garbled = 0;
      return true;
    }
    const head = text.replace(/\s+/g, " ").trim().slice(0, 160);
    const blocked = accessError(head);
    if (blocked) throw new Error(blocked);
    if (++garbled >= UNREADABLE_MAX) throw new Error(`読者の答えが ${garbled} 回続けて読めませんでした（${head || "空の答え"}）`);
    return false;
  };
  /**
   * 頼んで答えの文を返す。答えが止まったか届かなかったときは、少し待って頼み直す（はじめは同じ会話で、続けて届かなければ新しい会話で）。
   * 頼み直しても届かなければ、止まったときは Timeout、ほかは Error を投げる。files は添える画面写真（新しい会話で頼み直すときも添える）。
   */
  let totalAsks = 0;
  const checkAskBudget = () => {
    if (totalAsks >= limits.maxAsks) {
      throw new Error(`読者への問い合わせ回数が上限（${limits.maxAsks} 回）を超えたため停止しました`);
    }
  };
  const ask = async (prompt: string, files: readonly PromptAttachment[] = []): Promise<string> => {
    checkAskBudget();
    if (totalAsks > 0 && limits.turnGap > 0) {
      const jitter = Math.floor(Math.random() * (Math.ceil(limits.turnGap * 0.5) + 1));
      await pause(limits.turnGap + jitter, o.signal);
      await checkPause();
    }
    let text = prefix ? `${prefix}\n\n${prompt}` : prompt;
    prefix = null;
    // 再開したときは、記録をなぞり終えてから会話を開く（なぞる途中で記録とずれたら、エージェントを動かさない）
    session ??= await openSession();
    // 画像を受け取れない会話には添えない（撮る前に会話を開いて確かめているので、ふつうは落とさない）
    let attach = session.images === true ? files : [];
    for (let attempt = 0; ; attempt++) {
      if (o.signal?.aborted) throw new Cancelled();
      const current = session;
      if (!current) throw new Error("読者の会話が開いていません");
      // 読書メモの道具を渡せた会話では、頼む前にメモをファイルへ書き、はじめの頼みに道具の案内を付ける
      const tools = current.tools === true && o.memoFile !== undefined;
      if (tools) book.writeFile(o.memoFile!, reader.readPages.length);
      const first = tools && !noted.has(current);
      if (first) noted.add(current);
      totalAsks++;
      const r = await askOnce(current, first ? `${MEMO_TOOLS_NOTE}\n\n${text}` : text, attach);
      if (first && r.reason !== "done") noted.delete(current);
      if (o.signal?.aborted) throw new Cancelled();
      if (r.reason === "done") {
        talked += text.length + r.text.length + LOOK_TALK * attach.length;
        asked++;
        // 読める答えが届いた回だけ道具による書き換えを受け取る。
        if (heard(r.text) && tools) book.readBack(o.memoFile!);
        return r.text;
      }
      // ログインが切れた、要るときは、頼み直しても届かないので止める
      const blocked = r.reason === "failed" && r.error ? accessError(r.error) : null;
      if (blocked) throw new Error(blocked);
      const stuck = r.reason === "cancelled" || r.reason === "dead";
      if (!(stuck || r.reason === "failed") || attempt >= limits.retries) {
        if (stuck) throw new Timeout(attempt > 0 ? `読者の答えが届きませんでした（${attempt + 1} 回頼み、どれも途中で止まりました）` : `読者の答えが ${Math.round(limits.turn / 60_000)} 分のうちに届きませんでした`);
        throw new Error(r.error ?? `読者の答えが届きませんでした（${r.reason}）`);
      }
      checkAskBudget();
      console.warn(`読者の答えが届かないので頼み直します（${attempt + 1} 回目、${r.reason}${r.error ? `: ${r.error}` : ""}）`);
      await pause(limits.retryWait * (attempt + 1), o.signal);
      await checkPause();
      if (r.reason === "dead" || attempt > 0) {
        text = `${await rejoin()}\n\n${prompt}`;
        // 新しい会話にも、同じ画面写真を添える（受け取れない会話には添えない）
        attach = session?.images === true ? files : [];
      } else {
        // 同じ会話に、途切れたことを知らせて答え直させる（頼みの文と画面写真は会話に残っている）
        talked += text.length + LOOK_TALK * attach.length;
        text = retryPrompt();
        attach = [];
      }
    }
  };
  const place = (r: Reaction): PlacedReaction | null => {
    const p = reader.readPages[r.page - 1];
    return p ? { ...r, file: p.file, line: p.line } : null;
  };
  /** 区切りの答えを残す（反応と、区切りの見出し）。 */
  const keep = (pages: readonly ReadPage[], answer: { reactions: Reaction[]; interest: number | null; memo?: Record<string, unknown> } | null) => {
    for (const r of answer?.reactions ?? []) {
      const placed = place(r);
      if (placed) reactions.push(placed);
    }
    // 読書メモに書き足す（書いた区切りの最後のページで）
    const at = pages.at(-1)?.n ?? reader.readPages.length;
    if (answer?.memo) book.applyAnswer(at, answer.memo);
    const before = turns.at(-1)?.to ?? 0;
    turns.push({ from: pages[0]?.n ?? before + 1, to: pages.at(-1)?.n ?? before, interest: answer?.interest ?? null, ...(answer ? {} : { unread: true }) });
  };

  // 読者の失敗（止めた、答えが届かない）は、実行器へ投げずに覚えて止める（実行器が命令の失敗として流して先へ進まないように）
  let failure: unknown = null;
  const guard = async <T>(fallback: T, work: () => Promise<T>): Promise<T> => {
    if (failure !== null) return fallback;
    try {
      return await work();
    } catch (e) {
      failure = e;
      runtime.stop();
      return fallback;
    }
  };

  /** 区切りの始まり。いまの会話で渡した字数が目安を超えていれば、この区切りから新しい会話で読ませる。 */
  function begin(): boolean {
    if (failure !== null || replaying || asked === 0 || talked < limits.talk) return false;
    turnover = { pages: seen.size };
    return true;
  }

  /** 会話を引き継ぐ。前の会話にここまでのことを書かせて閉じ、新しい会話を開いて、蓄積された読書ノートの引き継ぎを先頭に渡す。 */
  async function handOver(t: { pages: number }): Promise<void> {
    pending = { pages: [], choice: null, handoff: true };
    live();
    const h = parseSummary(await ask(summaryPrompt(carried)), seen) ?? NO_HANDOFF;
    handoffs.push({ ...h, after: t.pages, choices: choices.length });
    const notes = book.text(MEMO_HANDOFF_CHARS);
    prefix = [handoffs.length > 1 ? buildAccumulatedHandoff(handoffs, t.pages) : handoffPrompt(h, t.pages), ...(notes ? [notes] : [])].join("\n\n");
    const old = session;
    session = null;
    // 閉じるときの失敗（もう終わっていた）は扱わない
    await old?.close().catch(() => undefined);
    session = await openSession();
    carried = true;
    talked = 0;
    asked = 0;
    // 新しい会話には、はじめの区切りで、いまの画面を見せる
    lastLook = null;
  }

  /** 最後の選択肢をなぞり終えたときのページ数（前の章でページ数が増減したとき、再開地点の照合に使う）。 */
  let replayedChoicePages = 0;

  /**
   * 記録をなぞり終えた（記録のページの次を出す、記録より先の選択肢が出た、作品が終わった）。記録の選択肢とやり直しを全部なぞれていなければ、ずれたとして止める。
   * なぞったページを記録のページに置き換え、新しい会話のはじめに、前の会話で書き残したことと直前に読んだページを渡す。
   */
  function catchUp(ended = false): void {
    if (!replaying || !from || failure !== null) return;
    try {
      if (replayed < from.choices.length) throw new Diverged(`${from.choices[replayed]!.file}.lim ${from.choices[replayed]!.line} 行の選択肢まで進めません`);
      if (replayedRetries < from.retries.length) throw new Diverged("記録で選択肢に戻った所まで進めません");
      const last = from.pages.at(-1);
      const cur = reader.readPages.at(-1);
      if (last && (!cur || cur.file !== last.file)) throw new Diverged(`記録の ${from.pages.length} ページまで進めません`);
    } catch (e) {
      failure = e;
      runtime.stop();
      return;
    }
    replaying = false;
    reader.replayDone = null;
    reader.rebase(from.pages, from.scenes);
    reader.stageNow = () => runtime.state.stage;
    prefix = recall(Number.POSITIVE_INFINITY, true);
    o.onCaughtUp?.(ended);
    live();
  }

  /** 選択肢の所の控えを取る（セーブを取れなければ、この選択肢には戻らない）。 */
  function markAt(at: { file: string; line: number } | null, options: ReadOption[], same: string | null, before: number): Omit<Mark, "choice" | "tried"> | null {
    try {
      return { save: runtime.save(), host: reader.mark(), at, before, options, same: same !== null, ...(guide ? { step: guide.stamp() } : {}) };
    } catch (e) {
      // セーブを取れなくても（プラグインの状態が読めないなど）、読み通しは続ける（この選択肢からはやり直せないだけ）
      console.warn(e);
      return null;
    }
  }

  /** 選んだあと、選択肢の所の控えを覚える（戻ってきた選択肢なら、選んだものを足す）。choice は、記録の選択肢の番号。 */
  function settle(mark: Omit<Mark, "choice" | "tried"> | null, back: Mark | null, picked: number, choice: number): void {
    if (back) {
      back.tried.add(picked);
      back.choice = choice;
    } else if (mark) marks.push({ ...mark, choice, tried: new Set([picked]) });
  }

  function read(pages: ReadPage[]): Promise<void> {
    return guard(undefined, async () => {
      // 記録をなぞっているあいだは聞かない（答えは記録にある）
      if (replaying) return;
      await checkPause();
      const t = turnover;
      turnover = null;
      if (t) await handOver(t);
      await checkPause();
      for (const p of pages) seen.add(p.n);
      const sent = new Set(pages.map((p) => p.n));
      sending(pages, null);
      const look = await shots(pages, null);
      keep(pages, parseTurn(await ask(withLook(readPrompt(pages), look.note), look.files), sent, seen));
      pending = null;
      live();
    });
  }

  function choose(pages: ReadPage[], options: ReadOption[], at: { file: string; line: number } | null, same: string | null): Promise<number | null> {
    return guard<number | null>(null, async () => {
      const back = again;
      again = null;
      // 同一箇所の誤答ループ検出（goal モードで同じ file:line と同じ選択肢に連続で戻された場合、直前に試した不正解を自動で除外する）
      const spotKey = at ? `${at.file}:${at.line}\0${options.map((x) => x.text).join("\0")}` : null;
      const loopedTried = !back && mode === "goal" && spotKey !== null && repeatSpot?.key === spotKey ? repeatSpot.tried : null;
      // 戻ってきた選択肢では、前に選んだものを選べなくする（誤答ループで既に試した番号も除外）
      const shown = options.map((x, i) => (back?.mark.tried.has(i) || loopedTried?.has(i) ? { ...x, tried: true as const } : x));
      // 全部 tried になってしまったら（誤答ループで一巡したなど）ループ側の除外だけ外す
      const hasOpen = shown.some((x) => !x.locked && !x.tried);
      const effectiveShown = hasOpen ? shown : back ? options.map((x, i) => (back.mark.tried.has(i) ? { ...x, tried: true as const } : x)) : options;
      const mark = back ? null : markAt(at, options, same, pages.at(-1)?.n ?? reader.readPages.length);
      if (replaying && from) {
        const c = from.choices[replayed];
        if (c) {
          // 記録の選び方で進める（同じファイルで同じ数の選択肢が出て、記録で選んだものが選べること。行番号や前の章のページ数のずれは許す）
          if (c.file !== (at?.file ?? "") || c.options.length !== effectiveShown.length || effectiveShown[c.picked]?.locked || effectiveShown[c.picked]?.tried) {
            throw new Diverged(`${c.file}.lim ${c.line} 行の選択肢から、記録と合いません`);
          }
          settle(mark, back?.mark ?? null, c.picked, replayed);
          replayed++;
          if (replayed === from.choices.length) replayedChoicePages = reader.readPages.length;
          return c.picked;
        }
        // 記録より先の選択肢。ここから読者に聞く（渡すページは、記録のページの次から）
        catchUp();
        if (failure !== null) return null;
        pages = pages.filter((p) => p.n > from.pages.length);
      }
      await checkPause();
      // 指定エンディングモード: 事前に解いたルートがあり、この選択肢が誘導対象なら自動選択する
      if (!back && solvedRoute && at) {
        let matchIdx = -1;
        const cur = solvedRoute.steps[solvedCursor];
        if (cur && cur.file === at.file && cur.line === at.line && cur.options.length === options.length) {
          matchIdx = solvedCursor;
        } else {
          // hybrid モードで自由選択を挟んだ後でも、合流先で再同期する
          for (let i = solvedCursor; i < solvedRoute.steps.length; i++) {
            const s = solvedRoute.steps[i]!;
            if (s.file === at.file && s.line === at.line && s.options.length === options.length) {
              matchIdx = i;
              break;
            }
          }
        }
        if (matchIdx >= 0) {
          const step = solvedRoute.steps[matchIdx]!;
          const shouldGuide = goalStrategy === "fixed" || step.essential;
          if (shouldGuide && !effectiveShown[step.picked]?.locked && !effectiveShown[step.picked]?.tried) {
            // 直前までのページがあれば先に LLM へ読ませて感想・反応を取る
            if (pages.length > 0) await read(pages);
            if (failure !== null) return null;
            solvedCursor = matchIdx + 1;
            repeatSpot = null;
            settle(mark, null, step.picked, choices.length);
            choices.push({
              after: pages.at(-1)?.n ?? reader.readPages.length,
              file: at.file,
              line: at.line,
              options: options.map((x) => x.text),
              picked: step.picked,
              reason: "",
              guided: true,
              ...(same ? { same } : {}),
            });
            live();
            return step.picked;
          }
          // hybrid で LLM に自由に選ばせる場合もカーソルは進めておく
          solvedCursor = matchIdx + 1;
        }
      }
      const t = turnover;
      turnover = null;
      if (t) await handOver(t);
      await checkPause();
      for (const p of pages) seen.add(p.n);
      const sent = new Set(pages.map((p) => p.n));
      sending(pages, at);
      // 選択肢が出る直前の画面は、区切りの最後のページ（バッドエンドから戻ったときは、その選択肢がはじめに出たときの直前のページ）の画面
      const before = back ? reader.readPages[back.mark.before - 1] : (pages.at(-1) ?? reader.readPages.at(-1));
      const look = await shots(pages, before ?? null);
      // 同じ場所の選択肢で前に選んだもの（やり直しでなく、問いが出直したときに知らせる）と、読書メモ
      // 並びがまったく同じ選択肢の回だけを拾う（同じ行で何人も続けて選ぶ問いの、前の人を「前に選んだもの」にしない）。試した順に、新しいものから数件
      const alike = (c: ReadChoice) => at !== null && c.file === at.file && c.line === at.line && c.options.length === options.length && c.options.every((t, i) => t === options[i]!.text);
      const earlier = [...new Set(choices.filter(alike).map((c) => c.options[c.picked] ?? ""))].filter((t) => t !== "").slice(-EARLIER_MAX);
      const extra = { memo: book.text(MEMO_CHOICE_CHARS, session?.tools === true), before: earlier };
      let answer = parseChoice(await ask(withLook(choosePrompt(pages, effectiveShown, back ? { ...(back.ending.title ? { title: back.ending.title } : {}), ...(back.ending.missed ? { missed: true } : {}) } : undefined, extra), look.note), look.files), sent, seen, effectiveShown);
      keep(pages, answer);
      if (!answer || answer.pick === null) answer = parseChoice(await ask(chooseAgainPrompt(effectiveShown)), new Set(), seen, effectiveShown);
      const allowed = effectiveShown.findIndex((x) => !x.locked && !x.tried);
      const picked = answer?.pick ?? (allowed >= 0 ? allowed : null);
      pending = null;
      if (picked === null) {
        live();
        return null;
      }
      if (spotKey !== null) {
        if (repeatSpot?.key === spotKey) repeatSpot.tried.add(picked);
        else repeatSpot = { key: spotKey, tried: new Set([picked]) };
      } else {
        repeatSpot = null;
      }
      settle(mark, back?.mark ?? null, picked, choices.length);
      choices.push({ after: pages.at(-1)?.n ?? reader.readPages.length, file: at?.file ?? "", line: at?.line ?? 0, options: options.map((x) => x.text), picked, reason: answer?.pick == null ? "" : answer.reason, ...(answer?.pick == null ? { fallback: true } : {}), ...(same ? { same } : {}), ...(look.choice ? { seen: true as const } : {}) });
      live();
      return picked;
    });
  }

  /** 結末が、選択肢からやり直すもの（避けるエンディング）に当たるか。 */
  const isBad = (ref: { kind: string; title?: string; legacy?: string }) => avoid.some((q) => endingMatches(ref, q, runtime.endingKinds));
  // 目指すエンディングの場面（地図に無ければ使わない）
  const goalNode = o.goal && o.map ? (o.map.nodes.find((n) => n.id === o.goal) ?? null) : null;
  if (o.goal && o.map && !goalNode) console.warn(`目指すエンディングの場面 ${o.goal} が地図に無いので、使いません`);
  const goal = o.goal && (goalNode || !o.map) ? o.goal : null;
  const mode: PlaytestMode = o.mode ?? (goal ? "goal" : "blind");
  const goalStrategy: PlaytestGoalStrategy = o.goalStrategy ?? "fixed";
  const maxRetries = o.maxRetries !== undefined ? Math.max(0, Math.min(PLAYTEST_MAX_RETRIES_LIMIT, Math.floor(o.maxRetries))) : PLAYTEST_DEFAULT_MAX_RETRIES;
  /** 結末が起きた所が、目指すエンディングの場面か。 */
  const atGoal = (at: { file: string; line: number } | null): boolean => {
    if (!goal) return true;
    if (!at) return false;
    if (!goalNode) return at.file === goal.split("#")[0];
    return at.file === goalNode.file && at.line >= goalNode.line && at.line <= goalNode.end;
  };
  guide = o.map ? backGuide(o.map, (ending, scene) => (goal ? scene !== goal : ending !== undefined && isBad(ending)), o.sources) : null;

  /**
   * バッドエンドのあと戻る選択肢（読んだ順の最後から、まだ選んでいない、選べる選択肢のあるもの）。どれを選んでも同じ所へ進む選択肢には戻らない。
   * 無ければ null（そのバッドエンドで終える）。
   */
  function backTo(): Mark | null {
    const open = marks.filter((m) => !m.same && m.options.some((x, j) => !x.locked && !m.tried.has(j)));
    // 記録のやり直しをなぞっているあいだは、記録と同じ選択肢へ戻る（決め方が変わっても、前の記録から再開できる）
    const recorded = replaying && from ? from.retries[replayedRetries] : undefined;
    if (recorded) {
      const same = open.find((m) => m.choice === recorded.back);
      if (same) return same;
    }
    // 地図から、罠へ分かれた選択肢が分かれば、そこへ戻る（無ければ一番新しい選択肢）
    if (!guide) return open.at(-1) ?? null;
    let now: SaveData | null = null;
    try {
      now = runtime.save();
    } catch {
      // 終わった所のセーブが取れなければ、最後の区間は比べない
    }
    return guide.pick(open, marks, now) ?? open.at(-1) ?? null;
  }

  /** 終わった結末（最後の出来事がプレイを終える命令だったとき）。 */
  const endingNow = (): ReadEnding | null => {
    const e = reader.ending;
    if (!e) return null;
    // 目指すエンディングを決めたときは、その場面の結末だけがよい結末（避けるエンディングの指定によらない）
    const missed = goal !== null && !atGoal(e.at);
    const bad = goal !== null ? missed : isBad(e.ref);
    return { kind: e.ref.kind, ...(e.ref.title ? { title: e.ref.title } : {}), ...(bad ? { bad: true as const } : {}), ...(missed ? { missed: true as const } : {}) };
  };

  const result = (status: ReadThroughResult["status"], final: FinalAnswer | null, error?: unknown, ending: ReadEnding | null = null): ReadThroughResult => ({
    status,
    ...(status === "loop" && reader.loopAt ? { loop: { ...reader.loopAt } } : {}),
    ...(error !== undefined ? { error: error instanceof Error ? error.message : String(error) } : {}),
    ...(error instanceof Timeout ? { timeout: true as const } : {}),
    pages: reader.readPages,
    scenes: reader.scenes,
    reactions,
    choices,
    turns,
    handoffs,
    retries,
    memo: book.items,
    memoLog: book.log,
    ending,
    ...(from ? { caughtUp: !replaying } : {}),
    final,
    ms: Date.now() - began,
  });

  const abort = () => runtime.stop();
  o.signal?.addEventListener("abort", abort);
  try {
    // 再開するときは、記録をなぞり終えてから会話を開く（ask）
    if (!from) {
      try {
        session = await openSession();
      } catch (e) {
        // エージェントが見つからない、相談に使えない（CLI）、起動できない
        return result("failed", null, e);
      }
    }
    // 指定エンディングモード（mode === "goal"）では、先にヘッドレス探索で到達ルートを解決する
    if (o.mode === "goal" && goal !== null && !from) {
      solvedRoute = await solveGoalRoute({
        loadSource: o.loadSource,
        ...(o.loadData ? { loadData: o.loadData } : {}),
        runtime: o.runtime,
        start: o.start,
        goal,
        ...(o.map ? { map: o.map } : {}),
        ...(o.sources ? { sources: o.sources } : {}),
        ...(o.signal ? { signal: o.signal } : {}),
      });
      solvedCursor = 0;
    }
    if (o.signal?.aborted) return result("cancelled", null);
    let run: RunResult | null = null;
    try {
      run = await runtime.start(o.start);
      // バッドエンドになったら、選択肢のセーブを読み込んで選び直す（戻る選択肢が無くなるか、やり直し上限に達するまで）
      for (;;) {
        if (failure !== null || o.signal?.aborted || run.reason !== "stopped" || reader.stoppedBy) break;
        const ending = endingNow();
        if (!ending?.bad) break;
        // 記録をなぞっていないとき、初見モードの上限回数に達していれば、ここで終了（詰まりとして記録）
        if (!replaying && mode === "blind" && retries.length >= maxRetries) break;
        // 選択肢のセーブを読み込んだのに、その選択肢が出直さないまま、またバッドエンドになったら（戻っても選び直せない）、その選択肢にはもう戻らない
        if (again) {
          for (let j = 0; j < again.mark.options.length; j++) again.mark.tried.add(j);
          again = null;
        }
        const back = backTo();
        if (!back) break;
        repeatSpot = null;
        const entry: ReadRetry = { after: reader.readPages.length, choices: replaying ? replayed : choices.length, ending, at: reader.ending?.at ? { ...reader.ending.at } : null, back: back.choice };
        if (replaying && from) {
          const recorded = from.retries[replayedRetries];
          if (recorded) {
            // 記録のやり直しをなぞる（同じ選択肢へ戻ること。前の章のページ数ずれは許す）
            if (recorded.back !== back.choice) throw new Diverged("記録で選択肢に戻った所から、記録と合いません");
            replayedRetries++;
          } else {
            // 記録はこのバッドエンドで終わっている。ここから読者に聞く（バッドエンドまでのページは、記録で答えている）
            catchUp();
            if (failure !== null) break;
            retries.push(entry);
          }
        } else retries.push(entry);
        marks.length = marks.indexOf(back) + 1;
        guide?.back(back);
        reader.rewind(back.host);
        again = { mark: back, ending };
        live();
        run = await runtime.load(back.save, { system: runtime.system });
      }
    } catch (e) {
      failure ??= e;
    }
    pending = null;
    if (failure instanceof Cancelled || o.signal?.aborted) return result("cancelled", null);
    if (failure !== null) return result("failed", null, failure);
    if (run?.reason === "error") return result("failed", null, new Error(run.message));
    // 命令の数の上限まで進んだのも、同じ所を繰り返していたものとする（止めた所は、そのときの行）
    if (run?.reason === "max-steps" && !reader.stoppedBy) {
      reader.stoppedBy = "loop";
      reader.loopAt = runtime.at;
    }
    // 記録の終わりまでなぞって、作品も終わった（記録が最後まで読んで感想を聞いたものなら、聞くことは無い）
    const settled = replaying && from?.ended === true;
    catchUp(settled);
    if (failure !== null) return result("failed", null, failure);
    // 作品が自分で止まったとき（表示する選択肢が無い、選べる選択肢が無い）は、その先を読めないので最後までとする
    const looped = reader.stoppedBy === "loop";
    const ending = looped ? null : endingNow();
    if (settled) return result(looped ? "loop" : "done", null, undefined, ending);
    try {
      await checkPause();
      // 最後の感想は、いまの会話で聞く（最後の区切りの前で引き継ぐと決めていても、ここまでを読んだ会話のほうが答えられる）
      turnover = null;
      const rest = reader.take();
      for (const p of rest) seen.add(p.n);
      const sent = new Set(rest.map((p) => p.n));
      sending(rest, null, true);
      const look = await shots(rest, null);
      const final = parseFinal(await ask(withLook(finalPrompt(rest, looped ? "stop" : ending?.bad ? "bad" : "end", ending?.title, ending?.missed), look.note), look.files), sent, seen);
      // 感想の答えにも反応があれば残す（ページを渡していなければ、区切りの見出しは足さない）
      if (rest.length > 0 || (final?.reactions.length ?? 0) > 0) keep(rest, final);
      pending = null;
      live();
      return result(looped ? "loop" : "done", final, undefined, ending);
    } catch (e) {
      pending = null;
      if (e instanceof Cancelled || o.signal?.aborted) return result("cancelled", null);
      return result("failed", null, e);
    }
  } finally {
    o.signal?.removeEventListener("abort", abort);
    const last = session as ReaderSession | null;
    session = null;
    // 閉じるときの失敗（もう終わっていた）は扱わない
    await last?.close().catch(() => undefined);
  }
}
