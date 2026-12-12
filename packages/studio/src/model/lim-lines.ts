import { splitLineId } from "@liminalia/lang";

/**
 * シナリオ（.lim）の行の見分けと、AI の案の確認。案は行の断片で、前後の文脈で決まる構文（ブロックコマンドの中など）は読めないので、
 * エンジンの解析器ではなく、行頭だけで見分ける（書式は docs/design/format.md の「2. 行の種類」）。
 */

export type LineKind = "command" | "label" | "comment" | "empty" | "dialogue" | "prose" | "option";

/** 台詞の括弧。英語の引用符（" と “）は speakerOf が別に見る。 */
const OPEN = ["「", "『", "（", "("];

/** rest の先頭の `{…}`（中に `{= 式}` を入れ子にできる。\{ と \} は数えない）が閉じる位置。閉じていなければ -1。 */
function closingBrace(rest: string): number {
  let depth = 0;
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i]!;
    if (c === "\\") i++;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return -1;
}

const indentless = (line: string) => line.replace(/^[ \t]+/, "");

/**
 * 台詞の話者名（台詞でなければ null）。行頭が登録した話者名で、そのすぐ後（表示名の {name …} を挟んでもよい）に、
 * 括弧（「 『 （ (）か、英語の引用符（" か “。半角の空白を一つ挟んでもよい）が来る。
 */
export function speakerOf(line: string, speakers: readonly string[]): string | null {
  const s = indentless(line);
  for (const name of [...speakers].sort((a, b) => b.length - a.length)) {
    if (!name || !s.startsWith(name)) continue;
    let rest = s.slice(name.length);
    if (rest.startsWith("{name")) {
      const end = closingBrace(rest);
      if (end < 0) continue;
      rest = rest.slice(end + 1);
    }
    if (OPEN.some((o) => rest.startsWith(o)) || /^ ?["“]/.test(rest)) return name;
  }
  return null;
}

/** 行の種類。speakers は話者名（cast.json の speakers とキャラクターの speaker）。 */
export function lineKind(line: string, speakers: readonly string[]): LineKind {
  // 行頭の ASCII の空白とタブは字下げ（全角空白は本文）
  const s = indentless(line);
  if (s === "") return "empty";
  // 行頭の \ は、次の記号を本文として出す印
  if (s.startsWith("\\")) return "prose";
  if (s.startsWith("@")) return "command";
  if (s.startsWith("#")) return "label";
  if (s.startsWith("//")) return "comment";
  // 選択肢の行（- 表示する文 -> ジャンプ先）。ジャンプ先を持つので本文として直さない
  if (/^-[ \t]/.test(s)) return "option";
  if (speakerOf(s, speakers) !== null) return "dialogue";
  return "prose";
}

export const isText = (kind: LineKind) => kind === "dialogue" || kind === "prose";

/** 台詞の括弧の閉じ（開きの字 → 閉じの字）。 */
const CLOSE: Readonly<Record<string, string>> = { "「": "」", "『": "』", "（": "）", "(": ")", '"': '"', "“": "”" };

/** 本文の中で特別な字（{ と } と \）を、字のまま出る形にする。 */
export const escapeText = (text: string): string => text.replace(/[\\{}]/g, (c) => `\\${c}`);

/**
 * 台詞の行の、括弧の中を said に替える（キャラクターに聞くの回答から作る案）。字下げ、話者名、表示名の {name …}、括弧の種類はそのまま。
 * said の { と } と \ は、字のまま出る形にする（回答は台詞の字で、書式は入れない）。行末の固定の行 ID（#line:）は、keepId なら残し
 * （置き換え）、そうでなければ外す（後ろに足す行が同じ ID を持つと、ファイルの中で重なる）。
 * 台詞の行でないとき、括弧で閉じていない行（括弧の後ろに字が続く行）、said が空のときは null。
 */
export function withSaid(line: string, speakers: readonly string[], said: string, keepId: boolean): string | null {
  const text = said.trim();
  const { body, id } = splitLineId(line);
  const name = speakerOf(body, speakers);
  if (name === null || text === "") return null;
  let head = body.slice(0, body.length - indentless(body).length) + name;
  let rest = body.slice(head.length);
  if (rest.startsWith("{name")) {
    const end = closingBrace(rest);
    head += rest.slice(0, end + 1);
    rest = rest.slice(end + 1);
  }
  const open = OPEN.find((o) => rest.startsWith(o)) ?? /^ ?["“]/.exec(rest)?.[0];
  if (!open) return null;
  const close = CLOSE[open.trim()]!;
  if (!rest.trimEnd().endsWith(close) || rest.trimEnd().length <= open.length) return null;
  return `${head}${open}${escapeText(text)}${close}${keepId && id ? line.slice(body.length) : ""}`;
}

/**
 * 本文の中の、流れにかかわる印を並びで取る（コマンド {@…}、値 {= …}、画像 {img …}、クリック待ち {click}、{noclick}、改行 {br}）。
 * 出し分け（{seq …} {cycle …} {once …} {shuffle …}）、速さの指定（{speed …}）、表示名（{name …}）は、書かれていることだけを数える（中身は直してよい）。
 * 飾り（ルビ、太字、色など）は直してよいので取らない。前に \ を付けた { は、そのまま出る文字なので取らない。
 */
export function flowMarks(line: string): string[] {
  return line.match(/(?<!\\)\{(?:@[^}]*\}|=[^}]*\}|img [^}]*\}|click\}|noclick\}|br\}|(?:seq|cycle|once|shuffle|speed|name)(?=[\s}|]))/g) ?? [];
}

const LIM_FENCE = /```(?:lim|liminalia|ks)?[ \t]*\r?\n([\s\S]*?)```/i;
const EXPLICIT_LIM_FENCE = /```(?:lim|liminalia|ks)[ \t]*\r?\n([\s\S]*?)```/i;

/** 案の中の ```lim の囲み（explicit が false なら言語なしの囲みも拾う）。無ければ ""。 */
export function extractLim(text: string, options?: { explicit?: boolean }): string {
  const m = (options?.explicit ? EXPLICIT_LIM_FENCE : LIM_FENCE).exec(text);
  return m ? m[1]!.replace(/\r\n/g, "\n").replace(/\n$/, "") : "";
}

/** 囲みを除いた説明（囲みの前後の空行は一つにまとめる）。 */
export function withoutFence(text: string, options?: { explicit?: boolean }): string {
  return text
    .replace(options?.explicit ? EXPLICIT_LIM_FENCE : LIM_FENCE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const KIND_NAMES: Record<LineKind, string> = { command: "コマンドの行", label: "ラベル", comment: "コメント", empty: "空行", option: "選択肢の行", dialogue: "台詞", prose: "地の文" };

/**
 * 校正の案が行の作りを保っているか。行数と行順は同じ、コマンド・ラベル・コメント・空行・選択肢の行は一字も変えず、
 * 台詞は話者を変えず、本文の中のコマンド・クリック待ちなどは同じ並びのまま。直した所を一つずつ文にして返す（無ければ空）。
 */
export function checkProofread(original: string, revised: string, speakers: readonly string[]): string[] {
  const a = original.split("\n");
  const b = revised.split("\n");
  if (a.length !== b.length) return [`行数が ${a.length} 行から ${b.length} 行に変わっています`];
  const errors: string[] = [];
  a.forEach((line, i) => {
    const kind = lineKind(line, speakers);
    const next = b[i]!;
    const n = i + 1;
    if (!isText(kind)) {
      if (line !== next) errors.push(`${n} 行目（${KIND_NAMES[kind]}）が変わっています`);
      return;
    }
    if (kind === "dialogue" && speakerOf(line, speakers) !== speakerOf(next, speakers)) errors.push(`${n} 行目の話者が変わっています`);
    else if (!isText(lineKind(next, speakers))) errors.push(`${n} 行目が本文でなくなっています`);
    else if (JSON.stringify(flowMarks(line)) !== JSON.stringify(flowMarks(next))) errors.push(`${n} 行目の本文の中のコマンド、クリック待ちなどが変わっています`);
  });
  return errors;
}

/** 膨らませた案が、もとのコマンド・ラベル・コメント・選択肢の行と、本文の中の印を、同じ順で残しているか。 */
export function checkExpansion(original: string, revised: string, speakers: readonly string[]): string[] {
  const a = original.split("\n");
  const b = revised.split("\n");
  const errors: string[] = [];
  let at = 0;
  for (const line of a) {
    const kind = lineKind(line, speakers);
    if (isText(kind) || kind === "empty") continue;
    const found = b.indexOf(line, at);
    if (found < 0) errors.push(`もとの行が残っていません: ${line}`);
    else at = found + 1;
  }
  const before = a.flatMap((l) => (isText(lineKind(l, speakers)) ? flowMarks(l) : []));
  const after = b.flatMap(flowMarks);
  at = 0;
  for (const mark of before) {
    const found = after.indexOf(mark, at);
    if (found < 0) errors.push(`本文の中の ${mark} が残っていません`);
    else at = found + 1;
  }
  return errors;
}

/** 素材のファイル名らしいもの。 */
const ASSET_FILE = /[\w./-]+\.(?:png|jpe?g|webp|avif|gif|svg|mp3|ogg|opus|m4a|wav|flac|mp4|webm)\b/gi;

/**
 * 案のチェック（反映する前に見せる注意）。話者として登録していない名前の台詞の形、プロジェクトにないコマンド、素材にないファイル名。
 * commands はプロジェクトで使えるコマンドの名前（空なら調べない）、assets は素材のファイル（種類/パス）。
 * 素材は、コマンドの行と本文の中のコマンド {@…}、画像 {img …} だけを調べる（地の文の中の言葉は素材として読まない）。
 */
export function lintProposal(lim: string, speakers: readonly string[], commands: ReadonlySet<string>, assets: ReadonlySet<string>): { line: number; message: string }[] {
  const out: { line: number; message: string }[] = [];
  const known = (file: string) => [...assets].some((a) => a.endsWith(`/${file}`) || a === file);
  lim.split("\n").forEach((line, i) => {
    const n = i + 1;
    const kind = lineKind(line, speakers);
    if (kind === "prose") {
      const m = /^[ \t]*([^\s「『（(　]{1,12})[「『（(].*[」』）)]$/.exec(line);
      if (m) out.push({ line: n, message: `話者に登録していない名前の台詞の形です: ${m[1]}` });
    }
    if (kind === "command") {
      const name = /^[ \t]*@([a-z][a-z0-9-]*)/.exec(line)?.[1];
      if (name && commands.size > 0 && !commands.has(name)) out.push({ line: n, message: `コマンドにありません: @${name}` });
    }
    const places = kind === "command" ? [line] : (line.match(/(?<!\\)\{(?:@|img )[^}]*\}/g) ?? []);
    if (assets.size === 0) return;
    for (const place of places) for (const file of place.match(ASSET_FILE) ?? []) if (!known(file)) out.push({ line: n, message: `素材にないファイルです: ${file}` });
  });
  return out;
}

/**
 * 構造化した答え（JSON）を読む。エージェントが答えの項目をいくつか出すと JSON が `}{` で続くことがあるので、
 * 文字列の中の括弧を数えずに独立した JSON を拾い、最後のものを使う。
 */
export function safeJson(text: string): unknown {
  const source = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  try {
    return JSON.parse(source);
  } catch {
    const docs: unknown[] = [];
    let start = -1;
    let depth = 0;
    let quote = "";
    let escaped = false;
    for (let i = 0; i < source.length; i++) {
      const c = source[i]!;
      if (quote) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === quote) quote = "";
        continue;
      }
      if (c === '"') {
        quote = c;
        continue;
      }
      if (c === "{") {
        if (depth === 0) start = i;
        depth++;
        continue;
      }
      if (c !== "}" || depth === 0) continue;
      depth--;
      if (depth !== 0 || start < 0) continue;
      try {
        docs.push(JSON.parse(source.slice(start, i + 1)));
      } catch {
        // 読めない JSON は飛ばす
      }
      start = -1;
    }
    return docs.at(-1) ?? null;
  }
}
