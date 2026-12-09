import type { NvlPart, StageState } from "@liminalia/runtime";

/**
 * AI でテストプレイの舞台の静止画（ページの舞台の控えに、そのページの本文を戻したもの）。遊んでいる様子のプレビュー（画面）と、
 * 画面を見せるときに読者へ添える画面写真（開発サーバー）の両方が、これをプレイヤーの stage-still で組み立てる。
 */

/** 静止画に戻すページ（遊ぶ人が見る本文と、名前欄）。 */
export interface StillPage {
  speaker: string | null;
  name?: string;
  text: string;
}

/** 本文を、プレイヤーの本文の部品にする（改行は br）。 */
function textParts(text: string): NvlPart[] {
  const style = { bold: false, italic: false, color: null, perChar: null, size: null, mark: null };
  const out: NvlPart[] = [];
  text.split("\n").forEach((line, i) => {
    if (i > 0) out.push({ br: true });
    if (line) out.push({ text: line, ruby: null, style: { ...style } });
  });
  return out;
}

/**
 * プレイヤーに組み立てさせる舞台（ページの舞台の控えに、そのページの本文を戻したもの）。page が null なら本文を出さず、
 * hideWindow ならメッセージウィンドウも隠す（思考中の画面。重ねる札が本文の代わりになる）。
 */
export function stillOf(scene: StageState, page: StillPage | null, hideWindow = false): StageState {
  const stage = structuredClone(scene);
  delete stage.noclickPage;
  delete stage.nvlPages;
  if (hideWindow) {
    stage.window = false;
    return stage;
  }
  if (!page) return stage;
  const shown = { speaker: page.speaker, ...(page.name ? { label: page.name } : {}), parts: textParts(page.text) };
  if (stage.nvl === true) stage.nvlPages = [shown];
  else stage.noclickPage = shown;
  return stage;
}
