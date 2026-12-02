import type { SaveData } from "@liminalia/runtime";
import type { PlayFrom } from "@liminalia/studio/protocol";

/**
 * 制作画面の「ここから遊ぶ」（`/?play=1&from=<id>`。開発サーバーのときだけ）。制作画面が localStorage に置いたセーブのうち、
 * id の合うものを返す（同じオリジンの制作画面とプレイヤーは localStorage を分け合う）。無い・読めなければ null。
 * 鍵は @liminalia/studio の protocol.ts の PLAY_FROM_KEY と同じ（書き出すゲームに制作画面のモジュールを入れないよう、ここに書く）。
 */
const PLAY_FROM_KEY = "liminalia.studio.playFrom";

export function readPlayFrom(id: string | null, storage: Pick<Storage, "getItem"> | null = typeof localStorage === "undefined" ? null : localStorage): SaveData | null {
  if (!id || !storage) return null;
  try {
    const v = JSON.parse(storage.getItem(PLAY_FROM_KEY) ?? "null") as Partial<PlayFrom> | null;
    return v && v.id === id && v.save && typeof v.save === "object" ? v.save : null;
  } catch {
    return null;
  }
}

/** 開発サーバーの、預けたセーブを id で返す口（@liminalia/studio の protocol.ts の STUDIO_API + PLAY_FROM_SAVE_ROUTE と同じ）。 */
const PLAY_FROM_SAVE = "/__liminalia/studio/api/play-from/save";

/**
 * 「ここから遊ぶ」のセーブを読む。制作画面とゲームのオリジンを分けた開発サーバーでは localStorage を分け合わないので、
 * 制作画面が開発サーバーに預けたものを id で受け取る（無ければ、同じオリジンの localStorage の分）。
 */
export async function fetchPlayFrom(id: string | null, fetcher: (url: string) => Promise<Response> = (url) => fetch(url, { cache: "no-store" })): Promise<SaveData | null> {
  if (!id) return null;
  try {
    const r = await fetcher(`${PLAY_FROM_SAVE}?id=${encodeURIComponent(id)}`);
    if (r.ok) {
      const v = (await r.json()) as { save?: unknown };
      if (v.save && typeof v.save === "object") return v.save as SaveData;
    }
  } catch {
    // 開発サーバーが答えなければ、localStorage の分を見る
  }
  return readPlayFrom(id);
}
