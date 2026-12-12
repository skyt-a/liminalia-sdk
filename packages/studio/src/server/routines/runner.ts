import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { providerStopReason, type ConsultSession } from "@liminalia/agents";
import { isSuggestion, type Diagnostic } from "@liminalia/lang";
import { ROUTINE_IGNORED_MAX, ROUTINE_RUNS_KEEP, type AiRoutine, type FindingKind, type RoutineFinding, type RoutineKind, type RoutineRun, type RoutinesState, type RunTrigger, type SkipReason } from "@liminalia/editor/routine-types";
import { AI_AUTO_GAP_MS } from "../../model/ai-routines.ts";
import { safeJson } from "../../model/lim-lines.ts";
import { StudioError } from "../workspace.ts";
import { writeAtomic } from "../versions.ts";

/**
 * 定期実行（docs/design/ai-mode.md 第 10 章 2）の実行と、結果の記録。時計は制作画面（画面）が持ち、ここは頼まれた実行と、二重実行の断りだけを受け持つ
 * （開発サーバーは制作画面を開いていなくても動くので、サーバーの時計では「制作画面を開いているあいだだけ」を守れない）。
 *
 * 実行するもの: チェック、全ルートテスト（問題）、未到達の行、AI の読み直し（表記ゆれ、矛盾の疑い）。AI は読み取りだけ
 * （空のフォルダで動かし、渡すのはシナリオの文だけ。プロジェクトのファイルは読ませず、書かせず、コマンドも動かさせない）。
 * 結果は .liminalia/routine-runs.json（手元だけ。制作画面の覚え書き studio.json とは別のファイルにする。画面が全体を書き直す更新とぶつからないため）。
 */

export const ROUTINE_RUNS_FILE = join(".liminalia", "routine-runs.json");

/** 同じ定期実行を、この間隔より近く続けて始めない（再読み込みや、二つ目のウィンドウで、同じ引き金が重ならないように）。 */
const GAP: Record<RunTrigger, number> = { manual: 0, schedule: 5 * 60_000, save: 60_000, open: 10 * 60_000 };

/** 一回の実行の時間の上限（ミリ秒）。AI の読み直しの上限は、その中の分。 */
export interface RoutineLimits {
  total: number;
  ai: number;
  /** AI の読み直しに渡すシナリオの文字数の上限。 */
  prompt: number;
  /** 結果に残す指摘の数の上限。 */
  findings: number;
}

export const LIMITS: RoutineLimits = { total: 20 * 60_000, ai: 5 * 60_000, prompt: 120_000, findings: 200 };

/** 診断の最小の形（チェックと全ルートテストが返す Diagnostic の一部）。 */
export interface RoutineDiagnostic {
  file: string;
  line: number;
  severity: string;
  code: string;
  message: string;
  hint?: string;
}

/** 実行するものを動かす口（開発サーバーが渡す。試験は偽のものを渡す）。 */
export interface RoutineHost {
  /** 保存した定期実行（制作画面のデータ。呼ぶたびに今の値）。 */
  routines(): AiRoutine[];
  /** プロジェクトの指示（AI への前置き。無ければ空）。 */
  instructions(): string;
  /** シナリオの名前と本文（保存したもの。改行は LF にそろえてある）。 */
  scripts(): Promise<{ file: string; text: string }[]>;
  check(): Promise<RoutineDiagnostic[]>;
  coverage(signal: AbortSignal): Promise<{ diagnostics: RoutineDiagnostic[]; files: { file: string; unreached: number[] }[] }>;
  /** 機械で拾った表記ゆれの候補（AI の読み直しの下ごしらえ。一行ずつ）。 */
  variants(): Promise<string[]>;
  /** 読み取りだけの会話を開く（エージェントの確かめと、選んだ項目の確かめを含む。失敗すれば投げる）。 */
  openConsult(agent: string, o: { instructions: string; options?: Record<string, string> }): Promise<ConsultSession>;
  now?(): number;
}

interface StoredAiCache {
  digest: string;
  findings: RoutineFinding[];
}

interface Stored {
  runs: RoutineRun[];
  ignored: string[];
  last: Record<string, { at: string; trigger: RunTrigger }>;
  aiCache?: Record<string, StoredAiCache>;
}

const TRIGGERS: readonly RunTrigger[] = ["manual", "schedule", "save", "open"];
const KINDS: readonly FindingKind[] = ["error", "warning", "unreached", "contradiction", "variant"];
const RUN_KINDS: readonly RoutineKind[] = ["routeTest", "check", "unreached", "aiReview"];
/** 指摘の並び（重いものから）。 */
const ORDER: Record<FindingKind, number> = { error: 0, warning: 1, contradiction: 2, variant: 3, unreached: 4 };

const str = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, max) : null);

/** 指摘を見分ける鍵（種類、ファイル、中身から決まる。行の番号が動いても同じ）。 */
export function findingId(kind: FindingKind, file: string | null, message: string, quote: string | undefined): string {
  return createHash("sha256").update(`${kind}\0${file ?? ""}\0${message}\0${quote ?? ""}`).digest("hex").slice(0, 16);
}

/** 読んだ指摘を、形の合うものだけにする（記録のファイルも、AI の答えも信用しない）。 */
function cleanFinding(raw: unknown): RoutineFinding | null {
  if (!raw || typeof raw !== "object") return null;
  const f = raw as Record<string, unknown>;
  const kind = KINDS.find((k) => k === f.kind);
  const id = str(f.id, 64);
  const message = typeof f.message === "string" ? f.message.slice(0, 300) : null;
  if (!kind || !id || message === null) return null;
  const file = str(f.file, 200);
  const line = typeof f.line === "number" && Number.isInteger(f.line) && f.line >= 1 ? f.line : null;
  const more = typeof f.more === "number" && Number.isInteger(f.more) && f.more >= 0 ? Math.min(f.more, 99_999) : 0;
  const detail = str(f.detail, 400);
  const quote = str(f.quote, 200);
  return { id, kind, file, line, more, message, ...(detail ? { detail } : {}), ...(quote ? { quote } : {}) };
}

/** 読んだ実行の結果を整える。読めなければ null。 */
function cleanRun(raw: unknown): RoutineRun | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id, 64);
  const routine = str(r.routine, 64);
  const name = str(r.name, 200);
  const at = typeof r.at === "string" && !Number.isNaN(Date.parse(r.at)) ? r.at : null;
  const trigger = TRIGGERS.find((t) => t === r.trigger);
  const status = r.status === "ok" || r.status === "partial" || r.status === "failed" ? r.status : null;
  if (!id || !routine || !name || !at || !trigger || !status) return null;
  const ran = RUN_KINDS.filter((k) => Array.isArray(r.ran) && r.ran.includes(k));
  const skipped = (Array.isArray(r.skipped) ? r.skipped : []).flatMap((s: unknown) => {
    const v = s as { kind?: unknown; reason?: unknown } | null;
    const kind = RUN_KINDS.find((k) => k === v?.kind);
    const reason = (["agent", "failed", "unreadable"] as const).find((x) => x === v?.reason);
    return kind && reason ? [{ kind, reason }] : [];
  });
  const findings = (Array.isArray(r.findings) ? r.findings : []).map(cleanFinding).filter((f): f is RoutineFinding => f !== null);
  const error = str(r.error, 400);
  return { id, routine, name, at, ms: typeof r.ms === "number" && r.ms >= 0 ? Math.floor(r.ms) : 0, trigger, status, ...(error ? { error } : {}), ran, skipped, findings };
}

/** 記録のファイルを読む。無い、読めない、大きすぎるものは空として始める。 */
function readStored(path: string): Stored {
  const empty: Stored = { runs: [], ignored: [], last: {} };
  try {
    if (!existsSync(path) || statSync(path).size > 16 * 1024 * 1024) return empty;
    const raw = JSON.parse(readFileSync(path, "utf8")) as { runs?: unknown; ignored?: unknown; last?: unknown; aiCache?: unknown } | null;
    if (!raw || typeof raw !== "object") return empty;
    const runs = (Array.isArray(raw.runs) ? raw.runs : []).map(cleanRun).filter((r): r is RoutineRun => r !== null);
    const ignored = (Array.isArray(raw.ignored) ? raw.ignored : []).filter((x): x is string => typeof x === "string" && x.length <= 64).slice(-ROUTINE_IGNORED_MAX);
    const last: Stored["last"] = {};
    if (raw.last && typeof raw.last === "object" && !Array.isArray(raw.last))
      for (const [id, v] of Object.entries(raw.last)) {
        const at = (v as { at?: unknown } | null)?.at;
        const trigger = TRIGGERS.find((t) => t === (v as { trigger?: unknown } | null)?.trigger);
        if (typeof at === "string" && !Number.isNaN(Date.parse(at)) && trigger) last[id] = { at, trigger };
      }
    const aiCache: Record<string, StoredAiCache> = {};
    if (raw.aiCache && typeof raw.aiCache === "object" && !Array.isArray(raw.aiCache)) {
      for (const [id, v] of Object.entries(raw.aiCache)) {
        if (!/^[\w-]{1,64}$/.test(id) || !v || typeof v !== "object") continue;
        const digest = (v as { digest?: unknown }).digest;
        const findingsRaw = (v as { findings?: unknown }).findings;
        if (typeof digest === "string" && digest.length <= 128 && Array.isArray(findingsRaw)) {
          aiCache[id] = { digest, findings: findingsRaw.map(cleanFinding).filter((f): f is RoutineFinding => f !== null) };
        }
      }
    }
    return { runs, ignored, last, ...(Object.keys(aiCache).length > 0 ? { aiCache } : {}) };
  } catch {
    // 壊れた記録は、無いものとして始める（定期実行の履歴は作り直せる。制作画面は止めない）
    return empty;
  }
}

/** AI の読み直しの頼み方（読み取りだけ。答えは JSON だけ）。 */
export const REVIEW_INSTRUCTIONS = [
  "あなたはビジュアルノベルのシナリオを読み直す校閲者です。読み取りだけで、ファイルは変えず、コマンドは動かしません。",
  "渡されたシナリオ（Liminalia の .lim。行頭の数字は行番号）を読み、次の二つだけを探します。",
  "- 矛盾の疑い（contradiction）: 時間、場所、人物の知っていること、持ち物、台詞のつながりが合わない所",
  "- 表記ゆれ（variant）: 同じものの呼び方、送り仮名、文末や口調の揺れ",
  "確かな指摘だけを、次の JSON だけで答えます（前後に説明の文を付けません）。見つからなければ findings を空の並びにします。",
  '{"findings":[{"kind":"contradiction","file":"start","line":69,"more":0,"message":"一文の指摘","detail":"根拠と、どの行と食い違うか"}]}',
  "- file は台本の名前（拡張子 .lim を除く）、line は指摘する行（その台本の行番号）、more は同じ指摘のほかの場所の数です。",
  "- message は 60 字まで、detail は 200 字まで。最大 20 件。",
].join("\n");

/** AI の読み直しの頼みの文（シナリオは行番号つきで、字数の上限まで。越える分のファイルは渡さない）。 */
export function reviewPrompt(scripts: readonly { file: string; text: string }[], variants: readonly string[], budget: number): { prompt: string; files: string[] } {
  const parts: string[] = [];
  const files: string[] = [];
  let used = 0;
  for (const s of scripts) {
    const body = s.text.split("\n").map((l, i) => `${i + 1}: ${l}`).join("\n");
    const block = `### ${s.file}.lim\n${body}`;
    if (used + block.length > budget && files.length > 0) break;
    parts.push(block.slice(0, Math.max(0, budget - used)));
    files.push(s.file);
    used += block.length;
    if (used >= budget) break;
  }
  const hint = variants.length > 0 ? `\n\n## 機械で拾った表記ゆれの候補（参考。確かなものだけ指摘してください）\n${variants.slice(0, 30).join("\n")}` : "";
  return { prompt: `次のシナリオを読み直して、矛盾の疑いと表記ゆれを JSON で答えてください。${hint}\n\n## シナリオ\n${parts.join("\n\n")}`, files };
}

/** AI の答えを、形と場所の合う指摘にする（file は渡したシナリオ、line はその行数の内。ほかは捨てる）。 */
export function cleanAiFindings(answer: string, scripts: ReadonlyMap<string, readonly string[]>): RoutineFinding[] | null {
  const parsed = safeJson(answer) as { findings?: unknown } | unknown[] | null;
  const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" && Array.isArray((parsed as { findings?: unknown }).findings) ? ((parsed as { findings: unknown[] }).findings as unknown[]) : null;
  if (!list) return null;
  const out: RoutineFinding[] = [];
  for (const item of list) {
    const v = item as Record<string, unknown> | null;
    if (!v || typeof v !== "object") continue;
    const kind = v.kind === "contradiction" || v.kind === "variant" ? v.kind : null;
    const file = typeof v.file === "string" ? v.file : null;
    const lines = file ? scripts.get(file) : undefined;
    const message = str(v.message, 120);
    if (!kind || !file || !lines || !message) continue;
    const line = typeof v.line === "number" && Number.isInteger(v.line) && v.line >= 1 && v.line <= lines.length ? v.line : null;
    if (line === null) continue;
    const more = typeof v.more === "number" && Number.isInteger(v.more) && v.more >= 0 ? Math.min(v.more, 999) : 0;
    const detail = str(v.detail, 300);
    const quote = str(lines[line - 1], 160) ?? undefined;
    out.push({ id: findingId(kind, file, message, quote), kind, file, line, more, message, ...(detail ? { detail } : {}), ...(quote ? { quote } : {}) });
    if (out.length >= 30) break;
  }
  return out;
}

export class RoutineRunner {
  private stored: Stored;
  private current: { routine: string; at: string } | null = null;
  private job: Promise<void> = Promise.resolve();
  private readonly abort = new AbortController();
  private readonly path: string;

  constructor(
    root: string,
    private readonly host: RoutineHost,
    private readonly limits: RoutineLimits = LIMITS,
  ) {
    this.path = join(root, ROUTINE_RUNS_FILE);
    this.stored = readStored(this.path);
  }

  /** 画面に出す今の状態（履歴は新しい順）。 */
  state(): RoutinesState {
    return { runs: [...this.stored.runs].sort((a, b) => b.at.localeCompare(a.at)), ignored: [...this.stored.ignored], last: { ...this.stored.last }, running: this.current ? { ...this.current } : null };
  }

  /**
   * 実行を始める（待たずに返す。終わると履歴に入る）。始めなかったときは理由を返す: busy（ほかの定期実行が動いている）、
   * recent（同じ定期実行を、近すぎる間隔で始めようとした）、disabled（切にした定期実行を、時計が始めようとした）。
   * 保存した定期実行にない id は 404。
   */
  start(id: string, trigger: RunTrigger): { started: true } | { started: false; reason: "busy" | "recent" | "disabled" } {
    const routine = this.host.routines().find((r) => r.id === id);
    if (!routine) throw new StudioError(404, "その定期実行はありません");
    if (this.current) return { started: false, reason: "busy" };
    if (trigger !== "manual" && !routine.enabled) return { started: false, reason: "disabled" };
    const last = this.stored.last[id];
    const now = this.now();
    const minGap = trigger !== "manual" && routine.run.includes("aiReview") ? Math.max(GAP[trigger], AI_AUTO_GAP_MS) : GAP[trigger];
    if (last && now - Date.parse(last.at) < minGap) return { started: false, reason: "recent" };
    const at = new Date(now).toISOString();
    this.current = { routine: id, at };
    // 始めたことを先に覚える（実行の途中で制作画面を読み直しても、同じ引き金で重ねて始めない）
    this.stored.last[id] = { at, trigger };
    this.save();
    this.job = this.run(routine, trigger, now).then(
      (run) => this.finish(run),
      (e: unknown) => this.finish(this.failure(routine, trigger, now, e)),
    );
    return { started: true };
  }

  /** 動いている実行が終わるのを待つ（試験と、開発サーバーを閉じるとき）。 */
  settled(): Promise<void> {
    return this.job;
  }

  /** 指摘を無視する（無視を外すなら on を false に）。無視した鍵は ROUTINE_IGNORED_MAX 件まで覚える。 */
  ignore(finding: string, on: boolean): void {
    if (!/^[\w-]{1,64}$/.test(finding)) throw new StudioError(400, "finding を送ってください");
    const rest = this.stored.ignored.filter((x) => x !== finding);
    this.stored.ignored = (on ? [...rest, finding] : rest).slice(-ROUTINE_IGNORED_MAX);
    this.save();
  }

  /** 動いている実行を止め、終わるのを待つ（開発サーバーを閉じるとき）。 */
  async close(): Promise<void> {
    this.abort.abort();
    await this.job;
  }

  // ---- ここから中 ----

  private now(): number {
    return this.host.now?.() ?? Date.now();
  }

  private save(): void {
    try {
      writeAtomic(this.path, `${JSON.stringify(this.stored)}\n`);
    } catch (e) {
      // 覚えられなくても、実行の結果は画面に出す（次に書けたときに残る）
      console.error(e);
    }
  }

  private finish(run: RoutineRun): void {
    this.stored.runs = [run, ...this.stored.runs];
    // 履歴は、定期実行ごとに新しいものから残す
    const seen = new Map<string, number>();
    this.stored.runs = this.stored.runs.filter((r) => {
      const n = (seen.get(r.routine) ?? 0) + 1;
      seen.set(r.routine, n);
      return n <= ROUTINE_RUNS_KEEP;
    });
    this.current = null;
    this.save();
  }

  private failure(routine: AiRoutine, trigger: RunTrigger, started: number, e: unknown): RoutineRun {
    return { id: randomUUID().slice(0, 12), routine: routine.id, name: routine.name, at: new Date(started).toISOString(), ms: Math.max(0, this.now() - started), trigger, status: "failed", error: (e instanceof Error ? e.message : String(e)).slice(0, 400), ran: [], skipped: [], findings: [] };
  }

  /** 実行するものを順に動かす。一つが失敗しても、ほかは続ける（失敗した理由は skipped に残す）。 */
  private async run(routine: AiRoutine, trigger: RunTrigger, started: number): Promise<RoutineRun> {
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(this.limits.total)]);
    const scripts = await this.host.scripts();
    const lines = new Map(scripts.map((s) => [s.file, s.text.split("\n")] as const));
    const found: RoutineFinding[] = [];
    const ran: RoutineKind[] = [];
    const skipped: RoutineRun["skipped"] = [];
    let firstError = "";
    const skip = (kind: RoutineKind, reason: SkipReason, e?: unknown) => {
      skipped.push({ kind, reason });
      if (!firstError && e !== undefined) firstError = e instanceof Error ? e.message : String(e);
    };
    const diagnostics = (list: readonly RoutineDiagnostic[]) => {
      for (const d of list) {
        if (isSuggestion(d as Pick<Diagnostic, "code" | "severity">) || (d.severity !== "error" && d.severity !== "warning")) continue;
        const kind: FindingKind = d.severity === "error" ? "error" : "warning";
        const quote = str(lines.get(d.file)?.[d.line - 1], 160) ?? undefined;
        found.push({ id: findingId(kind, d.file, d.message, quote), kind, file: d.file, line: d.line, more: 0, message: d.message, ...(d.hint ? { detail: d.hint.slice(0, 400) } : {}), ...(quote ? { quote } : {}) });
      }
    };

    if (routine.run.includes("check")) {
      try {
        diagnostics(await this.host.check());
        ran.push("check");
      } catch (e) {
        skip("check", "failed", e);
      }
    }
    if (routine.run.includes("routeTest") || routine.run.includes("unreached")) {
      // 全ルートテストと未到達の行は、同じ一回の実行から取る
      try {
        const cov = await this.host.coverage(signal);
        if (routine.run.includes("routeTest")) {
          diagnostics(cov.diagnostics);
          ran.push("routeTest");
        }
        if (routine.run.includes("unreached")) {
          for (const f of cov.files) {
            if (f.unreached.length === 0) continue;
            const line = f.unreached[0]!;
            const quote = str(lines.get(f.file)?.[line - 1], 160) ?? undefined;
            found.push({ id: findingId("unreached", f.file, "", quote), kind: "unreached", file: f.file, line, more: f.unreached.length - 1, message: "", ...(quote ? { quote } : {}) });
          }
          ran.push("unreached");
        }
      } catch (e) {
        for (const kind of ["routeTest", "unreached"] as const) if (routine.run.includes(kind)) skip(kind, "failed", e);
      }
    }
    if (routine.run.includes("aiReview")) {
      const review = await this.review(routine, trigger, scripts, lines, signal);
      if (review.ok) {
        found.push(...review.findings);
        ran.push("aiReview");
      } else skip("aiReview", review.reason, review.error);
    }

    // 同じ指摘は一つにまとめ（直し方の候補を持つほうを残す）、重いものから並べる
    const byKey = new Map<string, RoutineFinding>();
    for (const f of found) {
      const key = `${f.id}:${f.line}`;
      const prev = byKey.get(key);
      if (!prev || (!prev.detail && f.detail)) byKey.set(key, f);
    }
    const unique = [...byKey.values()].sort((a, b) => ORDER[a.kind] - ORDER[b.kind] || (a.file ?? "").localeCompare(b.file ?? "") || (a.line ?? 0) - (b.line ?? 0));
    const status = ran.length === 0 ? "failed" : skipped.length > 0 ? "partial" : "ok";
    return { id: randomUUID().slice(0, 12), routine: routine.id, name: routine.name, at: new Date(started).toISOString(), ms: Math.max(0, this.now() - started), trigger, status, ...(status === "failed" && firstError ? { error: firstError.slice(0, 400) } : {}), ran, skipped, findings: unique.slice(0, this.limits.findings) };
  }

  /** AI の読み直し。読み取りだけの会話を開き、シナリオを文として渡す。自動トリガーで前回から本文と設定が変わっていなければ AI を呼ばず前回の結果を再利用する。 */
  private async review(
    routine: AiRoutine,
    trigger: RunTrigger,
    scripts: readonly { file: string; text: string }[],
    lines: ReadonlyMap<string, readonly string[]>,
    signal: AbortSignal,
  ): Promise<{ ok: true; findings: RoutineFinding[] } | { ok: false; reason: SkipReason; error?: unknown }> {
    if (!routine.agent) return { ok: false, reason: "agent" };
    const own = this.host.instructions().trim();
    const instructions = own ? `${REVIEW_INSTRUCTIONS}\n\n## プロジェクトの指示（作者が決めたこのプロジェクトの決まり。最優先で守ってください）\n${own}` : REVIEW_INSTRUCTIONS;
    // 表記ゆれの候補は下ごしらえ（参考として添えるだけ）。先に組み立て、未変更ならエージェントを起動しない
    const variants = await this.host.variants().catch(() => [] as string[]);
    const { prompt } = reviewPrompt(scripts, variants, this.limits.prompt);
    const digest = createHash("sha256")
      .update(JSON.stringify([routine.agent.id, Object.entries(routine.agent.options ?? {}).sort(), instructions, prompt]))
      .digest("hex")
      .slice(0, 32);
    const cached = this.stored.aiCache?.[routine.id];
    if (trigger !== "manual" && cached && cached.digest === digest) {
      return { ok: true, findings: cached.findings };
    }
    let session: ConsultSession;
    try {
      session = await this.host.openConsult(routine.agent.id, { instructions, ...(routine.agent.options ? { options: routine.agent.options } : {}) });
    } catch (e) {
      // エージェントが見つからない、相談に使えない（CLI）、起動できない、クールダウン中
      return { ok: false, reason: "agent", error: e };
    }
    try {
      const r = await session.ask(prompt, { signal: AbortSignal.any([signal, AbortSignal.timeout(this.limits.ai)]) });
      if (r.reason !== "done") {
        const stop = r.error ? providerStopReason(r.error) : null;
        return { ok: false, reason: "failed", error: new Error(stop?.message ?? r.error ?? "AI の読み直しが終わりませんでした") };
      }
      const findings = cleanAiFindings(r.text, lines);
      if (!findings) {
        const stop = providerStopReason(r.text);
        if (stop) return { ok: false, reason: "failed", error: new Error(stop.message) };
        return { ok: false, reason: "unreadable" };
      }
      this.stored.aiCache = { ...(this.stored.aiCache ?? {}), [routine.id]: { digest, findings } };
      return { ok: true, findings };
    } catch (e) {
      return { ok: false, reason: "failed", error: e };
    } finally {
      // 閉じるときの失敗（もう終わっていた）は扱わない
      await session.close().catch(() => undefined);
    }
  }
}
