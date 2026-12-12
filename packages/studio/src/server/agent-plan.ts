import type { PlanAgent, TaskManager, TaskRecord } from "@liminalia/agents";
import type { AgentsApi } from "./agents.ts";
import { planContext } from "./plan/continuity.ts";
import { planPrompt, PLAN_INSTRUCTIONS } from "./plan/prompt.ts";
import { isFileName, StudioError, type StudioWorkspace } from "./workspace.ts";

/**
 * 計画（親子の振り分け。docs/design/ai-mode.md 第 10 章 1）の口の入り口。親のエージェントを呼ぶ（読み取りだけの相談の口。作業コピーを作らない）、
 * 子に使えるエージェントを揃える、操作の失敗を 400 にする。流れは @liminalia/agents の TaskManager（plan、planEdit、planStart、planStop）。
 */

/** 計画を始める頼みの本体。 */
export interface PlanRequest {
  prompt: string;
  /** 親のエージェント（名前か { id, options }）。agents.resolvePicks が確かめる。 */
  agent: unknown;
  target?: { file: string; line?: number; to?: number; label?: string };
}

const PROMPT_MAX = 20_000;

/** 要求の本体を読む。形の誤りは 400。 */
export function parsePlanRequest(body: unknown): PlanRequest {
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  if (typeof b.prompt !== "string" || b.prompt.trim() === "") throw new StudioError(400, "prompt を送ってください");
  if (b.prompt.length > PROMPT_MAX) throw new StudioError(400, "頼みが長すぎます");
  if (typeof b.agent !== "string" && !(b.agent && typeof b.agent === "object" && typeof (b.agent as { id?: unknown }).id === "string")) throw new StudioError(400, "agent を送ってください");
  const t = b.target && typeof b.target === "object" ? (b.target as Record<string, unknown>) : null;
  const target = t && typeof t.file === "string" && isFileName(t.file) ? { file: t.file, ...(Number.isInteger(t.line) ? { line: t.line as number } : {}), ...(Number.isInteger(t.to) ? { to: t.to as number } : {}), ...(typeof t.label === "string" ? { label: t.label.slice(0, 200) } : {}) } : undefined;
  return { prompt: b.prompt.trim(), agent: b.agent, ...(target ? { target } : {}) };
}

/** 子に使えるエージェント（親と、子の仕事が選んでいるもの）。見つからなければ 400。 */
export async function planAgents(agents: AgentsApi, task: TaskRecord): Promise<Map<string, PlanAgent>> {
  const ids = new Set([task.agent.id, ...(task.plan?.jobs.flatMap((j) => (j.agent ? [j.agent.id] : [])) ?? [])]);
  const out = new Map<string, PlanAgent>();
  for (const id of ids) {
    const def = await agents.definition(id);
    if (!def) throw new StudioError(400, `エージェント ${id} が見つかりません`);
    out.set(id, def);
  }
  return out;
}

/** 計画を始める（親が子の仕事に分ける）。待たずに親の記録を返す。 */
export async function startPlan(agents: AgentsApi, ws: StudioWorkspace, body: PlanRequest): Promise<TaskRecord> {
  if (!agents.enabled) throw new StudioError(403, "この作品では AI に任せる機能を使えません（制限付きで開いています）");
  // 承認の設定も覚える（子が引き継ぐ。親の相談の口は、承認の設定を使わない）
  const [pick] = await agents.resolvePicks([body.agent]);
  if (!pick) throw new StudioError(400, "agent を送ってください");
  if (pick.def.protocol === "cli") throw new StudioError(400, `${pick.def.name} は計画に使えません（CLI の段は答えを受け取る口が無い）`);
  const files = ws.files().map((file) => ({ file, text: ws.script(file).text.replace(/\r\n?/g, "\n") }));
  const parent: PlanAgent = { ...pick.def, ...(pick.options ? { options: pick.options } : {}), ...(pick.label ? { label: pick.label } : {}) };
  const defs = new Map<string, PlanAgent>([[parent.id, pick.def]]);
  return agents.manager().plan({
    prompt: body.prompt,
    agent: parent,
    ...(body.target ? { target: body.target } : {}),
    planPrompt: planPrompt(body.prompt, files, body.target, planContext(ws)),
    defs,
    ask: async (prompt, signal) => {
      const session = await agents.openConsult(parent.id, { instructions: PLAN_INSTRUCTIONS, ...(pick.options ? { options: pick.options } : {}) });
      try {
        const r = await session.ask(prompt, { signal });
        if (r.reason !== "done") throw new Error(r.error ?? "親のエージェントが答えられませんでした");
        return r.text;
      } finally {
        // 閉じるときの失敗（もう終わっていた）は扱わない
        await session.close().catch(() => undefined);
      }
    },
  });
}

/** 計画の操作で起きた断り（できない状態、形の誤り）を 400 にする（同期でも非同期でも）。 */
export function planFailure<T>(run: () => T): T {
  const fail = (e: unknown): never => {
    if (e instanceof StudioError) throw e;
    throw new StudioError(400, e instanceof Error ? e.message : String(e));
  };
  try {
    const r = run();
    return r instanceof Promise ? (r.catch(fail) as T) : r;
  } catch (e) {
    return fail(e);
  }
}

/** 仕事の id から、計画の親の記録を取る（使えない作品は 403、id の誤りは 400、無ければ 404、計画でなければ 400）。 */
export function planTask(agents: AgentsApi, id: unknown): { m: TaskManager; task: TaskRecord } {
  if (!agents.enabled) throw new StudioError(403, "この作品では AI に任せる機能を使えません（制限付きで開いています）");
  if (typeof id !== "string" || !/^[\w-]{1,64}$/.test(id)) throw new StudioError(400, "id を送ってください");
  const m = agents.manager();
  const task = m.get(id);
  if (!task) throw new StudioError(404, "その仕事はありません");
  if (!task.plan) throw new StudioError(400, "計画の依頼ではありません");
  return { m, task };
}
