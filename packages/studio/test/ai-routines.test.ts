import { describe, expect, it } from "vitest";
import type { AiRoutine, RoutineFinding, RoutineRun } from "@liminalia/editor/routine-types";
import { ROUTINES_MAX } from "@liminalia/editor/routine-types";
import { cleanRoutines, countFindings, dueRoutines, latestSlot, newRoutine, nextRun, visibleFindings } from "../src/model/ai-routines.ts";

/** 手元の時刻で作る（テストは、どの時間帯の手元でも同じに動く）。月は 1 から、曜日は 2026-11-29 が日曜。 */
const at = (month: number, day: number, hour = 0, minute = 0) => new Date(2026, month - 1, day, hour, minute).getTime();

const routine = (extra: Partial<AiRoutine> = {}): AiRoutine => ({ ...newRoutine("night", "毎晩の全ルート確認"), ...extra });

describe("定期実行の整え方（共同作者が届ける値でも、形と数を守る）", () => {
  it("形の合わないもの、同じ id の二つ目、実行するものが空のものを外し、時刻を整える", () => {
    const out = cleanRoutines([
      { id: "night", name: "毎晩の全ルート確認", enabled: true, schedule: { kind: "daily", time: "2:05" }, run: ["check", "routeTest", "check", "nothing"], notify: { found: true, clean: false } },
      // 同じ id
      { id: "night", name: "二つ目", enabled: true, schedule: { kind: "open" }, run: ["check"], notify: { found: true, clean: true } },
      // 実行するものが空
      { id: "empty", name: "空", enabled: true, schedule: { kind: "open" }, run: [], notify: { found: true, clean: true } },
      // 予定が読めない
      { id: "bad-time", name: "時刻", enabled: true, schedule: { kind: "daily", time: "25:00" }, run: ["check"], notify: { found: true, clean: true } },
      { id: "bad-kind", name: "種類", enabled: true, schedule: { kind: "hourly" }, run: ["check"], notify: { found: true, clean: true } },
      // id の形
      { id: "../x", name: "道筋", enabled: true, schedule: { kind: "open" }, run: ["check"], notify: { found: true, clean: true } },
      null,
      "x",
    ]);
    expect(out).toEqual([{ id: "night", name: "毎晩の全ルート確認", enabled: true, schedule: { kind: "daily", time: "02:05" }, run: ["routeTest", "check"], notify: { found: true, clean: false } }]);
  });

  it("実行するものは決まった順に並べ、エージェントは AI の読み直しがあるときだけ残す。知らせの既定は、指摘があったときだけ", () => {
    const [a, b] = cleanRoutines([
      { id: "a", name: "A", enabled: true, schedule: { kind: "weekly", day: 1, time: "09:00" }, run: ["aiReview", "unreached"], agent: { id: "claude", options: { model: "opus", empty: "" } } },
      { id: "b", name: "B", enabled: false, schedule: { kind: "save", minutes: 5 }, run: ["check"], agent: { id: "claude" } },
    ])!;
    expect(a).toEqual({ id: "a", name: "A", enabled: true, schedule: { kind: "weekly", day: 1, time: "09:00" }, run: ["unreached", "aiReview"], agent: { id: "claude", options: { model: "opus" } }, notify: { found: true, clean: false } });
    expect(b).toEqual({ id: "b", name: "B", enabled: false, schedule: { kind: "save", minutes: 5 }, run: ["check"], notify: { found: true, clean: false } });
  });

  it("曜日、保存のあとの分の範囲を守る", () => {
    const out = cleanRoutines([
      { id: "w7", name: "w", enabled: true, schedule: { kind: "weekly", day: 7, time: "09:00" }, run: ["check"] },
      { id: "s0", name: "s", enabled: true, schedule: { kind: "save", minutes: 0 }, run: ["check"] },
      { id: "s999", name: "s", enabled: true, schedule: { kind: "save", minutes: 999 }, run: ["check"] },
      { id: "ok", name: "ok", enabled: true, schedule: { kind: "weekly", day: 0, time: "00:00" }, run: ["check"] },
    ]);
    expect(out?.map((r) => r.id)).toEqual(["ok"]);
  });

  it("数と名前の長さを区切る。並びでなければ undefined", () => {
    const many = Array.from({ length: ROUTINES_MAX + 5 }, (_, i) => ({ id: `r${i}`, name: "x".repeat(200), enabled: true, schedule: { kind: "open" }, run: ["check"] }));
    const out = cleanRoutines(many)!;
    expect(out).toHaveLength(ROUTINES_MAX);
    expect(out[0]!.name).toHaveLength(60);
    expect(cleanRoutines("x")).toBeUndefined();
    expect(cleanRoutines(undefined)).toBeUndefined();
    expect(cleanRoutines([])).toEqual([]);
  });
});

describe("次の実行", () => {
  it("毎日は、今日の時刻がまだなら今日、過ぎていれば明日", () => {
    const r = routine({ schedule: { kind: "daily", time: "02:00" } });
    expect(nextRun(r, at(11, 29, 1, 0))).toBe(at(11, 29, 2, 0));
    expect(nextRun(r, at(11, 29, 2, 0))).toBe(at(11, 30, 2, 0));
    expect(nextRun(r, at(11, 29, 23, 59))).toBe(at(11, 30, 2, 0));
  });

  it("平日は土日を飛ばし、毎週は曜日に合わせる", () => {
    const weekdays = routine({ schedule: { kind: "weekdays", time: "09:00" } });
    // 2026-11-27 は金曜、28 は土曜、29 は日曜、30 は月曜
    expect(nextRun(weekdays, at(11, 27, 10, 0))).toBe(at(11, 30, 9, 0));
    expect(nextRun(weekdays, at(11, 29, 8, 0))).toBe(at(11, 30, 9, 0));
    expect(nextRun(weekdays, at(11, 30, 8, 0))).toBe(at(11, 30, 9, 0));
    const weekly = routine({ schedule: { kind: "weekly", day: 1, time: "09:00" } });
    expect(nextRun(weekly, at(11, 29, 12, 0))).toBe(at(11, 30, 9, 0));
    expect(nextRun(weekly, at(11, 30, 9, 0))).toBe(at(12, 7, 9, 0));
  });

  it("保存のあとは、最後の保存から分を数える。保存が無ければ予定は無い。開いたときも予定の時刻は無い", () => {
    const save = routine({ schedule: { kind: "save", minutes: 5 } });
    expect(nextRun(save, at(11, 29, 12, 0), { saveAt: null })).toBeNull();
    expect(nextRun(save, at(11, 29, 12, 0), { saveAt: at(11, 29, 11, 58) })).toBe(at(11, 29, 12, 3));
    expect(nextRun(routine({ schedule: { kind: "open" } }), at(11, 29, 12, 0))).toBeNull();
  });

  it("月末と年末をまたいでも合う", () => {
    const r = routine({ schedule: { kind: "daily", time: "02:00" } });
    expect(nextRun(r, at(12, 31, 3, 0))).toBe(new Date(2027, 0, 1, 2, 0).getTime());
  });

  it("いちばん新しい予定の時刻（その時刻より前に作った定期実行の分は、数えない）", () => {
    const r = routine({ schedule: { kind: "daily", time: "02:00" } });
    expect(latestSlot(r, at(11, 29, 1, 0))).toBe(at(11, 28, 2, 0));
    expect(latestSlot(r, at(11, 29, 2, 0))).toBe(at(11, 29, 2, 0));
    expect(latestSlot(routine({ schedule: { kind: "open" } }), at(11, 29, 2, 0))).toBeNull();
  });
});

describe("いま実行する定期実行を選ぶ（制作画面を開いているあいだだけ。閉じていたあいだの分は追いかけない）", () => {
  const base = { openedAt: at(11, 29, 1, 0), last: {} as Record<string, number | undefined>, saveAt: null as number | null, started: new Set<string>() };

  it("予定の時刻を過ぎて、まだ実行していなければ実行する。一度実行したら、同じ予定では実行しない", () => {
    const r = routine({ schedule: { kind: "daily", time: "02:00" } });
    expect(dueRoutines([r], { ...base, now: at(11, 29, 1, 59) })).toEqual([]);
    expect(dueRoutines([r], { ...base, now: at(11, 29, 2, 0) })).toEqual([{ routine: r, trigger: "schedule" }]);
    expect(dueRoutines([r], { ...base, now: at(11, 29, 2, 1), last: { night: at(11, 29, 2, 0) } })).toEqual([]);
    // 次の日の時刻になれば、また実行する
    expect(dueRoutines([r], { ...base, now: at(11, 30, 2, 0), last: { night: at(11, 29, 2, 0) } })).toHaveLength(1);
  });

  it("制作画面を開く前の予定の時刻は実行しない（閉じているあいだは動かさない）", () => {
    const r = routine({ schedule: { kind: "daily", time: "02:00" } });
    // 9 時に開いた。2 時の分は、開く前
    expect(dueRoutines([r], { ...base, openedAt: at(11, 29, 9, 0), now: at(11, 29, 9, 1) })).toEqual([]);
  });

  it("開いたままの Mac が眠って、予定の時刻を過ぎてから時計が動いたときも、一度だけ実行する", () => {
    const r = routine({ schedule: { kind: "daily", time: "02:00" } });
    const open = { ...base, openedAt: at(11, 28, 18, 0) };
    expect(dueRoutines([r], { ...open, now: at(11, 29, 7, 0), last: { night: at(11, 28, 2, 0) } })).toEqual([{ routine: r, trigger: "schedule" }]);
    expect(dueRoutines([r], { ...open, now: at(11, 29, 7, 1), last: { night: at(11, 29, 7, 0) } })).toEqual([]);
  });

  it("切にした定期実行は実行しない", () => {
    expect(dueRoutines([routine({ enabled: false })], { ...base, now: at(11, 29, 3, 0) })).toEqual([]);
  });

  it("保存のあとは、最後の保存から分が過ぎてから一度。続けて保存したら、最後の保存から数え直す", () => {
    const r = routine({ id: "after-save", schedule: { kind: "save", minutes: 5 } });
    expect(dueRoutines([r], { ...base, now: at(11, 29, 12, 4), saveAt: at(11, 29, 12, 0) })).toEqual([]);
    expect(dueRoutines([r], { ...base, now: at(11, 29, 12, 5), saveAt: at(11, 29, 12, 0) })).toEqual([{ routine: r, trigger: "save" }]);
    // 実行を始めたあとは、次の保存まで実行しない
    expect(dueRoutines([r], { ...base, now: at(11, 29, 12, 6), saveAt: at(11, 29, 12, 0), last: { "after-save": at(11, 29, 12, 5) } })).toEqual([]);
    // 保存が無ければ実行しない
    expect(dueRoutines([r], { ...base, now: at(11, 29, 12, 6), saveAt: null })).toEqual([]);
  });

  it("開いたときは、この画面を開いてから一度だけ", () => {
    const r = routine({ id: "on-open", schedule: { kind: "open" } });
    expect(dueRoutines([r], { ...base, now: at(11, 29, 1, 0) })).toEqual([{ routine: r, trigger: "open" }]);
    expect(dueRoutines([r], { ...base, now: at(11, 29, 1, 1), started: new Set(["on-open"]) })).toEqual([]);
  });
});

describe("結果の数え方", () => {
  const f = (id: string, kind: RoutineFinding["kind"]): RoutineFinding => ({ id, kind, file: "start", line: 1, more: 0, message: id });
  const run = (findings: RoutineFinding[]): RoutineRun => ({ id: "r", routine: "night", name: "n", at: "2026-11-29T02:00:00.000Z", ms: 1, trigger: "schedule", status: "ok", ran: ["check"], skipped: [], findings });

  it("無視した指摘は数えず、見せない", () => {
    const r = run([f("a", "error"), f("b", "warning"), f("c", "warning"), f("d", "variant")]);
    expect(visibleFindings(r, new Set(["c"])).map((x) => x.id)).toEqual(["a", "b", "d"]);
    expect(countFindings(r, new Set(["c"]))).toEqual({ error: 1, warning: 1, unreached: 0, contradiction: 0, variant: 1 });
  });
});
