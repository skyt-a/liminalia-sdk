import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadProject } from "@liminalia/project";
import { AdoptUndoStore, ADOPT_UNDO_DIR } from "../src/server/agent-adopt-undo.ts";
import type { BrowserPage, BrowserProvider } from "../src/server/browser.ts";
import { putFile, UNDO_DIR } from "../src/server/file-undo.ts";
import { applyThemeUndoable, castBackups, listTrash, restoreTrash, trashAsset } from "../src/server/manage.ts";
import { readRegressImage, REGRESS_DIR, regressEvents } from "../src/server/regress.ts";
import { saveTheme } from "../src/server/themes.ts";
import { keepVersion, pruneVersions } from "../src/server/versions.ts";
import { HISTORY_DIR, StudioWorkspace } from "../src/server/workspace.ts";

/**
 * 受け取った作品の .liminalia の置き場（元に戻すの控え、ごみ箱、見た目の確かめ、変更履歴など）がリンクのとき、
 * 置き場の片付けや書き込みがリンク先（作品の外）の中身を消したり、そこへ書いたりしないこと（./src/server/store-dir.ts）。
 * 作品はひな形の写し、作品の外は別の一時フォルダ（身代わり）で作る。
 */

const TEMPLATE = resolve(import.meta.dirname, "../../../templates/default");
let dir: string;
let outside: string;
let ws: StudioWorkspace;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "liminalia-store-links-"));
  outside = mkdtempSync(join(tmpdir(), "liminalia-store-outside-"));
  cpSync(TEMPLATE, dir, { recursive: true });
  // 身代わりの中身（ファイルと、中にファイルのあるフォルダ）
  writeFileSync(join(outside, "keep.txt"), "外のファイル");
  mkdirSync(join(outside, "folder"));
  writeFileSync(join(outside, "folder", "inner.txt"), "外のフォルダの中");
  ws = await StudioWorkspace.open(loadProject(dir));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

/** 作品の root からの相対の場所に、身代わり（か target）へのリンクを置く。 */
function link(rel: string, target = outside): void {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  symlinkSync(target, join(dir, rel), "dir");
}

/** 身代わりの中身が最初のままか。 */
function expectOutsideIntact(extra: string[] = []): void {
  expect(readdirSync(outside).sort()).toEqual(["folder", "keep.txt", ...extra].sort());
  expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("外のファイル");
  expect(readFileSync(join(outside, "folder", "inner.txt"), "utf8")).toBe("外のフォルダの中");
}

describe("元に戻すの控えの置き場（.liminalia/undo）", () => {
  it("置き場が外のフォルダへのリンクでも、片付けでリンク先の中身を消さない", () => {
    link(UNDO_DIR);
    // 初めて使うとき（GET /undo/state で控えを見るときも）に前の控えを片付ける
    expect(ws.journals.state("u1")).toBe("gone");
    expectOutsideIntact();
  });

  it(".liminalia そのものが外へのリンクでも、片付けでリンク先の中身を消さない", () => {
    rmSync(join(dir, ".liminalia"), { recursive: true, force: true });
    mkdirSync(join(outside, "undo", "0-1"), { recursive: true });
    writeFileSync(join(outside, "undo", "0-1", "x.txt"), "外");
    link(".liminalia");
    expect(ws.journals.state("u1")).toBe("gone");
    expect(readFileSync(join(outside, "undo", "0-1", "x.txt"), "utf8")).toBe("外");
  });

  it("置き場がリンクなら、素材を書く操作は何も書かずに断る（リンク先へ控えを動かさない）", () => {
    link(UNDO_DIR);
    const target = join(dir, "assets", "backgrounds", "hill_dusk.webp");
    const before = readFileSync(target);
    expect(() => putFile(ws.journals, "backgrounds/hill_dusk.webp", target, "新しい中身", null)).toThrow(/リンク/);
    expect(readFileSync(target)).toEqual(before);
    expectOutsideIntact();
  });

  it("置き場が作品の中（素材）を指すリンクでも、片付けで素材を消さない", () => {
    link(UNDO_DIR, join(dir, "assets"));
    const before = readdirSync(join(dir, "assets")).sort();
    expect(ws.journals.state("u1")).toBe("gone");
    expect(readdirSync(join(dir, "assets")).sort()).toEqual(before);
  });

  it("置き場の直下のリンクは、リンクそのものだけを外す（リンク先は消さない）", () => {
    mkdirSync(join(dir, UNDO_DIR), { recursive: true });
    // 前の開発サーバーの置き場に見える名前（動いていない pid）のリンクと、ほかの名前のリンク
    link(join(UNDO_DIR, "abc-999999999"));
    symlinkSync(join(outside, "keep.txt"), join(dir, UNDO_DIR, "file-link"));
    mkdirSync(join(dir, UNDO_DIR, "old-999999998"));
    writeFileSync(join(dir, UNDO_DIR, "old-999999998", "1"), "前の控え");
    expect(ws.journals.state("u1")).toBe("gone");
    expect(readdirSync(join(dir, UNDO_DIR))).toEqual([]);
    expectOutsideIntact();
  });
});

describe("ごみ箱（.liminalia/trash）", () => {
  const ID = "20200101-000000-000";

  it("ごみ箱が外へのリンクなら、素材を入れず、一覧に出さず、戻さない", () => {
    mkdirSync(join(outside, ID, "backgrounds"), { recursive: true });
    writeFileSync(join(outside, ID, "backgrounds", "secret.webp"), "外の画像");
    link(join(".liminalia", "trash"));
    expect(() => trashAsset(ws, "backgrounds", "hill_dusk.webp")).toThrow(/リンク/);
    expect(existsSync(join(dir, "assets", "backgrounds", "hill_dusk.webp"))).toBe(true);
    expect(listTrash(ws)).toEqual([]);
    expect(() => restoreTrash(ws, ID)).toThrow(/リンク/);
    expect(existsSync(join(dir, "assets", "backgrounds", "secret.webp"))).toBe(false);
    expectOutsideIntact([ID]);
    expect(readFileSync(join(outside, ID, "backgrounds", "secret.webp"), "utf8")).toBe("外の画像");
  });

  it("古いものを減らすとき、ごみ箱の中のリンクはリンクそのものだけを外す", () => {
    const trash = join(dir, ".liminalia", "trash");
    mkdirSync(trash, { recursive: true });
    // いちばん古い id をリンクにし、合わせて 100 件にしておく（一つ入れると古い 1 件を減らす）
    link(join(".liminalia", "trash", "20000101-000000-000"));
    for (let i = 1; i < 100; i++) mkdirSync(join(trash, `20100101-000000-${String(i).padStart(3, "0")}`));
    // ごみ箱の id の形でない名前は数えず、消さない
    link(join(".liminalia", "trash", "not-an-id"));
    trashAsset(ws, "backgrounds", "hill_dusk.webp");
    expect(lstatSync(join(trash, "20000101-000000-000"), { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(join(trash, "not-an-id")).isSymbolicLink()).toBe(true);
    expectOutsideIntact();
  });

  it("ごみ箱の中のリンクの項目は戻さない", () => {
    const item = join(dir, ".liminalia", "trash", ID, "backgrounds");
    mkdirSync(item, { recursive: true });
    symlinkSync(join(outside, "keep.txt"), join(item, "secret.webp"));
    writeFileSync(join(item, "real.webp"), "本物");
    expect(restoreTrash(ws, ID).restored).toEqual(["backgrounds/real.webp"]);
    expect(lstatSync(join(dir, "assets", "backgrounds", "secret.webp"), { throwIfNoEntry: false })).toBeUndefined();
    expect(readFileSync(join(dir, "assets", "backgrounds", "real.webp"), "utf8")).toBe("本物");
    expectOutsideIntact();
  });

  it("戻す先がフォルダの外へのリンクを通るなら、何も戻さない", () => {
    link(join("assets", "backgrounds", "sub"));
    const item = join(dir, ".liminalia", "trash", ID, "backgrounds", "sub");
    mkdirSync(item, { recursive: true });
    writeFileSync(join(item, "x.webp"), "戻すもの");
    expect(() => restoreTrash(ws, ID)).toThrow(/外を指すリンク/);
    expect(readFileSync(join(item, "x.webp"), "utf8")).toBe("戻すもの");
    expectOutsideIntact();
  });
});

describe("ごみ箱から戻す先の種類のフォルダ", () => {
  it("種類のフォルダそのものが外へのリンクなら、何も戻さない", () => {
    const ID = "20200101-000000-000";
    link(join("assets", "evil"));
    const item = join(dir, ".liminalia", "trash", ID, "evil");
    mkdirSync(item, { recursive: true });
    writeFileSync(join(item, "x.webp"), "戻すもの");
    expect(() => restoreTrash(ws, ID)).toThrow(/外を指すリンク/);
    expectOutsideIntact();
  });
});

describe("見た目の確かめの置き場（.liminalia/regress）", () => {
  /** 撮るたびに同じ小さな PNG を返す偽のページ。 */
  const provider: BrowserProvider = {
    open: async () =>
      ({
        evaluate: async () => [] as never,
        waitFor: async () => undefined,
        screenshot: async () => Buffer.from("png"),
        close: async () => undefined,
      }) satisfies BrowserPage,
  };
  const run = async (update: boolean) => {
    const out = [];
    for await (const e of regressEvents({ provider, base: "http://localhost:0/", project: ws.project, update, threshold: 1, signal: new AbortController().signal })) out.push(e);
    return out;
  };

  it("置き場が外へのリンクなら、使わずに断る（リンク先を消さない）", async () => {
    link(REGRESS_DIR);
    await expect(run(true)).rejects.toThrow(/リンク/);
    expectOutsideIntact();
  });

  it("current と diff が外へのリンクでも、リンク先を消さない", async () => {
    link(join(REGRESS_DIR, "current"));
    await expect(run(true)).rejects.toThrow(/リンク/);
    expectOutsideIntact();
  });

  it("基準の中のリンクは、間引きでリンクそのものだけを外し、リンク先へ写さない", async () => {
    const baseline = join(dir, REGRESS_DIR, "baseline");
    // 一度撮って基準を作り、そのうちの一枚を外のファイルへのリンクに替える
    await run(true);
    const shot = readdirSync(baseline)[0]!;
    rmSync(join(baseline, shot));
    symlinkSync(join(outside, "keep.txt"), join(baseline, shot));
    symlinkSync(join(outside, "keep.txt"), join(baseline, "stale.png"));
    const events = await run(true);
    expect(events.at(-1)?.type).toBe("done");
    expect(lstatSync(join(baseline, "stale.png"), { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(join(baseline, shot)).isFile()).toBe(true);
    expect(readFileSync(join(baseline, shot), "utf8")).toBe("png");
    expectOutsideIntact();
  });

  it("置き場の画像のリンクは読まない", () => {
    const baseline = join(dir, REGRESS_DIR, "baseline");
    mkdirSync(baseline, { recursive: true });
    symlinkSync(join(outside, "keep.txt"), join(baseline, "secret.png"));
    expect(() => readRegressImage(ws.project, "baseline", "secret.png")).toThrow(/画像がありません/);
    link(join(REGRESS_DIR, "diff"));
    writeFileSync(join(outside, "x.png"), "外の画像");
    expect(() => readRegressImage(ws.project, "diff", "x.png")).toThrow(/画像がありません/);
  });
});

describe("変更履歴と前の版の置き場", () => {
  it("変更履歴の置き場が外へのリンクなら、書かず、間引きでリンク先を消さない", () => {
    for (let i = 0; i < 60; i++) writeFileSync(join(outside, `20200101-0000${String(i).padStart(2, "0")}-000.json`), "外");
    link(join(HISTORY_DIR, "@config"));
    const history = join(dir, HISTORY_DIR, "@config");
    expect(() => keepVersion(history, ".json", "前の内容")).toThrow(/リンク/);
    pruneVersions(history, ".json");
    expect(readdirSync(outside).length).toBe(62);
  });

  it("cast.json の前の版の置き場が外へのリンクなら、一覧に出さない", () => {
    writeFileSync(join(outside, "cast-20200101-000000-000.json"), "{}");
    link(join(".liminalia", "backups"));
    expect(castBackups(ws)).toEqual([]);
  });

  it("反映の控えの置き場が外へのリンクなら、片付けでリンク先を消さない", () => {
    writeFileSync(join(outside, "tsconfig.build.json"), "{}");
    link(ADOPT_UNDO_DIR);
    const store = new AdoptUndoStore(dir);
    expect(store.list("task")).toEqual([]);
    store.sweep(true);
    expect(store.save({ task: "task", files: [{ path: "scenario/start.lim", before: "前", after: "後" }], assets: [] } as never)).toBeNull();
    expect(readFileSync(join(outside, "tsconfig.build.json"), "utf8")).toBe("{}");
    expectOutsideIntact(["tsconfig.build.json"]);
  });
});

describe("テーマの素材の写し", () => {
  it("作品のテーマの素材のリンクは、リンク先の中身を作品へ写さない", async () => {
    saveTheme(ws, "mine", false);
    const assets = join(dir, "themes", "mine", "assets");
    mkdirSync(assets, { recursive: true });
    writeFileSync(join(assets, "frame.png"), "本物");
    symlinkSync(join(outside, "keep.txt"), join(assets, "secret.png"));
    link(join("themes", "mine", "assets", "linked"));
    ws = await StudioWorkspace.open(loadProject(dir));
    applyThemeUndoable(ws, "mine");
    const to = join(dir, "assets", "images", "themes", "mine");
    expect(readFileSync(join(to, "frame.png"), "utf8")).toBe("本物");
    expect(existsSync(join(to, "secret.png"))).toBe(false);
    expect(existsSync(join(to, "linked"))).toBe(false);
  });

  it("画像のフォルダそのものが外へのリンクなら、何も写さない", async () => {
    saveTheme(ws, "mine", false);
    const assets = join(dir, "themes", "mine", "assets");
    mkdirSync(assets, { recursive: true });
    writeFileSync(join(assets, "frame.png"), "本物");
    rmSync(join(dir, "assets", "images"), { recursive: true, force: true });
    link(join("assets", "images"));
    ws = await StudioWorkspace.open(loadProject(dir));
    expect(() => applyThemeUndoable(ws, "mine")).toThrow(/外を指すリンク/);
    expectOutsideIntact();
  });

  it("写す先が画像のフォルダの外へのリンクを通るなら、何も写さない", async () => {
    saveTheme(ws, "mine", false);
    const assets = join(dir, "themes", "mine", "assets");
    mkdirSync(assets, { recursive: true });
    writeFileSync(join(assets, "frame.png"), "本物");
    link(join("assets", "images", "themes"));
    ws = await StudioWorkspace.open(loadProject(dir));
    expect(() => applyThemeUndoable(ws, "mine")).toThrow(/外を指すリンク/);
    expectOutsideIntact();
  });
});
