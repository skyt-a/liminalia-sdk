import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dropLink, prepareRegressDirs, pruneBaseline } from "../src/commands/regress.ts";

/**
 * lim regress の置き場（既定は .liminalia/regress）が、受け取った作品の中で作品の外へのリンクになっているとき、
 * 片付け（current と diff の作り直し、基準の間引き）や基準の書き込みが、リンク先（作品の外）の中身を消したり、そこへ書いたりしないこと。
 * 撮影そのもの（ブラウザ）は流さず、置き場を扱うところだけを確かめる。作品は空のフォルダ、作品の外は別の一時フォルダ（身代わり）。
 */

const KINDS = ["current", "baseline", "diff"];
let dir: string;
let outside: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "liminalia-regress-links-"));
  outside = mkdtempSync(join(tmpdir(), "liminalia-regress-outside-"));
  // 身代わりの中身（置き場の三つと同じ名前のフォルダと、.liminalia をリンクにしたときに当たる regress の下の三つと、ファイル）
  for (const kind of KINDS) {
    for (const at of [kind, join("regress", kind)]) {
      mkdirSync(join(outside, at), { recursive: true });
      writeFileSync(join(outside, at, "keep.png"), "外のファイル");
    }
  }
  writeFileSync(join(outside, "keep.png"), "外のファイル");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

/** 作品の root からの相対の場所に、target（既定は身代わり）へのリンクを置く。 */
function link(rel: string, target = outside): void {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  symlinkSync(target, join(dir, rel), "dir");
}

/** 身代わりの中身が最初のままか。 */
function expectOutsideIntact(): void {
  expect(readdirSync(outside).sort()).toEqual(["baseline", "current", "diff", "keep.png", "regress"]);
  expect(readdirSync(join(outside, "regress")).sort()).toEqual(["baseline", "current", "diff"]);
  for (const kind of KINDS) for (const at of [kind, join("regress", kind)]) expect(readdirSync(join(outside, at))).toEqual(["keep.png"]);
  expect(readFileSync(join(outside, "keep.png"), "utf8")).toBe("外のファイル");
}

describe("lim regress の置き場とリンク", () => {
  it("リンクの無い作品では、current と diff を作り直し、baseline は残す", () => {
    mkdirSync(join(dir, ".liminalia/regress/current"), { recursive: true });
    writeFileSync(join(dir, ".liminalia/regress/current/old.png"), "前の");
    mkdirSync(join(dir, ".liminalia/regress/baseline"), { recursive: true });
    writeFileSync(join(dir, ".liminalia/regress/baseline/a.png"), "基準");
    const d = prepareRegressDirs(dir);
    expect(readdirSync(d.current)).toEqual([]);
    expect(readdirSync(d.diff)).toEqual([]);
    expect(readdirSync(d.baseline)).toEqual(["a.png"]);
  });

  for (const at of [".liminalia", ".liminalia/regress", ...KINDS.map((kind) => `.liminalia/regress/${kind}`)]) {
    it(`${at} が外のフォルダへのリンクなら、何も消さずに止める`, () => {
      const kind = at.split("/").at(-1)!;
      link(at, KINDS.includes(kind) ? join(outside, kind) : outside);
      expect(() => prepareRegressDirs(dir)).toThrow(/リンクかファイル/);
      expectOutsideIntact();
    });
  }

  it("--dir に作品の中のリンクを通るフォルダを選んでも、外を消さずに止める", () => {
    link("shots");
    expect(() => prepareRegressDirs(dir, "shots")).toThrow(/リンクかファイル/);
    expectOutsideIntact();
  });

  it("--dir に作品の外のフォルダを選んだときは使う（その下の三つがリンクなら止める）", () => {
    const own = mkdtempSync(join(tmpdir(), "liminalia-regress-own-"));
    try {
      const d = prepareRegressDirs(dir, own);
      expect(existsSync(d.baseline)).toBe(true);
      rmSync(d.current, { recursive: true });
      symlinkSync(join(outside, "current"), d.current, "dir");
      expect(() => prepareRegressDirs(dir, own)).toThrow(/リンクかファイル/);
      expectOutsideIntact();
    } finally {
      rmSync(own, { recursive: true, force: true });
    }
  });

  it("基準の画像がリンクなら、リンクそのものを外してから書く（リンク先へ写さない）", () => {
    const d = prepareRegressDirs(dir);
    const base = join(d.baseline, "a.png");
    symlinkSync(join(outside, "keep.png"), base, "file");
    writeFileSync(join(d.current, "a.png"), "今の");
    dropLink(base);
    copyFileSync(join(d.current, "a.png"), base);
    expect(lstatSync(base).isFile()).toBe(true);
    expect(readFileSync(base, "utf8")).toBe("今の");
    expectOutsideIntact();
  });

  it("基準の間引きは、リンクはリンクだけを外し、フォルダは消さない", () => {
    const d = prepareRegressDirs(dir);
    writeFileSync(join(d.baseline, "keep.png"), "残す");
    writeFileSync(join(d.baseline, "gone.png"), "消す");
    symlinkSync(join(outside, "keep.png"), join(d.baseline, "linked.png"), "file");
    symlinkSync(join(outside, "baseline"), join(d.baseline, "folder-link"), "dir");
    mkdirSync(join(d.baseline, "folder"));
    pruneBaseline(d.baseline, new Set(["keep.png"]));
    expect(readdirSync(d.baseline).sort()).toEqual(["folder", "keep.png"]);
    expectOutsideIntact();
  });
});
