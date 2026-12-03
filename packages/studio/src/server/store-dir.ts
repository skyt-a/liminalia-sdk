import { STORE_REFUSED, storeDir } from "@liminalia/project/store-dir";

/**
 * 作品の .liminalia の下の置き場を、使う前に確かめる。確かめそのものは lim と同じ @liminalia/project の store-dir.ts にあり、
 * ここは制作画面の断り（status 409）を足す。
 */

export { isRealDir, realStorePath, removeStoreEntry, STORE_REFUSED, storeDir } from "@liminalia/project/store-dir";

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
