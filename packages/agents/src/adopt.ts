import { containedFile as workFile } from "@liminalia/project/contained-path";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { applyHunks, merge3, mergedText } from "@liminalia/editor/merge3";
import type { AdoptResult, ChangedFile } from "./types.ts";
import { draftText, type Workcopy } from "./workcopy.ts";

/**
 * 作業コピーの変更を作者の作品に取り込む。git の merge・commit は使わない（取り込んだあとの記録は作者の道具に任せる）。
 *
 * ファイルごとに三つを比べる: 元（作業コピーを作ったときの作者の中身）、作者の今の中身、作業コピーの中身。
 * - 作者が変えていなければ、作業コピーの中身をそのまま書く
 * - 作者も変えていれば三者マージ（@liminalia/editor/merge3）。ぶつかったら書かずに conflicts に入れる
 * - 作業コピーで消したファイルは、作者が変えていなければ消す
 * 書く・消すのは writer（制作画面のサーバーでは StudioWorkspace を通し、変更履歴に前の版を残す）。
 */

export interface AdoptWriter {
  /** 作者の今の中身（無ければ null）。 */
  read(path: string): string | null;
  write(path: string, text: string): void;
  remove(path: string): void;
}

/** 作品のフォルダのファイルをそのまま読んで書き換える writer（テストと CLI 用）。 */
export function folderWriter(root: string): AdoptWriter {
  return {
    read: (p) => (existsSync(workFile(root, p)) ? readFileSync(workFile(root, p), "utf8") : null),
    write: (p, text) => {
      mkdirSync(dirname(workFile(root, p)), { recursive: true });
      writeFileSync(workFile(root, p), text);
    },
    remove: (p) => rmSync(workFile(root, p), { force: true }),
  };
}

/** 取り込まないファイル（動くコード）。 */
export const CODE_FILE = /\.[cm]?[jt]sx?$/i;

/** 差分のまとまりを選べるファイル（シナリオ）。 */
export const PICKABLE_FILE = /\.lim$/i;

/** 一部だけ取り込んだファイルの、最後に作者へ渡した中身を覚えるところ（作業コピーの中。エージェントには触れないよう前置きで伝えてある）。 */
const TAKEN_FILE = join(".liminalia-task", "taken.json");

/**
 * 一部だけ取り込んだファイルの、最後に作者へ渡した中身（パス → 文）。次の取り込みは、これを三者マージの元にし、まとまりの添字もこれと作業コピーの差分で数える
 * （元のままにすると、取り込んだまとまりが作者の側にも作業コピーの側にもあり、空行や同じ行の多いシナリオで、差分の並べ方の違いから二重に入ることがある）。
 */
export function readTaken(w: Workcopy): Map<string, string> {
  try {
    return new Map(Object.entries(JSON.parse(readFileSync(workFile(w.path, TAKEN_FILE), "utf8")) as Record<string, string>));
  } catch {
    // 一部だけ取り込んだファイルが無い
    return new Map();
  }
}

function writeTaken(w: Workcopy, taken: ReadonlyMap<string, string>): void {
  const file = workFile(w.path, TAKEN_FILE);
  if (taken.size === 0) rmSync(file, { force: true });
  else {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(Object.fromEntries(taken)));
  }
}

/** 一部だけ取り込んだファイルの控え（taken.json）の、ファイルの中身そのまま（無ければ null）。反映を元に戻すとき、反映の直前のものへ戻す。 */
export function readTakenRaw(w: Workcopy): string | null {
  const file = workFile(w.path, TAKEN_FILE);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

/** 一部だけ取り込んだファイルの控え（taken.json）を、中身そのままで書く（null は、無い状態にする）。 */
export function writeTakenRaw(w: Workcopy, raw: string | null): void {
  const file = workFile(w.path, TAKEN_FILE);
  if (raw === null) rmSync(file, { force: true });
  else {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, raw);
  }
}

/** 取り込みの結果と、まとまりを一つも選ばなかったので書かずに残したファイル（記録には残さない。TaskManager が完了の判定に使う）。 */
export type AdoptOutcome = AdoptResult & { skipped?: string[] };

/** 一つのファイルを、作者の今の中身 mine に、作業コピーの中身 theirs を合わせた結果（same は書くものが無い）。 */
type Resolved = { kind: "same" } | { kind: "write"; text: string; merged: boolean } | { kind: "conflict" };

function resolve(base: string | null, mine: string | null, theirs: string): Resolved {
  if (mine === base || mine === theirs) return mine === theirs ? { kind: "same" } : { kind: "write", text: theirs, merged: false };
  // 作者も変えている（作業コピーを作ったあと）: 三者マージ
  if (base === null || mine === null) return { kind: "conflict" };
  const m = merge3(base, mine, theirs);
  if (!m.clean) return { kind: "conflict" };
  return { kind: "write", text: mergedText(m), merged: true };
}

/**
 * 取り込む前に、作業コピーのファイルの中身（案の側）を書き換える（素材を別の名前で足したときの、台本の参照の付け替えなど）。
 * base は作業コピーを作ったときの中身（新しいファイルなら null）。作業コピーのファイルは書き換えず、三者マージの案の側だけが替わる。
 */
export type AdoptRewrite = (path: string, theirs: string, base: string | null) => string;

/**
 * paths を省くとすべての変更、渡すとそのファイルだけを取り込む。
 * picks（パス → 取り込むまとまりの添字。`hunks(元, theirs)` の並びで 0 から。元は readTaken にあればそれ、無ければ作業コピーを作ったときの中身）は、
 * シナリオ（.lim）の変更したファイルにだけ効く。
 * 選んだまとまりだけを元に当てた文を作業コピーの中身の代わりにして、あとは同じ（作者が変えていれば三者マージ）。
 * 選んだあとも取り込める変更が残るファイルは partial、一つも選ばずに書かなかったファイルは skipped に入る。
 * 足したファイルと消したファイルは、まとまりに分けない（空の並びなら残し、ほかはファイルごと）。picks に無いパスは、いまの動きのまま。
 * rewrite を渡すと、案の中身を書き換えてから取り込む（まとまりの選びも、書き換えたあとの案で数える）。
 */
export function adopt(w: Workcopy, changes: readonly ChangedFile[], writer: AdoptWriter, paths?: readonly string[], picks?: Readonly<Record<string, readonly number[]>>, rewrite?: AdoptRewrite): AdoptOutcome {
  const pick = paths ? new Set(paths) : null;
  const result: AdoptResult = { written: [], conflicts: [], merged: [] };
  const partial: string[] = [];
  const skipped: string[] = [];
  const taken = readTaken(w);
  let tookChanged = false;
  try {
    for (const c of changes) {
      if (pick && !pick.has(c.path)) continue;
      // コード（プラグインや画面の JS・TS）は取り込まない（作者が自分で確かめて写す）
      if (CODE_FILE.test(c.path)) {
        result.conflicts.push(c.path);
        continue;
      }
      const chosen = picks && PICKABLE_FILE.test(c.path) && Object.hasOwn(picks, c.path) ? picks[c.path]! : null;
      const base = taken.get(c.path) ?? w.base.get(c.path) ?? null;
      const mine = writer.read(c.path);
      const read = c.kind === "deleted" ? null : draftText(w, c.path);
      // 素材を別の名前や別の置き場で反映していたら、案の台本の指定を合わせる（base は作業コピーを作ったときの中身。一部だけ取り込んだ元ではない）
      const theirs = read !== null && rewrite ? rewrite(c.path, read, w.base.get(c.path) ?? null) : read;
      // 足したファイルと消したファイルは、まとまりに分けない（一つも選ばなければ残す）
      if (chosen && chosen.length === 0 && (base === null || theirs === null)) {
        skipped.push(c.path);
        continue;
      }
      if (theirs === null) {
        // 消した: 作者が変えていなければ消す
        if (mine === null) continue;
        if (mine === base) {
          writer.remove(c.path);
          result.written.push(c.path);
        } else result.conflicts.push(c.path);
        continue;
      }
      const target = chosen && base !== null ? applyHunks(base, theirs, chosen) : theirs;
      const r = resolve(base, mine, target);
      // 選んだまとまりのほかに、取り込める変更が残るか（すべて取り込んだときと結果が違うか）
      const rest = target !== theirs && textOf(r, mine) !== textOf(resolve(base, mine, theirs), mine);
      if (r.kind === "conflict") {
        result.conflicts.push(c.path);
        continue;
      }
      if (rest && target === base) {
        // 一つも選ばなかった: 書かずに残す
        skipped.push(c.path);
        continue;
      }
      if (r.kind === "write") {
        writer.write(c.path, r.text);
        result.written.push(c.path);
        if (r.merged) result.merged.push(c.path);
      }
      // 書けたあとで、最後に渡した中身を覚える（一部だけなら覚え、すべて入ったら忘れる）
      if (rest) {
        partial.push(c.path);
        taken.set(c.path, target);
        tookChanged = true;
      } else if (taken.delete(c.path)) tookChanged = true;
    }
  } finally {
    // 途中で書けなくなっても、それまでに渡した中身は覚えておく（次の取り込みで二重に入らないように）
    if (tookChanged) writeTaken(w, taken);
  }
  if (partial.length > 0) result.partial = partial;
  return skipped.length > 0 ? { ...result, skipped } : result;
}

/** 合わせた結果の中身（ぶつかったら null）。 */
function textOf(r: Resolved, mine: string | null): string | null {
  return r.kind === "same" ? mine : r.kind === "write" ? r.text : null;
}

/** 一つのファイルの、作業コピーと作者の今の中身（差分を見せる）。 */
/** taken は、一部だけ取り込んだファイルの、最後に作者へ渡した中身（readTaken。無ければ持たない）。残りのまとまりは taken と theirs の差分。 */
export function filePair(
  w: Workcopy,
  path: string,
  writer: AdoptWriter,
): {
  base: string | null;
  mine: string | null;
  theirs: string | null;
  taken?: string;
} {
  const taken = readTaken(w).get(path);
  return {
    base: w.base.get(path) ?? null,
    mine: writer.read(path),
    theirs: existsSync(workFile(w.path, path)) ? draftText(w, path) : null,
    ...(taken !== undefined ? { taken } : {}),
  };
}
