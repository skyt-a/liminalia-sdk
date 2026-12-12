import { PLAN_JOBS_MAX, PLAN_PARALLEL_DEFAULT, PLAN_PARALLEL_MAX, type PlanJob, type PlanScope } from "./agent-types.ts";

/**
 * 計画（親子の振り分け。docs/design/ai-mode.md 第 10 章 1）の、画面なし・ファイルなしの決まり。
 * 担当（シナリオのファイルのシーンか、ファイル全体）、担当の重なり、動かす順、親の答えの読み方。制作画面と agents が同じものを使う。
 */

/** シーンの行の範囲（1 始まり、両端を含む）。 */
export interface SceneRange {
  label: string;
  from: number;
  to: number;
}

/** シーンの見出しの行（`# ラベル`）。 */
const HEADING = /^#\s*([^\s#]\S*)\s*$/;

/** 台本のシーンの範囲（見出しの行から、次の見出しの前まで。最初の見出しより前は、どのシーンにも入れない）。 */
export function sceneRanges(text: string): SceneRange[] {
  const lines = text.split("\n");
  const out: SceneRange[] = [];
  lines.forEach((line, i) => {
    const m = HEADING.exec(line);
    if (!m) return;
    const last = out.at(-1);
    if (last) last.to = i;
    out.push({ label: m[1]!, from: i + 1, to: lines.length });
  });
  return out;
}

/**
 * 担当の行の範囲（1 始まり、両端を含む。シーンごと。同じ範囲の並びは一つにまとめる）。ファイル全体なら全行。
 * 台本に無いシーンがあれば null（担当を決められない）。
 */
export function scopeRanges(text: string, scope: PlanScope): [number, number][] | null {
  const total = text.split("\n").length;
  if (!scope.scenes || scope.scenes.length === 0) return [[1, total]];
  const all = sceneRanges(text);
  const out: [number, number][] = [];
  for (const label of scope.scenes) {
    const r = all.find((s) => s.label === label);
    if (!r) return null;
    out.push([r.from, r.to]);
  }
  out.sort((a, b) => a[0] - b[0]);
  // つながっているシーンは一つの範囲にする
  const merged: [number, number][] = [];
  for (const r of out) {
    const last = merged.at(-1);
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

/** 二つの担当が重なるか（同じファイルで、どちらかがファイル全体か、同じシーンを持つ）。 */
export function scopesOverlap(a: PlanScope, b: PlanScope): boolean {
  if (a.file !== b.file) return false;
  if (!a.scenes?.length || !b.scenes?.length) return true;
  return a.scenes.some((s) => b.scenes!.includes(s));
}

/** 担当が重なる仕事の組（番号の小さいほうが先）。 */
export function overlappingJobs(jobs: readonly Pick<PlanJob, "scope">[]): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < jobs.length; i++) for (let j = i + 1; j < jobs.length; j++) if (scopesOverlap(jobs[i]!.scope, jobs[j]!.scope)) out.push([i, j]);
  return out;
}

/** 子の仕事の動きの状態（子の記録から決める。記録がまだ無ければ waiting）。 */
export type JobState = "waiting" | "running" | "ready" | "failed" | "cancelled" | "adopted";

/** 先の仕事が終わっていて（確認待ちか反映済み）、続きを始められる状態か。 */
const settledGood = (s: JobState) => s === "ready" || s === "adopted";

/**
 * いま始める仕事の番号（番号の順）。待っている仕事のうち、先の仕事がすべて終わっていて（確認待ちか反映済み）、動いている数が上限に
 * 満たない間だけ選ぶ。先の仕事が止まった・失敗したものは始めない（blockedJobs）。
 */
export function nextJobs(jobs: readonly Pick<PlanJob, "after">[], states: readonly JobState[], parallel: number): number[] {
  let running = states.filter((s) => s === "running").length;
  const blocked = new Set(blockedJobs(jobs, states));
  const out: number[] = [];
  for (let i = 0; i < jobs.length && running < parallel; i++) {
    if (states[i] !== "waiting" || blocked.has(i)) continue;
    if ((jobs[i]!.after ?? []).every((a) => settledGood(states[a] ?? "waiting"))) {
      out.push(i);
      running++;
    }
  }
  return out;
}

/** 先の仕事（たどった先も）が失敗か止まったために、始められない仕事の番号。 */
export function blockedJobs(jobs: readonly Pick<PlanJob, "after">[], states: readonly JobState[]): number[] {
  const blocked = new Set<number>();
  // 先の仕事の番号は、自分より小さいものだけ（cleanJobs が保つ）ので、番号の順に見れば、たどった先も分かる
  jobs.forEach((job, i) => {
    if (states[i] !== "waiting") return;
    if ((job.after ?? []).some((a) => states[a] === "failed" || states[a] === "cancelled" || blocked.has(a))) blocked.add(i);
  });
  return [...blocked];
}

/** 同時に動かす数を、使える範囲にする。 */
export const clampParallel = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) ? Math.min(PLAN_PARALLEL_MAX, Math.max(1, Math.floor(n))) : PLAN_PARALLEL_DEFAULT);

const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, max) : null);

/**
 * 子の仕事の一覧を、決まった形のものだけにする（親の答えも、画面から届いた一覧も信用しない）。
 * 名前と頼みは長さを区切り、先の仕事の番号は自分より小さい実在の番号だけ、仕事は PLAN_JOBS_MAX 件まで。
 * known が、台本のファイルの名前から、そのシーンの名前の並びを返す（無いファイルは null）。実在しないファイルの仕事は捨て、
 * 実在しないシーンは外す（外して一つも残らなければ、その仕事も捨てる）。task は引き継ぐ（keepTasks が true のとき）。
 * dropped は、捨てた仕事の数。
 */
export function cleanJobs(raw: unknown, known: (file: string) => readonly string[] | null, keepTasks = false): { jobs: PlanJob[]; dropped: number } {
  const list = Array.isArray(raw) ? raw : [];
  const jobs: PlanJob[] = [];
  /** 元の番号 → 残した番号。先の仕事の番号を付け直す。 */
  const renumber = new Map<number, number>();
  list.slice(0, PLAN_JOBS_MAX).forEach((item: unknown, original) => {
    const j = item && typeof item === "object" ? (item as Record<string, unknown>) : null;
    const s = j?.scope && typeof j.scope === "object" ? (j.scope as Record<string, unknown>) : null;
    const file = text(s?.file, 200);
    const title = text(j?.title, 80);
    const prompt = text(j?.prompt, 2000);
    const labels = file ? known(file) : null;
    if (!j || !file || !title || !prompt || !labels) return;
    const asked = Array.isArray(s?.scenes) ? s.scenes.filter((x): x is string => typeof x === "string") : [];
    const scenes = [...new Set(asked.filter((x) => labels.includes(x)))].slice(0, 40);
    // シーンを挙げたのに、実在するものが一つも無い仕事は、担当を決められないので捨てる（ファイル全体にはしない）
    if (asked.length > 0 && scenes.length === 0) return;
    const agent = j.agent && typeof j.agent === "object" ? (j.agent as Record<string, unknown>) : null;
    const agentId = text(agent?.id, 200);
    const options = agent?.options && typeof agent.options === "object" ? Object.fromEntries(Object.entries(agent.options as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string").slice(0, 20)) : null;
    const after = Array.isArray(j.after) ? [...new Set(j.after.filter((a): a is number => Number.isInteger(a) && (a as number) >= 0 && (a as number) < original))] : [];
    const kept = after.map((a) => renumber.get(a)).filter((a): a is number => a !== undefined);
    renumber.set(original, jobs.length);
    const task = keepTasks ? text(j.task, 64) : null;
    jobs.push({
      title,
      scope: { file, ...(scenes.length > 0 ? { scenes } : {}) },
      prompt,
      ...(agentId ? { agent: { id: agentId, ...(options && Object.keys(options).length > 0 ? { options } : {}) } } : {}),
      ...(kept.length > 0 ? { after: kept.sort((a, b) => a - b) } : {}),
      ...(task ? { task } : {}),
    });
  });
  return { jobs, dropped: Math.min(list.length, PLAN_JOBS_MAX) - jobs.length };
}

/** 親の答えの文から、JSON の部分（```json の囲み、なければ最初の { から最後の } まで）を取り出して読む。読めなければ null。 */
export function planAnswerJson(answer: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(answer);
  const body = fenced ? fenced[1]! : answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1);
  try {
    return JSON.parse(body);
  } catch {
    // 読めない答え（計画の形になっていない）
    return null;
  }
}

/** 親の答え（文）を、子の仕事の一覧にする。形に合わない答えは null。 */
export function parsePlanAnswer(answer: string, known: (file: string) => readonly string[] | null): { jobs: PlanJob[]; dropped: number; shared?: string } | null {
  const v = planAnswerJson(answer);
  if (!v || typeof v !== "object") return null;
  const r = cleanJobs((v as { jobs?: unknown }).jobs, known);
  const shared = text((v as { shared?: unknown }).shared, 2000);
  return r.jobs.length > 0 ? { ...r, ...(shared ? { shared } : {}) } : null;
}
