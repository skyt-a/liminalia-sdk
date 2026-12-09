import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAdopted, type AgentDefinition, type TaskRecord } from "@liminalia/agents";
import { loadProject } from "@liminalia/project";
import { ADOPT_UNDO_DAYS, ADOPT_UNDO_DIR, ADOPT_UNDO_KEEP, ADOPT_UNDO_MAX_CHARS, AdoptUndoStore, applyAdoptUndo, insideProject, type AdoptUndoEntry, type AdoptUndoHost } from "../src/server/agent-adopt-undo.ts";
import { adoptedAssets, adoptWithUndo, undoAdopt } from "../src/server/agent-adopt.ts";
import { adoptAssetChanges, assetContext } from "../src/server/agent-assets.ts";
import { agentsApi, type AgentsApi } from "../src/server/agents.ts";
import { DataStore } from "../src/server/data-store.ts";
import { listTrash } from "../src/server/manage.ts";
import { StudioWorkspace } from "../src/server/workspace.ts";

/**
 * 反映の「元に戻す」（docs/design/ai-mode.md 第 9 章）。控えの置き場と片付け（agent-adopt-undo.ts）、反映の直前の中身へ戻すこと、
 * 反映のあとで編集していたら断ること、依頼の状態を確認待ちへ戻すこと（agent-adopt.ts）を、本物の記録の取りまとめと偽のエージェントで確かめる。
 */

const TEMPLATE = resolve(import.meta.dirname, "../../../templates/default");
const FAKE = resolve(import.meta.dirname, "../../agents/test/fixtures/fake-acp.mjs");
const DEF: AgentDefinition = { id: "local:alpha", name: "Alpha", protocol: "acp", command: process.execPath, args: [FAKE], source: "local" };

describe("控えの置き場（AdoptUndoStore）", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "liminalia-adopt-undo-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const files = (text = "前") => [{ path: "scenario/start.lim", before: text, after: `${text}\n足した` }];
  const entry = (task: string, text?: string) => ({ task, files: files(text), assets: [], before: null, after: null });

  it(".liminalia/adopt-undo に、依頼ごとに新しい順で読める。書いたものが無い反映、大きすぎる反映は控えない", () => {
    let now = Date.parse("2026-11-30T00:00:00Z");
    const s = new AdoptUndoStore(root, () => now);
    const a = s.save(entry("t1", "一つ目"))!;
    // 同じ時刻に続けて控えても、新しい順が決まる
    const b = s.save(entry("t1", "二つ目"))!;
    now += 1000;
    const other = s.save(entry("t2"))!;
    expect(readdirSync(join(root, ADOPT_UNDO_DIR)).sort()).toEqual([`t1.${a}.json`, `t1.${b}.json`, `t2.${other}.json`].sort());
    expect(s.list("t1").map((e) => e.id)).toEqual([b, a]);
    expect(s.list("t1")[0]).toMatchObject({ task: "t1", files: files("二つ目"), assets: [], before: null, after: null });
    expect(s.list("nothing")).toEqual([]);
    expect(s.list("../x")).toEqual([]);
    expect(s.save({ task: "t1", files: [], assets: [], before: null, after: null })).toBeNull();
    expect(s.save({ task: "../x", files: files(), assets: [], before: null, after: null })).toBeNull();
    expect(s.save({ task: "t3", files: [{ path: "a", before: "x".repeat(ADOPT_UNDO_MAX_CHARS), after: "y" }], assets: [], before: null, after: null })).toBeNull();
    // 一つ消す、依頼の分をすべて消す
    s.remove("t1", b);
    expect(s.list("t1").map((e) => e.id)).toEqual([a]);
    s.forget("t1");
    expect(s.list("t1")).toEqual([]);
    expect(s.list("t2").map((e) => e.id)).toEqual([other]);
  });

  it("プロジェクトの外を指すパスを持つ控え（配られたプロジェクトに入っていた控えなど）は、読まずに捨てる", () => {
    const s = new AdoptUndoStore(root);
    const good = s.save(entry("t1"))!;
    const dir = join(root, ADOPT_UNDO_DIR);
    const at = new Date().toISOString();
    const plant = (name: string, body: Record<string, unknown>) => writeFileSync(join(dir, name), JSON.stringify({ id: name.split(".")[1], task: "t1", at, files: [], assets: [], before: null, after: null, ...body }));
    plant("t1.up.json", { files: [{ path: "../outside.txt", before: "x", after: "y" }] });
    plant("t1.abs.json", { files: [{ path: "/etc/hosts", before: "x", after: "y" }] });
    plant("t1.drive.json", { files: [{ path: "C:\\x.txt", before: "x", after: "y" }] });
    plant("t1.mid.json", { files: [{ path: "scenario/../../x.lim", before: null, after: "y" }] });
    plant("t1.asset.json", { assets: [{ from: "backgrounds/a.png", to: "../../a.png", overwrote: false, size: 1, stamp: 1 }] });
    plant("t1.other.json", { task: "../t2", files: [{ path: "scenario/a.lim", before: "x", after: "y" }] });
    expect(s.list("t1").map((e) => e.id)).toEqual([good]);
    for (const p of ["scenario/start.lim", "cast.json", "ui/screens/title/index.html"]) expect(insideProject(p), p).toBe(true);
    for (const p of ["", "../x", "/x", "a//b", "a/./b", "a\\b", "C:/x", "a\0b", 1, null]) expect(insideProject(p), String(p)).toBe(false);
    // 片付けで消える
    s.sweep(true);
    expect(readdirSync(dir)).toEqual([`t1.${good}.json`]);
  });

  it("片付け: 数（新しい順に残す）と日数を超えた控え、読めない控えを消す", () => {
    let now = Date.parse("2026-11-01T00:00:00Z");
    const s = new AdoptUndoStore(root, () => now);
    const old = s.save(entry("old"))!;
    now += (ADOPT_UNDO_DAYS + 1) * 24 * 3600_000;
    const ids: string[] = [];
    for (let i = 0; i < ADOPT_UNDO_KEEP + 3; i++) {
      now += 1000;
      ids.push(s.save(entry(`t${i}`))!);
    }
    writeFileSync(join(root, ADOPT_UNDO_DIR, "broken.x.json"), "{");
    s.sweep(true);
    const left = readdirSync(join(root, ADOPT_UNDO_DIR));
    expect(left).toHaveLength(ADOPT_UNDO_KEEP);
    expect(left).not.toContain(`old.${old}.json`);
    expect(left).not.toContain("broken.x.json");
    // 古いほうから消える
    expect(left).not.toContain(`t0.${ids[0]}.json`);
    expect(left).toContain(`t${ADOPT_UNDO_KEEP + 2}.${ids.at(-1)}.json`);
    // 開発サーバーを起こし直したあと、はじめて使うときにも片付ける
    now += (ADOPT_UNDO_DAYS + 1) * 24 * 3600_000;
    expect(new AdoptUndoStore(root, () => now).list("t5")).toEqual([]);
    expect(readdirSync(join(root, ADOPT_UNDO_DIR))).toEqual([]);
  });
});

describe("元に戻す手順（applyAdoptUndo）", () => {
  const make = (now: Record<string, string>) => {
    const disk = new Map(Object.entries(now));
    const calls: string[] = [];
    const host: AdoptUndoHost = {
      read: (p) => disk.get(p) ?? null,
      write: (p, text) => {
        calls.push(`write ${p}`);
        disk.set(p, text);
      },
      remove: (p) => {
        calls.push(`remove ${p}`);
        disk.delete(p);
      },
      assetFile: (p) => `/nowhere/${p}`,
      canRestoreAsset: () => true,
      restoreAsset: (from) => void calls.push(`restore ${from}`),
      trashAsset: (from, to) => void calls.push(`trash ${from} ${to}`),
    };
    return { disk, calls, host };
  };
  const entry = (files: AdoptUndoEntry["files"]): AdoptUndoEntry => ({ id: "u", task: "t", at: "2026-11-30T00:00:00.000Z", files, assets: [], before: null, after: null });

  it("書いたファイルを、反映の直前の中身へ戻す（反映で足したファイルは消す）。書いた順の逆に戻す", () => {
    const { disk, calls, host } = make({ "scenario/a.lim": "A2", "cast.json": "C2", "scenario/new.lim": "N" });
    const done = applyAdoptUndo(entry([{ path: "scenario/a.lim", before: "A1", after: "A2" }, { path: "cast.json", before: "C1", after: "C2" }, { path: "scenario/new.lim", before: null, after: "N" }]), host);
    expect(Object.fromEntries(disk)).toEqual({ "scenario/a.lim": "A1", "cast.json": "C1" });
    expect(calls).toEqual(["remove scenario/new.lim", "write cast.json", "write scenario/a.lim"]);
    expect(done).toEqual({ files: ["scenario/a.lim", "cast.json", "scenario/new.lim"], assets: [] });
  });

  it("反映のあとで編集されたファイルが一つでもあれば、どのファイルも戻さずに断る（409）", () => {
    const { disk, calls, host } = make({ "scenario/a.lim": "A2", "cast.json": "作者が直した" });
    expect(() => applyAdoptUndo(entry([{ path: "scenario/a.lim", before: "A1", after: "A2" }, { path: "cast.json", before: "C1", after: "C2" }]), host)).toThrowError(expect.objectContaining({ status: 409, message: expect.stringContaining("cast.json") }));
    expect(Object.fromEntries(disk)).toEqual({ "scenario/a.lim": "A2", "cast.json": "作者が直した" });
    expect(calls).toEqual([]);
    // 反映が消したファイル（直後は無い）が、また作られていても、断る
    const again = make({ "scenario/gone.lim": "作り直した" });
    expect(() => applyAdoptUndo(entry([{ path: "scenario/gone.lim", before: "G", after: null }]), again.host)).toThrowError(expect.objectContaining({ status: 409 }));
  });

  it("途中で書けなくなったら、そこまでを反映の直後へ戻してから断る", () => {
    const { disk, host } = make({ "scenario/a.lim": "A2", "scenario/b.lim": "B2" });
    const write = host.write;
    host.write = (p, text) => {
      if (p === "scenario/a.lim" && text === "A1") throw new Error("書けない");
      write(p, text);
    };
    expect(() => applyAdoptUndo(entry([{ path: "scenario/a.lim", before: "A1", after: "A2" }, { path: "scenario/b.lim", before: "B1", after: "B2" }]), host)).toThrowError(expect.objectContaining({ status: 409 }));
    expect(Object.fromEntries(disk)).toEqual({ "scenario/a.lim": "A2", "scenario/b.lim": "B2" });
  });
});

describe("反映して、元に戻す（記録の取りまとめと偽のエージェント）", () => {
  let base: string;
  let dir: string;
  let ws: StudioWorkspace;
  let data: DataStore;
  let agents: AgentsApi;
  const saved = process.env.LIMINALIA_AGENT_STORE;

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), "liminalia-adopt-"));
    dir = join(base, "game");
    cpSync(TEMPLATE, dir, { recursive: true });
    process.env.LIMINALIA_AGENT_STORE = join(base, "store");
    const project = loadProject(dir);
    ws = await StudioWorkspace.open(project);
    data = new DataStore(ws.project);
    agents = agentsApi(project, async () => ws, () => undefined);
    await agents.ready();
  });
  afterEach(async () => {
    await agents.close();
    if (saved === undefined) delete process.env.LIMINALIA_AGENT_STORE;
    else process.env.LIMINALIA_AGENT_STORE = saved;
    rmSync(base, { recursive: true, force: true });
  });

  const read = (path: string) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), "utf8") : null);
  const m = () => agents.manager();
  async function ready(id: string): Promise<TaskRecord> {
    const end = Date.now() + 30_000;
    for (;;) {
      const t = m().get(id)!;
      if (t.status === "ready" || t.status === "failed") return t;
      if (Date.now() > end) throw new Error(`待ちきれません: ${t.status}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  /** 偽のエージェントに頼んで、確認待ちの案を作る。 */
  async function task(prompt: string): Promise<TaskRecord> {
    const [t] = m().start({ prompt, agents: [DEF] });
    const done = await ready(t!.id);
    expect(done.status).toBe("ready");
    return done;
  }
  const adopt = (id: string, paths?: string[], picks?: Record<string, number[]>) => adoptWithUndo(agents, id, { record: true }, () => m().adopt(id, paths, picks));
  const undoFiles = () => (existsSync(join(dir, ADOPT_UNDO_DIR)) ? readdirSync(join(dir, ADOPT_UNDO_DIR)) : []);

  it("シナリオ、cast.json、足したシナリオを反映して、元に戻すと、反映の直前の中身へ戻り、依頼は確認待ちへ戻る。控えは .liminalia の中で、戻したら消える", async () => {
    const t = await task("足す: AI が足した台詞。");
    const before = { start: read("scenario/start.lim")!, cast: read("cast.json")! };
    // 案に、cast.json の変更と、新しいシナリオを足す（エージェントが書いたものに見立てる）
    writeFileSync(join(t.workcopy!.path, "cast.json"), `${before.cast}\n`);
    writeFileSync(join(t.workcopy!.path, "scenario", "extra.lim"), "# extra\n　足したシナリオ。\n");
    const done = adopt(t.id);
    expect(done.result.status).toBe("adopted");
    expect(done.undo).toBeTruthy();
    expect(read("scenario/start.lim")).toContain("AI が足した台詞。");
    expect(read("cast.json")).toBe(`${before.cast}\n`);
    expect(read("scenario/extra.lim")).toContain("足したシナリオ");
    // 控えは、プロジェクトの .liminalia/adopt-undo に一つ（ゲーム本体のフォルダには置かない）
    expect(undoFiles()).toEqual([`${t.id}.${done.undo}.json`]);
    const kept = agents.adoptUndo.list(t.id)[0]!;
    expect(kept.files.map((f) => f.path).sort()).toEqual(["cast.json", "scenario/extra.lim", "scenario/start.lim"]);
    expect(kept.files.find((f) => f.path === "scenario/start.lim")).toEqual({ path: "scenario/start.lim", before: before.start, after: read("scenario/start.lim") });
    expect(kept.files.find((f) => f.path === "scenario/extra.lim")!.before).toBeNull();
    expect(kept.before).toMatchObject({ status: "ready", taken: null, children: [] });

    const back = undoAdopt(agents, ws, data, t.id, done.undo);
    expect(back.files.sort()).toEqual(["cast.json", "scenario/extra.lim", "scenario/start.lim"]);
    expect(read("scenario/start.lim")).toBe(before.start);
    expect(read("cast.json")).toBe(before.cast);
    // 反映で足したシナリオは、ごみ箱へ
    expect(read("scenario/extra.lim")).toBeNull();
    // 依頼は確認待ちへ戻り、取り込みの結果は無くなる（同じ案を、もう一度反映できる）
    expect(back.task.status).toBe("ready");
    expect(back.task.adopted).toBeUndefined();
    expect(m().get(t.id)!.status).toBe("ready");
    expect(undoFiles()).toEqual([]);
    // 同じ控えは、二度は使えない
    expect(() => undoAdopt(agents, ws, data, t.id, done.undo)).toThrowError(expect.objectContaining({ status: 404 }));
    // もう一度反映できる
    expect(adopt(t.id).result.status).toBe("adopted");
    expect(read("scenario/start.lim")).toContain("AI が足した台詞。");
  });

  it("反映のあとで作者がファイルを編集していたら、黙って上書きせず、何も戻さずに断る（409）。控えは残る", async () => {
    const t = await task("足す: AI が足した台詞。");
    const before = read("cast.json")!;
    writeFileSync(join(t.workcopy!.path, "cast.json"), `${before}\n`);
    const done = adopt(t.id);
    const adopted = read("scenario/start.lim")!;
    // 作者が、反映のあとでシナリオを直す
    writeFileSync(join(dir, "scenario", "start.lim"), `${adopted}\n　作者が足した行。\n`);
    expect(() => undoAdopt(agents, ws, data, t.id, done.undo)).toThrowError(expect.objectContaining({ status: 409, message: expect.stringContaining("scenario/start.lim") }));
    // どのファイルも戻していない（cast.json も、反映したまま）
    expect(read("scenario/start.lim")).toBe(`${adopted}\n　作者が足した行。\n`);
    expect(read("cast.json")).toBe(`${before}\n`);
    expect(m().get(t.id)!.status).toBe("adopted");
    expect(undoFiles()).toHaveLength(1);
    // 編集を戻せば、元に戻せる
    writeFileSync(join(dir, "scenario", "start.lim"), adopted);
    expect(undoAdopt(agents, ws, data, t.id, done.undo).task.status).toBe("ready");
    expect(read("cast.json")).toBe(before);
  });

  it("一部を反映してから残りを反映したら、新しい順にだけ戻せる。残りの反映を戻すと、一部を反映した状態へ戻る", async () => {
    // 離れた二か所を変える案（まとまりが二つ）
    const t = await task("足す: 終わりに足した台詞。");
    const path = "scenario/start.lim";
    const base0 = read(path)!;
    const lines = readFileSync(join(t.workcopy!.path, path), "utf8").split("\n");
    lines.splice(2, 0, "　はじめに足した行。");
    writeFileSync(join(t.workcopy!.path, path), lines.join("\n"));
    // 一つ目のまとまりだけ反映する
    const first = adopt(t.id, [path], { [path]: [0] });
    expect(first.result.status).toBe("ready");
    expect(first.result.adopted!.partial).toEqual([path]);
    const partial = read(path)!;
    expect(partial).toContain("はじめに足した行。");
    expect(partial).not.toContain("終わりに足した台詞。");
    const taken = readFileSync(join(t.workcopy!.path, ".liminalia-task", "taken.json"), "utf8");
    // 残りを反映する
    const second = adopt(t.id);
    expect(second.result.status).toBe("adopted");
    expect(read(path)).toContain("終わりに足した台詞。");
    // 前の反映は、あとの反映を戻してから
    expect(() => undoAdopt(agents, ws, data, t.id, first.undo)).toThrowError(expect.objectContaining({ status: 409, message: "あとの反映を先に元に戻してください" }));
    // あとの反映を戻すと、一部を反映した状態（確認待ち、一部を反映済み、残りの数え方の控え）へ戻る
    const back = undoAdopt(agents, ws, data, t.id, second.undo);
    expect(read(path)).toBe(partial);
    expect(back.task.status).toBe("ready");
    expect(back.task.adopted!.partial).toEqual([path]);
    expect(readFileSync(join(t.workcopy!.path, ".liminalia-task", "taken.json"), "utf8")).toBe(taken);
    // 続けて、はじめの反映も戻せる
    const base = undoAdopt(agents, ws, data, t.id, first.undo);
    expect(read(path)).toBe(base0);
    expect(base.task.adopted).toBeUndefined();
    expect(existsSync(join(t.workcopy!.path, ".liminalia-task", "taken.json"))).toBe(false);
  });

  it("追加で依頼した、再チェックした、破棄した依頼の控えは消える（案の中身が変わるので、戻せない）。反映のあとで依頼が進んでいたら断る", async () => {
    const t = await task("足す: AI が足した台詞。");
    const done = adopt(t.id);
    // 口（POST /agents/task の follow-up、recheck、discard、remove）が呼ぶ片付け
    agents.adoptUndo.forget(t.id);
    expect(() => undoAdopt(agents, ws, data, t.id, done.undo)).toThrowError(expect.objectContaining({ status: 404 }));
    // 記録を削除すると、控えも消える
    const other = await task("足す: 二つ目の依頼の台詞。");
    const kept = adopt(other.id);
    expect(undoFiles()).toHaveLength(1);
    await m().remove(other.id);
    expect(undoFiles()).toEqual([]);
    expect(() => undoAdopt(agents, ws, data, other.id, kept.undo)).toThrowError(expect.objectContaining({ status: 404 }));
    // 反映のあとで、記録の状態が変わっていたら断る
    const third = await task("足す: 三つ目の依頼の台詞。");
    const adopted = adopt(third.id);
    m().get(third.id)!.status = "ready";
    expect(() => undoAdopt(agents, ws, data, third.id, adopted.undo)).toThrowError(expect.objectContaining({ status: 409, message: "反映のあとで依頼が進んだので、元に戻せません" }));
    // 案を破棄していたら（作業コピーが無い）断る
    m().get(third.id)!.status = "adopted";
    await m().discard(third.id);
    expect(() => undoAdopt(agents, ws, data, third.id, adopted.undo)).toThrowError(expect.objectContaining({ status: 409, message: "案を破棄したので、反映を元に戻せません" }));
    // 形の合わない要求は 400
    expect(() => undoAdopt(agents, ws, data, "../x", "u")).toThrowError(expect.objectContaining({ status: 400 }));
    expect(() => undoAdopt(agents, ws, data, t.id, undefined)).toThrowError(expect.objectContaining({ status: 400 }));
  });

  it("素材の反映を元に戻す: 足した素材はごみ箱へ入れ、上書きした素材は元の素材へ戻す。反映のあとで素材が変わっていたら断る", async () => {
    // 案が、新しい素材を一つ足し、いまある素材を一つ書き換える
    const t = await task("素材: backgrounds/cape_dawn.png\n素材: backgrounds/hill_dusk.webp");
    const original = readFileSync(join(dir, "assets", "backgrounds", "hill_dusk.webp"));
    const c = assetContext(agents, ws, data, t.id);
    const body = { id: t.id, items: [{ path: "backgrounds/cape_dawn.png" }, { path: "backgrounds/hill_dusk.webp", conflict: "overwrite" as const }], scenario: false };
    const run = () => adoptWithUndo(agents, t.id, { record: false, assets: (r) => adoptedAssets(c.root, c.assets, r) }, () => adoptAssetChanges(c, body));
    const done = run();
    expect(done.result.written.sort()).toEqual(["backgrounds/cape_dawn.png", "backgrounds/hill_dusk.webp"]);
    expect(existsSync(join(dir, "assets", "backgrounds", "cape_dawn.png"))).toBe(true);
    expect(readFileSync(join(dir, "assets", "backgrounds", "hill_dusk.webp")).equals(original)).toBe(false);
    const kept = agents.adoptUndo.list(t.id)[0]!;
    expect(kept.files).toEqual([]);
    expect(kept.before).toBeNull();
    expect(kept.assets.map((a) => [a.to, a.overwrote])).toEqual([["backgrounds/cape_dawn.png", false], ["backgrounds/hill_dusk.webp", true]]);

    const dawn = join(dir, "assets", "backgrounds", "cape_dawn.png");

    const back = undoAdopt(agents, ws, data, t.id, done.undo);
    expect(back.assets.sort()).toEqual(["backgrounds/cape_dawn.png", "backgrounds/hill_dusk.webp"]);
    // 足した素材は、ごみ箱へ（ごみ箱から戻せる）。上書きした素材は、元の素材へ
    expect(existsSync(dawn)).toBe(false);
    expect(listTrash(ws).some((e) => e.items.some((i) => i.kind === "backgrounds" && i.path === "cape_dawn.png"))).toBe(true);
    expect(readFileSync(join(dir, "assets", "backgrounds", "hill_dusk.webp")).equals(original)).toBe(true);
    // 反映の記録からも外れ、もう一度反映できる
    expect(readAdopted(t.workcopy!.path)).toEqual({});
    const again = run();
    expect(again.result.written.sort()).toEqual(["backgrounds/cape_dawn.png", "backgrounds/hill_dusk.webp"]);
    // 反映のあとで素材が変わっていたら（大きさか更新の時刻が違う）、何も戻さずに断る
    const adopted = readFileSync(join(dir, "assets", "backgrounds", "hill_dusk.webp"));
    writeFileSync(dawn, Buffer.concat([readFileSync(dawn), Buffer.from("作者が描き足した")]));
    expect(() => undoAdopt(agents, ws, data, t.id, again.undo)).toThrowError(expect.objectContaining({ status: 409, message: expect.stringContaining("backgrounds/cape_dawn.png") }));
    expect(readFileSync(join(dir, "assets", "backgrounds", "hill_dusk.webp")).equals(adopted)).toBe(true);
    expect(existsSync(dawn)).toBe(true);
  });
});
