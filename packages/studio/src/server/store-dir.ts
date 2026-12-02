import { lstatSync, rmSync, unlinkSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { containedPath } from "@liminalia/project/contained-path";

/**
 * 作品の .liminalia の下の置き場（元に戻すの控え、ごみ箱、見た目の確かめ、変更履歴、cast.json の前の版など）を、使う前に確かめる。
 *
 * 受け取った作品（zip や git はリンクを運ぶ）の .liminalia やその下の置き場が、作品の外（や作品の素材）へのリンクだと、
 * 置き場の片付けがリンク先の中身を消し、控えやごみ箱へ動かしたものがリンク先へ出ていく。そこで、.liminalia から置き場までの
 * 各段がリンクでない実フォルダ（まだ無い段はよい。作るときは実フォルダになる）で、実体が作品の中のときだけ使う。
 * 作品のフォルダそのものと、その上はリンクでもよい（macOS の /var や /tmp など）。
 */

/** 置き場がリンクなどで使えないときの断り（作品は開ける。その置き場を使う操作だけを断る）。 */
export const STORE_REFUSED = "作品の .liminalia の置き場がリンクかファイルになっているので使えません";

/**
 * path（.liminalia の下のフォルダ）までの、.liminalia から下の各段がリンクでない実フォルダか（まだ無い段から先は見ない）。
 * path に .liminalia の段が無ければ、path そのものだけを見る。
 */
export function realStorePath(path: string): boolean {
  const full = resolve(path);
  const parts = full.split(sep);
  const top = parts.lastIndexOf(".liminalia");
  for (let i = top >= 0 ? top : parts.length - 1; i < parts.length; i++) {
    const st = lstatSync(parts.slice(0, i + 1).join(sep) || sep, { throwIfNoEntry: false });
    if (!st) return true;
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  return true;
}

/** 作品の root の下の置き場（.liminalia/…）のパス。リンクを通る・作品の外になるなら null。 */
export function storeDir(root: string, ...parts: string[]): string | null {
  const path = join(root, ...parts);
  return realStorePath(path) && containedPath(root, path) ? path : null;
}

/** 置き場を使えないときの例外（status 409。開発サーバーはそのまま断りとして返す。./stream.ts の statusOf）。 */
export function storeRefused(): Error {
  return Object.assign(new Error(STORE_REFUSED), { status: 409 });
}

/** storeDir と同じで、使えなければ storeRefused を投げる（片付けでなく、書く・動かすときに）。 */
export function requireStoreDir(root: string, ...parts: string[]): string {
  const path = storeDir(root, ...parts);
  if (path === null) throw storeRefused();
  return path;
}

/** path が、リンクでない実フォルダか。 */
export function isRealDir(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

/**
 * 置き場の中の一つを消す。リンクはリンクそのものだけを外し（リンク先は辿らない）、実フォルダは中ごと消す（中のリンクも辿らない）。
 */
export function removeStoreEntry(path: string): void {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isDirectory()) rmSync(path, { recursive: true, force: true });
  else unlinkSync(path);
}
