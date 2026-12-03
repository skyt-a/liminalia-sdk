import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

/**
 * path が root の中か。文字の大小まで比べる（Windows の relative は大小を同一視するので、
 * 大小を分けるフォルダでは data と DATA が別物になり、relative で見ると外に出られない）。
 */
export function within(root: string, path: string): boolean {
  const r = resolve(root);
  const p = resolve(path);
  return p === r || p.startsWith(r.endsWith(sep) ? r : r + sep);
}

/** 一区切りのフォルダかファイルの名前か（空、. と ..、区切りの / と \、制御文字を含むものは違う）。 */
export function plainName(name: string): boolean {
  return name !== "" && name !== "." && name !== ".." && !/[/\\\p{Cc}]/u.test(name);
}

/**
 * parent の直下の name のパス。name が一区切りの名前でないか、parent の直下に当たらなければ null
 * （書き出しの名前に作品の id・版・エディションの名前をつなぐ所で使う。parent そのものや、隣の書き出しを指さない）。
 */
export function childPath(parent: string, name: string): string | null {
  if (!plainName(name)) return null;
  const path = resolve(parent, name);
  return dirname(path) === resolve(parent) && basename(path) === name ? path : null;
}

/** 未作成のファイルは、存在する親の実体に残りの名前をつないで判定する。壊れたリンクは断る。 */
function prospectivePath(path: string): string | null {
  const missing: string[] = [];
  let current = resolve(path);
  for (;;) {
    try {
      return join(realpathSync.native(current), ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      if (lstatSync(current, { throwIfNoEntry: false })) return null;
      const parent = dirname(current);
      if (parent === current) return null;
      missing.push(basename(current));
      current = parent;
    }
  }
}

/** 触れてよい、設定されたフォルダの中のパスか。新規ファイルと、フォルダ内を指すリンクも扱う。 */
export function containedPath(root: string, path: string): boolean {
  if (!within(root, path)) return false;
  const base = prospectivePath(root);
  const actual = prospectivePath(path);
  return base !== null && actual !== null && within(base, actual);
}

/** フォルダ内のファイルを扱うパス。作成前のファイルは存在する親まで確かめる。 */
export function containedFile(root: string, name: string): string {
  const path = resolve(root, name);
  if (!name || path === resolve(root) || !containedPath(root, path)) throw new Error(`フォルダの外のファイルは扱えません: ${name}`);
  return path;
}
