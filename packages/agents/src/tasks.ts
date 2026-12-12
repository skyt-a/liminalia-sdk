import { containedFile as workFile, containedPath, within } from "@liminalia/project/contained-path";
import { randomInt, randomUUID } from "node:crypto";
import { APPROVAL_OPTION_ID, approvalLevel } from "./approval.ts";
import { decideApproval, rememberable, ruleLabel } from "@liminalia/editor/approval-rules";
import { assessApproval } from "./risk.ts";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { PLAN_PARALLEL_DEFAULT, type ApprovalLevel, type CharacterAsk, type PlanIssue, type PlanJob } from "@liminalia/editor/agent-types";
import { cleanJobs, clampParallel, nextJobs, overlappingJobs, parsePlanAnswer, sceneRanges, scopeRanges, type JobState } from "@liminalia/editor/plan";
import { startAcp } from "./adapters/acp.ts";
import { startClaude } from "./adapters/claude.ts";
import { startCli } from "./adapters/cli.ts";
import { startCodex } from "./adapters/codex.ts";
import { AgentGuard } from "./guard.ts";
import { adopt, readTakenRaw, writeTakenRaw, type AdoptRewrite, type AdoptWriter } from "./adopt.ts";
import { diffAssets, workcopyAssets } from "./assets.ts";
import { cleanTaskTargets, type TaskTargetItem } from "@liminalia/editor/agent-targets";
import { agentInstructions, targetsNote } from "./instructions.ts";
import { attachmentMeta, stageTaskAttachments } from "./attachments.ts";
import { mergeChildren, type ChildResult } from "./plan-merge.ts";
import { FOLLOW_UP_PREFIX, threadOf, type AgentDefinition, type AgentEvent, type AgentSession, type ApprovalOption, type ApprovalRule, type ChangedFile, type ConsultInfo, type GateResult, type PromptAttachment, type SessionStart, type TaskRecord } from "./types.ts";
import { assetsTouched, draftText, changedFiles, createWorkcopy, openWorkcopy, removeWorkcopy, type Workcopy } from "./workcopy.ts";

/**
 * 仕事（タスク）の取りまとめ。作業コピーを作り、エージェントを起動して頼み、終わったら変わったファイルを集めて関門を流し、
 * 作者が取り込むか捨てるかを決めるのを待つ。同じ頼みを複数のエージェントに出すと、同じ group で並べて比べられる。
 *
 * 記録は store（作品の外。制作アプリの userData か、lim の控えの場所）の tasks/<id>.json に残し、作業コピーは store/work/<id>。
 * 画面・Electron・制作画面のサーバーに依らない（呼ぶ側が gate と writer を渡す）。
 */

export interface TaskHost {
  /** 作品のフォルダ。 */
  root: string;
  /** 作品の題（前置きに書く）。 */
  title: string;
  /** 記録と作業コピーを置くところ（作品の外）。 */
  store: string;
  /** エージェントの起動に使う環境（PATH はログインシェルのもの）。 */
  env: Record<string, string | undefined>;
  /** 作品の MCP の起動の仕方（作業コピーの root と、対象に応じたツールの絞り込み profile を渡す）。 */
  mcp?(workcopy: string, profile?: "scenario" | "full"): { name: string; command: string; args: string[]; env: Record<string, string> };
  /** 関門（作業コピーで lim check・lim test・届かない行）。 */
  gate(workcopy: string, changes: readonly ChangedFile[]): Promise<GateResult>;
  /** 最後にまとめたシナリオで、子の担当をまたぐ変更を調べる。 */
  checkPlan?(base: ReadonlyMap<string, string>, merged: ReadonlyMap<string, string>, jobs: readonly PlanJob[]): Promise<PlanIssue[]>;
  /** 取り込みの書き手（制作画面のサーバーでは変更履歴を残す）。 */
  writer: AdoptWriter;
  /** 記録が変わった（画面に送る）。 */
  changed(task: TaskRecord): void;
  /** 素材のフォルダの名前（作品からの相対）。 */
  assets?: string;
  /** 台本のフォルダの名前（作品からの相対。計画の担当を読むときに使う。既定は scenario）。 */
  scenario?: string;
  /** 記録を削除した（相談が持っていた会話などを片付ける）。 */
  removed?(task: TaskRecord): void;
  /** エージェントごとの承認の規則（設定の権限と承認。手元だけ）。承認を求められるたびに読む。無ければ規則なし。 */
  approvalRules?(agentId: string): ApprovalRule[];
  /** 依頼の前置きに添えるプロジェクトの指示（空なら添えない）。エージェントを起動するたびに読む（動いている会話の前置きは変わらない）。 */
  projectInstructions?(): string;
  /** キャラクター依頼の前置き（キャラクターの定義・メモ・台詞・話の範囲までの話）。無ければ添えない。 */
  characterInstructions?(character: CharacterAsk, signal?: AbortSignal): Promise<string>;
  /** 同一エージェントへの同時多重起動とレート制限・規約拒否時のクールダウン保護。省くと最小間隔なしの既定保護を使う。 */
  guard?: AgentGuard;
}

/** 相談（作業コピーを作らず、答えの文を受け取る頼み）。start の consult に渡す。 */
export interface ConsultStart {
  /** 頼んだ内容（結果はまだ無い）。 */
  info: ConsultInfo;
  /** 続けて相談するとき、前の組の依頼の id（threadOf）。無ければ、この組が新しい依頼になる。 */
  thread?: string;
  /**
   * 答えを作る（agents の数だけ呼ぶ。終わるまで待つ）。進み具合は push と touch で記録に書き、終わったら status を ready などにする。
   * 投げたら、記録は failed になる。
   */
  run(task: TaskRecord, agent: AgentDefinition): Promise<void>;
}

/** 記録に残す出来事の上限（多ければ古いものから削る。返事の断片はまとめる）。 */
const EVENT_KEEP = 600;
/** 一つの思考イベントに保持する最大文字数（長い思考で記録や通知が肥大化しないようにする）。 */
const THOUGHT_KEEP = 8000;

/** 相談の中身として読める形か（読めなければ、その記録は依頼として読む）。 */
function consultInfoOk(v: unknown): v is ConsultInfo {
  const c = v as Partial<ConsultInfo> | null;
  const s = c?.source;
  if (!c || typeof c !== "object" || (c.mode !== "chat" && c.mode !== "action")) return false;
  // 行の範囲なしの相談（自由な相談だけ）は、source を持たない
  if (s === undefined) return c.mode === "chat";
  return !!s && typeof s.file === "string" && Number.isInteger(s.from) && Number.isInteger(s.to) && typeof s.expect === "string";
}

/** キャラクターに聞くの項目として読める形か（読めなければ、その項目を外して、いつもの相談として読む）。 */
function characterOk(v: unknown): boolean {
  const c = v as { id?: unknown; speakers?: unknown; name?: unknown; until?: { file?: unknown; line?: unknown } } | null;
  if (!c || typeof c !== "object" || typeof c.id !== "string" || c.id === "" || !Array.isArray(c.speakers) || !c.speakers.every((x) => typeof x === "string")) return false;
  if (c.name !== undefined && typeof c.name !== "string") return false;
  return c.until === undefined || (!!c.until && typeof c.until.file === "string" && Number.isInteger(c.until.line));
}

/**
 * 読んだ記録の、相談の項目を確かめる。形が合わない相談（壊れた記録、知らない段）は、相談の項目を外して依頼の記録として読む
 * （前の版の記録は相談の項目を持たない。画面は stage と consult がそろったものだけを相談として出す）。
 */
function sanitize(t: TaskRecord): void {
  if (t.stage !== "consult" || !consultInfoOk(t.consult)) {
    delete t.stage;
    delete t.consult;
  }
  // キャラクターに聞くの項目と、台詞の答え（形の合わないものは外す）
  if (t.consult?.character !== undefined && !characterOk(t.consult.character)) delete t.consult.character;
  if (t.character !== undefined && !characterOk(t.character)) delete t.character;
  const say = t.consult?.result?.say;
  if (say !== undefined && !(Array.isArray(say) && say.every((l) => typeof l === "string"))) delete t.consult!.result!.say;
  if (typeof t.thread !== "string" || t.thread === "") delete t.thread;
  if (t.stopped !== true) delete t.stopped;
  // 対象の並び（形の合うものだけ。空なら持たない）と、追加で依頼したときの対象
  const targets = cleanTaskTargets(t.targets);
  if (targets.length > 0) t.targets = targets;
  else delete t.targets;
  if (Array.isArray(t.events)) for (const e of t.events) {
    if (e.type !== "status" || e.targets === undefined) continue;
    const aimed = cleanTaskTargets(e.targets);
    if (aimed.length > 0) e.targets = aimed;
    else delete e.targets;
  }
  // 依頼ごとの承認の規則（形の合うものだけ。空なら持たない）
  const rules = Array.isArray(t.approvalRules) ? t.approvalRules.filter(ruleOk) : [];
  if (rules.length > 0) t.approvalRules = rules;
  else delete t.approvalRules;
  if (t.providerThreads !== undefined) {
    if (!t.providerThreads || typeof t.providerThreads !== "object" || Array.isArray(t.providerThreads)) {
      delete t.providerThreads;
    } else {
      const cleaned: NonNullable<TaskRecord["providerThreads"]> = {};
      for (const [k, v] of Object.entries(t.providerThreads)) {
        if (!v || typeof v !== "object" || !Number.isInteger(v.turnCursor) || v.turnCursor < 0) continue;
        cleaned[k] = {
          turnCursor: v.turnCursor,
          ...(typeof v.sessionId === "string" && v.sessionId !== "" ? { sessionId: v.sessionId } : {}),
          ...(typeof v.name === "string" && v.name !== "" ? { name: v.name } : {}),
        };
      }
      if (Object.keys(cleaned).length > 0) t.providerThreads = cleaned;
      else delete t.providerThreads;
    }
  }
}

/** 実の場所（native なら、OS が返す実際の綴り。大文字小文字を区別しない所で、実際のフォルダの綴りになる）。読めなければ null。 */
function realOf(path: string, native: boolean): string | null {
  try {
    return native ? realpathSync.native(path) : realpathSync(path);
  } catch {
    // 場所がまだ無い、もう無い（実の場所は読めない。呼んだ側が、文字の上の場所だけで見る）
    return null;
  }
}

/**
 * 文字の上では作業コピーの中でも、実体のパス（リンクを解いた場所。まだ無いファイルは、ある親の実体に残りの名前をつないだもの）が
 * 作業コピーの外にあるもの。相対のパスは作業コピー（エージェントの作業フォルダ）から見る。roots は文字の上の場所と実の場所。
 */
export function linkEscapes(paths: readonly string[], roots: readonly string[], cwd: string): string[] {
  return paths.filter((p) => {
    if (p.trim() === "") return false;
    const abs = isAbsolute(p) ? p : resolve(cwd, p);
    return !roots.some((r) => within(r, abs) && containedPath(r, abs));
  });
}

const RULE_KINDS = new Set(["edit", "command", "tool", "read"]);
const ruleOk = (r: unknown): r is ApprovalRule => {
  const x = r as Partial<ApprovalRule> | null;
  return !!x && typeof x === "object" && typeof x.id === "string" && RULE_KINDS.has(String(x.kind)) && typeof x.key === "string" && x.key !== "" && (x.action === "allow" || x.action === "ask") && x.origin === "request";
};

/** 承認の出来事。 */
type Approval = Extract<AgentEvent, { type: "approval" }>;

/** 依頼が終わった（記録がこれらだけになった）ら、依頼ごとの規則を外す。 */
const FINISHED = new Set<TaskRecord["status"]>(["adopted", "discarded", "failed", "cancelled"]);

/** 許可の選択肢（この一回だけを先に。規則はアプリが覚えるので、エージェントの「いつも許可」には頼らない）。 */
const allowOption = (options: readonly ApprovalOption[]): ApprovalOption | undefined => options.find((o) => o.kind === "allow_once");

/** 見立ての札（自動で許可したときに、記録の文に添える）。 */
const RISK_NOTE: Record<string, string> = { inside: "作業コピーの中", outside: "作業コピーの外", network: "ネットワーク" };

/** 反映で変わる、記録の状態（TaskManager の adoptState と restoreAdopt）。 */
export interface AdoptState {
  status: TaskRecord["status"];
  adopted?: NonNullable<TaskRecord["adopted"]>;
  /** 一部だけ取り込んだファイルの控え（作業コピーの taken.json の中身。無ければ null）。 */
  taken: string | null;
  /** 計画の子の状態（計画の親だけ）。 */
  children: { id: string; status: TaskRecord["status"] }[];
}

/** 計画の子に使うエージェント（定義と、選んだ項目）。 */
export type PlanAgent = AgentDefinition & { options?: Record<string, string>; label?: string };

/** 計画の段として読める記録か（読めなければ、計画の項目を外して普通の依頼として読む）。 */
const PLAN_PHASES = ["planning", "review", "running", "merging", "done", "paused", "stopped", "failed"];
function planOk(v: unknown): v is NonNullable<TaskRecord["plan"]> {
  const p = v as Partial<NonNullable<TaskRecord["plan"]>> | null;
  return !!p && typeof p === "object" && PLAN_PHASES.includes(p.phase as string) && Array.isArray(p.jobs) && typeof p.parallel === "number";
}

/** 子の仕事の動きの状態（子の記録から）。記録がまだ無ければ待っている。 */
function jobState(t: TaskRecord | undefined): JobState {
  if (!t) return "waiting";
  if (t.status === "ready" || t.status === "adopted" || t.status === "failed") return t.status;
  return t.status === "cancelled" || t.status === "discarded" ? "cancelled" : "running";
}

/** 承認段階を除いたハーネス・モデル設定の識別キー（ProviderThread の対応づけに使う）。 */
export function providerKeyOf(agent: { id: string; options?: Record<string, string> }): string {
  const entries = Object.entries(agent.options ?? {})
    .filter(([k, v]) => k !== APPROVAL_OPTION_ID && v !== "")
    .sort(([a], [b]) => a.localeCompare(b));
  return `${agent.id}|${JSON.stringify(entries)}`;
}

interface CompletedTaskTurn {
  prompt: string;
  agentName: string;
  reply: string;
}

/** 記録から完了済みのターン履歴（初回の依頼と、これまでの follow-up ごとの指示・担当者・応答要約）を復元する。 */
export function taskTurnsOf(t: Pick<TaskRecord, "prompt" | "agent" | "events" | "providerThreads">): CompletedTaskTurn[] {
  const firstProviderName = Object.values(t.providerThreads ?? {})[0]?.name;
  let currentAgent = firstProviderName ?? t.agent.name;
  let currentPrompt = t.prompt;
  let messages: string[] = [];
  let finishedTurn = false;
  const turns: CompletedTaskTurn[] = [];
  for (const e of t.events) {
    if (e.type === "status" && e.text.startsWith(FOLLOW_UP_PREFIX)) {
      if (finishedTurn || messages.length > 0) {
        turns.push({ prompt: currentPrompt, agentName: currentAgent, reply: messages.at(-1)?.trim() ?? "" });
      }
      currentPrompt = e.text.slice(FOLLOW_UP_PREFIX.length);
      if (e.agent?.name) currentAgent = e.agent.name;
      messages = [];
      finishedTurn = false;
    } else if (e.type === "message" && e.text.trim()) {
      messages.push(e.text);
    } else if (e.type === "turn-end") {
      finishedTurn = true;
    }
  }
  if (finishedTurn || messages.length > 0) {
    turns.push({ prompt: currentPrompt, agentName: currentAgent, reply: messages.at(-1)?.trim() ?? "" });
  }
  return turns;
}

/** 未同期のターン履歴と作業コピーの現況から、別ハーネスや再接続セッションへ渡す引き継ぎ差分を作る。 */
function buildTaskDeltaNote(
  missed: readonly CompletedTaskTurn[],
  t: Pick<TaskRecord, "changes" | "gate">,
  fullHandoff: boolean,
): string {
  if (missed.length === 0 && !fullHandoff) return "";
  const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n)}…`);
  const lines: string[] = [
    fullHandoff
      ? "## これまでの作業経緯（この作業コピーの引き継ぎ）"
      : "## 前回の応答以降の差分（別エージェントによる作業とやり取り）",
  ];
  for (const [i, turn] of missed.entries()) {
    lines.push(`- ターン ${i + 1} 作者の指示: ${clip(turn.prompt, 800)}`);
    if (turn.reply) lines.push(`  ${turn.agentName} の応答: ${clip(turn.reply, 1200)}`);
  }
  if (t.changes.length > 0) {
    lines.push(
      "現在の作業コピーで変更されているファイル（編集前に最新の中身を読み直してください）:",
      ...t.changes.slice(0, 24).map((c) => `- ${c.path} (${c.kind}${c.text ? ` +${c.added} -${c.removed}` : ""})`),
    );
  }
  const errors = (t.gate?.check.items ?? []).filter((i) => i.severity === "error").slice(0, 8);
  if (errors.length > 0) {
    lines.push(
      "現在のチェックのエラー:",
      ...errors.map((e) => `- ${e.file}.lim:${e.line} ${e.message}`),
    );
  }
  return lines.join("\n");
}

/** 対象と指示から、画面テンプレート・翻訳・プラグインなど重い MCP ツール群が必要かを判定する。 */
export function mcpProfileOf(t: Pick<TaskRecord, "prompt" | "targets">): "scenario" | "full" {
  if ((t.targets ?? []).some((x) => x.kind === "part")) return "full";
  if (/(?:^|[\s"'`/])(?:ui\/|plugins\/|screens?\b|\.css\b|theme\b|i18n\b|xliff\b|migrate\b|video\b)|画面|テーマ|テンプレート|プラグイン|翻訳|多言語|収録|録画|クラッシュ/i.test(t.prompt)) {
    return "full";
  }
  return "scenario";
}

const WARM_SESSIONS_PER_TASK = 3;

export class TaskManager {
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly sessions = new Map<string, AgentSession>();
  /** 1つの作業コピー内で複数ハーネスを往復するときの待機セッション（taskId → providerKey → AgentSession）。 */
  private readonly warmSessions = new Map<string, Map<string, AgentSession>>();
  /** 論理タスクと各ディスパッチ試行を分離する世代番号（古いワーカーの遅延イベントや上書きを捨てる）。 */
  private dispatchSeq = 0;
  private readonly activeDispatch = new Map<string, number>();
  private readonly sessionDispatch = new WeakMap<AgentSession, number>();
  private readonly copies = new Map<string, Workcopy>();
  /** 相談を止める口（作業コピーもエージェントの会話も持たない記録）。 */
  private readonly preparing = new Map<string, () => Promise<void>>();
  private readonly cancelers = new Map<string, () => void | Promise<void>>();
  /**
   * 答えを待っている承認（見立てを付けたもの。仕事の id → 承認の id → 出来事）。承認待ちのまま残すか、規則で即答するかを、記録の events ではなく
   * これで見る（承認の id はつなぎ方の会話ごとの数で、つなぎ直すと重なるので、記録の中を id で探さない）。
   */
  private readonly pending = new Map<string, Map<string, Approval>>();

  /**
   * 記録と作業コピーの置き場。実際のフォルダの綴り（大文字小文字）にそろえる。macOS と Windows は大文字小文字を区別しないので、
   * 呼んだ側の綴り（cache）と実際のフォルダ（Cache）が違うことがある。エージェントは、自分の作業フォルダを実際の綴りで言うので、
   * 作業コピーの場所を呼んだ側の綴りのまま持つと、作業コピーの中のパスが「外」に見える。
   */
  private readonly store: string;
  private readonly guard: AgentGuard;

  constructor(private readonly host: TaskHost) {
    this.guard = host.guard ?? new AgentGuard({ minGapMs: 0 });
    mkdirSync(host.store, { recursive: true });
    this.store = realOf(host.store, true) ?? host.store;
    mkdirSync(join(this.store, "tasks"), { recursive: true });
    for (const f of readdirSync(join(this.store, "tasks"))) {
      if (!f.endsWith(".json")) continue;
      try {
        const t = JSON.parse(readFileSync(join(this.store, "tasks", f), "utf8")) as TaskRecord;
        if (typeof t.id !== "string" || f !== t.id + ".json" || t.id === "." || t.id === ".." || /[/\\]/.test(t.id)) continue;
        if (t.workcopy) t.workcopy.path = workFile(this.store, join("work", t.id));
        if (t.plan !== undefined && !planOk(t.plan)) delete t.plan;
        if (t.plan) {
          // 計画の親: 分けている途中は作り直しになる。子が動いていたものは、止まったものとして続きを動かせる（確認を待っていたものは、そのまま）
          if (t.plan.phase === "planning") {
            t.plan.phase = "failed";
            t.status = "failed";
            t.error ??= "制作画面を閉じたので、計画を作れませんでした";
          } else if (t.plan.phase === "running" || t.plan.phase === "merging") {
            t.plan.phase = "paused";
            t.status = "ready";
          }
        } else if (t.status === "running" || t.status === "waiting" || t.status === "preparing" || t.status === "checking") {
          // 前に動いていたものは、エージェントがもういないので止まったものとして扱う（作業コピーは残す）
          t.status = t.changes.length > 0 || t.workcopy ? "ready" : "failed";
          if (t.status === "failed") t.error ??= "制作画面を閉じたので止まりました";
        }
        sanitize(t);
        this.tasks.set(t.id, t);
      } catch {
        // 壊れた記録は読まない
      }
    }
    // 閉じている間に終わった依頼の規則を外す
    for (const thread of new Set([...this.tasks.values()].map(threadOf))) this.dropFinishedRules(thread);
  }

  list(): TaskRecord[] {
    return [...this.tasks.values()].reverse().sort((a, b) => b.created.localeCompare(a.created));
  }

  get(id: string): TaskRecord | null {
    return this.tasks.get(id) ?? null;
  }

  /**
   * 頼む。agents の数だけ仕事を作り、並べて動かす（待たずに返す）。
   * consult を渡すと相談になる（作業コピーを作らず、consult.run が答えを作る。記録は stage が consult で、thread を持つ）。
   */
  start(o: { prompt: string; remote?: boolean; agents: readonly (AgentDefinition & { options?: Record<string, string>; label?: string })[]; target?: TaskRecord["target"]; /** 対象の並び（二つ以上か、行のほかの対象があるとき）。 */ targets?: readonly TaskTargetItem[]; /** プロジェクトの外から添えた添付ファイル。 */ attachments?: readonly PromptAttachment[]; blind?: boolean; /** 続ける依頼（一つの会話）の id。無ければ、この頼みが新しい依頼になる。 */ thread?: string; /** キャラクターの視点・記憶を引き継いだ依頼。 */ character?: CharacterAsk; consult?: ConsultStart }): TaskRecord[] {
    const group = randomUUID().slice(0, 8);
    // 並べる順。目隠しなら混ぜる（頼んだ順で見分けられないように）
    const slots = o.agents.map((_, i) => i);
    if (o.blind) for (let i = slots.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [slots[i], slots[j]] = [slots[j]!, slots[i]!];
    }
    const now = new Date().toISOString();
    const attached = attachmentMeta(o.attachments);
    const made: TaskRecord[] = [];
    for (const [n, def] of o.agents.entries()) {
      const t: TaskRecord = {
        id: `${now.replace(/[-:T.Z]/g, "").slice(0, 14)}-${randomUUID().slice(0, 6)}`,
        prompt: o.prompt,
        group,
        ...(o.blind ? { blind: true } : {}),
        ...(o.remote ? { remote: true } : {}),
        slot: slots[n]!,
        agent: { id: def.id, name: def.name, protocol: def.protocol, ...(def.options && Object.keys(def.options).length > 0 ? { options: def.options } : {}), ...(def.label ? { label: def.label } : {}) },
        capabilities: null,
        status: "preparing",
        workcopy: null,
        created: now,
        updated: now,
        ...(o.target ? { target: o.target } : {}),
        ...(o.targets && o.targets.length > 0 ? { targets: structuredClone([...o.targets]) } : {}),
        ...(attached ? { attachments: structuredClone(attached) } : {}),
        // 続ける依頼の id を持つのは、続けたときだけ（無ければ組の id が依頼。前の版の記録と同じ読み方）。相談は、いつも依頼の id を持つ
        ...(o.consult ? { stage: "consult" as const, thread: o.consult.thread ?? o.thread ?? group, consult: structuredClone(o.consult.info) } : { ...(o.thread ? { thread: o.thread } : {}), ...(o.character ? { character: structuredClone(o.character) } : {}) }),
        events: [],
        changes: [],
        gate: null,
      };
      this.tasks.set(t.id, t);
      this.save(t);
      made.push(t);
      if (o.consult) void this.runConsult(t, def, o.consult);
      else void this.run(t, def, undefined, o.attachments);
    }
    return made;
  }

  /** 相談を動かす。投げられたら失敗として残す（止めたもの cancelled は、答えを作る側が決める）。 */
  private async runConsult(t: TaskRecord, def: AgentDefinition, consult: ConsultStart): Promise<void> {
    try {
      await consult.run(t, def);
    } catch (e) {
      if (t.status !== "cancelled") {
        t.status = "failed";
        t.error = e instanceof Error ? e.message : String(e);
      }
      this.touch(t);
    } finally {
      this.cancelers.delete(t.id);
    }
  }

  /** 相談を止める口を登録する（cancel が呼ぶ。null で外す）。 */
  setCanceler(id: string, stop: (() => void | Promise<void>) | null): void {
    if (stop) this.cancelers.set(id, stop);
    else this.cancelers.delete(id);
  }

  /** 続けて頼む（終わったあと。同じまたは別のエージェントへ、同じ作業コピーのまま引き継いで頼める）。 */
  async followUp(
    id: string,
    text: string,
    def?: AgentDefinition & { options?: Record<string, string>; label?: string },
    targets?: readonly TaskTargetItem[],
    attachments?: readonly PromptAttachment[],
  ): Promise<void> {
    const t = this.must(id);
    if (t.stage === "consult") throw new Error("相談には続けて頼めません（新しい相談として送ってください）");
    if (t.plan) throw new Error("計画の依頼には続けて頼めません（子の仕事に続けて頼むか、新しい依頼として送ってください）");
    if (t.status === "running" || t.status === "waiting" || t.status === "preparing" || t.status === "checking") throw new Error("動いている途中です");
    if (t.status === "adopted" || t.status === "discarded") throw new Error("反映したか捨てた仕事には頼めません");
    if (!t.workcopy) throw new Error("作業コピーがありません");

    const completedTurns = taskTurnsOf(t);
    const prevKey = providerKeyOf(t.agent);
    if (!t.providerThreads?.[prevKey] && completedTurns.length > 0) {
      const prevSession = this.warmSessions.get(id)?.get(prevKey) ?? this.sessions.get(id);
      t.providerThreads = {
        ...(t.providerThreads ?? {}),
        [prevKey]: {
          turnCursor: completedTurns.length,
          name: t.agent.name,
          ...(prevSession?.providerSessionId ? { sessionId: prevSession.providerSessionId } : {}),
        },
      };
    }

    const prevApproval = t.agent.options?.[APPROVAL_OPTION_ID];
    const switched = !!def && (def.id !== t.agent.id || (def.options !== undefined && providerKeyOf(def) !== prevKey));
    if (def && switched) {
      const mergedOpts = { ...(def.options ?? {}) };
      if (prevApproval && mergedOpts[APPROVAL_OPTION_ID] === undefined) mergedOpts[APPROVAL_OPTION_ID] = prevApproval;
      t.agent = {
        id: def.id,
        name: def.name,
        protocol: def.protocol,
        ...(Object.keys(mergedOpts).length > 0 ? { options: mergedOpts } : {}),
        ...(def.label ? { label: def.label } : {}),
      };
    }

    const nextKey = providerKeyOf(t.agent);
    const warm = this.warmSessions.get(id)?.get(nextKey) ?? (!switched ? this.sessions.get(id) : undefined);
    if (!warm && !def) throw new Error("エージェントがもう動いていません");

    const prevState = t.providerThreads?.[nextKey];
    const inputs = attachments?.length ? stageTaskAttachments(t.workcopy.path, attachments) : undefined;
    const send = (session: AgentSession, signal: AbortSignal, dispatchId: number, freshConnect: boolean) => {
      const resumedNative = freshConnect && !!prevState?.sessionId && session.providerSessionId === prevState.sessionId;
      const cursor = !freshConnect || resumedNative ? (prevState?.turnCursor ?? 0) : 0;
      const missed = completedTurns.slice(cursor);
      const delta = buildTaskDeltaNote(missed, t, freshConnect && !resumedNative && completedTurns.length > 0);
      // 記録には作者の文を残し、対象の節と引き継ぎ差分はエージェントへ渡す文にだけ足す。
      const aimed = targets && targets.length > 0 ? structuredClone([...targets]) : null;
      const attached = attachmentMeta(attachments);
      this.push(t, {
        type: "status",
        text: `${FOLLOW_UP_PREFIX}${text}`,
        ...(aimed ? { targets: aimed } : {}),
        ...(attached ? { attachments: attached } : {}),
        ...(switched ? { agent: structuredClone(t.agent) } : {}),
      });
      const parts = [
        ...(delta ? [delta] : []),
        ...(aimed ? [targetsNote(aimed, null).join("\n")] : []),
        text,
      ];
      return this.turn(t, session, signal, parts.join("\n\n"), inputs, dispatchId);
    };
    return this.prepareTurn(t, def, send, undefined, warm);
  }

  cancel(id: string): Promise<void> {
    // 計画（親が分けたあと）は、全体を止める
    const t = this.tasks.get(id);
    if (t?.plan && t.plan.phase !== "planning") return this.planStop(id).then(() => undefined);
    // 相談は、答えを作る側が登録した止める口で止める（エージェントの会話を TaskManager は持たない）
    const stop = this.preparing.get(id) ?? this.cancelers.get(id);
    if (stop) return Promise.resolve(stop());
    const s = this.sessions.get(id);
    return s ? s.cancel() : Promise.resolve();
  }

  /**
   * 承認に答える。remember が "request" で、許可の選択肢を選んだなら、その承認から依頼ごとの規則（種類と鍵）を作って記録に足し
   * （作業コピーの外、ネットワークに出るものは覚えない）、エージェントの「いつも許可」には頼らず「この一回だけ許可」で答える。
   * 同じ依頼のほかの待っている承認も、規則に当てはまれば、その場で答える。
   */
  answer(id: string, approvalId: string, optionId: string, remember?: "request"): void {
    const t = this.tasks.get(id);
    const e = this.pending.get(id)?.get(approvalId);
    const picked = e?.options.find((o) => o.id === optionId);
    if (!t || !e || !picked) return;
    const rememberAllow = remember === "request" && picked.kind.startsWith("allow");
    if (rememberAllow) {
      const once = allowOption(e.options);
      if (!once) return;
      optionId = once.id;
    }
    let learned = false;
    if (rememberAllow && rememberable({ keys: e.keys ?? [], risk: e.risk ?? { level: "unknown", reasons: [] } })) {
      const kind = e.kind ?? "tool";
      const thread = this.threadTasks(threadOf(t));
      const now = new Date().toISOString();
      for (const key of e.keys ?? []) {
        if (thread.some((x) => x.approvalRules?.some((r) => r.kind === kind && r.key === key))) continue;
        t.approvalRules = [...(t.approvalRules ?? []), { id: `r-${randomUUID().slice(0, 12)}`, kind, key, label: ruleLabel(kind, key), action: "allow", origin: "request", created: now }];
        learned = true;
      }
      if (learned) this.touch(t);
    }
    this.sessions.get(id)?.answer(approvalId, optionId);
    if (remember === "request") this.sweep(threadOf(t), { id, approvalId });
  }

  /** 依頼ごとの規則を外す（同じ依頼のどの記録にあっても）。外したら true。 */
  removeRule(id: string, ruleId: string): boolean {
    const t = this.must(id);
    let removed = false;
    for (const x of this.threadTasks(threadOf(t))) {
      const kept = (x.approvalRules ?? []).filter((r) => r.id !== ruleId);
      if (kept.length === (x.approvalRules ?? []).length) continue;
      if (kept.length > 0) x.approvalRules = kept;
      else delete x.approvalRules;
      removed = true;
      this.touch(x);
    }
    return removed;
  }

  /**
   * 依頼の承認の設定を途中で切り替える（同じ依頼の全記録と計画の未開始ジョブに反映し、
   * 新しい設定で自動許可になる承認待ちがあればその場で許可して再開させる）。
   */
  setApproval(id: string, level: ApprovalLevel): TaskRecord {
    const t = this.must(id);
    if (t.stage === "consult") throw new Error("相談には承認の設定はありません");
    const applyOptions = (opts: Record<string, string> | undefined): Record<string, string> | undefined => {
      const next = { ...(opts ?? {}) };
      if (level === "") delete next[APPROVAL_OPTION_ID];
      else next[APPROVAL_OPTION_ID] = level;
      return Object.keys(next).length > 0 ? next : undefined;
    };
    const list = this.threadTasks(threadOf(t));
    for (const x of list) {
      if (x.stage === "consult") continue;
      const nextOpts = applyOptions(x.agent.options);
      const { options: _prev, ...agentRest } = x.agent;
      x.agent = { ...agentRest, ...(nextOpts ? { options: nextOpts } : {}) };
      if (x.plan) {
        x.plan = {
          ...x.plan,
          jobs: x.plan.jobs.map((job) => {
            if (!job.agent) return job;
            const jobOpts = applyOptions(job.agent.options);
            const { options: _jobPrev, ...jobAgentRest } = job.agent;
            return { ...job, agent: { ...jobAgentRest, ...(jobOpts ? { options: jobOpts } : {}) } };
          }),
        };
      }
      this.touch(x);
    }
    for (const x of list) {
      if (x.stage === "consult") continue;
      const waiting = this.pending.get(x.id);
      if (!waiting) continue;
      for (const e of [...waiting.values()]) {
        const d = decideApproval(
          { kind: e.kind ?? "tool", keys: e.keys ?? [], risk: e.risk ?? { level: "unknown", reasons: [] } },
          { level, request: this.requestRules(x), agent: this.agentRules(x) },
        );
        const allow = allowOption(e.options);
        if (d.action !== "allow" || !allow) continue;
        const note = e.risk && RISK_NOTE[e.risk.level] ? `（${RISK_NOTE[e.risk.level]}）` : "";
        this.push(x, { type: "status", text: `尋ねずに許可しました: ${e.title}${e.detail ? ` ${e.detail.slice(0, 120)}` : ""}${note}` });
        this.sessions.get(x.id)?.answer(e.id, allow.id);
      }
    }
    return t;
  }

  /**
   * 取り込む（paths を渡すとそのファイルだけ。picks を渡すと、シナリオはそのまとまりだけ。rewrite を渡すと、案の中身を書き換えてから取り込む。adopt.ts）。
   * 記録の adopted は、前に取り込んだものに今回の結果を重ねる（今回扱ったファイルの、ぶつかった・一部だけの印は今回のもので置き換える）。
   * 一部だけ取り込んだファイルや、一つも選ばずに残したファイルがあるうちは、反映済みにしない（残りを同じ案から取り込める）。
   */
  adopt(id: string, paths?: readonly string[], picks?: Readonly<Record<string, readonly number[]>>, rewrite?: AdoptRewrite): TaskRecord {
    const t = this.must(id);
    // 計画は、子がすべて終わって、まとめた結果ができてから（子の結果は、まとめた変更セットとして反映する）
    if (t.plan && t.plan.phase !== "done") throw new Error("子の仕事が終わってから、まとめて反映してください");
    // 子に続けて頼んでいる間と、まとめ直している間は、古い結果を入れないよう反映しない
    if (t.plan && (this.childrenOf(t).some((c) => jobState(c) === "running") || (this.mergeBusy.get(t.id) ?? 0) > 0)) throw new Error("子の仕事が動いているか、まとめ直しています。終わってから、まとめて反映してください");
    const w = this.workcopy(t);
    if (!w) throw new Error("作業コピーがありません");
    const changes = changedFiles(w, this.host.assets);
    const { skipped, ...r } = adopt(w, changes, this.host.writer, paths, picks, rewrite);
    const done = new Set(changes.map((c) => c.path).filter((p) => !paths || paths.includes(p)));
    const prev = t.adopted;
    // 前の印は、今回扱わず、まだ変わっているファイルのものだけ残す（続けて頼んで元に戻ったファイルの印を居座らせない）
    const current = new Set(changes.map((c) => c.path));
    const keep = (list: readonly string[] | undefined) => (list ?? []).filter((p) => !done.has(p) && current.has(p));
    const partial = [...new Set([...keep(prev?.partial), ...(r.partial ?? [])])];
    t.adopted = {
      written: [...new Set([...(prev?.written ?? []), ...r.written])],
      conflicts: [...new Set([...keep(prev?.conflicts), ...r.conflicts])],
      merged: [...new Set([...(prev?.merged ?? []), ...r.merged])],
      ...(partial.length > 0 ? { partial } : {}),
    };
    if (t.adopted.conflicts.length === 0 && partial.length === 0 && !skipped && (!paths || paths.length === changes.length)) {
      t.status = "adopted";
      void this.closeSession(id);
      // まとめて反映した子（まとめに入ったもの）は、反映済みにする（確認待ちに残さない）。ぶつかって入らなかった子は、確認待ちのまま残る
      if (t.plan) for (const i of t.plan.merge?.merged ?? []) {
        const c = this.tasks.get(t.plan.jobs[i]?.task ?? "");
        if (c?.status !== "ready") continue;
        c.status = "adopted";
        void this.closeSession(c.id);
        this.touch(c);
      }
    }
    this.touch(t);
    return t;
  }

  /**
   * 反映で変わる、記録の状態（状態、取り込みの結果、一部だけ取り込んだファイルの控え、計画の子の状態）。反映の前に控え、反映を元に戻すときに戻す。
   * 作業コピーが無ければ投げる。
   */
  adoptState(id: string): AdoptState {
    const t = this.must(id);
    const w = this.workcopy(t);
    if (!w) throw new Error("作業コピーがありません");
    return {
      status: t.status,
      ...(t.adopted ? { adopted: structuredClone(t.adopted) } : {}),
      taken: readTakenRaw(w),
      children: t.plan ? this.childrenOf(t).map((c) => ({ id: c.id, status: c.status })) : [],
    };
  }

  /**
   * 反映を元に戻したあと、記録を、反映の直前の状態へ戻す（確認待ちへ戻り、一部だけ反映していた案は、その一部を反映した状態へ戻る）。
   * ファイルを戻すのは、呼ぶ側（制作画面のサーバーが、反映の直前の中身を控えている）。
   */
  restoreAdopt(id: string, state: AdoptState): TaskRecord {
    const t = this.must(id);
    const w = this.workcopy(t);
    if (!w) throw new Error("作業コピーがありません");
    writeTakenRaw(w, state.taken);
    t.status = state.status;
    if (state.adopted) t.adopted = structuredClone(state.adopted);
    else delete t.adopted;
    // まとめて反映した計画は、反映済みにした子も戻す
    for (const c of state.children) {
      const child = this.tasks.get(c.id);
      if (!child || child.status === c.status) continue;
      child.status = c.status;
      this.touch(child);
    }
    this.touch(t);
    return t;
  }

  /** 捨てる（作業コピーを消す）。記録は残す。 */
  async discard(id: string): Promise<TaskRecord> {
    const t = this.must(id);
    const parent = this.parentOf(t);
    // 計画は、段を閉じてから子の仕事も捨てる（動いている子が止まっても、待っていた仕事を新しく始めない）
    if (t.plan) await this.cascade(t, (c) => this.discard(c.id));
    await this.preparing.get(id)?.();
    await this.closeSession(id);
    if (t.workcopy) removeWorkcopy(this.host.root, t.workcopy, this.host.env.PATH ?? "");
    this.copies.delete(id);
    t.status = t.status === "adopted" ? "adopted" : "discarded";
    t.workcopy = null;
    this.touch(t);
    // 子を一つだけ捨てたら、まとめ直す（その子の変更は外れる）
    if (parent) this.remergeAfter(parent);
    return t;
  }

  /** 計画の親を片付けるとき、動いている計画は段を止めてから、子を一つずつ片付ける。片付けている間は、子のまとめ直しをしない。 */
  private async cascade(parent: TaskRecord, each: (child: TaskRecord) => Promise<unknown>): Promise<void> {
    const plan = parent.plan!;
    if (plan.phase === "running" || plan.phase === "merging") plan.phase = "stopped";
    this.cascading.add(parent.id);
    try {
      for (const c of this.childrenOf(parent)) await each(c);
    } finally {
      this.cascading.delete(parent.id);
    }
  }

  /** 子の結果が変わった（捨てた、消した）あと、まとめ直す。 */
  private remergeAfter(parent: TaskRecord): void {
    const phase = parent.plan?.phase;
    if (this.cascading.has(parent.id) || this.tasks.get(parent.id) !== parent) return;
    if (phase === "done" || phase === "running") this.mergeSoon(parent, phase === "done");
  }

  /** 記録ごと消す（作業コピーも）。動いている相談は止めてから消す。 */
  async remove(id: string): Promise<void> {
    const t = this.tasks.get(id);
    if (!t) return;
    const parent = this.parentOf(t);
    // 計画は、段を閉じてから、子の記録も消す
    if (t.plan) await this.cascade(t, (c) => this.remove(c.id));
    const stop = this.cancelers.get(id);
    this.cancelers.delete(id);
    // 止めるときの失敗（もう終わっていた）は扱わない
    if (stop) await Promise.resolve(stop()).catch(() => undefined);
    // 作業コピーを消せなくても（もう無い）、記録は消す
    await this.discard(id).catch(() => undefined);
    this.tasks.delete(id);
    // 返事の断片のまとめ書きが残っていても、消した記録を書き戻さない
    clearTimeout(this.notifications.get(id)?.timer);
    this.notifications.delete(id);
    clearTimeout(this.saveTimer.get(id));
    this.saveTimer.delete(id);
    rmSync(join(this.store, "tasks", `${id}.json`), { force: true });
    this.host.removed?.(t);
    if (parent) this.remergeAfter(parent);
  }

  /** 作業コピーのフォルダ（比べて遊ぶときに使う）。 */
  workcopyPath(id: string): string | null {
    return this.get(id)?.workcopy?.path ?? null;
  }

  /** 表示する素材ごとに台本の控えを読み直さず、依頼が持つ作業コピーを引く。 */
  workcopyForTask(id: string): Workcopy | null {
    const task = this.get(id);
    return task ? this.workcopy(task) : null;
  }

  /** 変わったファイルと関門を、作業コピーで流し直す。 */
  async recheck(id: string): Promise<TaskRecord> {
    const t = this.must(id);
    // 計画は、子の結果をまとめ直して、関門を流し直す
    if (t.plan) {
      await this.mergeNow(t, t.plan.phase === "done");
      return t;
    }
    await this.collect(t);
    return t;
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.preparing.values()].map((stop) => stop()));
    for (const id of [...this.sessions.keys()]) await this.closeSession(id);
    for (const update of this.notifications.values()) clearTimeout(update.timer);
    this.notifications.clear();
    for (const [id, timer] of this.saveTimer) {
      clearTimeout(timer);
      const task = this.get(id);
      if (task) this.save(task);
    }
    this.saveTimer.clear();
  }

  // ---- 計画（親子の振り分け。docs/design/ai-mode.md 第 10 章 1） ----

  /**
   * 計画を作る。親の記録を作り、親が子の仕事の一覧に分ける（待たずに返す）。分け終わると phase が review になり、作者の確認を待つ
   * （確認するまで、子は一つも始まらない）。ask は親の答えの文を返す（読み取りだけの会話）。defs は、子に使えるエージェント（親を含む）。
   */
  plan(o: { prompt: string; agent: PlanAgent; target?: TaskRecord["target"]; planPrompt: string; ask(prompt: string, signal: AbortSignal): Promise<string>; defs: ReadonlyMap<string, PlanAgent> }): TaskRecord {
    const now = new Date().toISOString();
    const t: TaskRecord = {
      id: this.newId(now),
      prompt: o.prompt,
      group: randomUUID().slice(0, 8),
      slot: 0,
      agent: { id: o.agent.id, name: o.agent.name, protocol: o.agent.protocol, ...(o.agent.options && Object.keys(o.agent.options).length > 0 ? { options: o.agent.options } : {}), ...(o.agent.label ? { label: o.agent.label } : {}) },
      capabilities: null,
      status: "running",
      workcopy: null,
      created: now,
      updated: now,
      ...(o.target ? { target: o.target } : {}),
      events: [],
      changes: [],
      gate: null,
      plan: { phase: "planning", jobs: [], parallel: PLAN_PARALLEL_DEFAULT },
    };
    this.tasks.set(t.id, t);
    this.planDefs.set(t.id, o.defs);
    this.save(t);
    void this.runPlan(t, o.planPrompt, o.ask);
    return t;
  }

  private async runPlan(t: TaskRecord, prompt: string, ask: (prompt: string, signal: AbortSignal) => Promise<string>): Promise<void> {
    const ctl = new AbortController();
    this.cancelers.set(t.id, () => ctl.abort());
    try {
      this.push(t, { type: "status", text: "子の仕事に分けています" });
      const answer = await ask(prompt, ctl.signal);
      const plan = ctl.signal.aborted ? null : parsePlanAnswer(answer, (file) => this.scenesOf(file));
      if (ctl.signal.aborted) throw new Error("止めました");
      if (!plan) throw new Error("親のエージェントの答えから、子の仕事の一覧を読めませんでした");
      t.plan = { ...t.plan!, phase: "review", jobs: plan.jobs, ...(plan.shared ? { shared: plan.shared } : {}) };
      t.status = "ready";
      this.push(t, { type: "status", text: `子の仕事 ${plan.jobs.length} 件に分けました` });
    } catch (e) {
      if (ctl.signal.aborted) {
        t.plan!.phase = "stopped";
        t.status = "cancelled";
      } else {
        t.plan!.phase = "failed";
        t.status = "failed";
        t.error = e instanceof Error ? e.message : String(e);
      }
      this.touch(t);
    } finally {
      this.cancelers.delete(t.id);
    }
  }

  /** 計画を直す。確認のあいだは何でも直せる。始めたあとは、まだ動かし始めていない仕事と、同時に動かす数だけ（動かし始めた仕事は変えられない）。 */
  planEdit(id: string, edit: { jobs?: unknown; parallel?: unknown }): TaskRecord {
    const t = this.mustPlan(id);
    const plan = t.plan!;
    if (plan.phase === "planning") throw new Error("親が分けている途中です");
    if (plan.phase !== "review" && plan.phase !== "running" && plan.phase !== "paused") throw new Error("この計画は直せません");
    if (edit.jobs !== undefined) {
      const { jobs: next, dropped } = cleanJobs(edit.jobs, (file) => this.scenesOf(file), true);
      if (dropped > 0) throw new Error("台本にないファイルかシーンの仕事があります");
      if (plan.phase !== "review") {
        // 動かし始めた仕事は、同じ番号に同じまま残っていること（番号がずれると、子の記録と合わなくなる）
        plan.jobs.forEach((job, i) => {
          if (job.task && JSON.stringify(next[i]) !== JSON.stringify(job)) throw new Error("動かし始めた仕事は変えられません");
        });
      } else {
        // 確認のあいだは、子の記録はまだ無いので、持ち越さない
        for (const job of next) delete job.task;
      }
      plan.jobs = next;
    }
    if (edit.parallel !== undefined) plan.parallel = clampParallel(edit.parallel);
    this.touch(t);
    if (plan.phase === "running") this.schedule(t);
    return t;
  }

  /**
   * 計画を始める（確認のあと。制作画面を閉じて止まった計画の続きも）。担当を台本から引き直して確かめ（実在しないシーン、重なり）、
   * 子を、同時に動かす数まで始める。defs は、子に使えるエージェント（親を含む）。
   */
  planStart(id: string, defs: ReadonlyMap<string, PlanAgent>, context?: string): TaskRecord {
    const t = this.mustPlan(id);
    const plan = t.plan!;
    if (plan.phase !== "review" && plan.phase !== "paused") throw new Error("この計画は、確認のあとにだけ始められます");
    const cleaned = cleanJobs(plan.jobs, (file) => this.scenesOf(file), true).jobs;
    if (cleaned.length === 0) throw new Error("子の仕事がありません");
    if (cleaned.length !== plan.jobs.length) throw new Error("台本にないファイルかシーンの仕事があります。計画を直してください");
    const overlaps = overlappingJobs(cleaned);
    if (overlaps.length > 0) throw new Error(`担当が重なっています: 仕事 ${overlaps[0]![0] + 1} と ${overlaps[0]![1] + 1}${overlaps.length > 1 ? ` ほか ${overlaps.length - 1} 組` : ""}`);
    for (const job of cleaned) {
      const agent = job.agent?.id ?? t.agent.id;
      if (!defs.has(agent)) throw new Error(`エージェント ${agent} が見つかりません`);
    }
    plan.jobs = cleaned;
    if (context && !plan.context) plan.context = context;
    plan.group ??= randomUUID().slice(0, 8);
    plan.phase = "running";
    t.status = "running";
    delete t.error;
    this.planDefs.set(id, defs);
    this.push(t, { type: "status", text: `子の仕事 ${cleaned.length} 件を、同時に ${plan.parallel} 件まで動かします` });
    this.schedule(t);
    return t;
  }

  /** 全体を止める。動いている子を止め、待っている仕事は始めない。まとめた結果は残す。 */
  async planStop(id: string): Promise<TaskRecord> {
    const t = this.mustPlan(id);
    const plan = t.plan!;
    if (plan.phase === "planning") {
      await this.cancelers.get(id)?.();
      return t;
    }
    plan.phase = "stopped";
    t.status = "cancelled";
    this.touch(t);
    // 止められなかった子（もう終わっていた）は扱わない
    for (const c of this.childrenOf(t)) if (jobState(c) === "running") await this.cancel(c.id).catch(() => undefined);
    return t;
  }

  /**
   * 計画の中で失敗・中止したサブタスク単体を再実行する（新しい作業コピーと新しいディスパッチ世代で起動し直し、完了後に再統合する）。
   */
  async planRetry(id: string, jobIndex: number, defs: ReadonlyMap<string, PlanAgent>): Promise<TaskRecord> {
    const t = this.mustPlan(id);
    const plan = t.plan!;
    if (!Number.isInteger(jobIndex) || jobIndex < 0 || jobIndex >= plan.jobs.length) throw new Error("その仕事はありません");
    if (plan.phase !== "running" && plan.phase !== "done" && plan.phase !== "paused" && plan.phase !== "stopped") {
      throw new Error("この計画は直せません");
    }
    const job = plan.jobs[jobIndex]!;
    const old = job.task ? this.tasks.get(job.task) : undefined;
    const state = jobState(old);
    if (state !== "failed" && state !== "cancelled") {
      throw new Error("失敗または中止したサブタスクだけ再実行できます");
    }
    const agentId = job.agent?.id ?? t.agent.id;
    if (!defs.has(agentId)) throw new Error(`エージェント ${agentId} が見つかりません`);
    if (old) {
      await this.preparing.get(old.id)?.();
      await this.closeSession(old.id);
      if (old.workcopy) removeWorkcopy(this.host.root, old.workcopy, this.host.env.PATH ?? "");
      this.copies.delete(old.id);
      this.activeDispatch.delete(old.id);
      clearTimeout(this.notifications.get(old.id)?.timer);
      this.notifications.delete(old.id);
      clearTimeout(this.saveTimer.get(old.id));
      this.saveTimer.delete(old.id);
      this.tasks.delete(old.id);
      rmSync(join(this.store, "tasks", `${old.id}.json`), { force: true });
      this.host.removed?.(old);
    }
    delete job.task;
    this.planDefs.set(id, defs);
    plan.phase = "running";
    t.status = "running";
    delete t.error;
    this.touch(t);
    this.schedule(t);
    return t;
  }

  private mustPlan(id: string): TaskRecord {
    const t = this.must(id);
    if (!t.plan) throw new Error("計画の依頼ではありません");
    return t;
  }

  /** 台本のシーン（# ラベル）の名前の並び。台本が無ければ null（名前が台本のフォルダの外を指すときも）。 */
  private scenesOf(file: string): string[] | null {
    if (file.includes("\\") || file.includes("\0") || file.split("/").some((p) => p === "" || p.startsWith("."))) return null;
    const text = this.host.writer.read(`${this.host.scenario ?? "scenario"}/${file}.lim`);
    return text === null ? null : sceneRanges(text).map((r) => r.label);
  }

  /** 計画の子の記録（子の組に並ぶもの）。 */
  private childrenOf(parent: TaskRecord): TaskRecord[] {
    const group = parent.plan?.group;
    if (!group) return [];
    return [...this.tasks.values()].filter((c) => c.group === group && c.thread === threadOf(parent) && c.id !== parent.id);
  }

  private parentOf(child: TaskRecord): TaskRecord | null {
    if (!child.thread) return null;
    for (const p of this.tasks.values()) if (p.plan && p.plan.group === child.group && threadOf(p) === child.thread) return p;
    return null;
  }

  private newId(now: string): string {
    return `${now.replace(/[-:T.Z]/g, "").slice(0, 14)}-${randomUUID().slice(0, 6)}`;
  }

  /** 子の仕事が終わった（確認待ち、失敗、止めた）。次の仕事を始め、まとめ直す。 */
  private onSettled(t: TaskRecord): void {
    const parent = this.parentOf(t);
    if (!parent?.plan) return;
    if (this.cascading.has(parent.id)) return;
    const finished = this.schedule(parent);
    if (finished) return;
    // 子の結果が変わったら（終わった、続けて頼んだあとに終わった、失敗した）、まとめ直す
    if (parent.plan.phase === "running" && jobState(t) === "ready") this.mergeSoon(parent, false);
    else if (parent.plan.phase === "done") this.mergeSoon(parent, true);
  }

  /** 始められる仕事を始める。すべて終わって、これ以上始められなければ、まとめて true。 */
  private schedule(parent: TaskRecord): boolean {
    const plan = parent.plan;
    const defs = this.planDefs.get(parent.id);
    if (!plan || plan.phase !== "running" || !defs) return false;
    // 記録を消した子の仕事は、止めたものとして扱う（始め直さない）
    const states = plan.jobs.map((job) => (job.task ? (this.tasks.has(job.task) ? jobState(this.tasks.get(job.task)) : "cancelled") : "waiting"));
    const go = nextJobs(plan.jobs, states, plan.parallel);
    for (const i of go) this.startChild(parent, i, defs);
    if (go.length > 0 || states.includes("running")) return false;
    plan.phase = "merging";
    this.touch(parent);
    this.mergeSoon(parent, true);
    return true;
  }

  /** 一つの子の仕事を始める（子の記録を作り、作業コピーを作って動かす。先の仕事があれば、その結果を重ねた台本から始める）。 */
  private startChild(parent: TaskRecord, i: number, defs: ReadonlyMap<string, PlanAgent>): void {
    const plan = parent.plan!;
    const job = plan.jobs[i]!;
    const base = defs.get(job.agent?.id ?? parent.agent.id)!;
    const options = job.agent ? job.agent.options : parent.agent.options;
    const def: PlanAgent = { ...base, ...(options && Object.keys(options).length > 0 ? { options } : {}) };
    const overlay = this.overlayFor(parent, i);
    const scenario = this.host.scenario ?? "scenario";
    const file = `${scenario}/${job.scope.file}.lim`;
    const text = overlay?.get(file) ?? this.host.writer.read(file) ?? "";
    const ranges = scopeRanges(text, job.scope);
    const from = ranges ? Math.min(...ranges.map((r) => r[0])) : 1;
    const to = ranges ? Math.max(...ranges.map((r) => r[1])) : text.split("\n").length;
    const places = job.scope.scenes?.length ? job.scope.scenes.map((s) => `#${s}`).join("、") : "ファイル全体";
    const now = new Date().toISOString();
    const t: TaskRecord = {
      id: this.newId(now),
      prompt: `${job.prompt}\n\n担当: ${file} の ${places}（${from}〜${to} 行）。この外の行は変えないでください。ほかの仕事が、別の作業コピーで同時に進んでいます。`,
      group: plan.group!,
      slot: i,
      thread: threadOf(parent),
      agent: { id: def.id, name: def.name, protocol: def.protocol, ...(def.options && Object.keys(def.options).length > 0 ? { options: def.options } : {}), ...(def.label ? { label: def.label } : {}) },
      capabilities: null,
      status: "preparing",
      workcopy: null,
      created: now,
      updated: now,
      target: { file: job.scope.file, line: from, ...(to > from ? { to } : {}), ...(job.scope.scenes?.length === 1 ? { label: job.scope.scenes[0]! } : {}) },
      events: [],
      changes: [],
      gate: null,
    };
    this.tasks.set(t.id, t);
    job.task = t.id;
    this.save(t);
    this.touch(parent);
    void this.run(t, def, overlay);
  }

  /** 先の仕事（after）の結果を重ねた台本（先の仕事が無ければ undefined）。重ねられなかった子の分は入れない。 */
  private overlayFor(parent: TaskRecord, i: number): Map<string, string> | undefined {
    const plan = parent.plan!;
    const after = plan.jobs[i]!.after ?? [];
    if (after.length === 0) return undefined;
    const results = this.resultsOf(parent, after);
    return mergeChildren((p) => this.host.writer.read(p), results, this.host.scenario ?? "scenario").files;
  }

  /** 終わった子（確認待ちか反映済み）の変更（担当と、作業コピーを作ったときの中身、変わったファイルの今の中身）。 */
  private resultsOf(parent: TaskRecord, only?: readonly number[]): ChildResult[] {
    const out: ChildResult[] = [];
    parent.plan!.jobs.forEach((job, i) => {
      if (only && !only.includes(i)) return;
      const c = job.task ? this.tasks.get(job.task) : undefined;
      if (!c || (c.status !== "ready" && c.status !== "adopted")) return;
      const w = this.workcopy(c);
      if (!w) return;
      const files = new Map<string, string | null>();
      for (const f of changedFiles(w, this.host.assets)) files.set(f.path, f.kind === "deleted" ? null : draftText(w, f.path));
      out.push({ job: i, scope: job.scope, base: w.base, files });
    });
    return out;
  }

  private mergeChain = new Map<string, Promise<void>>();

  /** 子の結果をまとめ直す（順に一つずつ。final が true なら、まとめ終えたところで計画を終える）。 */
  private mergeSoon(parent: TaskRecord, final = false): void {
    this.mergeBusy.set(parent.id, (this.mergeBusy.get(parent.id) ?? 0) + 1);
    const next = (this.mergeChain.get(parent.id) ?? Promise.resolve())
      .then(() => this.mergeNow(parent, final))
      .catch((e: unknown) => {
        parent.error = e instanceof Error ? e.message : String(e);
        if (final && parent.plan) {
          parent.plan.phase = "done";
          parent.status = "failed";
        }
        this.touch(parent);
      })
      .finally(() => this.mergeBusy.set(parent.id, (this.mergeBusy.get(parent.id) ?? 1) - 1));
    this.mergeChain.set(parent.id, next);
  }

  /** まとめ直しを待っている数（親ごと）。待っている間は、親を反映しない。 */
  private mergeBusy = new Map<string, number>();
  /** 片付けている最中の親（子のまとめ直しをしない）。 */
  private cascading = new Set<string>();

  /**
   * 子の結果を、一つの変更セットにまとめる。作者の今の作品の新しい作業コピーを作り、子の変更（台本、そのほかの文字のファイル、素材）を重ね、
   * 変わったファイルと関門を親の記録に入れる。前のまとめは消す。ぶつかった子は重ねない（子ごとに確認して反映する）。
   */
  private async mergeNow(parent: TaskRecord, final: boolean): Promise<void> {
    const plan = parent.plan;
    if (!plan || this.tasks.get(parent.id) !== parent) return;
    const scenario = this.host.scenario ?? "scenario";
    const assets = this.host.assets ?? "assets";
    const results = this.resultsOf(parent);
    const outcome = mergeChildren((p) => this.host.writer.read(p), results, scenario);
    if (parent.workcopy) removeWorkcopy(this.host.root, parent.workcopy, this.host.env.PATH ?? "");
    parent.workcopy = null;
    this.copies.delete(parent.id);
    parent.changes = [];
    parent.gate = null;
    const conflicts = [...outcome.conflicts];
    let issues: PlanIssue[] = [];
    if (outcome.merged.length > 0) {
      const w = await createWorkcopy(this.host.root, join(this.store, "work", parent.id), { path: this.host.env.PATH ?? "", ...(this.host.assets ? { assets: this.host.assets } : {}) });
      for (const [path, text] of outcome.files) {
        const target = workFile(w.path, path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, text);
      }
      // 素材は、重ねた子の分を写す（同じ素材を別の中身で変えた子は、先の子を残して、ぶつかったものとして出す）
      const placed = new Map<string, Buffer>();
      for (const r of results) {
        if (!outcome.merged.includes(r.job)) continue;
        const c = this.tasks.get(plan.jobs[r.job]!.task!)!;
        const cw = this.workcopy(c);
        if (!cw) continue;
        for (const a of diffAssets(cw, this.host.root, assets).changes) {
          const from = workFile(cw.path, join(workcopyAssets(assets), a.path));
          const body = readFileSync(from);
          const earlier = placed.get(a.path);
          if (earlier) {
            if (Buffer.compare(earlier, body) !== 0) conflicts.push({ path: `${assets}/${a.path}`, job: r.job });
            continue;
          }
          placed.set(a.path, body);
          const to = workFile(w.path, join(workcopyAssets(assets), a.path));
          mkdirSync(dirname(to), { recursive: true });
          copyFileSync(from, to);
        }
      }
      // まとめている間に、親を捨てた・消した（作った作業コピーは使わずに消す）
      if (this.tasks.get(parent.id) !== parent || parent.status === "discarded") {
        removeWorkcopy(this.host.root, w, this.host.env.PATH ?? "");
        return;
      }
      this.copies.set(parent.id, w);
      parent.workcopy = { kind: w.kind, path: w.path };
      parent.changes = changedFiles(w, this.host.assets);
      parent.gate = parent.changes.length > 0 ? await this.host.gate(w.path, parent.changes).catch((e: unknown) => ({ ok: false, check: { errors: 0, warnings: 0, items: [] }, tests: { files: 0, passed: 0, failed: 0, items: [] }, unreachable: [], error: e instanceof Error ? e.message : String(e) })) : null;
      if (final && this.host.checkPlan && parent.changes.length > 0) {
        issues = await this.host.checkPlan(w.base, outcome.files, outcome.merged.map((i) => plan.jobs[i]!));
      }
      if (this.tasks.get(parent.id) !== parent || parent.workcopy?.path !== w.path) return;
    }
    plan.merge = { merged: outcome.merged, conflicts, outside: outcome.outside, ...(issues.length ? { issues } : {}) };
    if (final) {
      plan.phase = "done";
      parent.status = outcome.merged.length > 0 ? "ready" : "failed";
      if (parent.status === "failed") parent.error = "子の仕事のどれも、まとめられませんでした";
      else delete parent.error;
    }
    this.touch(parent);
  }

  private planDefs = new Map<string, ReadonlyMap<string, PlanAgent>>();

  // ---- ここから中 ----

  private must(id: string): TaskRecord {
    const t = this.tasks.get(id);
    if (!t) throw new Error(`仕事 ${id} はありません`);
    return t;
  }

  private workcopy(t: TaskRecord): Workcopy | null {
    if (!t.workcopy) return null;
    let w = this.copies.get(t.id);
    if (!w) {
      w = openWorkcopy(t.workcopy.path) ?? undefined;
      if (w) this.copies.set(t.id, w);
    }
    return w ?? null;
  }

  private async run(t: TaskRecord, def: AgentDefinition, overlay?: ReadonlyMap<string, string>, attachments?: readonly PromptAttachment[]): Promise<void> {
    try {
      let inputs: PromptAttachment[] | undefined;
      await this.prepareTurn(t, def, (session, signal, dispatchId) => this.turn(t, session, signal, t.prompt, inputs, dispatchId), async (stopped) => {
        this.push(t, { type: "status", text: "作業コピーを作っています" });
        // 依頼の記録を先に返す。この間に中止されたら、作業コピーも作らない。
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (stopped()) return;
        const dest = join(this.store, "work", t.id);
        const w = await createWorkcopy(this.host.root, dest, { path: this.host.env.PATH ?? "", ...(this.host.assets ? { assets: this.host.assets } : {}), ...(overlay && overlay.size > 0 ? { overlay } : {}) });
        this.copies.set(t.id, w);
        t.workcopy = { kind: w.kind, path: w.path };
        if (attachments?.length && !stopped()) inputs = stageTaskAttachments(w.path, attachments);
        this.push(t, { type: "status", text: w.kind === "worktree" ? "git worktree で作業コピーを作りました" : "作品を写して作業コピーを作りました" });
      });
    } catch (e) {
      t.status = "failed";
      t.error = e instanceof Error ? e.message : String(e);
      this.touch(t);
      this.onSettled(t);
    }
  }

  /** 作業コピーの作成と接続中も中止を受ける。中止を受けたら、指示を渡す前に接続を閉じる。 */
  private async prepareTurn(
    t: TaskRecord,
    def: AgentDefinition | undefined,
    send: (session: AgentSession, signal: AbortSignal, dispatchId: number, freshConnect: boolean) => Promise<void>,
    setup?: (stopped: () => boolean) => Promise<void>,
    existingSession?: AgentSession,
  ): Promise<void> {
    const ctl = new AbortController();
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    const stop = () => { ctl.abort(); return done; };
    const dispatchId = ++this.dispatchSeq;
    this.activeDispatch.set(t.id, dispatchId);
    this.preparing.set(t.id, stop);
    t.status = "preparing";
    this.touch(t);
    const pKey = providerKeyOf(t.agent);
    let connectedFresh = false;
    try {
      if (setup) await setup(() => ctl.signal.aborted);
      let session = existingSession ?? this.warmSessions.get(t.id)?.get(pKey);
      if (!session) {
        session = await this.guard.run(t.agent.id, async () => {
          if (!def) throw new Error("エージェントがもう動いていません");
          connectedFresh = true;
          return this.connect(t, def, dispatchId, t.providerThreads?.[pKey]?.sessionId);
        }, ctl.signal);
      } else {
        this.sessionDispatch.set(session, dispatchId);
        this.sessions.set(t.id, session);
        t.capabilities = session.capabilities;
      }
      await send(session, ctl.signal, dispatchId, connectedFresh);
    } catch (error) {
      if (this.activeDispatch.get(t.id) === dispatchId) {
        if (this.preparing.get(t.id) === stop) await this.dropProviderSession(t.id, pKey);
        if (!ctl.signal.aborted) {
          t.status = "failed";
          t.error = error instanceof Error ? error.message : String(error);
          this.touch(t);
          throw error;
        }
        t.status = "cancelled";
        this.touch(t);
        this.onSettled(t);
      }
    } finally {
      if (this.preparing.get(t.id) === stop) this.preparing.delete(t.id);
      finish();
    }
  }

  private async connect(t: TaskRecord, def: AgentDefinition, dispatchId: number, resumeSessionId?: string): Promise<AgentSession> {
    const w = this.workcopy(t);
    if (!w) throw new Error("作業コピーがありません");
    const mcp = this.host.mcp?.(w.path, mcpProfileOf(t));
    const assets = workcopyAssets(this.host.assets ?? "assets");
    const assetDir = join(w.path, assets);
    const assetsLinked = !!w.assetsLinked || !containedPath(w.path, assetDir) || lstatSync(assetDir, { throwIfNoEntry: false })?.isSymbolicLink() === true;
    const characterInstructions = t.character && this.host.characterInstructions ? await this.host.characterInstructions(t.character) : "";
    let session: AgentSession | null = null;
    const start: SessionStart = {
      cwd: w.path,
      ...(mcp ? { mcp } : {}),
      ...(t.agent.options ? { options: t.agent.options } : {}),
      ...(resumeSessionId ? { resumeSessionId } : {}),
      instructions: agentInstructions({ title: this.host.title, workcopy: w.path, assets, assetsLinked, mcp: !!mcp && def.protocol !== "cli", ...(t.target ? { target: t.target } : {}), ...(t.targets ? { targets: t.targets } : {}), ...(characterInstructions ? { characterInstructions } : {}), projectInstructions: this.host.projectInstructions?.() ?? "" }),
      env: this.host.env,
      onEvent: (e) => {
        if (!session || this.sessionDispatch.get(session) === this.activeDispatch.get(t.id)) {
          this.onEvent(t, e);
        }
      },
    };
    try {
      session = def.protocol === "acp" ? await startAcp(def, start)
        : def.protocol === "codex" ? await startCodex(def, start)
        : def.protocol === "claude" ? await startClaude(def, start)
        : await startCli(def, start);
    } catch (e) {
      const friendly = this.guard.recordError(def.id, e instanceof Error ? e.message : String(e));
      if (friendly) throw new Error(friendly);
      throw e;
    }
    this.sessionDispatch.set(session, dispatchId);
    this.sessions.set(t.id, session);
    const pKey = providerKeyOf(t.agent);
    const map = this.warmSessions.get(t.id) ?? new Map<string, AgentSession>();
    const prev = map.get(pKey);
    if (prev && prev !== session) {
      void prev.close().catch(() => {
        // 置き換えられた古いセッションの終了失敗は無視する
        return undefined;
      });
    }
    map.delete(pKey);
    map.set(pKey, session);
    while (map.size > WARM_SESSIONS_PER_TASK) {
      const oldestKey = map.keys().next().value!;
      const oldest = map.get(oldestKey);
      map.delete(oldestKey);
      void oldest?.close().catch(() => {
        // 待機上限を超えて追い出したセッションの終了失敗は無視する
        return undefined;
      });
    }
    this.warmSessions.set(t.id, map);
    t.capabilities = session.capabilities;
    if (session.info.name || session.info.version) this.push(t, { type: "status", text: [session.info.name, session.info.version].filter(Boolean).join(" ") });
    return session;
  }

  private async turn(t: TaskRecord, session: AgentSession, signal: AbortSignal, text: string, attachments?: readonly PromptAttachment[], dispatchId?: number): Promise<void> {
    const end = await this.guard.run(t.agent.id, async () => {
      // ここからの中止は、動いている会話に直接届ける。
      this.preparing.delete(t.id);
      t.status = "running";
      delete t.error;
      delete t.stopped;
      this.touch(t);
      const plan = this.parentOf(t)?.plan;
      const prompt = plan ? [text, plan.context, plan.shared].filter(Boolean).join("\n\n") : text;
      const result = await session.prompt(prompt, attachments);
      if (result.reason === "failed" && (dispatchId === undefined || this.activeDispatch.get(t.id) === dispatchId)) {
        t.error = this.guard.recordError(t.agent.id, result.error) ?? result.error ?? "エージェントが失敗しました";
      }
      return result;
    }, signal);
    if (dispatchId !== undefined && this.activeDispatch.get(t.id) !== dispatchId) return;
    this.forgetPending(t);
    await this.collect(t, dispatchId);
    if (dispatchId !== undefined && this.activeDispatch.get(t.id) !== dispatchId) return;
    if (end.reason === "cancelled" && t.changes.length === 0) t.status = "cancelled";
    else if (end.reason === "failed" && t.changes.length === 0) t.status = "failed";
    // 止めた案に変更が残っていれば、確認待ちのまま、止めたしるしを残す（画面が「中止するまでの変更」と「再実行」を出す）
    else if (end.reason === "cancelled") t.stopped = true;
    if (end.reason !== "failed") {
      const pKey = providerKeyOf(t.agent);
      const turns = taskTurnsOf(t);
      t.providerThreads = {
        ...(t.providerThreads ?? {}),
        [pKey]: {
          turnCursor: turns.length,
          name: t.agent.name,
          ...(session.providerSessionId ? { sessionId: session.providerSessionId } : {}),
        },
      };
    }
    this.touch(t);
    this.onSettled(t);
  }

  /** 変わったファイルを集めて、関門を流す。 */
  private async collect(t: TaskRecord, dispatchId?: number): Promise<void> {
    const w = this.workcopy(t);
    if (!w) return;
    t.changes = changedFiles(w, this.host.assets);
    // 素材を作者の素材へのリンクにしたとき、書き換えられた素材（作者の素材そのものが変わっている）
    const touched = assetsTouched(w, this.host.root, this.host.assets);
    if (touched.length > 0) t.assetsTouched = touched;
    else delete t.assetsTouched;
    t.status = "checking";
    this.touch(t);
    const gate = t.changes.length > 0 ? await this.host.gate(w.path, t.changes).catch((e: unknown) => ({ ok: false, check: { errors: 0, warnings: 0, items: [] }, tests: { files: 0, passed: 0, failed: 0, items: [] }, unreachable: [], error: e instanceof Error ? e.message : String(e) })) : null;
    if (dispatchId !== undefined && this.activeDispatch.get(t.id) !== dispatchId) return;
    t.gate = gate;
    t.status = "ready";
    this.touch(t);
  }

  private onEvent(t: TaskRecord, e: AgentEvent): void {
    if (e.type === "approval") {
      // 見立て（種類を見直し、鍵と危険の見立てを付ける）をしてから、規則で決める
      const seen = this.review(t, e);
      if (this.autoAnswer(t, seen)) return;
      const waiting = this.pending.get(t.id) ?? new Map<string, Approval>();
      waiting.set(seen.id, seen);
      this.pending.set(t.id, waiting);
      t.status = "waiting";
      this.push(t, seen);
      return;
    }
    if (e.type === "approval-resolved") {
      // 尋ねずに答えたものの解決は残さない（求めも残していない）。まだ待ちの承認が残っていれば、承認待ちのままにする
      const waiting = this.pending.get(t.id);
      if (!waiting?.delete(e.id)) return;
      if (waiting.size === 0 && t.status === "waiting") t.status = "running";
    }
    this.push(t, e);
  }

  /** 承認の出来事に、見直した種類、照合する鍵、危険の見立てを付ける（作業コピーの場所は、文字の上のものと実の場所の両方で見る）。 */
  private review(t: TaskRecord, e: Approval): Approval {
    const path = t.workcopy?.path;
    const roots = path ? [path] : [];
    if (path) {
      // リンクを解いた場所と、実際のフォルダの綴り（大文字小文字）の場所も添える（エージェントは、実際の綴りで言うことがある）。作業コピーがもう無ければ、文字の上の場所だけで見る
      for (const real of [realOf(path, false), realOf(path, true)]) if (real && !roots.includes(real)) roots.push(real);
    }
    const s = assessApproval(e, roots);
    // 読み書きのどちらも、リンクを解いて作業コピーの外に出る場合は確認する。
    if (path && s.risk.level === "inside" && (s.kind === "edit" || s.kind === "read")) {
      const escaped = linkEscapes(e.paths ?? [], roots, path);
      if (escaped.length > 0) return { ...e, kind: s.kind, keys: [], risk: { level: "outside", reasons: escaped.map((p) => `outside:${p}`.slice(0, 200)).slice(0, 8) } };
    }
    return { ...e, kind: s.kind, keys: [...s.keys], risk: s.risk };
  }

  /**
   * 規則で尋ねずに通すものなら、ここで許可して true（作者には「尋ねずに許可しました」とだけ残す）。判定の順は approval-rules.ts の decideApproval
   * （すべて任せる、固定、依頼の規則、エージェントの規則、既定）。
   */
  private autoAnswer(t: TaskRecord, e: Approval): boolean {
    const level = approvalLevel(t.agent.options);
    const d = decideApproval({ kind: e.kind ?? "tool", keys: e.keys ?? [], risk: e.risk ?? { level: "unknown", reasons: [] } }, { level, request: this.requestRules(t), agent: this.agentRules(t) });
    if (d.action !== "allow") return false;
    const allow = allowOption(e.options);
    if (!allow) return false;
    const note = e.risk && RISK_NOTE[e.risk.level] ? `（${RISK_NOTE[e.risk.level]}）` : "";
    this.push(t, { type: "status", text: `尋ねずに許可しました: ${e.title}${e.detail ? ` ${e.detail.slice(0, 120)}` : ""}${note}` });
    // 求めを出し終えてから答える（エージェントは答えを待っている）
    queueMicrotask(() => this.sessions.get(t.id)?.answer(e.id, allow.id));
    return true;
  }

  /** 答えを待っている承認を忘れる（残っていたものには、取り消しの解決を記録に積む）。 */
  private forgetPending(t: TaskRecord): void {
    const waiting = this.pending.get(t.id);
    this.pending.delete(t.id);
    for (const id of waiting?.keys() ?? []) this.push(t, { type: "approval-resolved", id, choice: "cancelled" });
  }

  /** 同じ依頼の記録。 */
  private threadTasks(thread: string): TaskRecord[] {
    return [...this.tasks.values()].filter((x) => threadOf(x) === thread);
  }

  /** 依頼ごとの規則（同じ依頼のどの記録にあっても効く）。 */
  private requestRules(t: TaskRecord): ApprovalRule[] {
    if (t.remote) return [];
    return this.threadTasks(threadOf(t)).flatMap((x) => x.approvalRules ?? []);
  }

  /** エージェントごとの規則（読めなければ規則なし）。 */
  private agentRules(t: TaskRecord): ApprovalRule[] {
    if (t.remote) return [];
    try {
      return (this.host.approvalRules?.(t.agent.id) ?? []).filter((r) => !r.agent || r.agent === t.agent.id);
    } catch {
      // 設定を読めないときは、既定の規則だけで決める（尋ねる側に倒れる）
      return [];
    }
  }

  /** 規則が増えたので、同じ依頼の待っている承認を見直し、当てはまるものに答える（skip は、いま答えた承認）。 */
  private sweep(thread: string, skip: { id: string; approvalId: string }): void {
    for (const x of this.threadTasks(thread)) {
      const waiting = this.pending.get(x.id);
      if (!waiting) continue;
      for (const e of [...waiting.values()]) {
        if (x.id === skip.id && e.id === skip.approvalId) continue;
        const level = approvalLevel(x.agent.options);
        const d = decideApproval({ kind: e.kind ?? "tool", keys: e.keys ?? [], risk: e.risk ?? { level: "unknown", reasons: [] } }, { level, request: this.requestRules(x), agent: this.agentRules(x) });
        const allow = allowOption(e.options);
        if (d.action !== "allow" || d.by !== "request" || !allow) continue;
        this.push(x, { type: "status", text: `尋ねずに許可しました: ${e.title}${e.detail ? ` ${e.detail.slice(0, 120)}` : ""}` });
        this.sessions.get(x.id)?.answer(e.id, allow.id);
      }
    }
  }

  /** 依頼が終わった（記録がすべて反映済み、破棄、失敗、止めた）なら、依頼ごとの規則を外す。 */
  private dropFinishedRules(thread: string): void {
    const list = this.threadTasks(thread);
    if (!list.some((x) => x.approvalRules) || !list.every((x) => FINISHED.has(x.status))) return;
    for (const x of list) {
      if (!x.approvalRules) continue;
      delete x.approvalRules;
      this.host.changed(x);
      this.save(x);
    }
  }

  /** 出来事を記録に足す（返事の断片は一つにまとめる）。相談を動かす側も使う。 */
  push(t: TaskRecord, e: AgentEvent): void {
    const last = t.events.at(-1);
    // 返事の断片は一つにまとめる（同じ id か、id の無いもの）
    if (e.type === "message" && last?.type === "message" && !last.done && (e.id === undefined || e.id === last.id)) {
      last.text += e.text;
      if (e.done) last.done = true;
    } else if (e.type === "thought" && last?.type === "thought") {
      last.text += e.text;
      if (last.text.length > THOUGHT_KEEP) last.text = last.text.slice(-THOUGHT_KEEP);
    } else if (e.type === "thought") {
      t.events.push({ type: "thought", text: e.text.length > THOUGHT_KEEP ? e.text.slice(-THOUGHT_KEEP) : e.text });
    } else if (e.type === "tool") {
      const at = t.events.findIndex((x) => x.type === "tool" && x.id === e.id);
      if (at >= 0) {
        const prev = t.events[at] as typeof e;
        t.events[at] = { ...prev, ...e, title: e.title || prev.title, ...(e.detail || prev.detail ? { detail: e.detail || prev.detail } : {}) };
      } else t.events.push(e);
    } else t.events.push(e);
    while (t.events.length > EVENT_KEEP) t.events.shift();
    this.touch(t, (e.type === "message" && !e.done) || e.type === "thought");
  }

  private readonly notifications = new Map<string, { sent: number; timer?: ReturnType<typeof setTimeout> }>();
  private saveTimer = new Map<string, ReturnType<typeof setTimeout>>();

  /** 変わったことを知らせて保存する（返事の断片が続くときは書き込みをまとめる）。相談を動かす側も使う。 */
  touch(t: TaskRecord, streaming = false): void {
    t.updated = new Date().toISOString();
    // 状態はいろいろな所で変わるので、依頼が終わったかはここで見る（終わったら依頼ごとの規則を外す）
    if (!streaming && FINISHED.has(t.status)) this.dropFinishedRules(threadOf(t));
    const previous = this.notifications.get(t.id);
    if (!streaming) {
      clearTimeout(previous?.timer);
      this.notifications.delete(t.id);
      this.host.changed(t);
      return this.save(t);
    }
    // 最初の断片はすぐ出す。その後は出来事をすべて記録し、まとめた全文を送る。
    const now = performance.now();
    if (!previous || now - previous.sent >= 32) {
      clearTimeout(previous?.timer);
      this.notifications.set(t.id, { sent: now });
      this.host.changed(t);
    } else if (!previous.timer) {
      previous.timer = setTimeout(() => {
        delete previous.timer;
        previous.sent = performance.now();
        this.host.changed(t);
      }, 32 - (now - previous.sent));
    }
    if (this.saveTimer.has(t.id)) return;
    this.saveTimer.set(
      t.id,
      setTimeout(() => {
        this.saveTimer.delete(t.id);
        this.save(t);
      }, 1000),
    );
  }

  private save(t: TaskRecord): void {
    // 消した記録は書き戻さない
    if (this.tasks.get(t.id) !== t) return;
    const dir = join(this.store, "tasks");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `.${t.id}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`);
    writeFileSync(tmp, JSON.stringify(t));
    renameSync(tmp, join(dir, `${t.id}.json`));
  }

  private async dropProviderSession(id: string, pKey: string): Promise<void> {
    const map = this.warmSessions.get(id);
    const s = map?.get(pKey);
    map?.delete(pKey);
    if (map && map.size === 0) this.warmSessions.delete(id);
    if (this.sessions.get(id) === s) this.sessions.delete(id);
    const t = this.tasks.get(id);
    if (t) this.forgetPending(t);
    await s?.close().catch(() => {
      // すでに終了しているプロセスの片付け失敗は無視する
      return undefined;
    });
  }

  private async closeSession(id: string): Promise<void> {
    const active = this.sessions.get(id);
    this.sessions.delete(id);
    const warm = this.warmSessions.get(id);
    this.warmSessions.delete(id);
    const all = new Set<AgentSession>();
    if (active) all.add(active);
    for (const s of warm?.values() ?? []) all.add(s);
    const t = this.tasks.get(id);
    if (t) this.forgetPending(t);
    else this.pending.delete(id);
    // 止めるときの失敗（もう終わっていた）は扱わない
    await Promise.all([...all].map((s) => s.close().catch(() => undefined)));
  }
}
