/**
 * 「テストプレイのセーブデータを削除…」（制作画面の「…」のメニューと ⌘K）。テストプレイのプレイヤーはゲームのオリジンで動くので、
 * 制作画面は見えない iframe でそのオリジンのページ（play-data.html。この下の runPlayDataPage）を開き、そこで消す。
 * 置き場所（@liminalia/web の system/idb-store.ts: IndexedDB の DB_NAME の DB_STORE、前の版と書き終わらなかった分の localStorage）から、
 * 鍵が "liminalia:<プロジェクト ID>:" で始まるもの（セーブ、既読、解放、コンフィグ）を消す。制作画面の設定（"liminalia.studio." など）には触らない。
 * 開いているテストプレイには、消した鍵を BroadcastChannel で知らせる（プレイヤーの写しからも消える）。
 * デスクトップ版はアプリのメニューにも同じ項目がある（テストプレイのウィンドウを閉じてから消す）。
 */

/** idb-store.ts と同じ名前（test/play-data.test.ts が web の側と比べる）。 */
export const PLAY_DB = "liminalia";
export const PLAY_DB_STORE = "saves";
export const PLAY_JOURNAL = "liminalia-journal";
export const PLAY_CHANNEL = "liminalia-saves";

export interface PlayDataStores {
  /** IndexedDB の置き場所（無ければ null）。 */
  idb: { keys(): Promise<string[]>; remove(keys: string[]): Promise<void>; close(): void } | null;
  local: Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length"> | null;
  /** 開いているテストプレイへの知らせ。 */
  post(message: { key: string; value: null }): void;
}

/** プロジェクトのテストプレイのセーブデータを消す。消した鍵の数を返す（0 なら何も無かった）。 */
export async function clearPlayData(projectId: string, stores: PlayDataStores): Promise<number> {
  const prefix = `liminalia:${projectId}:`;
  const removed = new Set<string>();
  if (stores.idb) {
    try {
      const keys = (await stores.idb.keys()).filter((k) => k.startsWith(prefix));
      await stores.idb.remove(keys);
      for (const k of keys) removed.add(k);
    } finally {
      stores.idb.close();
    }
  }
  const ls = stores.local;
  if (ls) {
    const keys: string[] = [];
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (k?.startsWith(prefix)) keys.push(k);
    }
    for (const k of keys) {
      ls.removeItem(k);
      removed.add(k);
    }
    // 書き終わらなかった分（次に起動したときに IndexedDB へ入れるもの）からも消す
    try {
      const journal = JSON.parse(ls.getItem(PLAY_JOURNAL) ?? "null") as Record<string, unknown> | null;
      if (journal) {
        const rest = Object.fromEntries(Object.entries(journal).filter(([k]) => !k.startsWith(prefix)));
        for (const k of Object.keys(journal)) if (k.startsWith(prefix)) removed.add(k);
        if (Object.keys(rest).length === 0) ls.removeItem(PLAY_JOURNAL);
        else ls.setItem(PLAY_JOURNAL, JSON.stringify(rest));
      }
    } catch {
      // 読めない JOURNAL は中身ごと捨てる（消したいデータなので残さない）
      ls.removeItem(PLAY_JOURNAL);
    }
  }
  for (const key of removed) stores.post({ key, value: null });
  return removed.size;
}

/** ブラウザの置き場所。IndexedDB にテストプレイの置き場所が無ければ作らない。 */
export async function browserPlayDataStores(): Promise<PlayDataStores> {
  let local: PlayDataStores["local"] = null;
  try {
    local = globalThis.localStorage ?? null;
  } catch {
    // localStorage を使えない（閉じた環境）なら、消す分は IndexedDB だけ
    local = null;
  }
  const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(PLAY_CHANNEL);
  return {
    idb: await openPlayDb(),
    local,
    post: (m) => channel?.postMessage(m),
  };
}

async function openPlayDb(): Promise<PlayDataStores["idb"]> {
  if (typeof indexedDB === "undefined") return null;
  // 一覧を出せないブラウザでは、あるものとして開く
  const list = await indexedDB.databases?.().catch(() => null);
  if (list && !list.some((d) => d.name === PLAY_DB)) return null;
  const db = await new Promise<IDBDatabase | null>((resolve) => {
    const r = indexedDB.open(PLAY_DB);
    // まだ無い（新しく作ろうとした）なら作らずにやめる
    r.onupgradeneeded = () => r.transaction?.abort();
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => resolve(null);
    r.onblocked = () => resolve(null);
  });
  if (!db) return null;
  if (!db.objectStoreNames.contains(PLAY_DB_STORE)) {
    db.close();
    return null;
  }
  const request = <T>(r: IDBRequest<T>) =>
    new Promise<T>((resolve, reject) => {
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  return {
    keys: async () => (await request(db.transaction(PLAY_DB_STORE).objectStore(PLAY_DB_STORE).getAllKeys())).map(String),
    remove: (keys) =>
      new Promise<void>((resolve, reject) => {
        if (keys.length === 0) return resolve();
        const tx = db.transaction(PLAY_DB_STORE, "readwrite");
        const store = tx.objectStore(PLAY_DB_STORE);
        for (const k of keys) store.delete(k);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      }),
    close: () => db.close(),
  };
}

/**
 * play-data.html（ゲームのオリジン。?project=<id>）。親の制作画面のオリジン（meta の liminalia-origins）を確かめてから消し、
 * 結果（PlayDataCleared）を親へ送る。開発サーバーのときだけ開ける（書き出したゲームには入らない）。
 */
export async function runPlayDataPage(): Promise<void> {
  const id = new URLSearchParams(location.search).get("project");
  const meta = document.querySelector<HTMLMetaElement>('meta[name="liminalia-origins"]');
  let parentOrigin = location.origin;
  try {
    const o = meta ? (JSON.parse(meta.content) as { studio?: number }) : null;
    if (o && Number.isInteger(o.studio)) parentOrigin = `${location.protocol}//${location.hostname}:${o.studio}`;
  } catch {
    // 読めなければ同じオリジンの制作画面だけに送る
  }
  if (window.parent === window) return;
  const reply = (m: { type: "liminalia:play-data-cleared"; count: number | null; error?: string }) => window.parent.postMessage(m, parentOrigin);
  if (!id || !/^[\w.-]+$/.test(id)) return reply({ type: "liminalia:play-data-cleared", count: null, error: "project" });
  try {
    reply({ type: "liminalia:play-data-cleared", count: await clearPlayData(id, await browserPlayDataStores()) });
  } catch (e) {
    reply({ type: "liminalia:play-data-cleared", count: null, error: e instanceof Error ? e.message : String(e) });
  }
}
