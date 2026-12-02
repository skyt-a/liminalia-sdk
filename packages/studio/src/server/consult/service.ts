import type { AgentCapabilities, AgentDefinition, ConsultActionId, ConsultFailure, ConsultInfo, ConsultIssue, ConsultPhase, ConsultResult, ConsultSession, PromptAttachment, TaskManager, TaskRecord } from "@liminalia/agents";
import { CONSULT_REPLACE_ONLY, threadOf } from "@liminalia/editor/agent-types";
import { isPlaceTarget, primaryTarget, type TaskTargetItem } from "@liminalia/editor/agent-targets";
import { join, relative, sep } from "node:path";
import { CONSULT_BUSY, CONSULT_NEEDS_LINES, CONSULT_ONE_RANGE, selectionError } from "../consult-request.ts";
import { StudioError } from "../workspace.ts";
import { checkExpansion, checkProofread, extractLim, lineKind, lintProposal, safeJson, withoutFence } from "../../model/lim-lines.ts";
import type { ConsultProject } from "./project.ts";
import { ACTION_LABELS, buildContext, commandGuide, commandsIn, consultInstructions, makePrompt, rangesSection, reviewPrompt, type Context } from "./prompt.ts";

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
  open(agent: string, o: { instructions: string; options?: Record<string, string> }): Promise<ConsultSession>;
  /** 読み込み済みのプロジェクト。 */
  project(): Promise<ConsultProject>;
  /** プロジェクトの指示と、正本の資料の一覧（制作画面の共有するデータ）。 */
  settings(): { instructions: string; references: readonly string[] };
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
}

/** 一つの頼みの、組の中で同じ材料。 */
interface Job {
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

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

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

  constructor(
    private readonly host: ConsultHost,
    private readonly limits: ConsultLimits = LIMITS,
  ) {}

  /** 頼む。picks の数だけ相談の記録を作って動かし（待たずに）、記録を返す。頼みの誤りは 400、前の返事が終わっていなければ 409。 */
  async start(req: ConsultRequest): Promise<TaskRecord[]> {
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
  private async run(t: TaskRecord, job: Job): Promise<void> {
    const m = this.host.manager();
    const info = t.consult!;
    const ctl = new AbortController();
    m.setCanceler(t.id, () => ctl.abort());
    const key = `${threadOf(t)}|${t.agent.id}|${JSON.stringify(t.agent.options ?? {})}`;
    let live: Live | null = null;
    let ok = false;
    try {
      const opened = await this.session(key, t, job);
      live = opened.live;
      if (ctl.signal.aborted) throw new CancelledError();
      t.capabilities = CAPABILITIES;
      t.status = "running";
      info.phase = "writing";
      m.touch(t);
      const result = await this.answer(t, live.session, job, ctl, opened.fresh);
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
  private async session(key: string, t: TaskRecord, job: Job): Promise<{ live: Live; fresh: boolean }> {
    const kept = job.req.mode === "chat" ? this.live.get(key) : undefined;
    if (kept && !kept.busy) {
      if (kept.timer) clearTimeout(kept.timer);
      kept.timer = null;
      kept.busy = true;
      return { live: kept, fresh: false };
    }
    const session = await this.host.open(t.agent.id, { instructions: job.instructions, ...(t.agent.options ? { options: t.agent.options } : {}) });
    const live: Live = { session, thread: threadOf(t), busy: true, timer: null };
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
  }

  /** 頼んで、結果を作る（案は校閲を通す。コマンドの案は、チェックのエラーを一度だけ直させる）。 */
  private async answer(t: TaskRecord, session: ConsultSession, job: Job, ctl: AbortController, fresh: boolean): Promise<ConsultResult> {
    const { req, context } = job;
    const deadline = Date.now() + this.limits.run;
    // 会話を新しく起こした続きの相談だけ、前のやり取りを添える（置いてあった会話は覚えている）
    const history = req.mode === "chat" && fresh ? this.history(t) : "";
    const first = await this.ask(t, session, makePrompt(req, context, history, req.file !== undefined, job.many), ctl, deadline, "writing", job.attachments);
    // 行の範囲なしの相談は、答えの文だけ（```lim の囲みが返っても、入れる場所が無いので、案にしない。校閲とチェックも通さない）
    if (req.file === undefined) return { kind: "text", text: first.trim(), lim: "", issues: [], warnings: [], review: null };
    let result = buildResult(first, req.action, context);
    if (result.kind === "lim" && req.action === "expand") {
      const errors = checkExpansion(context.selected, result.lim, context.speakers);
      if (errors.length > 0) throw new ConsultFailureError(`膨らませた案が、もとのコマンド・話者・ラベルを保てませんでした（${errors.slice(0, 3).join("、")}）。もう一度お試しください。`, { code: "expansion", detail: errors.slice(0, 3).join("、") });
    }
    if (result.kind === "lim" && req.action === "command") {
      // コマンドだけの案は校閲（本文の校正）にかけず、エンジンのチェックに通す。エラーがあれば一度だけ直させる
      let errors = this.checkProposal(job, result.lim);
      if (errors.length > 0 && Date.now() < deadline) {
        const fix = await this.ask(
          t,
          session,
          ["いまの案をチェックしたら、次のエラーが出ました。直したコマンドの行だけを ```lim の囲みで返してください。", ...errors.map((e) => `- 案の ${e.line} 行目: ${e.message}${e.hint ? `（${e.hint}）` : ""}`)].join("\n"),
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
    else if (result.kind === "lim" && !(req.action === "command" && commandOnly)) {
      // 案はかならず校閲（自己点検）を通す
      const remaining = Math.min(this.limits.review, deadline - Date.now());
      if (remaining <= 0) throw this.timeout();
      const proposal = result;
      const raw = await this.ask(t, session, reviewPrompt(proposal.lim, context, { automatic: true }), ctl, Date.now() + remaining, "reviewing");
      // 校閲で案が変わりうるので、案のチェックは、校閲したあとの案のもの（buildResult が作る）を使う
      result = finishProofread(buildResult(raw, "proofread", context), proposal.lim, context, true, proposal.text);
    }
    // エンジンのチェック（案をシナリオに入れたとき、案の中にエラーが出ないか）。コマンドは、上で見たものがすでに入っている
    if (result.kind === "lim" && !(req.action === "command")) {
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

  /** 会話を新しく起こした続きの相談に添える、前のやり取り（同じ依頼、同じエージェントの、終わった相談）。 */
  private history(t: TaskRecord): string {
    const prior = this.host
      .manager()
      .list()
      .filter((x) => x.id !== t.id && x.stage === "consult" && threadOf(x) === threadOf(t) && x.agent.id === t.agent.id && x.consult?.result && x.created < t.created)
      .sort((a, b) => a.created.localeCompare(b.created));
    if (prior.length === 0) return "";
    const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n)}…`);
    return ["## これまでのやり取り（この会話の前の分）", ...prior.flatMap((x) => [`作者: ${clip(x.prompt, 800)}`, `AI: ${clip(displayText(x.consult!.result!), 1500)}`])].join("\n").slice(-6000);
  }

  private timeout(): ConsultFailureError {
    return new ConsultFailureError(`AI の返事が ${Math.round(this.limits.run / 60_000)} 分を超えたので止めました`, { code: "timeout" });
  }

  /** 会話に頼み、答えの文を返す。止められたら CancelledError、時間切れは timeout の失敗。 */
  private async ask(t: TaskRecord, session: ConsultSession, prompt: string, ctl: AbortController, deadline: number, phase: ConsultPhase, attachments?: readonly PromptAttachment[]): Promise<string> {
    const m = this.host.manager();
    const info = t.consult!;
    info.phase = phase;
    m.touch(t);
    const timer = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
    // 段階ごとに別の返事として記録へ足す（画面は最後の返事を、少しずつ見せる）
    const id = `${phase}-${t.events.length}`;
    const r = await session.ask(prompt, {
      signal: AbortSignal.any([ctl.signal, timer]),
      onDelta: (delta) => m.push(t, { type: "message", id, text: delta }),
      onThought: (delta) => m.push(t, { type: "thought", text: delta }),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    });
    if (r.reason === "cancelled") throw ctl.signal.aborted ? new CancelledError() : this.timeout();
    if (r.reason === "failed") throw new Error(r.error ?? "AI の相談が失敗しました");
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
  const lim = extractLim(raw);
  if (!lim) return base;
  return { ...base, kind: "lim", text: withoutFence(raw), lim, warnings: lintProposal(lim, context.speakers, context.commands, context.assets) };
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
