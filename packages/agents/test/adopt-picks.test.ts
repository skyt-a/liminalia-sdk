import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { applyHunks } from "@liminalia/editor/merge3";
import { hunks } from "@liminalia/editor/line-diff";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adopt, changedFiles, createWorkcopy, filePair, folderWriter, TaskManager, type AgentDefinition, type TaskRecord, type Workcopy } from "../src/index.ts";

/**
 * 差分のまとまりごとの反映（picks）。三者マージとの整合が主: 選んだまとまりだけを元に当てた文を作業コピーの中身の代わりにし、
 * 作者が作業のあとに変えていれば三者マージする。
 */

const TEMPLATE = resolve(import.meta.dirname, "../../../templates/default");
const FIX = resolve(import.meta.dirname, "fixtures");
const FILE = "scenario/start.lim";

/** 元の台本（空行と、同じ行 @end がくり返す）。 */
const BASE = ["# a", "行 1", "", "行 2", "@end", "", "# b", "行 3", "", "行 4", "@end", "", "# c", "行 5", "", "行 6", "@end", ""].join("\n");
/** 作業コピーの台本（三つのまとまり: 0 は a に足す、1 は b を書き換える、2 は c のあとに新しいシーンを足す）。 */
const THEIRS = ["# a", "行 1", "AI が a に足した行", "", "行 2", "@end", "", "# b", "行 3 改", "", "行 4", "@end", "", "# c", "行 5", "", "行 6", "@end", "", "# d", "行 7", "@end", ""].join("\n");

let work: string;
let root: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "liminalia-picks-"));
  root = join(work, "game");
  cpSync(TEMPLATE, root, { recursive: true });
  writeFileSync(join(root, FILE), BASE);
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

const mine = () => readFileSync(join(root, FILE), "utf8");
const setMine = (text: string) => writeFileSync(join(root, FILE), text);

async function copy(theirs = THEIRS, name = "w"): Promise<Workcopy> {
  const w = await createWorkcopy(root, join(work, name), { path: "" });
  writeFileSync(join(w.path, FILE), theirs);
  return w;
}

const take = (w: Workcopy, picks?: Record<string, number[]>, paths?: string[]) => adopt(w, changedFiles(w), folderWriter(root), paths, picks);

describe("applyHunks", () => {
  it("選んだまとまりだけを元に当てる（すべてなら作業コピー、何も無ければ元）", () => {
    expect(hunks(BASE.split("\n"), THEIRS.split("\n"))).toHaveLength(3);
    expect(applyHunks(BASE, THEIRS, [0, 1, 2])).toBe(THEIRS);
    expect(applyHunks(BASE, THEIRS, [])).toBe(BASE);
    const one = applyHunks(BASE, THEIRS, [1]);
    expect(one).toContain("行 3 改");
    expect(one).not.toContain("AI が a に足した行");
    expect(one).not.toContain("# d");
    // 範囲の外の添字は無視する
    expect(applyHunks(BASE, THEIRS, [7, -1])).toBe(BASE);
  });
});

describe("まとまりを選んで反映", () => {
  it("(a) すべて選ぶと、picks なしと同じ結果", async () => {
    const w = await copy();
    const r = take(w, { [FILE]: [0, 1, 2] });
    expect(r).toEqual({ written: [FILE], conflicts: [], merged: [] });
    expect(mine()).toBe(THEIRS);
  });

  it("(b) 一つも選ばないと、何も書かない（残す）", async () => {
    const w = await copy();
    const r = take(w, { [FILE]: [] });
    expect(r).toEqual({ written: [], conflicts: [], merged: [], skipped: [FILE] });
    expect(mine()).toBe(BASE);
  });

  it("(c) 一部だけ選ぶと、その部分だけ入り、一部だけの印が付く", async () => {
    const w = await copy();
    const r = take(w, { [FILE]: [0, 2] });
    expect(r.written).toEqual([FILE]);
    expect(r.partial).toEqual([FILE]);
    expect(mine()).toContain("AI が a に足した行");
    expect(mine()).toContain("# d");
    expect(mine()).toContain("行 3\n");
    expect(mine()).not.toContain("行 3 改");
  });

  it("(d) 作者が作業のあとに別の行を変えていても、部分選びで作者の変更は消えず、三者マージされる", async () => {
    const w = await copy();
    setMine(BASE.replace("行 6", "作者が直した行 6"));
    const r = take(w, { [FILE]: [1] });
    expect(r.written).toEqual([FILE]);
    expect(r.merged).toEqual([FILE]);
    expect(r.partial).toEqual([FILE]);
    expect(mine()).toContain("作者が直した行 6");
    expect(mine()).toContain("行 3 改");
    expect(mine()).not.toContain("AI が a に足した行");
  });

  it("(e) 選んだまとまりが作者の変更とぶつかれば書かない。選ばなかったまとまりが重なっても衝突にしない", async () => {
    const w = await copy();
    setMine(BASE.replace("行 3", "作者の行 3"));
    // まとまり 1（行 3 の書き換え）を選ぶとぶつかる
    const clash = take(w, { [FILE]: [1] });
    expect(clash.conflicts).toEqual([FILE]);
    expect(clash.written).toEqual([]);
    expect(mine()).toContain("作者の行 3");
    // まとまり 1 を選ばなければ、ほかは入る
    const r = take(w, { [FILE]: [0, 2] });
    expect(r.conflicts).toEqual([]);
    expect(r.written).toEqual([FILE]);
    expect(r.partial).toEqual([FILE]);
    expect(mine()).toContain("作者の行 3");
    expect(mine()).toContain("AI が a に足した行");
    expect(mine()).toContain("# d");
  });

  it("(f) 二回に分けて取り込むと、一回で全部取り込んだ結果と同じ（同じ変更は三者マージが一つにする）", async () => {
    const once = await copy(THEIRS, "once");
    take(once);
    const all = mine();
    expect(all).toBe(THEIRS);

    setMine(BASE);
    const w = await copy(THEIRS, "twice");
    const first = take(w, { [FILE]: [2] });
    expect(first.partial).toEqual([FILE]);
    // 残りのまとまりは、最後に渡した中身と作業コピーの差分で数え直す（二つ）
    const pair = filePair(w, FILE, folderWriter(root));
    expect(pair.taken).toBe(mine());
    expect(hunks(pair.taken!.split("\n"), THEIRS.split("\n"))).toHaveLength(2);
    const second = take(w, { [FILE]: [0, 1] });
    expect(second.partial).toBeUndefined();
    expect(second.conflicts).toEqual([]);
    expect(mine()).toBe(all);
    expect(filePair(w, FILE, folderWriter(root)).taken).toBeUndefined();
    // もう一度取り込んでも変わらない（冪等）
    take(w, { [FILE]: [0, 1, 2] });
    expect(mine()).toBe(all);
    take(w);
    expect(mine()).toBe(all);
  });

  it("(f) 作者が別の所を変えていても、二回に分けた結果は一回の結果と同じ", async () => {
    const edited = BASE.replace("行 2", "作者の行 2");
    const once = await copy(THEIRS, "once");
    setMine(edited);
    take(once);
    const all = mine();
    expect(all).toContain("作者の行 2");
    expect(all).toContain("# d");

    setMine(BASE);
    const w = await copy(THEIRS, "twice");
    setMine(edited);
    expect(take(w, { [FILE]: [2] }).partial).toEqual([FILE]);
    const second = take(w, { [FILE]: [0, 1] });
    expect(second.partial).toBeUndefined();
    expect(mine()).toBe(all);
    // 残りを picks なしで取り込んでも、同じ（すでに入れたまとまりを二重にしない）
    setMine(BASE);
    const w3 = await copy(THEIRS, "plain");
    setMine(edited);
    take(w3, { [FILE]: [2] });
    take(w3);
    expect(mine()).toBe(all);
  });

  it("(h) コード（.js、.ts）はファイル単位のまま反映せず、シナリオでないファイルは picks を無視する", async () => {
    const w = await copy();
    mkdirSync(join(w.path, "plugins"), { recursive: true });
    writeFileSync(join(w.path, "plugins", "x.js"), "export default 1;\n");
    writeFileSync(join(w.path, "plugins", "y.ts"), "export default 2;\n");
    const settings = readFileSync(join(w.path, "liminalia.json"), "utf8");
    writeFileSync(join(w.path, "liminalia.json"), settings.replace("{", '{\n  "x": 1,'));
    const r = take(w, { "plugins/x.js": [0], "plugins/y.ts": [], "liminalia.json": [] });
    expect(r.conflicts.sort()).toEqual(["plugins/x.js", "plugins/y.ts"]);
    // liminalia.json は picks を無視して、ファイルごと入る
    expect(r.written).toContain("liminalia.json");
    expect(r.skipped).toBeUndefined();
    expect(readFileSync(join(root, "liminalia.json"), "utf8")).toContain('"x": 1');
  });

  it("足したシナリオは、まとまりに分けない（空なら残し、ほかはファイルごと）", async () => {
    const w = await copy();
    writeFileSync(join(w.path, "scenario", "new.lim"), "# n\n新しい。\n");
    const r = take(w, { "scenario/new.lim": [] }, ["scenario/new.lim"]);
    expect(r.skipped).toEqual(["scenario/new.lim"]);
    const r2 = take(w, { "scenario/new.lim": [0] }, ["scenario/new.lim"]);
    expect(r2.written).toEqual(["scenario/new.lim"]);
    expect(r2.partial).toBeUndefined();
  });
});

describe("TaskManager の反映", { timeout: 30_000 }, () => {
  const cli: AgentDefinition = { id: "cli:fake", name: "fake", protocol: "cli", command: process.execPath, args: [join(FIX, "fake-cli.mjs")], source: "local", prompt: "argv" };

  async function readyTask(): Promise<{ m: TaskManager; t: TaskRecord }> {
    const m = new TaskManager({
      root,
      title: "見本",
      store: join(work, "store"),
      env: process.env,
      gate: async () => ({ ok: true, check: { errors: 0, warnings: 0, items: [] }, tests: { files: 0, passed: 0, failed: 0, items: [] }, unreachable: [] }),
      writer: folderWriter(root),
      changed: () => undefined,
    });
    const [t] = m.start({ prompt: "足して", agents: [cli] });
    const end = Date.now() + 20_000;
    while (m.get(t!.id)!.status !== "ready") {
      if (Date.now() > end) throw new Error(`待ちきれません: ${m.get(t!.id)!.status} ${m.get(t!.id)!.error ?? ""}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    // 作業コピーの中身を、まとまりが三つある台本にする
    writeFileSync(join(m.workcopyPath(t!.id)!, FILE), THEIRS);
    return { m, t: m.get(t!.id)! };
  }

  it("一部だけ取り込んだうちは反映済みにせず、残りを取り込むと反映済みになる。記録は取り込んだファイルを重ねる", async () => {
    const { m, t } = await readyTask();
    const one = m.adopt(t.id, undefined, { [FILE]: [1] });
    expect(one.status).toBe("ready");
    expect(one.adopted).toEqual({ written: [FILE], conflicts: [], merged: [], partial: [FILE] });
    // 残りの二つ（数え直した添字）
    const two = m.adopt(t.id, undefined, { [FILE]: [0, 1] });
    expect(two.status).toBe("adopted");
    expect(two.adopted).toEqual({ written: [FILE], conflicts: [], merged: [] });
    expect(mine()).toBe(THEIRS);
  });

  it("ぶつかったファイルが、続けて頼んだあとに元へ戻れば、前のぶつかった印は残らない", async () => {
    const { m, t } = await readyTask();
    setMine(BASE.replace("行 3", "作者の行 3"));
    expect(m.adopt(t.id).adopted?.conflicts).toEqual([FILE]);
    // 作業コピーの台本を元に戻し、別のシナリオを足す（続けて頼んだあとのつもり）
    const w = m.workcopyPath(t.id)!;
    writeFileSync(join(w, FILE), BASE);
    writeFileSync(join(w, "scenario", "new.lim"), "# n\n新しい。\n");
    const r = m.adopt(t.id);
    expect(r.adopted?.conflicts).toEqual([]);
    expect(r.status).toBe("adopted");
  });

  it("一つも選ばなかったファイルがあるうちは反映済みにしない", async () => {
    const { m, t } = await readyTask();
    const r = m.adopt(t.id, undefined, { [FILE]: [] });
    expect(r.status).toBe("ready");
    expect(r.adopted).toEqual({ written: [], conflicts: [], merged: [] });
    expect(mine()).toBe(BASE);
    expect(m.adopt(t.id).status).toBe("adopted");
  });
});
