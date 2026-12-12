import { providerStopReason, type AgentCapabilities, type AgentDefinition, type CharacterAsk, type ConsultActionId, type ConsultFailure, type ConsultInfo, type ConsultIssue, type ConsultPhase, type ConsultResult, type ConsultSession, type ConsultSource, type PromptAttachment, type TaskManager, type TaskRecord } from "@liminalia/agents";
import { CONSULT_REPLACE_ONLY, REHEARSAL_CAST_MAX, REHEARSAL_SEPARATE_MAX, threadOf, type RehearsalCast, type RehearsalLine, type RehearsalMode } from "@liminalia/editor/agent-types";
import { isPlaceTarget, primaryTarget, type TaskTargetItem } from "@liminalia/editor/agent-targets";
import { createHash } from "node:crypto";
import { join, relative, sep } from "node:path";
import { CONSULT_BUSY, CONSULT_NEEDS_LINES, CONSULT_ONE_RANGE, CHARACTER_EMPTY_ANSWER, CHARACTER_NEEDS_QUESTION, CHARACTER_SLOW_ROUTE, CHARACTER_UNREACHABLE, REHEARSAL_REQUEST, REHEARSAL_SEPARATE_LIMIT, REHEARSAL_SPEAKERS, REHEARSAL_THREAD, characterMissing, selectionError } from "../consult-request.ts";
import { characterBrief, characterInstructions, characterResult, reaches, type CharacterSource } from "../character/ask.ts";
import { createMemoryTool, storyOverflowsBudget, type MemoryToolHandle } from "../character/memory.ts";
import { CHARACTER_BUDGET, characterQuestion, ROUTE_BUDGET_MS, type CharacterTurn } from "../character/prompt.ts";
import { rehearsalCharacterInstructions, rehearsalInstructions, rehearsalPrompt, rehearsalResult, rehearsalResultFromLines, rehearsalSpeech, rehearsalStory, rehearsalTurnPrompt } from "../character/rehearsal.ts";
import { StudioError } from "../workspace.ts";
import { checkExpansion, checkProofread, extractLim, lineKind, lintProposal, safeJson, withoutFence } from "../../model/lim-lines.ts";
import type { ConsultProject } from "./project.ts";
import { ACTION_LABELS, buildContext, commandGuide, commandsIn, consultInstructions, makePrompt, rangesSection, reviewPrompt, stagingCommandGuide, type Context } from "./prompt.ts";

/**
 * 相談（読み取りだけの AI への頼み）。作業コピーを作らず、答えの文だけを受け取り、依頼と同じ記録（TaskRecord。stage が consult）に載せる。
 * 公式プラグイン「AI 相談」の機能（8 つの決まった操作と自由な相談、案の校閲、正本の資料の渡し方、やりたいことからコマンド）を本体へ移したもの
 * （docs/design/ai-mode.md の第 3 章と第 6 章）。エージェントは @liminalia/agents の startConsult で、空のフォルダで動かす。
 *
 * 進み具合は、記録の consult.phase と、返事の断片（message の出来事）で画面に見せる。終われば、結果を consult.result に入れ、
 * 返事の断片は、前の版の画面でも読めるよう、答えの文を最後の返事として一つだけ残す（記録の互換。test/records.test.ts）。
 * 案は、かならず校閲（案の自己点検）を通してから出す。通らなければ、点検していない案を出さずに失敗にする。
 */

export interface ConsultHost {
  manager(): Pick<TaskManager, "start" | "list" | "push" | "touch" | "setCanceler">;
  /** 相談の会話を開く（エージェントの定義の確認と、選んだ項目の確かめを含む）。 */
  open(agent: string, o: { instructions: string; options?: Record<string, string>; mcp?: { name: string; script: string; args: string[]; tools: readonly string[] } }): Promise<ConsultSession>;
  /** 読み込み済みのプロジェクト。 */
  project(): Promise<ConsultProject>;
  /** プロジェクトの指示と、正本の資料の一覧（制作画面の共有するデータ）。 */
  settings(): { instructions: string; references: readonly string[] };
  /** キャラクターに聞くの材料（メモ、台詞、話の範囲までの話）。無ければ、キャラクターに聞くを断る。 */
  character?(): Promise<CharacterSource>;
}

/** 頼むエージェントと、選んだ項目（agents.resolvePicks が確かめたもの）。 */
export interface ConsultPick {
  def: AgentDefinition;
  options?: Record<string, string>;
  /** 画面に出す、選んだ項目の名前（例: Sonnet、high）。 */
  label?: string;
}

export interface ConsultRequest {
  mode: "chat" | "action";
  action?: ConsultActionId;
  message?: string;
  instruction?: string;
  /** 選んだ行。三つとも無ければ、行の範囲なしの相談（自由な相談だけ。答えの文だけを受け取る）。 */
  file?: string;
  from?: number;
  to?: number;
  thread?: string;
  blind?: boolean;
  /** 選んだ行の前後に渡す行数（consult-request.ts）。 */
  around?: number;
  /** 渡す正本の資料の選び（設定の資料のうち、渡すもの）。 */
  references?: readonly string[];
  /**
   * 対象の並び（開発サーバーが確かめたもの。../agent-targets.ts）。記録に残し、追加の相談が同じ対象を送り直す。
   * 行の範囲（lines。選んだ行の本文つき）が入っているのは、行の範囲を二つ以上選んだ相談だけ（file、from、to は無い。答えは文だけ）。
   */
  targets?: readonly TaskTargetItem[];
  /** プロジェクトの外から添えた添付ファイル（テキストと画像のみ）。 */
  attachments?: readonly PromptAttachment[];
  /** キャラクターに聞く（mode は chat。file、from、to は聞いた行で、問いに引用する）。 */
  character?: CharacterAsk;
  rehearsal?: readonly string[];
  rehearsalMode?: RehearsalMode;
  /** キャラ別 AI モードでのキャラクター ID ごとの担当エージェント（省略時は picks[0]）。 */
  rehearsalAgents?: Readonly<Record<string, ConsultPick>>;
  picks: readonly ConsultPick[];
}

/** 時間と数の上限。 */
export interface ConsultLimits {
  /** 一回の相談（案と、その自己点検を合わせて）の上限（ミリ秒）。 */
  run: number;
  /** 自己点検の上限。 */
  review: number;
  /** 続けて相談する会話を、使わないまま置いておく時間。 */
  idle: number;
  /** 置いておく会話の数。 */
  live: number;
}

export const LIMITS: ConsultLimits = { run: 5 * 60_000, review: 60_000, idle: 10 * 60_000, live: 4 };

const CAPABILITIES: AgentCapabilities = { streaming: true, cancel: true, approvals: false, followUp: false, mcp: false, toolEvents: false };
const ACTIVE = new Set(["preparing", "running", "waiting", "checking"]);

/** 止められた。 */
class CancelledError extends Error {}

/** 前置きのハッシュ（置いてある会話の前置きと同じかを見る）。 */
const briefHash = (text: string): string => createHash("sha256").update(text).digest("hex");

/** 画面が自分の言葉で出せる失敗（理由の文は、画面が使えないときのもの）。 */
class ConsultFailureError extends Error {
  constructor(
    message: string,
    readonly failure: ConsultFailure,
  ) {
    super(message);
  }
}

/** 置いておく会話（続けて相談するとき、同じエージェントの会話を使う）。 */
interface Live {
  session: ConsultSession;
  thread: string;
  busy: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  /** このセッションに同期済みの頼みの組（group ID）。別エージェントのターンとの差分同期に使う。 */
  syncedGroups: Set<string>;
  /** キャラクターに聞くの会話を起こしたときの、シナリオの版と前置きのハッシュ（シナリオが変わったら、前置きが同じかを見直す）。 */
  brief?: { rev: number; hash: string };
  /** セッションに紐付けた一時ファイル（過去記憶 MCP など）の後片付け。 */
  cleanup?: () => void;
}

/** 一つの頼みの、組の中で同じ材料。 */
interface Job {
  kind?: undefined;
  req: Omit<ConsultRequest, "picks">;
  project: ConsultProject;
  context: Context;
  instructions: string;
  /** 案を入れる動き（置き換えるか、選んだ行の後ろに追加するか）。案のチェックの当て方を決める。 */
  how: "replace" | "insert";
  /** 行の範囲を二つ以上選んだ相談か（答えは文だけ）。 */
  many: boolean;
  /** プロジェクトの外から添えた添付ファイル（初回の問い合わせだけに渡す）。 */
  attachments?: readonly PromptAttachment[];
}

/** キャラクターに聞くの、組の中で同じ材料。前置き（話の範囲までの話）は、会話を新しく起こすときに作る。 */
interface CharacterJob {
  kind: "character";
  req: { mode: "chat"; message: string };
  ask: CharacterAsk;
  /** 呼ぶ名前（表示名か、キャラクター ID）と、答えから取り除く名前（表示名と話者名）。 */
  name: string;
  names: string[];
  display?: string;
  /** 聞いた行（問いに引用する）。 */
  shown?: { file: string; from: number; to: number; text: string };
  project: ConsultProject;
  src: CharacterSource;
}

interface RehearsalJob {
  kind: "rehearsal";
  mode: RehearsalMode;
  req: { mode: "chat"; message: string };
  cast: RehearsalCast[];
  source: ConsultSource;
  src: CharacterSource;
}

const SEPARATE_REHEARSAL_ROUNDS = 2;

type ConsultJob = Job | CharacterJob | RehearsalJob;

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sameOptions = (a: Record<string, string> | undefined, b: Record<string, string> | undefined): boolean =>
  JSON.stringify(Object.entries(a ?? {}).sort()) === JSON.stringify(Object.entries(b ?? {}).sort());

/** 答えを、前の版の画面と記録の読み手が読める一つの文にする（説明、シナリオの案、指摘）。 */
export function displayText(result: ConsultResult): string {
  const parts = [result.text.trim()];
  if (result.kind === "lim" && result.lim) parts.push(`\`\`\`lim\n${result.lim}\n\`\`\``);
  if (result.kind === "issues") for (const i of result.issues) parts.push(`- ${i.line ? `${i.line} 行目 ` : ""}${i.title}: ${i.detail}`);
  return parts.filter(Boolean).join("\n\n");
}

/** 整合性チェックの指摘を、形の合うものだけにする（AI の答えは信用しない）。 */
function cleanIssues(raw: unknown[]): ConsultIssue[] {
  return raw.flatMap((v): ConsultIssue[] => {
    const i = v as Partial<Record<keyof ConsultIssue, unknown>> | null;
    if (!i || typeof i !== "object" || typeof i.title !== "string") return [];
    const severity = i.severity === "error" || i.severity === "warning" ? i.severity : "info";
    return [{ severity, line: typeof i.line === "number" && Number.isInteger(i.line) && i.line >= 1 ? i.line : null, title: i.title, detail: typeof i.detail === "string" ? i.detail : "" }];
  });
}

export class ConsultService {
  private readonly live = new Map<string, Live>();
  /** 届くかの確かめの覚え（シナリオの版と行 → 届くか）。 */
  private readonly reached = new Map<string, boolean>();
  /** 動いている確かめ（一本だけ）。 */
  private reaching: { key: string; ctl: AbortController; done: Promise<boolean> } | null = null;

  constructor(
    private readonly host: ConsultHost,
    private readonly limits: ConsultLimits = LIMITS,
  ) {}

  /** 頼む。picks の数だけ相談の記録を作って動かし（待たずに）、記録を返す。頼みの誤りは 400、前の返事が終わっていなければ 409。 */
  async start(req: ConsultRequest): Promise<TaskRecord[]> {
    if (req.rehearsal) return this.startRehearsal(req, req.rehearsal);
    if (req.thread && this.host.manager().list().some((t) => threadOf(t) === req.thread && t.consult?.rehearsal)) {
      throw new StudioError(409, REHEARSAL_THREAD);
    }
    // キャラクターに聞くは、選んだ行の周りの本文や正本の資料を渡さないので、文脈を作る前に分ける
    if (req.character) return this.startCharacter(req, req.character);
    const manager = this.host.manager();
    const project = await this.host.project();
    // 行の範囲なしの相談（素材、画面パーツなど、シナリオの行でないものについて）は、シナリオを読まない
    const ranged = req.file !== undefined;
    if (!ranged && req.mode === "action") throw new StudioError(400, CONSULT_NEEDS_LINES);
    // 対象の並びの中の、行の範囲とシーン。file、from、to を送ったうえに並べられるのは、その範囲を表す一つだけ（会話の見出しに出す対象。
    // 二つ以上は、どの範囲の案かを決められないので断る）。選んだ行の本文は、文脈の「選んだ行」にあるので、並びには持たせない
    const places = (req.targets ?? []).filter(isPlaceTarget);
    if (ranged && places.length > 1) throw new StudioError(400, CONSULT_ONE_RANGE);
    const targets = ranged ? (req.targets ?? []).map((t) => ((t.kind === "lines" || t.kind === "scene") && t.text ? (({ text: _text, ...rest }) => rest)(t) : t)) : (req.targets ?? []);
    const many = !ranged && places.length > 0;
    const text = ranged ? project.read(req.file!) : "";
    const lines = text.split("\n");
    const from = clamp(req.from ?? 1, 1, lines.length);
    const to = clamp(req.to ?? from, from, lines.length);
    if (req.mode === "action") {
      const refused = selectionError(req.action!, lines.slice(from - 1, to).map((l) => lineKind(l, project.speakers)));
      if (refused) throw new StudioError(400, refused);
    }
    const settings = this.host.settings();
    // 渡す資料の選びがあれば、設定の資料のうち選んだものだけ（設定に無い資料は渡さない）
    const references = req.references ? settings.references.filter((r) => req.references!.includes(r)) : settings.references;
    const context = buildContext({
      root: project.root,
      scenarioDir: project.scenarioDir,
      ...(ranged ? { file: req.file!, text, from, to } : {}),
      ...(req.action ? { action: req.action } : {}),
      references,
      ...(req.around !== undefined ? { around: req.around } : {}),
      speakers: project.speakers,
      cast: project.cast,
      assets: Object.entries(project.assets).flatMap(([kind, files]) => files.map((f) => `${kind}/${f}`)).sort(),
      used: commandsIn(project.texts().join("\n")),
    });
    // 行の範囲を二つ以上選んだ相談は、選んだ行を引用として文脈に添える（本文は、開発サーバーが保存したシナリオから取ったもの）
    if (many) {
      const quoted = places.flatMap((t) => (t.text && t.line ? [{ path: relative(project.root, join(project.scenarioDir, `${t.file}.lim`)).split(sep).join("/"), from: t.line, to: t.to ?? t.line, text: t.text }] : []));
      if (quoted.length > 0) context.text = `${rangesSection(quoted)}\n\n${context.text}`;
    }
    // 案のチェックの基準は、使ったことのあるコマンドでなく、使えるコマンドのすべて（文脈の文を作ったあとで足す）
    for (const c of project.commands) context.commands.add(c.name);
    if (req.action === "command" && project.commands.length > 0) context.text = `${context.text}\n\n## 使えるコマンド（やりたいことに近いものから）\n${commandGuide(project.commands, req.instruction ?? "")}`;
    if (req.action === "expandMemo" && project.commands.length > 0) context.text = `${context.text}\n\n## 使えるコマンド（やりたいことに近いものから）\n${stagingCommandGuide(project.commands, `${context.selected}\n${req.instruction ?? ""}`)}`;
    const info: ConsultInfo = {
      mode: req.mode,
      ...(req.action ? { action: req.action } : {}),
      ...(req.message ? { message: req.message } : {}),
      ...(req.instruction ? { instruction: req.instruction } : {}),
      ...(context.references > 0 ? { references: context.references } : {}),
      ...(ranged ? { source: { file: req.file!, from: context.from, to: context.to, expect: context.selected } } : {}),
      phase: "connecting",
    };
    const job: Job = {
      req: { mode: req.mode, ...(req.action ? { action: req.action } : {}), ...(req.message ? { message: req.message } : {}), ...(req.instruction ? { instruction: req.instruction } : {}), ...(ranged ? { file: req.file!, from: context.from, to: context.to } : {}) },
      project,
      context,
      instructions: consultInstructions(settings.instructions),
      how: req.action && CONSULT_REPLACE_ONLY.includes(req.action) ? "replace" : "insert",
      many,
      ...(req.attachments && req.attachments.length > 0 ? { attachments: req.attachments } : {}),
    };
    // 前の返事が終わっていない会話には続けて頼めない（確かめてから記録を作るまで、待つ所を挟まない）
    if (req.thread && manager.list().some((x) => x.stage === "consult" && threadOf(x) === req.thread && ACTIVE.has(x.status))) throw new StudioError(409, CONSULT_BUSY);
    // 記録の target（前の版の読み手も読む）。行の範囲を二つ以上選んだ相談は、はじめの範囲（本文は持たせない。並びの側にある）
    const primary = many ? primaryTarget(targets) : undefined;
    const first = primary ? { file: primary.file, ...(primary.line ? { line: primary.line } : {}), ...(primary.to ? { to: primary.to } : {}), ...(primary.label ? { label: primary.label } : {}) } : undefined;
    // 記録に残す頼みの文（画面と通知の見出し）。操作は名前に、添えた指示を添える
    const prompt = req.mode === "chat" ? (req.message ?? "") : [ACTION_LABELS[req.action!], req.instruction].filter(Boolean).join(": ");
    return manager.start({
      prompt,
      agents: req.picks.map((p) => ({ ...p.def, ...(p.options ? { options: p.options } : {}), ...(p.label ? { label: p.label } : {}) })),
      ...(ranged ? { target: { file: req.file!, line: context.from, ...(context.to > context.from ? { to: context.to } : {}) } } : first ? { target: first } : {}),
      ...(targets.length > 0 ? { targets } : {}),
      ...(req.attachments && req.attachments.length > 0 ? { attachments: req.attachments } : {}),
      ...(req.blind ? { blind: true } : {}),
      consult: { info, ...(req.thread ? { thread: req.thread } : {}), run: (t) => this.run(t, job) },
    });
  }

  private async startRehearsal(req: ConsultRequest, ids: readonly string[]): Promise<TaskRecord[]> {
    const message = req.message?.trim();
    const fromLine = req.from;
    const toLine = req.to;
    const pick = req.picks[0];
    if (req.mode !== "chat" || !req.file || !fromLine || !toLine || !Number.isInteger(fromLine) || !Number.isInteger(toLine) || fromLine < 1 || fromLine > toLine || !message ||
        req.picks.length !== 1 || !pick || pick.def.protocol === "cli" || ids.length < 2 || ids.length > REHEARSAL_CAST_MAX ||
        new Set(ids).size !== ids.length) throw new StudioError(400, REHEARSAL_REQUEST);
    const src = await this.host.character?.();
    if (!src) throw new StudioError(400, REHEARSAL_REQUEST);
    const project = await this.host.project();
    const manager = this.host.manager();
    const group = req.thread ? manager.list().filter((t) => threadOf(t) === req.thread) : [];
    const previous = group.at(-1);
    const mode: RehearsalMode = req.rehearsalMode ?? previous?.consult?.rehearsalMode ?? "single";
    if (mode === "separate" && ids.length > REHEARSAL_SEPARATE_MAX) throw new StudioError(400, REHEARSAL_SEPARATE_LIMIT);
    if (req.rehearsalAgents && mode !== "separate") throw new StudioError(400, REHEARSAL_REQUEST);
    for (const assigned of Object.values(req.rehearsalAgents ?? {})) {
      if (assigned.def.protocol === "cli") throw new StudioError(400, REHEARSAL_REQUEST);
    }
    const cast: RehearsalCast[] = ids.map((id) => {
      const entries = project.cast.cast as Record<string, { speaker?: unknown }>;
      if (!Object.hasOwn(entries, id) || !entries[id]) throw new StudioError(400, characterMissing(id));
      const configured = entries[id].speaker;
      const speaker = typeof configured === "string" && configured ? configured : id;
      if (!project.speakers.includes(speaker)) throw new StudioError(400, REHEARSAL_SPEAKERS);
      const assigned = mode === "separate" ? req.rehearsalAgents?.[id] : undefined;
      const inherited = !req.rehearsalAgents && mode === "separate" ? previous?.consult?.rehearsal?.find((c) => c.id === id)?.agent : undefined;
      const agent = assigned
        ? { id: assigned.def.id, name: assigned.def.name, ...(assigned.options ? { options: assigned.options } : {}), ...(assigned.label ? { label: assigned.label } : {}) }
        : inherited;
      return { id, speaker, ...(agent ? { agent } : {}) };
    });
    if (new Set(cast.map((who) => who.speaker)).size !== cast.length) throw new StudioError(400, REHEARSAL_SPEAKERS);
    let source: ConsultSource;
    if (req.thread) {
      const origin = previous?.consult?.source;
      const prevMode: RehearsalMode = previous?.consult?.rehearsalMode ?? "single";
      const sameCast =
        !!previous?.consult?.rehearsal &&
        previous.consult.rehearsal.length === cast.length &&
        previous.consult.rehearsal.every((c, i) => c.id === cast[i]?.id && c.speaker === cast[i]?.speaker && c.agent?.id === cast[i]?.agent?.id && sameOptions(c.agent?.options, cast[i]?.agent?.options));
      if (!origin || !sameCast || origin.file !== req.file || origin.to !== toLine ||
          (fromLine !== toLine && origin.from !== fromLine) ||
          previous.agent.id !== pick.def.id ||
          !sameOptions(previous.agent.options, pick.options) || prevMode !== mode) throw new StudioError(409, REHEARSAL_THREAD);
      if (group.some((t) => ACTIVE.has(t.status))) throw new StudioError(409, CONSULT_BUSY);
      source = origin;
    } else {
      const lines = project.read(req.file).split("\n");
      if (toLine > lines.length) throw new StudioError(400, REHEARSAL_REQUEST);
      const from = fromLine === toLine ? Math.max(1, toLine - 2) : fromLine;
      source = { file: req.file, from, to: toLine, expect: lines.slice(from - 1, toLine).join("\n") };
    }
    const info: ConsultInfo = { mode: "chat", message, source, rehearsal: cast, ...(mode === "separate" ? { rehearsalMode: mode } : {}), phase: "connecting" };
    const job: RehearsalJob = { kind: "rehearsal", mode, req: { mode: "chat", message }, source, cast, src };
    return manager.start({
      prompt: message,
      agents: [{ ...pick.def, ...(pick.options ? { options: pick.options } : {}), ...(pick.label ? { label: pick.label } : {}) }],
      target: { file: source.file, line: source.from, ...(source.to > source.from ? { to: source.to } : {}) },
      consult: { info, ...(req.thread ? { thread: req.thread } : {}), run: (task) => this.run(task, job) },
    });
  }

  /**
   * キャラクターに聞く。問いと、聞いた行（file、from、to）と、話の範囲を確かめて、記録を作る（話の範囲までの話は、会話を起こすときに集める。
   * 届かなければ、その記録が失敗になる。送る前の確かめは reaches）。
   */
  private async startCharacter(req: ConsultRequest, ask: CharacterAsk): Promise<TaskRecord[]> {
    const manager = this.host.manager();
    const src = await this.host.character?.();
    const message = (req.message ?? "").trim();
    if (!src || req.mode !== "chat" || !message) throw new StudioError(400, CHARACTER_NEEDS_QUESTION);
    const project = await this.host.project();
    const entry = (project.cast.cast as Record<string, { speaker?: unknown } | undefined>)[ask.id];
    if (!entry) throw new StudioError(400, characterMissing(ask.id));
    // 話者名は、作品の話者に居るものだけ（画面がキャラクターから引いたもの）
    const speakers = [...new Set(ask.speakers)].filter((n) => project.speakers.includes(n)).slice(0, 8);
    const display = typeof entry.speaker === "string" && entry.speaker !== "" && entry.speaker !== ask.id ? entry.speaker : speakers.includes(ask.id) || !speakers[0] ? undefined : speakers[0];
    // 聞いた行（無いファイルは 404。行は、そのファイルの中に収める）
    let source: ConsultSource | undefined;
    if (req.file !== undefined) {
      const lines = project.read(req.file).split("\n");
      const from = clamp(req.from ?? 1, 1, lines.length);
      const to = clamp(req.to ?? from, from, lines.length);
      source = { file: req.file, from, to, expect: lines.slice(from - 1, to).join("\n") };
    }
    let until: { file: string; line: number } | undefined;
    if (ask.until) until = { file: ask.until.file, line: clamp(ask.until.line, 1, project.read(ask.until.file).split("\n").length) };
    const character: CharacterAsk = { id: ask.id, speakers, name: display ?? ask.id, ...(until ? { until } : {}) };
    const info: ConsultInfo = { mode: "chat", message, ...(source ? { source } : {}), character, phase: "connecting" };
    const job: CharacterJob = {
      kind: "character",
      req: { mode: "chat", message },
      ask: character,
      name: display ?? ask.id,
      names: [...new Set([display ?? ask.id, ask.id, ...speakers])],
      ...(display ? { display } : {}),
      ...(source ? { shown: { file: source.file, from: source.from, to: source.to, text: source.expect } } : {}),
      project,
      src,
    };
    if (req.thread && manager.list().some((x) => x.stage === "consult" && threadOf(x) === req.thread && ACTIVE.has(x.status))) throw new StudioError(409, CONSULT_BUSY);
    return manager.start({
      prompt: message,
      agents: req.picks.map((p) => ({ ...p.def, ...(p.options ? { options: p.options } : {}), ...(p.label ? { label: p.label } : {}) })),
      ...(source ? { target: { file: source.file, line: source.from, ...(source.to > source.from ? { to: source.to } : {}) } } : {}),
      consult: { info, ...(req.thread ? { thread: req.thread } : {}), run: (t) => this.run(t, job) },
    });
  }

  /** キャラクターに聞くの話の範囲の行に、はじめから届くか（入力欄が、送る前に確かめる）。シナリオが変わるまで覚えておく。 */
  async reaches(until: { file: string; line: number }): Promise<boolean> {
    const src = await this.host.character?.();
    if (!src) return false;
    const key = `${src.revision()}|${until.file}:${until.line}`;
    const known = this.reached.get(key);
    if (known !== undefined) return known;
    // 確かめは一本だけ動かす（同じ行なら、動いているものの答えを待つ。ほかの行なら、前のものを止める。入力欄は最後の答えだけ使う）
    if (this.reaching?.key === key) return this.reaching.done;
    this.reaching?.ctl.abort();
    const ctl = new AbortController();
    const signal = AbortSignal.any([ctl.signal, AbortSignal.timeout(Math.min(this.limits.review, ROUTE_BUDGET_MS))]);
    const done = reaches(src, until, signal).then(
      (ok) => {
        if (this.reaching?.ctl === ctl) this.reaching = null;
        // 止めたときと時間切れは、届かないのと見分けられない（道筋探しは止められると null を返す）。送るのを止めず、覚えもしない（送ったあとの記録が確かめる）
        if (signal.aborted) return true;
        this.reached.set(key, ok);
        // 覚えすぎない（古いものから捨てる）
        while (this.reached.size > 64) this.reached.delete(this.reached.keys().next().value!);
        return ok;
      },
      // 確かめられなかった（作品を読めないなど）。送るのを止めず、覚えもしない（送ったあとの記録が、理由を付けて失敗する）
      () => {
        if (this.reaching?.ctl === ctl) this.reaching = null;
        return true;
      },
    );
    this.reaching = { key, ctl, done };
    return done;
  }

  /** 記録を削除した。その依頼の会話を片付ける（記録の残りは、続けて相談するときの前のやり取りになる）。 */
  forget(task: TaskRecord): void {
    this.closeThread(threadOf(task));
  }

  closeThread(thread: string): void {
    for (const [key, l] of this.live) if (l.thread === thread) void this.drop(key, l);
  }

  /** すべての会話を閉じる（開発サーバーを閉じるとき）。 */
  async close(): Promise<void> {
    await Promise.all([...this.live.entries()].map(([key, l]) => this.drop(key, l)));
  }

  // ---- ここから中 ----

  /** 一つの記録の相談を動かす。止められたら cancelled、失敗は failed（画面が言葉にできるものは failure に）。 */
  private async run(t: TaskRecord, job: ConsultJob): Promise<void> {
    if (job.kind === "rehearsal" && job.mode === "separate") return this.runSeparateRehearsal(t, job);
    const m = this.host.manager();
    const info = t.consult!;
    const ctl = new AbortController();
    m.setCanceler(t.id, () => ctl.abort());
    // キャラクターに聞くは、前置き（話の範囲までの話）が会話を起こしたときに決まるので、キャラクターと話の範囲も鍵に入れる
    const who = job.kind === "character" ? `|${job.ask.id}@${job.ask.until ? `${job.ask.until.file}:${job.ask.until.line}` : ""}` : "";
    const key = `${threadOf(t)}|${t.agent.id}|${JSON.stringify(Object.entries(t.agent.options ?? {}).sort())}${who}${job.kind === "rehearsal" ? "|rehearsal" : ""}`;
    let live: Live | null = null;
    let ok = false;
    try {
      const opened = await this.session(key, t, job, ctl.signal);
      live = opened.live;
      if (ctl.signal.aborted) throw new CancelledError();
      t.capabilities = CAPABILITIES;
      t.status = "running";
      info.phase = "writing";
      m.touch(t);
      const priorGroups = this.priorThreadGroups(t).map((g) => g.group);
      const result = job.kind === "character"
        ? await this.answerCharacter(t, live.session, job, ctl, opened.fresh, live.syncedGroups)
        : job.kind === "rehearsal"
          ? await this.answerRehearsal(t, live.session, job, ctl, opened.fresh)
          : await this.answer(t, live.session, job, ctl, opened.fresh, live.syncedGroups);
      if (job.req.mode === "chat") {
        for (const g of priorGroups) live.syncedGroups.add(g);
        live.syncedGroups.add(t.group);
      }
      info.result = result;
      delete info.phase;
      delete info.failure;
      // 返事の断片は捨て、答えの文を最後の返事として一つだけ残す（前の版の画面が答えとして出す）
      t.events = t.events.filter((e) => e.type !== "message" && e.type !== "thought");
      m.push(t, { type: "message", id: "result", text: displayText(result), done: true });
      t.status = "ready";
      delete t.error;
      m.touch(t);
      ok = true;
    } catch (e) {
      delete info.phase;
      if (e instanceof CancelledError || ctl.signal.aborted) t.status = "cancelled";
      else {
        t.status = "failed";
        t.error = message(e);
        if (e instanceof ConsultFailureError) info.failure = e.failure;
      }
      m.touch(t);
    } finally {
      m.setCanceler(t.id, null);
      // 続けて相談する会話は、うまく終わったときだけ置いておく。ほかは、止めても失敗しても、次は新しく起こす
      if (live) this.release(key, live, ok && job.req.mode === "chat");
    }
  }

  /** 会話を用意する。続けて相談するなら置いてある会話を使い（fresh は false）、無ければ新しく起こす（fresh は true）。 */
  private async session(key: string, t: TaskRecord, job: ConsultJob, signal: AbortSignal): Promise<{ live: Live; fresh: boolean }> {
    const kept = job.req.mode === "chat" ? this.live.get(key) : undefined;
    let instructions: string | null = null;
    let memoryTool: MemoryToolHandle | null = null;
    if (kept && !kept.busy) {
      if (kept.timer) clearTimeout(kept.timer);
      kept.timer = null;
      kept.busy = true;
      // キャラクターに聞くは、置いたあとにシナリオが変わっていたら前置き（話の範囲までの話）を作り直し、変わっていれば会話を起こし直す
      if (job.kind !== "character" || kept.brief?.rev === job.src.revision()) return { live: kept, fresh: false };
      const rev = job.src.revision();
      try {
        const prepared = await this.characterPrepOf(job, signal);
        instructions = prepared.instructions;
        memoryTool = prepared.memoryTool;
      } catch (e) {
        this.release(key, kept, true);
        throw e;
      }
      if (kept.brief?.hash === briefHash(instructions)) {
        memoryTool?.cleanup();
        kept.brief.rev = rev;
        return { live: kept, fresh: false };
      }
      void this.drop(key, kept);
    }
    const rev = job.kind === "character" ? job.src.revision() : 0;
    if (instructions === null) {
      switch (job.kind) {
        case "character": {
          const prepared = await this.characterPrepOf(job, signal);
          instructions = prepared.instructions;
          memoryTool = prepared.memoryTool;
          break;
        }
        case "rehearsal": {
          const timeout = AbortSignal.timeout(this.limits.review);
          instructions = await rehearsalInstructions(job.src, job.cast, job.source, AbortSignal.any([signal, timeout]));
          if (timeout.aborted) throw new Error(CHARACTER_SLOW_ROUTE);
          break;
        }
        default: instructions = job.instructions;
      }
    }
    if (signal.aborted) {
      memoryTool?.cleanup();
      throw new CancelledError();
    }
    let session: ConsultSession;
    try {
      session = await this.host.open(t.agent.id, {
        instructions,
        ...(t.agent.options ? { options: t.agent.options } : {}),
        ...(memoryTool ? { mcp: memoryTool.mcp } : {}),
      });
    } catch (e) {
      memoryTool?.cleanup();
      throw e;
    }
    const live: Live = {
      session,
      thread: threadOf(t),
      busy: true,
      timer: null,
      syncedGroups: new Set<string>(),
      ...(job.kind === "character" ? { brief: { rev, hash: briefHash(instructions) } } : {}),
      ...(memoryTool ? { cleanup: memoryTool.cleanup } : {}),
    };
    if (job.req.mode === "chat") {
      // 同じ会話を二つ置かない（使っていない古いほうは閉じる）
      const old = this.live.get(key);
      if (old && !old.busy) void this.drop(key, old);
      this.live.set(key, live);
    }
    return { live, fresh: true };
  }

  /** 使い終えた会話を、置いておくか閉じる。置いておく数と時間には上限がある。 */
  private release(key: string, live: Live, keep: boolean): void {
    live.busy = false;
    if (!keep) return void this.drop(key, live);
    live.timer = setTimeout(() => void this.drop(key, live), this.limits.idle);
    live.timer.unref?.();
    // 置きすぎたら、使っていない古いものから閉じる（Map は入れた順）
    const idle = [...this.live.entries()].filter(([, l]) => !l.busy);
    for (const [k, l] of idle.slice(0, Math.max(0, idle.length - this.limits.live))) void this.drop(k, l);
  }

  private async drop(key: string, live: Live): Promise<void> {
    if (live.timer) clearTimeout(live.timer);
    live.timer = null;
    if (key && this.live.get(key) === live) this.live.delete(key);
    // 閉じるときの失敗（もう終わっていた）は扱わない
    await live.session.close().catch(() => undefined);
    live.cleanup?.();
  }

  /** キャラクターとして答える会話の前置きと（履歴が予算を超えるときの）過去記憶 MCP を用意する。 */
  private async characterPrepOf(job: CharacterJob, signal: AbortSignal): Promise<{ instructions: string; memoryTool: MemoryToolHandle | null }> {
    const timeout = AbortSignal.timeout(this.limits.review);
    const brief = await characterBrief(job.src, job.ask, job.display, AbortSignal.any([signal, timeout]));
    if (signal.aborted) throw new CancelledError();
    // 時間切れは、届かないのと見分けられないので、別の失敗にする
    if (timeout.aborted) throw new Error(CHARACTER_SLOW_ROUTE);
    if (!brief) throw new ConsultFailureError(CHARACTER_UNREACHABLE, { code: "unreachable" });
    const memoryTool = storyOverflowsBudget(brief.story, CHARACTER_BUDGET.story) ? createMemoryTool(brief.story!, job.ask.id) : null;
    return { instructions: characterInstructions(brief, CHARACTER_BUDGET, { hasMemoryTool: memoryTool !== null }), memoryTool };
  }

  /** キャラクターに問いを渡して、台詞の答えと（聞いた行があるときの）修正提案を受け取る。 */
  private async answerCharacter(t: TaskRecord, session: ConsultSession, job: CharacterJob, ctl: AbortController, fresh: boolean, syncedGroups: ReadonlySet<string>): Promise<ConsultResult> {
    const deadline = Date.now() + this.limits.run;
    // 会話を新しく起こしたとき、または別エージェントで途中のやり取りが進んでいたときは差分を添える
    const history = this.characterHistory(t, syncedGroups, fresh);
    const prompt = characterQuestion({ question: job.req.message, name: job.name, ...(job.shown ? { shown: job.shown } : {}), ...(history.length > 0 ? { history } : {}) });
    const raw = await this.ask(t, session, prompt, ctl, deadline, "writing");
    const commands = commandsIn(job.project.texts().join("\n"));
    for (const c of job.project.commands) commands.add(c.name);
    const assets = new Set(Object.entries(job.project.assets).flatMap(([kind, files]) => files.map((f) => `${kind}/${f}`)));
    let result = characterResult(raw, job.names, { ranged: !!job.shown, speakers: job.project.speakers, commands, assets });
    if (!result) throw new Error(CHARACTER_EMPTY_ANSWER);
    if (result.kind === "lim" && result.lim && job.shown) {
      const lines = job.project.read(job.shown.file).split("\n");
      const added = result.lim.split("\n");
      const start = job.shown.from - 1;
      const text = [...lines.slice(0, start), ...added, ...lines.slice(job.shown.to)].join("\n");
      const errors = job.project
        .check(job.shown.file, text)
        .filter((d) => d.severity === "error" && d.line > start && d.line <= start + added.length)
        .map((d) => ({ line: d.line - start, message: `チェック: ${d.message}` }));
      if (errors.length > 0) result = { ...result, warnings: [...result.warnings, ...errors] };
    }
    return result;
  }

  private rehearsalHistory(t: TaskRecord) {
    return this.host.manager().list()
      .filter((task) => task.id !== t.id && threadOf(task) === threadOf(t) && task.consult?.result?.dialogue)
      .reverse()
      .map((task) => ({ direction: task.prompt, dialogue: task.consult!.result!.dialogue! }));
  }

  private async answerRehearsal(t: TaskRecord, session: ConsultSession, job: RehearsalJob, ctl: AbortController, fresh: boolean): Promise<ConsultResult> {
    const history = fresh ? this.rehearsalHistory(t) : [];
    const prompt = rehearsalPrompt(job.req.message, history);
    const result = rehearsalResult(await this.ask(t, session, prompt, ctl, Date.now() + this.limits.run, "writing"), job.cast);
    if (!result) throw new Error(CHARACTER_EMPTY_ANSWER);
    return result;
  }

  /** キャラ別 AI モードの読み合わせ: 参加キャラごとに独立セッション（キャラ別ハーネス対応）を開き、順番に発言させて逐次配信する。 */
  private async runSeparateRehearsal(t: TaskRecord, job: RehearsalJob): Promise<void> {
    const m = this.host.manager();
    const info = t.consult!;
    const ctl = new AbortController();
    m.setCanceler(t.id, () => ctl.abort());
    const opened: { who: RehearsalCast; key: string; live: Live; fresh: boolean }[] = [];
    let ok = false;
    try {
      const deadline = Date.now() + this.limits.run;
      const history = this.rehearsalHistory(t);
      let storyPromise: ReturnType<typeof rehearsalStory> | null = null;
      const getStory = async () => {
        if (!storyPromise) {
          const timeout = AbortSignal.timeout(this.limits.review);
          storyPromise = rehearsalStory(job.src, job.source, AbortSignal.any([ctl.signal, timeout])).then((s) => {
            if (timeout.aborted) throw new Error(CHARACTER_SLOW_ROUTE);
            return s;
          });
        }
        return storyPromise;
      };
      for (const who of job.cast) {
        if (ctl.signal.aborted) throw new CancelledError();
        const targetAgent = who.agent ?? t.agent;
        const optKey = JSON.stringify(Object.entries(targetAgent.options ?? {}).sort());
        const key = `${threadOf(t)}|${targetAgent.id}|${optKey}|rehearsal-separate:${who.id}`;
        const kept = this.live.get(key);
        if (kept && !kept.busy) {
          if (kept.timer) clearTimeout(kept.timer);
          kept.timer = null;
          kept.busy = true;
          opened.push({ who, key, live: kept, fresh: false });
        } else {
          const story = await getStory();
          if (ctl.signal.aborted) throw new CancelledError();
          const memoryTool = storyOverflowsBudget(story, 12_000) ? createMemoryTool(story!, `rehearsal-${who.id}`) : null;
          const instructions = rehearsalCharacterInstructions(job.src, who, job.cast, job.source, story, { hasMemoryTool: memoryTool !== null });
          let session: ConsultSession;
          try {
            session = await this.host.open(targetAgent.id, {
              instructions,
              ...(targetAgent.options ? { options: targetAgent.options } : {}),
              ...(memoryTool ? { mcp: memoryTool.mcp } : {}),
            });
          } catch (e) {
            memoryTool?.cleanup();
            throw e;
          }
          const live: Live = { session, thread: threadOf(t), busy: true, timer: null, syncedGroups: new Set<string>(), ...(memoryTool ? { cleanup: memoryTool.cleanup } : {}) };
          const old = this.live.get(key);
          if (old && !old.busy) void this.drop(key, old);
          this.live.set(key, live);
          opened.push({ who, key, live, fresh: true });
        }
      }
      if (ctl.signal.aborted) throw new CancelledError();
      t.capabilities = CAPABILITIES;
      t.status = "running";
      info.phase = "writing";
      m.touch(t);

      const dialogue: RehearsalLine[] = [];
      for (let round = 0; round < SEPARATE_REHEARSAL_ROUNDS; round++) {
        for (const entry of opened) {
          if (ctl.signal.aborted) throw new CancelledError();
          const prompt = rehearsalTurnPrompt(
            entry.who,
            job.cast,
            job.req.message,
            entry.fresh && round === 0 ? history : [],
            dialogue,
            round,
            SEPARATE_REHEARSAL_ROUNDS,
          );
          const raw = await this.ask(t, entry.live.session, prompt, ctl, deadline, "writing", undefined, true);
          const speech = rehearsalSpeech(raw, entry.who.speaker);
          if (!speech) continue;
          const line: RehearsalLine = { character: entry.who.id, text: speech };
          dialogue.push(line);
          m.push(t, { type: "message", id: "rehearsal", text: `${JSON.stringify(line)}\n` });
        }
      }
      const result = rehearsalResultFromLines(dialogue, job.cast);
      if (!result) throw new Error(CHARACTER_EMPTY_ANSWER);
      info.result = result;
      delete info.phase;
      delete info.failure;
      t.events = t.events.filter((e) => e.type !== "message" && e.type !== "thought");
      m.push(t, { type: "message", id: "result", text: displayText(result), done: true });
      t.status = "ready";
      delete t.error;
      m.touch(t);
      ok = true;
    } catch (e) {
      delete info.phase;
      if (e instanceof CancelledError || ctl.signal.aborted) t.status = "cancelled";
      else {
        t.status = "failed";
        t.error = message(e);
        if (e instanceof ConsultFailureError) info.failure = e.failure;
      }
      m.touch(t);
    } finally {
      m.setCanceler(t.id, null);
      for (const entry of opened) this.release(entry.key, entry.live, ok);
    }
  }

  /** 同じ会話（thread）の中で既に完了している頼みの組を、古い順に返す。 */
  private priorThreadGroups(t: TaskRecord): { group: string; list: TaskRecord[] }[] {
    const groups = new Map<string, TaskRecord[]>();
    const thread = threadOf(t);
    for (const x of [...this.host.manager().list()].reverse()) {
      if (x.id === t.id || x.group === t.group || threadOf(x) !== thread || ACTIVE.has(x.status)) continue;
      const completedConsult = x.stage === "consult" && !!x.consult?.result;
      const completedTask = x.stage !== "consult" && (x.status === "ready" || x.status === "adopted");
      if (!completedConsult && !completedTask) continue;
      const bucket = groups.get(x.group);
      if (bucket) bucket.push(x);
      else groups.set(x.group, [x]);
    }
    return [...groups.entries()].map(([group, list]) => ({ group, list }));
  }

  /** 組の中から引き継ぎに使う代表の案を選ぶ（反映済み → 同じエージェント → 先頭）。 */
  private pickGroupRecord(list: readonly TaskRecord[], agentId: string): TaskRecord {
    return (
      list.find((x) => x.consult?.applied || x.status === "adopted") ??
      list.find((x) => x.agent.id === agentId) ??
      list[0]!
    );
  }

  /** 会話を新しく起こしたとき、または別エージェントのターンが挟まったときに添える前のやり取り（キャラクターに聞く用）。 */
  private characterHistory(t: TaskRecord, syncedGroups: ReadonlySet<string>, fresh: boolean): CharacterTurn[] {
    const groups = this.priorThreadGroups(t).filter((g) => fresh || !syncedGroups.has(g.group));
    const turns: CharacterTurn[] = [];
    for (const { list } of groups) {
      const candidates = list.filter((x) => x.stage === "consult" && x.consult?.result && ((x.consult.result.say?.length ?? 0) > 0 || !!x.consult.result.lim));
      if (candidates.length === 0) continue;
      const x = this.pickGroupRecord(candidates, t.agent.id);
      turns.push({
        question: x.consult!.message ?? x.prompt,
        answer: x.consult!.result!.say ?? [],
        ...(x.consult!.result!.lim ? { lim: x.consult!.result!.lim } : {}),
      });
    }
    return turns;
  }

  /** 頼んで、結果を作る（案は校閲を通す。コマンドの案は、チェックのエラーを一度だけ直させる）。 */
  private async answer(t: TaskRecord, session: ConsultSession, job: Job, ctl: AbortController, fresh: boolean, syncedGroups: ReadonlySet<string>): Promise<ConsultResult> {
    const { req, context } = job;
    const deadline = Date.now() + this.limits.run;
    // 新規セッションは全履歴、再利用セッションは未同期の他モデルターン（と依頼の変更要約）だけをデルタ注入する
    const history = req.mode === "chat" ? this.history(t, syncedGroups, fresh) : "";
    const first = await this.ask(t, session, makePrompt(req, context, history, req.file !== undefined, job.many), ctl, deadline, "writing", job.attachments);
    // 行の範囲なしの相談は、答えの文だけ（```lim の囲みが返っても、入れる場所が無いので、案にしない。校閲とチェックも通さない）
    if (req.file === undefined) return { kind: "text", text: first.trim(), lim: "", issues: [], warnings: [], review: null };
    let result = buildResult(first, req.action, context);
    if (result.kind === "lim" && req.action === "expand") {
      const errors = checkExpansion(context.selected, result.lim, context.speakers);
      if (errors.length > 0) throw new ConsultFailureError(`膨らませた案が、もとのコマンド・話者・ラベルを保てませんでした（${errors.slice(0, 3).join("、")}）。もう一度お試しください。`, { code: "expansion", detail: errors.slice(0, 3).join("、") });
    }
    if (result.kind === "lim" && (req.action === "command" || req.action === "expandMemo")) {
      // コマンド中心の案はエンジンのチェックと素材参照に通し、エラーがあれば一度だけ直させる
      let errors = this.checkProposal(job, result.lim);
      const lintErrors =
        req.action === "expandMemo"
          ? result.warnings
              .filter((w) => w.line !== null && /^(?:素材にないファイルです|コマンドにありません):/.test(w.message))
              .map((w) => ({ line: w.line!, message: w.message }))
          : [];
      const combined: { line: number; message: string; hint?: string }[] = [
        ...errors,
        ...lintErrors.filter((w) => !errors.some((e) => e.line === w.line && e.message === w.message)),
      ];
      if (combined.length > 0 && Date.now() < deadline) {
        const guidance =
          req.action === "expandMemo"
            ? "いまの案をチェックしたら、次のエラーが出ました。直した案だけを ```lim の囲みで返してください（プロジェクトにない素材は架空のファイル名を書かず、`// TODO: 素材を追加（…）` のコメント行にしてください）。"
            : "いまの案をチェックしたら、次のエラーが出ました。直したコマンドの行だけを ```lim の囲みで返してください。";
        const fix = await this.ask(
          t,
          session,
          [guidance, ...combined.map((e) => `- 案の ${e.line} 行目: ${e.message}${e.hint ? `（${e.hint}）` : ""}`)].join("\n"),
          ctl,
          deadline,
          "fixing",
        );
        const fixed = buildResult(fix, req.action, context);
        if (fixed.kind === "lim") {
          result = fixed;
          errors = this.checkProposal(job, result.lim);
        }
      }
      result = { ...result, warnings: [...result.warnings, ...errors.map((e) => ({ line: e.line, message: `チェック: ${e.message}` }))] };
    }
    const commandOnly = result.kind === "lim" && result.lim.split("\n").every((l) => ["command", "comment", "empty"].includes(lineKind(l, context.speakers)));
    if (result.kind === "lim" && req.action === "proofread") result = finishProofread(result, context.selected, context, false, "");
    else if (result.kind === "lim" && !((req.action === "command" || req.action === "expandMemo") && commandOnly)) {
      // 案はかならず校閲（自己点検）を通す
      const remaining = Math.min(this.limits.review, deadline - Date.now());
      if (remaining <= 0) throw this.timeout();
      const proposal = result;
      const raw = await this.ask(t, session, reviewPrompt(proposal.lim, context, { automatic: true }), ctl, Date.now() + remaining, "reviewing");
      // 校閲で案が変わりうるので、案のチェックは、校閲したあとの案のもの（buildResult が作る）を使う
      result = finishProofread(buildResult(raw, "proofread", context), proposal.lim, context, true, proposal.text);
    }
    // エンジンのチェック（案をシナリオに入れたとき、案の中にエラーが出ないか）。コマンドと演出メモ展開は、上で見たものがすでに入っている
    if (result.kind === "lim" && req.action !== "command" && req.action !== "expandMemo") {
      const errors = this.checkProposal(job, result.lim);
      result = { ...result, warnings: [...result.warnings, ...errors.map((e) => ({ line: e.line, message: `チェック: ${e.message}` }))] };
    }
    return result;
  }

  /** 案をシナリオの選んだ行に入れたものを、エンジンでチェックし、案の中のエラーを返す（行は案の中で 1 から）。 */
  private checkProposal(job: Job, lim: string): { line: number; message: string; hint?: string }[] {
    const { context, project, req } = job;
    const added = lim.split("\n");
    // 置き換えるなら選んだ行の位置に、追加するなら選んだ行の後ろに入れる
    const start = job.how === "replace" ? context.from - 1 : context.to;
    const text = [...context.lines.slice(0, start), ...added, ...context.lines.slice(context.to)].join("\n");
    // 案を作るのは、行の範囲のある相談だけ（answer が、範囲なしを先に返す）
    if (req.file === undefined) return [];
    return project
      .check(req.file, text)
      .filter((d) => d.severity === "error" && d.line > start && d.line <= start + added.length)
      .map((d) => ({ line: d.line - start, message: d.message, ...(d.hint ? { hint: d.hint } : {}) }));
  }

  /** 会話に添える前のやり取り（fresh ならスレッド全体、継続セッションなら未同期の他エージェント相談・作業完了ターン差分のみ）。 */
  private history(t: TaskRecord, syncedGroups: ReadonlySet<string>, fresh: boolean): string {
    const groups = this.priorThreadGroups(t).filter((g) => fresh || !syncedGroups.has(g.group));
    if (groups.length === 0) return "";
    const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n)}…`);
    const heading = fresh ? "## これまでのやり取り（この会話の前の分）" : "## 直近の別エージェントとのやり取り（未同期の差分）";
    const lines = groups.flatMap((g) => {
      const x = this.pickGroupRecord(g.list, t.agent.id);
      if (x.stage === "consult" && x.consult?.result) {
        const who = x.agent.name ?? x.agent.id;
        const label = x.agent.id === t.agent.id ? "AI" : `AI (${who})`;
        return [`作者: ${clip(x.prompt, 800)}`, `${label}: ${clip(displayText(x.consult.result), 1500)}`];
      }
      const who = x.agent.name ?? x.agent.id;
      const files = x.changes.map((f) => f.path).slice(0, 6).join("、");
      const lastMsg = [...x.events].reverse().find((e) => e.type === "message");
      return [
        `作者（作業依頼 → ${who}）: ${clip(x.prompt, 600)}`,
        `作業結果 (${who}): ${files ? `変更ファイル: ${files} ` : ""}${lastMsg && lastMsg.type === "message" ? clip(lastMsg.text.trim(), 900) : x.status}`,
      ];
    });
    return [heading, ...lines].join("\n").slice(-6000);
  }

  private timeout(): ConsultFailureError {
    return new ConsultFailureError(`AI の返事が ${Math.round(this.limits.run / 60_000)} 分を超えたので止めました`, { code: "timeout" });
  }

  /** 会話に頼み、答えの文を返す。止められたら CancelledError、時間切れは timeout の失敗。quiet=true のときは本文デルタを task.events へ流さない。 */
  private async ask(t: TaskRecord, session: ConsultSession, prompt: string, ctl: AbortController, deadline: number, phase: ConsultPhase, attachments?: readonly PromptAttachment[], quiet = false): Promise<string> {
    const m = this.host.manager();
    const info = t.consult!;
    info.phase = phase;
    m.touch(t);
    const timer = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
    // 段階ごとに別の返事として記録へ足す（画面は最後の返事を、少しずつ見せる）
    const id = `${phase}-${t.events.length}`;
    const r = await session.ask(prompt, {
      signal: AbortSignal.any([ctl.signal, timer]),
      ...(quiet ? {} : { onDelta: (delta: string) => m.push(t, { type: "message", id, text: delta }) }),
      onThought: (delta) => m.push(t, { type: "thought", text: delta }),
      onTool: (event) => m.push(t, event),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    });
    if (r.reason === "cancelled") throw ctl.signal.aborted ? new CancelledError() : this.timeout();
    if (r.reason === "failed") throw new Error((r.error ? providerStopReason(r.error)?.message : undefined) ?? r.error ?? "AI の相談が失敗しました");
    if (r.reason === "refused") throw new ConsultFailureError("AI が答えるのを断りました", { code: "refused" });
    if (r.reason === "limit") throw new Error("AI が答えられる長さか回数の上限に届きました");
    return r.text;
  }
}

/** AI の答えを、結果にする（整合性チェックは指摘に、```lim の囲みがあれば案に、ほかは答えの文だけ）。 */
function buildResult(raw: string, action: ConsultActionId | undefined, context: Context): ConsultResult {
  const base: ConsultResult = { kind: "text", text: raw.trim(), lim: "", issues: [], warnings: [], review: null };
  const structured = safeJson(raw) as { summary?: unknown; issues?: unknown } | null;
  if (action === "consistency" || (structured && Array.isArray(structured.issues))) {
    if (structured && Array.isArray(structured.issues)) return { ...base, kind: "issues", text: typeof structured.summary === "string" ? structured.summary : "", issues: cleanIssues(structured.issues) };
    return { ...base, kind: "issues", warnings: [{ line: null, message: "整合性チェックの結果を読み取れませんでした（答えをそのまま出しています）" }] };
  }
  const explicit = action === undefined;
  const lim = extractLim(raw, { explicit });
  if (!lim) return base;
  return { ...base, kind: "lim", text: withoutFence(raw, { explicit }), lim, warnings: lintProposal(lim, context.speakers, context.commands, context.assets) };
}

/** 校閲の結果が行の作りを保っていれば、校閲済みの案にする。保てていなければ、点検していない案を出さずに止める。 */
function finishProofread(candidate: ConsultResult, original: string, context: Context, automatic: boolean, proposal: string): ConsultResult {
  const fail = (why: string, detail: string) => new ConsultFailureError(`${why} 校閲していない案は出していません。もう一度お試しください。`, { code: "proofread", detail });
  if (candidate.kind !== "lim" || !candidate.lim) throw fail("校閲した全文を受け取れませんでした。", "");
  const errors = checkProofread(original, candidate.lim, context.speakers);
  if (errors.length > 0) throw fail(`校閲結果が行の作りを保てませんでした（${errors.slice(0, 3).join("、")}）。`, errors.slice(0, 3).join("、"));
  const review = candidate.text.trim() || "全行を監査し、校正案を確かめました。";
  return {
    ...candidate,
    text: automatic ? [proposal.trim() ? `### 案の意図\n${proposal.trim()}` : "", `### 校閲結果\n${review}`].filter(Boolean).join("\n\n") : review,
    review: { automatic, changed: original !== candidate.lim },
  };
}
