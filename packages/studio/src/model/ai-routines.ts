import { FINDING_KINDS, ROUTINE_KINDS, ROUTINE_NAME_MAX, ROUTINES_MAX, type AiRoutine, type FindingKind, type RoutineFinding, type RoutineRun, type RoutineSchedule, type RunTrigger } from "@liminalia/editor/routine-types";
import { cleanOptions } from "./ai-settings.ts";

/**
 * 定期実行（docs/design/ai-mode.md 第 10 章 2）の、画面なしの部品。保存する値の整え方、次の実行の計算、いま実行するものの選び方、結果の数え方。
 * 画面（制作画面）と開発サーバーが共有する。時刻は手元の時刻で数える（作者が「毎日 2:00」と書けば、作者の時計の 2:00）。
 *
 * 動くのは制作画面を開いているあいだだけ。「いま実行するもの」の判断は、制作画面を開いた時刻（openedAt）より前の予定の時刻を数えない
 * （閉じているあいだは動かさず、開いたときに、閉じていた間の分をまとめて追いかけない）。
 */

const ID = /^[\w-]{1,64}$/;
const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const MINUTE = 60_000;
export const AI_AUTO_GAP_MS = 15 * MINUTE;

/** "2:05" を "02:05" にする。時刻として読めなければ null。 */
export function cleanTime(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m = TIME.exec(v.trim());
  return m ? `${m[1]!.padStart(2, "0")}:${m[2]}` : null;
}

/** 保存のあとの分として使える値（1 から 240 分）。 */
const saveMinutes = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 240;

/** 予定を整える。読めなければ null。 */
function cleanSchedule(raw: unknown): RoutineSchedule | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const s = raw as Record<string, unknown>;
  switch (s.kind) {
    case "daily":
    case "weekdays": {
      const time = cleanTime(s.time);
      return time ? { kind: s.kind, time } : null;
    }
    case "weekly": {
      const time = cleanTime(s.time);
      return time && typeof s.day === "number" && Number.isInteger(s.day) && s.day >= 0 && s.day <= 6 ? { kind: "weekly", day: s.day, time } : null;
    }
    case "save":
      return saveMinutes(s.minutes) ? { kind: "save", minutes: s.minutes } : null;
    case "open":
      return { kind: "open" };
    default:
      return null;
  }
}

/**
 * 保存した定期実行の並びを整える（共同作者が Git で届ける値ではないが、設定の画面と手で書き換えた値の両方に使う）。
 * 形の合わないもの、同じ id の二つ目、実行するものが空のものは外し、ROUTINES_MAX 件までにする。並びでなければ undefined。
 */
export function cleanRoutines(raw: unknown): AiRoutine[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const kept: AiRoutine[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    const id = typeof r.id === "string" && ID.test(r.id) ? r.id : null;
    const name = typeof r.name === "string" && r.name.trim() !== "" ? r.name.trim().slice(0, ROUTINE_NAME_MAX) : null;
    const schedule = cleanSchedule(r.schedule);
    // 実行するものは、決まった順に並べて重ねない
    const wanted = Array.isArray(r.run) ? r.run : [];
    const run = ROUTINE_KINDS.filter((k) => wanted.includes(k));
    if (!id || !name || !schedule || run.length === 0 || kept.some((k) => k.id === id)) continue;
    const agentId = r.agent && typeof r.agent === "object" ? (r.agent as { id?: unknown }).id : undefined;
    const options = r.agent && typeof r.agent === "object" ? cleanOptions((r.agent as { options?: unknown }).options) : undefined;
    // エージェントは AI の読み直しがあるときだけ覚える
    const agent = run.includes("aiReview") && typeof agentId === "string" && agentId.trim() !== "" && agentId.length <= 100 ? { id: agentId.trim(), ...(options ? { options } : {}) } : undefined;
    const notify = r.notify && typeof r.notify === "object" ? (r.notify as { found?: unknown; clean?: unknown }) : {};
    kept.push({ id, name, enabled: r.enabled !== false, schedule, run, ...(agent ? { agent } : {}), notify: { found: notify.found !== false, clean: notify.clean === true } });
    if (kept.length >= ROUTINES_MAX) break;
  }
  return kept;
}

/** 新しい定期実行（毎日 2:00 にチェックを実行。指摘があったときだけ知らせる）。 */
export function newRoutine(id: string, name: string): AiRoutine {
  return { id, name, enabled: true, schedule: { kind: "daily", time: "02:00" }, run: ["check"], notify: { found: true, clean: false } };
}

/** 日付 base の days 日あとの、時刻 time（"HH:MM"）。夏時間や月末でも、日付の数え方で進める。 */
function slotOn(base: Date, days: number, time: string): number {
  const [h, m] = time.split(":").map(Number);
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + days, h, m).getTime();
}

/** その日が予定に合うか（毎日はいつでも、平日は月から金、毎週は決めた曜日）。 */
function onDay(s: Extract<RoutineSchedule, { time: string }>, at: number): boolean {
  const day = new Date(at).getDay();
  if (s.kind === "daily") return true;
  if (s.kind === "weekdays") return day >= 1 && day <= 5;
  return day === s.day;
}

/** now より後で、最初の予定の時刻（毎日、平日、毎週）。ほかの予定は null。 */
function slotAfter(s: RoutineSchedule, now: number): number | null {
  if (s.kind === "save" || s.kind === "open") return null;
  const base = new Date(now);
  for (let i = 0; i <= 8; i++) {
    const t = slotOn(base, i, s.time);
    if (t > now && onDay(s, t)) return t;
  }
  return null;
}

/** now 以前で、いちばん新しい予定の時刻（毎日、平日、毎週）。ほかの予定は null。 */
export function latestSlot(routine: AiRoutine, now: number): number | null {
  const s = routine.schedule;
  if (s.kind === "save" || s.kind === "open") return null;
  const base = new Date(now);
  for (let i = 0; i >= -8; i--) {
    const t = slotOn(base, i, s.time);
    if (t <= now && onDay(s, t)) return t;
  }
  return null;
}

/**
 * 次の実行の時刻（ミリ秒）。毎日、平日、毎週は次の予定の時刻、保存のあとは最後の保存（saveAt）から分が過ぎる時刻
 * （まだ保存していなければ null）、開いたときは時刻が無い（null）。
 */
export function nextRun(routine: AiRoutine, now: number, o: { saveAt?: number | null } = {}): number | null {
  const s = routine.schedule;
  if (s.kind === "save") return o.saveAt === null || o.saveAt === undefined ? null : o.saveAt + s.minutes * MINUTE;
  return slotAfter(s, now);
}

/** 時計が見る材料。 */
export interface ClockState {
  now: number;
  /** この画面を開いた時刻。これより前の予定の時刻は、追いかけない。 */
  openedAt: number;
  /** 定期実行ごとの、最後に実行を始めた時刻。 */
  last: Readonly<Record<string, number | undefined>>;
  /** 最後にシナリオを保存した時刻（まだ保存していなければ null）。 */
  saveAt: number | null;
  /** 「開いたとき」の実行を、この画面を開いてからもう始めた定期実行。 */
  started: ReadonlySet<string>;
}

/** いま実行する定期実行と、その引き金。切にしたものは実行しない。 */
export function dueRoutines(routines: readonly AiRoutine[], c: ClockState): { routine: AiRoutine; trigger: RunTrigger }[] {
  const out: { routine: AiRoutine; trigger: RunTrigger }[] = [];
  for (const routine of routines) {
    if (!routine.enabled) continue;
    const last = c.last[routine.id];
    const s = routine.schedule;
    if (s.kind === "open") {
      if (!c.started.has(routine.id)) out.push({ routine, trigger: "open" });
    } else if (s.kind === "save") {
      if (c.saveAt !== null && c.now >= c.saveAt + s.minutes * MINUTE && (last === undefined || last < c.saveAt)) out.push({ routine, trigger: "save" });
    } else {
      const slot = latestSlot(routine, c.now);
      if (slot !== null && slot >= c.openedAt && (last === undefined || last < slot)) out.push({ routine, trigger: "schedule" });
    }
  }
  return out;
}

/** 無視していない指摘（実行の結果の並びのまま）。 */
export function visibleFindings(run: RoutineRun, ignored: ReadonlySet<string>): RoutineFinding[] {
  return run.findings.filter((f) => !ignored.has(f.id));
}

/** 種類ごとの指摘の数（無視したものは数えない）。 */
export function countFindings(run: RoutineRun, ignored: ReadonlySet<string>): Record<FindingKind, number> {
  const out = Object.fromEntries(FINDING_KINDS.map((k) => [k, 0])) as Record<FindingKind, number>;
  for (const f of visibleFindings(run, ignored)) out[f.kind]++;
  return out;
}
