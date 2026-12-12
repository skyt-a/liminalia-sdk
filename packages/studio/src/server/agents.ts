import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, relative, sep } from "node:path";
import { ACP_REGISTRY_URL, AgentGuard, agentInstructionsPreview, agentProbe, buildCatalog, cleanAgentEnv, findOnPath, startConsult, filePair, workFile, workcopyAssets, localAgent, openWorkcopy, registryAgents, TaskManager, type AgentDefinition, type AgentOption, type AdoptWriter, type CatalogEntry, type ChangedFile, type ConsultSession, type GateResult, type LoginState, type TaskRecord } from "@liminalia/agents";
import { AdoptUndoStore, type AdoptUndoFile, type AdoptUndoHost } from "./agent-adopt-undo.ts";
import { AgentAttachmentStore } from "./agent-attachments.ts";
import { checkPlanContinuity } from "./plan/continuity.ts";
import { consultInstructions } from "./consult/prompt.ts";
import type { Project } from "@liminalia/project";
import { trashScenario } from "./manage.ts";
import { APPROVAL_OPTION_ID } from "@liminalia/editor/agent-types";
import type { StudioAgents } from "../server-plugin.ts";
import { consultSettings } from "../model/ai-settings.ts";
import { consultProject } from "./consult/project.ts";
import { ConsultService, type ConsultPick } from "./consult/service.ts";
import { DEFAULT_COVERAGE_RUNS } from "@liminalia/runtime";
import { RoutineRunner } from "./routines/runner.ts";
import { PlaytestRunner } from "./playtest/runner.ts";
import { textReport } from "./stats.ts";
import { readStudioState } from "./studio-state.ts";
import { characterBrief, workspaceCharacterSource } from "./character/ask.ts";
import { characterTaskInstructions } from "./character/prompt.ts";
import { CHARACTER_UNREACHABLE } from "./consult-request.ts";
import { referenceInfo } from "./reference-info.ts";
import type { ReferenceInfo } from "../protocol.ts";
import { hashText, isFileName, StudioError, type StudioWorkspace } from "./workspace.ts";

/**
 * 制作画面の「AI に任せる」の口（GET・POST STUDIO_API/agents/…）。制作画面のオリジンからだけ使える（ゲームのオリジンは
 * packages/cli の origin-split.ts が断る）。仕事は @liminalia/agents の TaskManager が取りまとめる。
 *
 * 置き場所と lim の起動の仕方は、開発サーバーを立てた側が環境変数で渡す:
 * - LIMINALIA_AGENT_STORE: 記録と作業コピーを置くところ（作品の外。無ければ ~/.liminalia/agents/<作品のパスのハッシュ>）
 * - LIMINALIA_LIM: lim を動かす JSON（{ command, args, env }。lim gate と lim mcp に使う）
 * - LIMINALIA_AGENT_PATH: エージェントを探す PATH（制作アプリはログインシェルの PATH を渡す）
 * - LIMINALIA_AGENTS_OFF=1: 使わない（制限付きで開いた作品など）
 * 作者が足すエージェントは <置き場所>/../agents.json（{ agents: [{ name, protocol: "acp"|"cli", command, args }] }）。
 */

/**
 * 相談を開く頼み。mcp は、相談でも使わせる道具を持つ MCP（script は依存の無い .mjs の絶対パス、args はその引数、tools は使わせる道具の名前）。
 * lim を動かせない所では渡さない（会話の tools が false になる）。
 */
export interface ConsultOpen {
  instructions: string;
  options?: Record<string, string>;
  mcp?: { name: string; script: string; args: string[]; tools: readonly string[] };
}

/** 中継ではモデルと推論設定だけを渡す。エージェント独自の動作モードは PC で選ぶ。 */
export const phoneModelOption = (o: AgentOption): boolean => o.id !== APPROVAL_OPTION_ID && (o.category === "model" || o.category === "model_config");

interface LimLaunch {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

function limLaunch(): LimLaunch | null {
  const raw = process.env.LIMINALIA_LIM;
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as LimLaunch;
    return typeof v.command === "string" && Array.isArray(v.args) ? v : null;
  } catch {
    // 読めなければ lim を動かせないものとして扱う
    return null;
  }
}

export function agentStore(root: string): string {
  return process.env.LIMINALIA_AGENT_STORE || join(homedir(), ".liminalia", "agents", createHash("sha256").update(root).digest("hex").slice(0, 16));
}

/** 変えた台本の行（取り込みのときに、届くかを確かめる行）。 */
function changedLines(workcopy: string, changes: readonly ChangedFile[], scenario: string, base: Map<string, string>): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const c of changes) {
    if (c.kind === "deleted" || !c.path.startsWith(`${scenario}/`) || !c.path.endsWith(".lim")) continue;
    const name = c.path.slice(scenario.length + 1, -4);
    const before = new Set((base.get(c.path) ?? "").split("\n"));
    const lines = readFileSync(join(workcopy, c.path), "utf8").split("\n");
    const at: number[] = [];
    lines.forEach((l, i) => {
      if (l.trim() !== "" && !before.has(l)) at.push(i + 1);
    });
    if (at.length > 0) out.set(name, at.slice(0, 400));
  }
  return out;
}

/**
 * 選んだ項目の値のうち、そのエージェントが出した候補にあるものだけを残す（options と、画面に出す名前 labels）。
 * ほかの項目の値で候補が変わる項目（Codex の深さはモデルで変わる）は、頼りにする項目を先に決めてから確かめる
 * （選ばれていなければ、そのエージェントの今の値で）。送られた項目の並びには依らない。
 */
export function pickOptions(known: readonly AgentOption[], wanted: unknown): { options: Record<string, string>; labels: string[] } {
  const options: Record<string, string> = {};
  const labels: string[] = [];
  if (!wanted || typeof wanted !== "object") return { options, labels };
  const asked = wanted as Record<string, unknown>;
  for (const o of [...known.filter((x) => !x.dependsOn), ...known.filter((x) => x.dependsOn)]) {
    const v = asked[o.id];
    if (typeof v !== "string" || v === "") continue;
    const dep = o.dependsOn ? (options[o.dependsOn.option] ?? known.find((x) => x.id === o.dependsOn!.option)?.current ?? "") : "";
    const choice = (o.dependsOn ? (o.dependsOn.choices[dep] ?? o.choices) : o.choices).find((c) => c.value === v);
    if (choice) {
      options[o.id] = v;
      labels.push(choice.name);
    }
  }
  return { options, labels };
}

/**
 * 反映で選んだ差分のまとまり（パス → まとまりの添字。@liminalia/agents の adopt）。無ければ undefined。
 * 添字は 0 以上の整数だけを残す（範囲の外は adopt が無視する）。
 */
export function adoptPicks(raw: unknown): Record<string, number[]> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new StudioError(400, "picks をファイルごとのまとまりの番号の並びで送ってください");
  const out: Record<string, number[]> = {};
  for (const [path, ids] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(ids)) throw new StudioError(400, "picks をファイルごとのまとまりの番号の並びで送ってください");
    out[path] = [...new Set(ids.filter((n): n is number => Number.isInteger(n) && n >= 0))];
  }
  return out;
}

export interface AgentsApi {
  enabled: boolean;
  reason?: string;
  /** 台本のフォルダ（作品からの相対、/ 区切り）。 */
  scenario: string;
  catalog(refresh?: boolean): Promise<CatalogEntry[]>;
  knownCatalog(): CatalogEntry[];
  readonly registryLoaded: boolean;
  manager(): TaskManager;
  /** 取り込む前に制作画面の作品を読む（台本を制作画面の書き込みで書くため）。 */
  ready(): Promise<void>;
  definition(id: string): Promise<AgentDefinition | null>;
  /** エージェントが選ばせる項目（モデル、深さ、動き方など。選べなければ空）。 */
  options(id: string, refresh?: boolean): Promise<AgentOption[]>;
  /** 項目と、ログインの見立て（@liminalia/agents の agentProbe。見つからないエージェントは項目なしで unknown）。 */
  probe(id: string, refresh?: boolean): Promise<{ options: AgentOption[]; login: LoginState }>;
  /** AI に渡る前置きの全文（consult は相談、task は依頼。依頼の作業コピーのパスは見本の文）。 */
  preface(kind: "consult" | "task"): string;
  pair(id: string, path: string): { base: string | null; mine: string | null; theirs: string | null; taken?: string };
  /** 案の台本（作業コピーの scenario/<file>.lim。無ければ null）。 */
  draftScenario(id: string, file: string): string | null;
  addLocal(raw: unknown): AgentDefinition;
  /** 手元のコマンドとして足したエージェントを外す（足したものだけ。無ければ false）。 */
  removeLocal(id: string): boolean;
  /** 正本の資料（プロジェクトからのパス）の、種類と大きさ。 */
  referenceInfo(paths: readonly string[]): ReferenceInfo[];
  /**
   * 頼まれたエージェント（名前か { id, options }）を、定義と、候補にある項目の値にする。見つからなければ 400。
   * except の項目は選べない（相談は読み取りだけなので、承認の設定を外す）。
   */
  resolvePicks(raw: readonly unknown[], except?: readonly string[], remote?: boolean): Promise<ConsultPick[]>;
  /** 相談の会話を開く（エージェントの定義の確認と、選んだ項目の確かめを含む。プラグインの ctx.agents.consult と同じ）。 */
  openConsult(id: string, o: ConsultOpen): Promise<ConsultSession>;
  /** 相談（読み取りだけの頼み。記録は依頼と同じ TaskManager に載る）。 */
  consult(): ConsultService;
  /** 定期実行（実行と結果の記録。時計は制作画面が持つ。AI の読み直しは相談の口を直に使い、依頼の記録は作らない）。 */
  routines(): RoutineRunner;
  /** AI でテストプレイ（AI の読者が作品を遊ぶ順に読む。実行と記録。読者は相談の口を直に使い、依頼の記録は作らない）。 */
  playtests(): PlaytestRunner;
  /** プラグインの ctx.agents（相談の口）。 */
  forPlugins(): StudioAgents;
  /** 反映の「元に戻す」の控え（.liminalia/adopt-undo。./agent-adopt-undo.ts）。 */
  adoptUndo: AdoptUndoStore;
  /** プロジェクト外の添付ファイルの一時置き場（<agentStore>/attachments。./agent-attachments.ts）。 */
  attachments: AgentAttachmentStore;
  /**
   * 反映の書き込みを控え始める（返す関数を呼ぶと、控えるのをやめて、それまでに書いたファイルの、書く前と書いたあとの中身を返す）。
   * 反映は待つ所を挟まずに書くので、始めてからやめるまでに、ほかの反映の書き込みは混ざらない。
   */
  recordAdoptWrites(): () => AdoptUndoFile[];
  /** 反映を元に戻すときの、プロジェクトへの書き込み（シナリオは、反映と同じに、制作画面の書き込みで書く。ready のあとで使う）。 */
  undoWriter(): Pick<AdoptUndoHost, "read" | "write" | "remove">;
  close(): Promise<void>;
}

export function agentsApi(project: Project, workspace: () => Promise<StudioWorkspace>, announce: (task: TaskRecord) => void): AgentsApi {
  // スマホ版（Service Worker の中の制作画面のサーバー）はエージェントを起動できない（process が無い）
  const mobile = typeof process === "undefined" || typeof process.versions?.node !== "string";
  const off = mobile || process.env.LIMINALIA_AGENTS_OFF === "1" || project.restricted === true;
  const lim = limLaunch();
  const store = agentStore(project.root);
  const localFile = join(store, "..", "agents.json");
  const path = process.env.LIMINALIA_AGENT_PATH || process.env.PATH || "";
  const env = cleanAgentEnv({ ...process.env, PATH: path });
  const guard = new AgentGuard();
  let registry: AgentDefinition[] | null = null;
  let fetchingRegistry: Promise<void> | undefined;
  let manager: TaskManager | null = null;
  let consult: ConsultService | null = null;
  let routineRunner: RoutineRunner | null = null;
  let playtestRunner: PlaytestRunner | null = null;
  /** 未ログイン・応答なしのエージェントを画面開閉のたびに連続起動しないための負のキャッシュ保持時間。 */
  const PROBE_RETRY_TTL_MS = 60_000;
  /** 異なるエージェントへの同時プローブ上限（大量の一斉起動を防ぎつつ、複数選択時は並べて確かめる）。 */
  const PROBE_CONCURRENCY = 3;
  /** 項目とログインの見立て（成功時は永続、未ログイン・未応答でも短時間は保持し、明示の refresh=true で即時更新）。 */
  const optionCache: Record<string, { promise: Promise<{ options: AgentOption[]; login: LoginState }>; expiresAt: number | null }> = {};
  let activeProbes = 0;
  const probeWaiters: (() => void)[] = [];
  const withProbeSlot = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (activeProbes >= PROBE_CONCURRENCY) {
      await new Promise<void>((resolve) => probeWaiters.push(resolve));
    }
    activeProbes++;
    try {
      return await fn();
    } finally {
      activeProbes--;
      probeWaiters.shift()?.();
    }
  };
  /** プロジェクトの指示（依頼に添えるのは、手元で aiInstructionsInTasks を入にしたときだけ）。 */
  const taskInstructions = (): string => {
    const state = readStudioState(project);
    return state.aiInstructionsInTasks === true ? (state.aiInstructions ?? "") : "";
  };
  /** 項目を読むためだけにエージェントを起動するフォルダ（作品の外。空）。 */
  const emptyDir = join(store, "..", "probe");
  mkdirSync(emptyDir, { recursive: true });
  const scenarioRel = relativeTo(project.root, project.paths.scenario);

  const readLocal = (): AgentDefinition[] => {
    try {
      const v = JSON.parse(readFileSync(localFile, "utf8")) as { agents?: unknown[] };
      return (v.agents ?? []).map(localAgent).filter((a): a is AgentDefinition => a !== null);
    } catch {
      // 足したものが無い・読めない
      return [];
    }
  };

  const agentEnv = (workcopy: string) => ({
    LIMINALIA_AGENT_PLUGINS: JSON.stringify(project.plugins.slice(1)),
    LIMINALIA_AGENT_WORKCOPY: workcopy,
    LIMINALIA_MCP_ROOTS: "",
  });
  const runLim = (args: string[], workcopy: string): Promise<string> =>
    new Promise((resolve, reject) => {
      if (!lim) return reject(new Error("lim を動かせません（LIMINALIA_LIM がありません）"));
      execFile(lim.command, [...lim.args, ...args], { env: { ...process.env, ...lim.env, ...agentEnv(workcopy) }, maxBuffer: 32 * 1024 * 1024, timeout: 10 * 60_000 }, (e, stdout, stderr) => {
        const out = String(stdout).trim().split("\n").at(-1) ?? "";
        // lim gate は関門を通らないと終了コード 1 で JSON を出す
        if (out.startsWith("{")) return resolve(out);
        reject(new Error(String(stderr || e?.message || "lim が失敗しました").slice(0, 2000)));
      });
    });

  /** 取り込みの書き手。台本は制作画面の書き込み（変更履歴に前の版を残し、開いている画面に知らせる）、消すのはごみ箱へ。ほかのファイルはそのまま書く。 */
  let ws: StudioWorkspace | null = null;
  const scenarioFile = (p: string) => (p.startsWith(`${scenarioRel}/`) && p.endsWith(".lim") ? p.slice(scenarioRel.length + 1, -4) : null);
  const readNow = (p: string): string | null => {
    const full = workFile(project.root, p);
    return existsSync(full) ? readFileSync(full, "utf8") : null;
  };
  /** 中身を書く（台本は制作画面の書き込みで、ほかはそのまま）。 */
  const writeNow = (p: string, text: string): void => {
    const f = scenarioFile(p);
    if (f && ws) {
      // 読んだ中身（三者マージの「作者の今」）のハッシュで書く。読んだあとに変わっていれば書かない
      const current = readNow(p);
      const r = ws.write(f, text, current === null ? null : hashText(current), false);
      if (!r.ok) throw new Error(`${p} を書けませんでした`);
      return;
    }
    const full = workFile(project.root, p);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, text);
  };
  /** 反映のあいだに書いたファイルの控え（控えていなければ null）。同じファイルを二度書いたら、書く前は一度目のもの、書いたあとは最後のもの。 */
  let recording: AdoptUndoFile[] | null = null;
  const recorded = (p: string, before: string | null): void => {
    if (!recording) return;
    // 書いたあとの中身は、渡した文でなく、ディスクから読み直す（元に戻すときに、いまの中身と比べる）
    const after = readNow(p);
    const had = recording.find((f) => f.path === p);
    if (had) had.after = after;
    else recording.push({ path: p, before, after });
  };
  const writer: AdoptWriter = {
    read: readNow,
    write: (p, text) => {
      const before = recording ? readNow(p) : null;
      writeNow(p, text);
      recorded(p, before);
    },
    remove: (p) => {
      const f = scenarioFile(p);
      if (f && ws) {
        const before = recording ? readNow(p) : null;
        // 消すのはごみ箱へ（元に戻せる）
        trashScenario(ws, f);
        recorded(p, before);
        return;
      }
      throw new Error(`${p} は反映で消せません（台本のほかは消しません）`);
    },
  };
  const adoptUndo = new AdoptUndoStore(project.root);
  const attachments = new AgentAttachmentStore(store);

  return {
    enabled: !off,
    scenario: scenarioRel,
    ...(off ? { reason: mobile ? "mobile" : project.restricted ? "restricted" : "off" } : {}),
    knownCatalog() {
      return buildCatalog({ path, local: readLocal(), registry: registry ?? [] });
    },
    get registryLoaded() { return registry !== null; },
    async catalog(refresh = false) {
      if (refresh || registry === null || fetchingRegistry) {
        fetchingRegistry ??= (async () => {
          try {
            const r = await fetch(ACP_REGISTRY_URL, { signal: AbortSignal.timeout(8000) });
            if (r.ok) registry = registryAgents(await r.json());
          } catch {
            // 接続できなければ、直前の一覧と手元のエージェントを使う。
          } finally {
            registry ??= [];
            fetchingRegistry = undefined;
          }
        })();
        await fetchingRegistry;
      }
      return this.knownCatalog();
    },
    manager() {
      if (off) throw new Error("この作品では AI に任せる機能を使えません（制限付きで開いています）");
      if (manager) return manager;
      manager = new TaskManager({
        root: project.root,
        title: String(project.config.title ?? ""),
        store,
        env,
        guard,
        assets: relativeTo(project.root, project.paths.assets),
        scenario: scenarioRel,
        ...(lim ? { mcp: (w: string, profile?: "scenario" | "full") => ({ name: "liminalia", command: lim.command, args: [...lim.args, "mcp", "--root", w], env: { ...lim.env, ...agentEnv(w), ...(profile ? { LIMINALIA_MCP_PROFILE: profile } : {}) } }) } : {}),
        checkPlan: async (base, merged, jobs) => checkPlanContinuity(await workspace(), scenarioRel, base, merged, jobs),
        gate: async (w, changes) => {
          const wc = openWorkcopy(w);
          const lines = changedLines(w, changes, scenarioRel, wc?.base ?? new Map());
          const changed = [...lines].map(([f, ls]) => `${f}:${ls.join(",")}`).join(";");
          return JSON.parse(await runLim(["gate", w, ...(changed ? ["--added", changed] : []), "--before", project.root], w)) as GateResult;
        },
        writer,
        changed: announce,
        // 相談の記録を削除したら、その依頼の置いてある会話を閉じる。反映の控えも消す（作業コピーが無くなり、元に戻せない）
        removed: (task) => {
          consult?.forget(task);
          adoptUndo.forget(task.id);
        },
        // エージェントごとの承認の規則（.liminalia/studio.json。承認を求められるたびに読むので、設定の画面で変えるとすぐ効く）
        approvalRules: (agentId) => (readStudioState(project).aiApprovalRules ?? []).filter((r) => r.agent === agentId),
        // 依頼の前置きに添えるプロジェクトの指示（次にエージェントを起動するときから効く）
        projectInstructions: taskInstructions,
        // キャラクター依頼の前置き（キャラクターの定義・メモ・台詞・話の範囲までの話）
        characterInstructions: async (ask, signal) => {
          const src = workspaceCharacterSource(await workspace(), () => readStudioState(project).castNotes ?? {});
          const brief = await characterBrief(src, ask, ask.name, signal);
          if (!brief) throw new Error(CHARACTER_UNREACHABLE);
          return characterTaskInstructions(brief);
        },
      });
      return manager;
    },
    async ready() {
      ws = await workspace();
    },
    async definition(id) {
      const known = this.knownCatalog().find(x => x.id === id);
      const c = known ?? (registry === null ? (await this.catalog()).find(x => x.id === id) : undefined);
      if (!c) return null;
      if (c.found) return { ...c, command: c.found };
      // Registry のもの（npx・uvx で起動する）は、npx・uvx の場所で起動する。無ければ使えない
      if (c.protocol === "acp" && c.source === "registry") {
        const runner = findOnPath(c.command, path);
        return runner ? { ...c, command: runner } : null;
      }
      return null;
    },
    async options(id, refresh = false) {
      return (await this.probe(id, refresh)).options;
    },
    async probe(id, refresh = false) {
      if (refresh) {
        delete optionCache[id];
        guard.clearCooldown(id);
      }
      const cached = optionCache[id];
      if (cached && (cached.expiresAt === null || Date.now() < cached.expiresAt)) return cached.promise;
      delete optionCache[id];
      // 同じエージェントへの同時問い合わせが一つのプロセス起動に合流するよう、await の前に控えを入れる
      const entry: { promise: Promise<{ options: AgentOption[]; login: LoginState }>; expiresAt: number | null } = {
        expiresAt: null,
        promise: Promise.resolve({ options: [], login: "unknown" }),
      };
      entry.promise = (async () => {
        const def = await this.definition(id);
        if (!def) {
          delete optionCache[id];
          return { options: [], login: "unknown" as const };
        }
        // レート制限・規約拒否のクールダウン中は、自動プローブで余計なセッションを作らない
        if (!refresh && guard.cooldownOf(def.id)) {
          entry.expiresAt = Date.now() + PROBE_RETRY_TTL_MS;
          return { options: [], login: "unknown" as const };
        }
        const p = await withProbeSlot(() => agentProbe(def, env, emptyDir));
        if (!p.reached || p.login === "required") entry.expiresAt = Date.now() + PROBE_RETRY_TTL_MS;
        return { options: p.options, login: p.login };
      })();
      optionCache[id] = entry;
      return entry.promise;
    },
    preface(kind) {
      if (kind === "consult") return consultInstructions(readStudioState(project).aiInstructions ?? "");
      return agentInstructionsPreview({ title: String(project.config.title ?? ""), assets: workcopyAssets(relativeTo(project.root, project.paths.assets)), mcp: !!lim, projectInstructions: taskInstructions() });
    },
    pair(id, p) {
      if (p.includes("\0") || p.split("/").some((x) => x === ".." || x === "") || /^[\\/]|^[A-Za-z]:/.test(p)) throw new Error("path が作品の中を指していません");
      const m = this.manager();
      const t = m.get(id);
      const w = t?.workcopy ? openWorkcopy(t.workcopy.path) : null;
      if (!w) throw new Error("作業コピーがありません");
      return filePair(w, p, writer);
    },
    draftScenario(id, file) {
      if (off || !/^[\w-]{1,64}$/.test(id) || !isFileName(file)) return null;
      const w = this.manager().workcopyPath(id);
      if (!w) return null;
      const p = join(w, scenarioRel, `${file}.lim`);
      return existsSync(p) ? readFileSync(p, "utf8") : null;
    },
    async resolvePicks(raw, except = [], remote = false) {
      // 選んだエージェントは並べて確かめる（一つずつ待つと、項目を読むためにエージェントを起動する時間が足し算になる）
      return Promise.all(
        raw.map(async (pick): Promise<ConsultPick> => {
          // 名前だけか、{ id, options }（項目を選んだとき）
          const p = pick && typeof pick === "object" ? (pick as { id?: unknown; options?: unknown }) : null;
          const id = typeof pick === "string" ? pick : typeof p?.id === "string" ? p.id : null;
          const def = id ? await this.definition(id) : null;
          if (!def) throw new StudioError(400, `エージェント ${String(id)} が見つかりません`);
          if (remote && (def.protocol === "cli" || (p?.options as Record<string, unknown> | undefined)?.[APPROVAL_OPTION_ID] === "all")) {
            throw new StudioError(403, "この操作はPCで実行してください");
          }
          // 項目を一つも選んでいなければ、そのエージェントが出す候補と照らす必要がない（エージェントを起動して項目を読まない）
          const chosen = p?.options && typeof p.options === "object" && Object.values(p.options as Record<string, unknown>).some((v) => typeof v === "string" && v !== "");
          const { options, labels } = chosen ? pickOptions((await this.options(def.id)).filter((o) => !except.includes(o.id) && (!remote || phoneModelOption(o))), p?.options) : { options: {}, labels: [] };
          return { def, ...(Object.keys(options).length > 0 ? { options, label: labels.join(" ") } : {}) };
        }),
      );
    },
    async openConsult(id, o) {
      if (off) throw new Error("この作品では AI のエージェントを使えません");
      const def = await this.definition(id);
      if (!def) throw new Error(`エージェント ${id} が見つかりません`);
      // 選んだ値は、そのエージェントが出した候補にあるものだけ使う。承認の設定は依頼のもの（相談は読み取りだけで、承認を求めない）
      const { options } = pickOptions((await this.options(id)).filter((x) => x.id !== APPROVAL_OPTION_ID), o.options);
      // 渡す MCP は、lim と同じ動かし方（Node か、Node として動く Electron）で、依存の無い .mjs を動かす
      const mcp = o.mcp && lim ? { name: o.mcp.name, command: lim.command, args: [o.mcp.script, ...o.mcp.args], env: { ...(lim.env ?? {}) }, tools: o.mcp.tools } : undefined;
      const raw = await guard.run(def.id, async () => {
        try {
          return await startConsult(def, { instructions: o.instructions, options, env, ...(mcp ? { mcp } : {}) });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const friendly = guard.recordError(def.id, msg);
          if (friendly) throw new Error(friendly);
          throw e;
        }
      });
      return {
        ...(raw.images !== undefined ? { images: raw.images } : {}),
        ...(raw.tools !== undefined ? { tools: raw.tools } : {}),
        async ask(prompt, a) {
          return guard.run(def.id, async () => {
            const res = await raw.ask(prompt, a);
            if (res.reason === "failed") {
              const friendly = guard.recordError(def.id, res.error);
              if (friendly) return { ...res, error: friendly };
            }
            return res;
          }, a?.signal);
        },
        close: () => raw.close(),
      };
    },
    consult() {
      consult ??= new ConsultService({
        manager: () => this.manager(),
        open: (id, o) => this.openConsult(id, o),
        project: async () => consultProject(project, await workspace()),
        // 設定の「渡す」を外した資料は、相談に渡さない
        settings: () => consultSettings(readStudioState(project)),
        // キャラクターに聞くの材料（メモ、台詞、話の範囲までの話）。本文は保存したもの
        character: async () => workspaceCharacterSource(await workspace(), () => readStudioState(project).castNotes ?? {}),
      });
      return consult;
    },
    routines() {
      routineRunner ??= new RoutineRunner(project.root, {
        routines: () => readStudioState(project).aiRoutines ?? [],
        instructions: () => readStudioState(project).aiInstructions ?? "",
        scripts: async () => {
          const ws = await workspace();
          return ws.files().map((file) => ({ file, text: ws.fileText(file).text.replace(/\r\n?/g, "\n") }));
        },
        check: async () => (await workspace()).check().diagnostics,
        coverage: async (signal) => (await workspace()).coverage(DEFAULT_COVERAGE_RUNS, undefined, signal),
        variants: async () =>
          textReport(await workspace())
            .variants.slice(0, 30)
            .map((g) => `${g.label}（${g.forms.map((f) => `${f.label} ${f.count}`).join("、")}）`),
        openConsult: (id, o) => this.openConsult(id, o),
      });
      return routineRunner;
    },
    playtests() {
      playtestRunner ??= new PlaytestRunner(project.root, {
        scripts: async () => {
          const ws = await workspace();
          return ws.files().map((file) => {
            const { text, hash, script } = ws.script(file);
            return { file, text, hash, labels: script.body.flatMap((st) => (st.kind === "label" ? [{ name: st.name, line: st.line }] : [])) };
          });
        },
        runtime: async () => (await workspace()).runtimeOptions(),
        entry: async () => {
          const ws = await workspace();
          return ws.readConfig().entry || project.config.entry;
        },
        avoidEndings: async () => (await workspace()).readConfig().playtest?.avoidEndings ?? [],
        screenExclude: async () => (await workspace()).readConfig().playtest?.screenExclude ?? [],
        storyMap: async () => (await workspace()).storyMap(),
        openConsult: (id, o) => this.openConsult(id, o),
      }, { turnGap: 1500 });
      return playtestRunner;
    },
    adoptUndo,
    attachments,
    recordAdoptWrites() {
      const mine: AdoptUndoFile[] = [];
      recording = mine;
      return () => {
        if (recording === mine) recording = null;
        return mine;
      };
    },
    undoWriter() {
      return {
        read: readNow,
        write: writeNow,
        remove: (p) => {
          const f = scenarioFile(p);
          // 反映で足したシナリオは、ごみ箱へ（ごみ箱から戻せる）。ほかのファイルは消す
          if (f && ws) trashScenario(ws, f);
          else rmSync(join(project.root, p), { force: true });
        },
      };
    },
    forPlugins() {
      return {
        list: async () => (off ? [] : (await this.catalog()).filter((c) => c.found && c.protocol !== "cli").map((c) => ({ id: c.id, name: c.name, protocol: c.protocol }))),
        options: (id) => (off ? Promise.resolve([]) : this.options(id)),
        consult: (id, o) => this.openConsult(id, o),
      };
    },
    addLocal(raw) {
      const def = localAgent(raw);
      if (!def) throw new Error("name、protocol（acp か cli）、command を送ってください");
      const now = readLocal().filter((a) => a.id !== def.id);
      mkdirSync(join(localFile, ".."), { recursive: true });
      writeFileSync(localFile, `${JSON.stringify({ agents: [...now, def].map(({ source: _s, ...rest }) => rest) }, null, 2)}\n`);
      return def;
    },
    removeLocal(id) {
      const all = readLocal();
      const rest = all.filter((a) => a.id !== id);
      if (rest.length === all.length) return false;
      writeFileSync(localFile, `${JSON.stringify({ agents: rest.map(({ source: _s, ...r }) => r) }, null, 2)}\n`);
      return true;
    },
    referenceInfo(paths) {
      return referenceInfo(project.root, paths);
    },
    async close() {
      await routineRunner?.close();
      await playtestRunner?.close();
      await consult?.close();
      await manager?.closeAll();
    },
  };
}

function relativeTo(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

export const AGENT_PATH_DELIMITER = delimiter;
