import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { containedPath } from "@liminalia/project/contained-path";
import type { AdoptRewrite } from "@liminalia/agents";
import type { AgentEvent, TaskRecord } from "@liminalia/editor/agent-types";
import { insideWorkcopy, phoneActions, phoneAdoptable, phoneCanAnswer, phoneCanSeeFile, phoneOption, planMemberIds } from "../phone-agents.ts";
import { adoptWithUndo } from "./agent-adopt.ts";
import type { AgentsApi } from "./agents.ts";
import { StudioError } from "./workspace.ts";

/** LAN と外出先からの接続で共用する。専用の口と通常の制作画面の口の両方で確認する。 */
export const PHONE_DENIED = "この操作はPCで実行してください";

type Approval = Extract<AgentEvent, { type: "approval" }>;

/** AI に任せる機能を使える口（制限付きで開いたプロジェクトでは断る）。 */
function manager(agents: AgentsApi) {
  if (!agents.enabled) throw new StudioError(403, "この作品では AI に任せる機能を使えません（制限付きで開いています）");
  return agents.manager();
}

function taskOf(agents: AgentsApi, id: unknown): TaskRecord {
  if (typeof id !== "string") throw new StudioError(400, "id を送ってください");
  const task = manager(agents).get(id);
  if (!task) throw new StudioError(404, "その仕事はありません");
  return task;
}

/** 答えを待っている承認（出来事を順に読み、答えたものを外す。同じ id の承認が続けて頼んだあとに出ても、後のものを見る）。 */
export function pendingApproval(task: Pick<TaskRecord, "events">, id: string): Approval | null {
  const pending = new Map<string, Approval>();
  for (const e of task.events) {
    if (e.type === "approval") pending.set(e.id, e);
    else if (e.type === "approval-resolved") pending.delete(e.id);
  }
  return pending.get(id) ?? null;
}

const WRONG_STATE = "この仕事は、いまその操作ができる状態ではありません";

/** 計画の親か子か（スマホには、計画の親と子の止める、反映、破棄を開かない。../phone-agents.ts の phoneActions）。 */
export const inPlan = (agents: AgentsApi, task: TaskRecord): boolean => planMemberIds(agents.manager().list()).has(task.id);

/** 依頼の一覧と状態（記録だけ。エージェントの一覧は返さない）。 */
export function phoneTasks(agents: AgentsApi): { enabled: boolean; reason?: string; scenario: string; tasks: TaskRecord[] } {
  if (!agents.enabled) return { enabled: false, ...(agents.reason ? { reason: agents.reason } : {}), scenario: agents.scenario, tasks: [] };
  return { enabled: true, scenario: agents.scenario, tasks: agents.manager().list() };
}

/** 変更の確認（その仕事の変更に載っているファイルの、元と今と案の中身）。 */
export function phoneDiff(agents: AgentsApi, id: string | null, path: string | null): { base: string | null; mine: string | null; theirs: string | null } {
  if (!id || !path) throw new StudioError(400, "id と path を送ってください");
  const task = taskOf(agents, id);
  if (!task.workcopy) throw new StudioError(409, WRONG_STATE);
  if (!phoneCanSeeFile(task, path)) throw new StudioError(404, "その仕事の変更に、そのファイルはありません");
  return agents.pair(task.id, path);
}

/** 依頼の途中でリンクに置き換えられていないか、許可と反映の直前に確かめる。 */
function safeWorkcopyPath(root: string, path: string, edit: boolean): boolean {
  if (!containedPath(root, resolve(root, path))) return false;
  if (!edit) return true;
  const parts = insideWorkcopy(root, path);
  if (!parts) return false;
  let dir = root;
  for (const part of parts) {
    dir = join(dir, part);
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  }
  return true;
}

/** 編集と読み取りに対する今回の許可か、拒否を受け付ける。 */
export function phoneAnswer(agents: AgentsApi, body: { id?: unknown; approval?: unknown; option?: unknown }): TaskRecord {
  if (typeof body.approval !== "string" || typeof body.option !== "string") throw new StudioError(400, "approval と option を送ってください");
  const task = taskOf(agents, body.id);
  const ask = task.status === "waiting" ? pendingApproval(task, body.approval) : null;
  if (!ask) throw new StudioError(409, "その承認は、もう答えています");
  // 触るファイルが作業コピーの中にある、編集（シナリオの .lim）と読み取りだけ。ほかは、画面で押せなくするだけでなく、ここで断る
  const ctx = task.workcopy ? { workcopy: task.workcopy.path, scenario: agents.scenario } : null;
  if (!ctx || !phoneCanAnswer(ask, ctx) || ask.risk?.level === "outside" || !ask.paths?.every((path) => safeWorkcopyPath(ctx.workcopy, path, ask.kind === "edit"))) {
    throw new StudioError(403, "スマホからは回答できない承認です。Mac で回答してください");
  }
  const option = phoneOption(ask, body.option, ctx);
  if (!option) throw new StudioError(403, "その回答は、スマホからは選べません。Mac で回答してください");
  manager(agents).answer(task.id, ask.id, option.id);
  return task;
}

/** 動いている仕事を止める。 */
export async function phoneCancel(agents: AgentsApi, body: { id?: unknown }): Promise<TaskRecord> {
  const task = taskOf(agents, body.id);
  if (!phoneActions(task, agents.scenario, inPlan(agents, task)).cancel) throw new StudioError(409, WRONG_STATE);
  await manager(agents).cancel(task.id);
  return task;
}

/**
 * 反映できるのはシナリオの追加と変更だけ。共通の口から選択されたファイルも、許可した一覧の範囲に限る。
 * そのほかの変更が残れば、仕事は確認待ちのまま残り、Mac で反映する。
 */
export async function phoneAdopt(
  agents: AgentsApi,
  body: { id?: unknown },
  rewriteOf: (id: string) => AdoptRewrite | undefined,
  selection?: { paths?: string[]; picks?: Record<string, number[]>; stamp?: unknown },
): Promise<{ result: TaskRecord; undo: string | null }> {
  await agents.ready();
  const task = taskOf(agents, body.id);
  const allowed = phoneAdoptable(task.changes, agents.scenario).paths;
  const paths = selection?.paths ?? allowed;
  if ([...paths, ...Object.keys(selection?.picks ?? {})].some((p) => !allowed.includes(p))) throw new StudioError(403, PHONE_DENIED);
  if (typeof selection?.stamp === "string" && selection.stamp !== task.updated) throw new StudioError(409, "案が更新されました。差分を読み直してから反映してください");
  if (task.stage !== "consult" && task.status === "ready" && task.workcopy && paths.length === 0) {
    throw new StudioError(409, "スマホで反映できる変更（シナリオの追加と変更）がありません。ほかの変更は Mac で反映してください");
  }
  if (!phoneActions(task, agents.scenario, inPlan(agents, task)).adopt) throw new StudioError(409, WRONG_STATE);
  // 確認後に削除やリンクへの差し替えがあっても、削除として取り込まない。
  const root = task.workcopy!.path;
  for (const p of paths) {
    const file = join(root, p);
    if (!safeWorkcopyPath(root, p, true) || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new StudioError(409, WRONG_STATE);
  }
  // 素材を別の名前や別の置き場にして反映していたら、台本の指定もそれに合わせて取り込む（Mac の反映と同じ。./agent-assets.ts）
  const rewrite = rewriteOf(task.id);
  // 共通の確認画面からの反映では、シナリオだけを元に戻せるように控えを返す。
  return adoptWithUndo(agents, task.id, { record: true }, () => agents.manager().adopt(task.id, paths, selection?.picks, rewrite));
}

/** 案の破棄（作業コピーを消す。記録は残る）。 */
export async function phoneDiscard(agents: AgentsApi, body: { id?: unknown }): Promise<TaskRecord> {
  const task = taskOf(agents, body.id);
  if (!phoneActions(task, agents.scenario, inPlan(agents, task)).discard) throw new StudioError(409, WRONG_STATE);
  // 作業コピーが無くなるので、反映は元に戻せなくなる（控えを消す）
  agents.adoptUndo.forget(task.id);
  return manager(agents).discard(task.id);
}
