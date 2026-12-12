import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { diffAssets, folderWriter, TaskManager, type AgentDefinition, type PlanAgent, type PlanJob, type TaskRecord, type TaskStatus } from "../src/index.ts";

/**
 * 計画（親子の振り分け）の流れを、偽のエージェントで通す。親の答えは渡した文、子は偽の ACP のエージェント（「置換: A => B」で、担当の中の文を直す）。
 */
const TEMPLATE = resolve(import.meta.dirname, "../../../templates/default");
const FIX = resolve(import.meta.dirname, "fixtures");
const node = process.execPath;

const fake = (id: string, script: string, extra: Partial<AgentDefinition> = {}): PlanAgent => ({ id, name: id, protocol: "acp", command: node, args: [join(FIX, script)], source: "local", ...extra });
const ACP = fake("acp", "fake-acp.mjs");
const BROKEN: PlanAgent = { id: "broken", name: "broken", protocol: "acp", command: "/nonexistent/liminalia-agent", args: [], source: "local" };
const DEFS = new Map<string, PlanAgent>([["acp", ACP], ["broken", BROKEN]]);
/** 承認を尋ねる設定のエージェント（子が承認待ちで止まる）。 */
const ASKING = new Map<string, PlanAgent>([["acp", { ...ACP, options: { approvals: "ask" } }], ["broken", BROKEN]]);

const JOBS = (): PlanJob[] => [
  { title: "はじめの地の文", scope: { file: "start", scenes: ["start"] }, prompt: "置換: 古い天文台 => 古い天文台（直した）" },
  { title: "夜のシーン", scope: { file: "start", scenes: ["night"] }, prompt: "置換: 星の天井 => 星の天井（直した）" },
  { title: "外のシーン", scope: { file: "start", scenes: ["outside"] }, prompt: "置換: 夜の風が頬に冷たかった => 夜の風が頬に冷たかった（直した）" },
  { title: "結びの確認", scope: { file: "start", scenes: ["ending"] }, prompt: "置換: 約束です => 約束です（直した）", after: [0, 1] },
];
const asking = (jobs: PlanJob[]): PlanJob[] => jobs.map((j) => ({ ...j, agent: { id: "acp", options: { approvals: "ask" } } }));

let work: string;
let root: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "liminalia-plan-"));
  root = join(work, "game");
  cpSync(TEMPLATE, root, { recursive: true });
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

const startLim = () => readFileSync(join(root, "scenario", "start.lim"), "utf8");
const ok = { ok: true, check: { errors: 0, warnings: 0, items: [] }, tests: { files: 0, passed: 0, failed: 0, items: [] }, unreachable: [] };

function manager() {
  const status = new Map<string, TaskStatus>();
  const peak = { active: 0 };
  const m = new TaskManager({
    root,
    title: "星を待つ丘",
    store: join(work, "store"),
    env: process.env,
    gate: async () => ok,
    writer: folderWriter(root),
    changed: (t) => {
      // 子の仕事が同時に何件動いたか（動いている途中のもの）の最大
      if (t.plan) return;
      status.set(t.id, t.status);
      peak.active = Math.max(peak.active, [...status.values()].filter((s) => s === "preparing" || s === "running" || s === "waiting" || s === "checking").length);
    },
  });
  return { m, peak };
}

async function until(m: TaskManager, id: string, ok: (t: TaskRecord) => boolean, ms = 30_000): Promise<TaskRecord> {
  const end = Date.now() + ms;
  for (;;) {
    const t = m.get(id)!;
    if (ok(t)) return t;
    if (Date.now() > end) throw new Error(`待ちきれません: ${t.status} ${t.plan?.phase ?? ""} ${t.error ?? ""}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}

const kids = (m: TaskManager, parent: string) => m.list().filter((x) => x.id !== parent).sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0));

/** 親が分けて、確認を待つところまで（親の答えは、渡した仕事の一覧）。 */
async function planned(m: TaskManager, jobs: PlanJob[] = JOBS()): Promise<TaskRecord> {
  const t = m.plan({ prompt: "第 2 稿に向けて、全シーンの表記をそろえる", agent: ACP, planPrompt: "計画", ask: async () => `分けました。\n\`\`\`json\n${JSON.stringify({ jobs })}\n\`\`\``, defs: DEFS });
  return until(m, t.id, (x) => x.plan!.phase !== "planning");
}

describe("計画の親", () => {
  it("親が分けると確認を待ち、子は一つも始まらない（作業コピーも作らない）。作者の台本も書き換えない", async () => {
    const { m } = manager();
    const before = startLim();
    const t = await planned(m);
    expect(t.plan).toMatchObject({ phase: "review", parallel: 3 });
    expect(t.plan!.jobs.map((j) => j.title)).toEqual(["はじめの地の文", "夜のシーン", "外のシーン", "結びの確認"]);
    expect(t.status).toBe("ready");
    expect(t.workcopy).toBeNull();
    expect(m.list()).toHaveLength(1);
    expect(existsSync(join(work, "store", "work"))).toBe(false);
    await new Promise((r) => setTimeout(r, 200));
    expect(m.list()).toHaveLength(1);
    expect(startLim()).toBe(before);
    await m.closeAll();
  });

  it("親の答えが読めなければ、失敗として残す。止めると、止めたものとして残す", async () => {
    const { m } = manager();
    const bad = m.plan({ prompt: "x", agent: ACP, planPrompt: "計画", ask: async () => "分けられませんでした", defs: DEFS });
    const failed = await until(m, bad.id, (x) => x.plan!.phase === "failed");
    expect([failed.status, failed.error]).toEqual(["failed", "親のエージェントの答えから、子の仕事の一覧を読めませんでした"]);
    const slow = m.plan({ prompt: "y", agent: ACP, planPrompt: "計画", ask: (_p, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("止めた")))), defs: DEFS });
    await m.planStop(slow.id);
    const stopped = await until(m, slow.id, (x) => x.plan!.phase === "stopped");
    expect(stopped.status).toBe("cancelled");
    await m.closeAll();
  });

  it("始めるときに、担当の重なり、台本にないシーン、見つからないエージェントを断り、断ったときは子を始めない", async () => {
    const { m } = manager();
    const t = await planned(m);
    const jobs = JOBS();
    expect(() => m.planEdit(t.id, { jobs: [jobs[0], { ...jobs[1], scope: { file: "start", scenes: ["start", "night"] } }] })).not.toThrow();
    expect(() => m.planStart(t.id, DEFS)).toThrow(/担当が重なっています: 仕事 1 と 2/);
    expect(() => m.planEdit(t.id, { jobs: [{ ...jobs[0], scope: { file: "start", scenes: ["nothing"] } }] })).toThrow(/台本にない/);
    expect(() => m.planEdit(t.id, { jobs: [{ ...jobs[0], agent: { id: "ghost" } }] })).not.toThrow();
    expect(() => m.planStart(t.id, DEFS)).toThrow(/ghost/);
    expect(() => m.planEdit(t.id, { jobs: [] })).not.toThrow();
    expect(() => m.planStart(t.id, DEFS)).toThrow(/子の仕事がありません/);
    expect(m.list()).toHaveLength(1);
    expect(m.get(t.id)!.plan!.phase).toBe("review");
    // 確認のあいだは、反映も続けて頼むこともできない
    expect(() => m.adopt(t.id)).toThrow(/子の仕事が終わってから/);
    await expect(m.followUp(t.id, "続けて")).rejects.toThrow(/続けて頼めません/);
    await m.closeAll();
  });
});

describe("子の動かし方", () => {
  it("同時に動かす数を守り、先の仕事を待ち、先の仕事の結果を重ねた台本から始める。終わると結果を一つの変更セットにまとめる", async () => {
    const { m, peak } = manager();
    const t = await planned(m);
    m.planEdit(t.id, { parallel: 2 });
    m.planStart(t.id, DEFS);
    const done = await until(m, t.id, (x) => x.plan!.phase === "done");
    expect(peak.active).toBe(2);
    // 子の記録は一つの組に並び、依頼は親の依頼
    const list = kids(m, t.id);
    expect(list.map((k) => [k.slot, k.status])).toEqual([[0, "ready"], [1, "ready"], [2, "ready"], [3, "ready"]]);
    expect(new Set(list.map((k) => k.group))).toEqual(new Set([done.plan!.group]));
    expect(list.every((k) => k.thread === t.group)).toBe(true);
    expect(done.plan!.jobs.map((j) => j.task)).toEqual(list.map((k) => k.id));
    // 子には、担当を伝える（対象のシーンと、担当の外を変えないこと）
    expect(list[1]!.target).toMatchObject({ file: "start", label: "night" });
    expect(list[1]!.prompt).toContain("担当: scenario/start.lim の #night");
    // 先の仕事のある子は、先の子の結果を重ねた台本から始まり、変更は自分の分だけ
    const last = list[3]!;
    const lastText = readFileSync(join(last.workcopy!.path, "scenario", "start.lim"), "utf8");
    expect(lastText).toContain("古い天文台（直した）");
    expect(lastText).toContain("星の天井（直した）");
    expect(last.changes.map((c) => [c.path, c.added, c.removed])).toEqual([["scenario/start.lim", 1, 1]]);
    // まとめた結果: 一つの作業コピーに、四つの変更
    expect(done.status).toBe("ready");
    expect(done.plan!.merge).toEqual({ merged: [0, 1, 2, 3], conflicts: [], outside: [] });
    expect(done.changes.map((c) => [c.path, c.added, c.removed])).toEqual([["scenario/start.lim", 4, 4]]);
    expect(done.gate?.ok).toBe(true);
    const merged = readFileSync(join(done.workcopy!.path, "scenario", "start.lim"), "utf8");
    for (const s of ["古い天文台（直した）", "星の天井（直した）", "夜の風が頬に冷たかった（直した）", "約束です（直した）"]) expect(merged).toContain(s);
    // 作者の台本は、反映するまで変わらない
    expect(startLim()).not.toContain("（直した）");
    // まとめて反映すると、子も反映済みになる。反映の直前の記録の状態を控えておく（反映を元に戻すとき、ここへ戻す）
    const before = m.adoptState(t.id);
    expect(before).toMatchObject({ status: "ready", taken: null });
    expect(before.children.map((c) => c.status)).toEqual(["ready", "ready", "ready", "ready"]);
    m.adopt(t.id);
    expect(startLim().match(/（直した）/g)).toHaveLength(4);
    expect(m.get(t.id)!.status).toBe("adopted");
    expect(kids(m, t.id).map((x) => x.status)).toEqual(["adopted", "adopted", "adopted", "adopted"]);
    // 記録を反映の直前へ戻すと、親も子も確認待ちへ戻る（ファイルを戻すのは、制作画面のサーバー）
    const back = m.restoreAdopt(t.id, before);
    expect([back.status, back.adopted]).toEqual(["ready", undefined]);
    expect(kids(m, t.id).map((x) => x.status)).toEqual(["ready", "ready", "ready", "ready"]);
    await m.closeAll();
  });

  it("子の一つを通常の反映で先に入れたあとでも、まとめ直した結果は残りの子の変更になり、まとめて反映できる", async () => {
    const { m } = manager();
    const t = await planned(m);
    m.planStart(t.id, DEFS);
    const done = await until(m, t.id, (x) => x.plan!.phase === "done");
    // 一つ目の子だけを通常の反映（確認の面の「反映」）で入れる
    m.adopt(done.plan!.jobs[0]!.task!);
    expect(startLim().match(/（直した）/g)).toHaveLength(1);
    const again = await m.recheck(t.id);
    expect(again.plan!.merge!.merged).toEqual([0, 1, 2, 3]);
    // 作者の台本にもう入っているので、まとめた結果の変更は残りの三つ
    expect(again.changes.map((c) => [c.path, c.added, c.removed])).toEqual([["scenario/start.lim", 3, 3]]);
    m.adopt(t.id);
    expect(startLim().match(/（直した）/g)).toHaveLength(4);
    expect(m.get(t.id)!.status).toBe("adopted");
    await m.closeAll();
  });

  it("子が動いている間に作者が担当の外を変えても、その変更を残して子の結果をまとめる", async () => {
    const { m } = manager();
    const t = await planned(m);
    m.planEdit(t.id, { jobs: asking(JOBS()), parallel: 4 });
    m.planStart(t.id, ASKING);
    // 同じエージェントを使うため、計画の並列数が 4 でも承認待ちに入るのは先に 2 件。
    await until(m, t.id, () => kids(m, t.id).filter((x) => x.status === "waiting").length === 2);
    // 作者が、どの子の担当でもない先頭の説明を直す
    writeFileSync(join(root, "scenario", "start.lim"), startLim().replace("// 星を待つ丘", "// 星を待つ丘（作者の追記）"));
    for (const k of kids(m, t.id)) for (const e of k.events) if (e.type === "approval") m.answer(k.id, e.id, e.options.find((o) => o.kind === "allow_once")!.id);
    // 枠が空いたら、残りの子の承認にも順に答える。
    const answered = new Set<string>();
    const done = await (async () => {
      for (;;) {
        const now = m.get(t.id)!;
        if (now.plan!.phase === "done") return now;
        for (const k of kids(m, t.id)) for (const e of k.events) if (e.type === "approval" && !answered.has(`${k.id}:${e.id}`)) {
          answered.add(`${k.id}:${e.id}`);
          m.answer(k.id, e.id, e.options.find((o) => o.kind === "allow_once")!.id);
        }
        await new Promise((r) => setTimeout(r, 30));
      }
    })();
    expect(done.plan!.merge!.merged).toEqual([0, 1, 2, 3]);
    const merged = readFileSync(join(done.workcopy!.path, "scenario", "start.lim"), "utf8");
    expect(merged).toContain("// 星を待つ丘（作者の追記）");
    expect(merged.match(/（直した）/g)).toHaveLength(4);
    // 反映すると、作者の追記も子の結果も入る
    m.adopt(t.id);
    const adopted = startLim();
    expect(adopted).toContain("// 星を待つ丘（作者の追記）");
    expect(adopted.match(/（直した）/g)).toHaveLength(4);
    await m.closeAll();
  });

  it("終わったあとに子へ続けて頼むと、動いている間は反映できず、終わるとまとめ直して新しい変更が入る", async () => {
    const { m } = manager();
    const t = await planned(m);
    m.planStart(t.id, DEFS);
    const done = await until(m, t.id, (x) => x.plan!.phase === "done");
    const child = done.plan!.jobs[1]!.task!;
    await m.followUp(child, "置換: 星の天井（直した） => 星の天井（もう一度直した）");
    expect(() => m.adopt(t.id)).toThrow(/動いているか、まとめ直しています/);
    // まとめ直している間は、まとめた作業コピーが一度なくなる。できあがるまで待つ
    const again = await until(m, t.id, (x) => !!x.workcopy && (x.plan!.merge?.merged.length ?? 0) === 4 && readFileSync(join(x.workcopy.path, "scenario", "start.lim"), "utf8").includes("もう一度直した"));
    expect(again.plan!.phase).toBe("done");
    // 古いまとめを入れない（まとめ直しが終わるまで反映できない）。終わってから反映する
    for (let i = 0; i < 100; i++) {
      try {
        m.adopt(t.id);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 30));
      }
    }
    expect(startLim()).toContain("星の天井（もう一度直した）");
    expect(startLim()).not.toContain("星の天井（直した）");
    await m.closeAll();
  });

  it("子を一つ捨てると、まとめ直して、その子の変更はまとめから外れる", async () => {
    const { m } = manager();
    const t = await planned(m);
    m.planStart(t.id, DEFS);
    const done = await until(m, t.id, (x) => x.plan!.phase === "done");
    await m.discard(done.plan!.jobs[2]!.task!);
    const again = await until(m, t.id, (x) => (x.plan!.merge?.merged.length ?? 0) === 3);
    expect(again.plan!.merge!.merged).toEqual([0, 1, 3]);
    expect(again.changes.map((c) => [c.path, c.added, c.removed])).toEqual([["scenario/start.lim", 3, 3]]);
    for (let i = 0; i < 100 && m.get(t.id)!.workcopy === null; i++) await new Promise((r) => setTimeout(r, 30));
    m.adopt(t.id);
    expect(startLim().match(/（直した）/g)).toHaveLength(3);
    expect(startLim()).not.toContain("夜の風が頬に冷たかった（直した）");
    await m.closeAll();
  });

  it("ぶつかってまとめに入らなかった子は、まとめて反映しても確認待ちのまま残る（子ごとに確認して反映する）", async () => {
    const { m } = manager();
    const jobs = JOBS().slice(0, 2);
    // 二つ目の子は、担当（夜のシーン）の外の、一つ目の子と同じ行を変える
    const t = await planned(m, [jobs[0]!, { ...jobs[1]!, prompt: "置換: 古い天文台 => 古い天文台（別の直し）" }]);
    m.planStart(t.id, DEFS);
    const done = await until(m, t.id, (x) => x.plan!.phase === "done");
    expect(done.plan!.merge!.merged).toEqual([0]);
    expect(done.plan!.merge!.conflicts).toEqual([{ path: "scenario/start.lim", job: 1 }]);
    m.adopt(t.id);
    expect(startLim()).toContain("古い天文台（直した）");
    expect(startLim()).not.toContain("別の直し");
    expect(kids(m, t.id).map((k) => k.status)).toEqual(["adopted", "ready"]);
    await m.closeAll();
  });

  it("動いている計画の親を捨てても、待っていた仕事は新しく始まらない", async () => {
    const { m } = manager();
    const t = await planned(m);
    m.planEdit(t.id, { parallel: 2, jobs: asking(JOBS()) });
    m.planStart(t.id, ASKING);
    await until(m, t.id, () => kids(m, t.id).filter((x) => x.status === "waiting").length === 2);
    await m.discard(t.id);
    await new Promise((r) => setTimeout(r, 400));
    expect(kids(m, t.id)).toHaveLength(2);
    expect(m.list().map((x) => x.status)).toEqual(Array(3).fill("discarded"));
    expect(m.get(t.id)!.plan!.phase).toBe("stopped");
    // 消すときも同じ
    const u = await planned(m);
    m.planEdit(u.id, { parallel: 2, jobs: asking(JOBS()) });
    m.planStart(u.id, ASKING);
    await until(m, u.id, () => kids(m, u.id).filter((x) => x.status === "waiting").length === 2);
    await m.remove(u.id);
    await new Promise((r) => setTimeout(r, 400));
    expect(m.list().filter((x) => x.thread === u.group || x.id === u.id)).toEqual([]);
    await m.closeAll();
  });

  it("子が書いた素材は、まとめた作業コピーに写る（同じ素材は一つ）", async () => {
    const { m } = manager();
    const jobs = JOBS().slice(0, 3);
    const t = await planned(m, [
      { ...jobs[0]!, prompt: `${jobs[0]!.prompt}\n素材: backgrounds/cape_dawn.png` },
      { ...jobs[1]!, prompt: `${jobs[1]!.prompt}\n素材: sound/wind_soft.wav\n素材: backgrounds/cape_dawn.png` },
      jobs[2]!,
    ]);
    m.planStart(t.id, DEFS);
    const done = await until(m, t.id, (x) => x.plan!.phase === "done");
    expect(done.plan!.merge!.conflicts).toEqual([]);
    const changes = diffAssets({ path: done.workcopy!.path }, root).changes.map((c) => c.path).sort();
    expect(changes).toEqual(["backgrounds/cape_dawn.png", "sound/wind_soft.wav"]);
    await m.closeAll();
  });

  it("先の仕事が失敗したら、それに頼る仕事は始めない。ほかの子の結果はまとめる", async () => {
    const { m } = manager();
    const jobs = JOBS();
    const t = await planned(m, [{ ...jobs[0]!, agent: { id: "broken" } }, jobs[1]!, jobs[2]!, jobs[3]!]);
    m.planStart(t.id, DEFS);
    const done = await until(m, t.id, (x) => x.plan!.phase === "done");
    expect(done.plan!.jobs.map((j) => !!j.task)).toEqual([true, true, true, false]);
    expect(kids(m, t.id).map((k) => k.status)).toEqual(["failed", "ready", "ready"]);
    expect(done.plan!.merge!.merged).toEqual([1, 2]);
    expect(done.status).toBe("ready");
    expect(readFileSync(join(done.workcopy!.path, "scenario", "start.lim"), "utf8")).not.toContain("古い天文台（直した）");

    // 完了しているサブタスクの再実行は断る
    await expect(m.planRetry(t.id, 1, DEFS)).rejects.toThrow(/失敗または中止したサブタスクだけ再実行できます/);

    // 失敗したサブタスク 0 だけを再実行すると、それに依存していたサブタスク 3 も動き出し、全 4 件が統合される
    const fixedDefs = new Map<string, PlanAgent>([["acp", ACP], ["broken", fake("broken", "fake-acp.mjs")]]);
    await m.planRetry(t.id, 0, fixedDefs);
    const retried = await until(m, t.id, (x) => x.plan!.phase === "done" && x.plan!.merge?.merged.length === 4);
    expect(retried.plan!.merge!.merged).toEqual([0, 1, 2, 3]);
    const mergedLim = readFileSync(join(retried.workcopy!.path, "scenario", "start.lim"), "utf8");
    expect(mergedLim).toContain("古い天文台（直した）");
    expect(mergedLim).toContain("約束です（直した）");
    await m.closeAll();
  });

  it("全体を止めると、動いている子を止め、待っている仕事は始めない", async () => {
    const { m } = manager();
    const t = await planned(m);
    m.planEdit(t.id, { parallel: 2, jobs: asking(JOBS()) });
    m.planStart(t.id, ASKING);
    await until(m, t.id, () => kids(m, t.id).filter((x) => x.status === "waiting").length === 2);
    await m.planStop(t.id);
    await until(m, t.id, () => kids(m, t.id).every((x) => x.status !== "waiting" && x.status !== "running" && x.status !== "preparing"));
    const stopped = m.get(t.id)!;
    expect([stopped.plan!.phase, stopped.status]).toEqual(["stopped", "cancelled"]);
    // 待っていた仕事（二つ）は始まっていない
    expect(stopped.plan!.jobs.map((j) => !!j.task)).toEqual([true, true, false, false]);
    expect(kids(m, t.id)).toHaveLength(2);
    await m.closeAll();
  });

  it("動かし始めたあとは、まだ動かし始めていない仕事の追加と、同時に動かす数だけ直せる", async () => {
    const { m } = manager();
    const t = await planned(m);
    m.planEdit(t.id, { parallel: 1, jobs: asking(t.plan!.jobs) });
    m.planStart(t.id, ASKING);
    await until(m, t.id, () => kids(m, t.id).filter((x) => x.status === "waiting").length === 1);
    const started = m.get(t.id)!.plan!.jobs;
    expect(started[0]!.task).toBeTruthy();
    // 動かし始めた仕事は変えられない。まだの仕事は直せ、足せる
    expect(() => m.planEdit(t.id, { jobs: [{ ...started[0], title: "変えた" }, ...started.slice(1)] })).toThrow(/動かし始めた仕事は変えられません/);
    expect(() => m.planEdit(t.id, { jobs: started.slice(1) })).toThrow(/動かし始めた仕事は変えられません/);
    const added: PlanJob = { title: "ラジオのシーン", scope: { file: "start", scenes: ["radio"] }, prompt: "置換: 放送局 => 放送局（直した）" };
    m.planEdit(t.id, { jobs: [...started.slice(0, 3), { ...started[3]!, title: "結び（直した）" }, added], parallel: 2 });
    expect(m.get(t.id)!.plan).toMatchObject({ parallel: 2 });
    expect(m.get(t.id)!.plan!.jobs.map((j) => j.title)).toEqual(["はじめの地の文", "夜のシーン", "外のシーン", "結び（直した）", "ラジオのシーン"]);
    await m.planStop(t.id);
    await m.closeAll();
  });
});

describe("記録の読み直しと片付け", () => {
  it("確認を待つ計画は、立て直しても確認を待つまま。子が動いていた計画は、止まったものとして続きを動かせる。分けている途中だったものは失敗になる", async () => {
    const a = manager();
    const review = await planned(a.m);
    const running = await planned(a.m, asking(JOBS().slice(0, 2)));
    a.m.planStart(running.id, ASKING);
    await until(a.m, running.id, () => a.m.list().filter((x) => x.thread === running.group && x.status === "waiting").length === 2);
    // 分けている途中の親の記録（ファイルを直に置く）
    const planning = { ...structuredClone(review), id: "20260101000000-planning", group: "planning1", plan: { phase: "planning", jobs: [], parallel: 3 }, status: "running" };
    writeFileSync(join(work, "store", "tasks", `${planning.id}.json`), JSON.stringify(planning));
    const b = manager();
    expect(b.m.get(review.id)).toMatchObject({ status: "ready", plan: { phase: "review" } });
    expect(b.m.get(running.id)).toMatchObject({ status: "ready", plan: { phase: "paused" } });
    expect(b.m.get(planning.id)).toMatchObject({ status: "failed", plan: { phase: "failed" } });
    // 続きを動かす
    b.m.planStart(running.id, DEFS);
    expect(b.m.get(running.id)!.plan!.phase).toMatch(/running|merging|done/);
    await a.m.closeAll();
    await b.m.closeAll();
  });

  it("形の合わない計画の記録は、計画の項目を外して普通の依頼として読む", () => {
    const rec = { id: "old", prompt: "古い依頼", group: "g1", agent: { id: "acp", name: "acp", protocol: "acp" }, capabilities: null, status: "ready", workcopy: null, created: "2026-01-01T00:00:00.000Z", updated: "2026-01-01T00:00:00.000Z", events: [], changes: [], gate: null };
    manager();
    writeFileSync(join(work, "store", "tasks", "bad.json"), JSON.stringify({ ...rec, id: "bad", plan: { phase: "weird", jobs: 3 } }));
    writeFileSync(join(work, "store", "tasks", "old.json"), JSON.stringify(rec));
    const again = manager().m;
    expect(again.get("bad")!.plan).toBeUndefined();
    expect(again.get("old")).toMatchObject({ status: "ready", prompt: "古い依頼" });
  });

  it("親を捨てると子も捨て、親を消すと、子の記録も作業コピーも、まとめの作業コピーも消える", async () => {
    const { m } = manager();
    const t = await planned(m);
    m.planStart(t.id, DEFS);
    await until(m, t.id, (x) => x.plan!.phase === "done");
    const dirs = m.list().map((x) => x.workcopy!.path);
    expect(dirs).toHaveLength(5);
    await m.discard(t.id);
    expect(m.list().map((x) => x.status)).toEqual(Array(5).fill("discarded"));
    expect(dirs.some((d) => existsSync(d))).toBe(false);
    await m.remove(t.id);
    expect(m.list()).toEqual([]);
    expect(readdirSync(join(work, "store", "tasks")).filter((f) => f.endsWith(".json"))).toEqual([]);
    await m.closeAll();
  });
});
