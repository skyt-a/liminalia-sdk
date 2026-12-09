import { readFileSync, renameSync, writeFileSync } from "node:fs";

/**
 * AI でテストプレイの読書メモ（読者が書きためる手がかりや事実）。読者は書き足す、書き直す、消すができる。
 * 道具（memo-mcp.mjs）を渡せた会話では、頼むたびにメモをファイルへ書き、答えが届いたら読み戻す。渡せない会話では、答えの JSON
 * （memo、memo_edit、memo_drop）で同じことをする。正本はこの帳面で、失敗や中止の回にファイルへ書かれた分は読み戻さずに捨てる。
 */

/** 読書メモの一つ。id は帳面の中の番号（消しても振り直さない）、page は書いたときに読み終えていたページ。 */
export interface ReadMemo {
  id: number;
  page: number;
  text: string;
}

/** 読書メモの書き換えの出来事（記録に残す）。page はそのときに読み終えていたページ、before は書き直す、消す前の中身。 */
export interface ReadMemoEdit {
  op: "add" | "edit" | "remove";
  id: number;
  page: number;
  text?: string;
  before?: string;
}

/** 読書メモの道具の名前（memo-mcp.mjs）。 */
export const MEMO_TOOLS = ["memo_list", "memo_add", "memo_edit", "memo_remove"] as const;
/** 読書メモの道具の MCP の名前。 */
export const MEMO_MCP = "reader_memo";

/** 帳面に置く数の上限（越えたら古いものから捨てる）。一つの字数の上限。 */
const KEEP = 400;
const TEXT_MAX = 200;

const clean = (t: unknown): string => (typeof t === "string" ? t.replace(/\s+/g, " ").trim().slice(0, TEXT_MAX) : "");

export class MemoBook {
  items: ReadMemo[];
  log: ReadMemoEdit[];
  private next: number;

  constructor(items: readonly ReadMemo[] = [], log: readonly ReadMemoEdit[] = []) {
    this.items = items.map((m) => ({ ...m }));
    this.log = log.map((e) => ({ ...e }));
    this.next = Math.max(0, ...this.items.map((m) => m.id), ...this.log.map((e) => e.id)) + 1;
  }

  add(page: number, text: string): void {
    const t = clean(text);
    if (!t) return;
    const m = { id: this.next++, page, text: t };
    this.items.push(m);
    this.log.push({ op: "add", id: m.id, page, text: t });
    this.trim();
  }

  edit(page: number, id: number, text: string): void {
    const t = clean(text);
    const m = this.items.find((x) => x.id === id);
    if (!m || !t || m.text === t) return;
    this.log.push({ op: "edit", id, page, text: t, before: m.text });
    m.text = t;
  }

  remove(page: number, id: number): void {
    const i = this.items.findIndex((x) => x.id === id);
    if (i < 0) return;
    const [m] = this.items.splice(i, 1);
    this.log.push({ op: "remove", id, page, before: m!.text });
  }

  /** 答えの JSON の書き換え（書き足す memo、書き直す memo_edit、消す memo_drop）を当てる。 */
  applyAnswer(page: number, raw: Record<string, unknown>): void {
    for (const t of Array.isArray(raw.memo) ? raw.memo.slice(0, 5) : []) if (typeof t === "string") this.add(page, t);
    for (const e of Array.isArray(raw.memo_edit) ? raw.memo_edit.slice(0, 10) : []) {
      const v = e as Record<string, unknown> | null;
      if (v && typeof v.id === "number" && typeof v.text === "string") this.edit(page, v.id, v.text);
    }
    for (const id of Array.isArray(raw.memo_drop) ? raw.memo_drop.slice(0, 10) : []) if (typeof id === "number") this.remove(page, id);
  }

  /** 道具に渡すファイルを書く（page は、いま読み終えているページ）。 */
  writeFile(path: string, page: number): void {
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ page, next: this.next, memo: this.items, log: [] }));
    renameSync(tmp, path);
  }

  /** 道具が書き換えたファイルを読み戻す（答えが届いた回だけ）。読めなければ何もしない。 */
  readBack(path: string): void {
    let v: { next?: unknown; memo?: unknown; log?: unknown };
    try {
      v = JSON.parse(readFileSync(path, "utf8")) as typeof v;
    } catch {
      // 読めなければ、この回の書き換えは無かったものとする
      return;
    }
    const items = (Array.isArray(v.memo) ? v.memo : []).flatMap((x: unknown) => {
      const m = x as Record<string, unknown> | null;
      const text = clean(m?.text);
      return m && typeof m.id === "number" && typeof m.page === "number" && text ? [{ id: m.id, page: m.page, text }] : [];
    });
    const log = (Array.isArray(v.log) ? v.log : []).flatMap((x: unknown) => {
      const e = x as Record<string, unknown> | null;
      if (!e || (e.op !== "add" && e.op !== "edit" && e.op !== "remove") || typeof e.id !== "number" || typeof e.page !== "number") return [];
      return [{ op: e.op, id: e.id, page: e.page, ...(typeof e.text === "string" ? { text: clean(e.text) } : {}), ...(typeof e.before === "string" ? { before: clean(e.before) } : {}) } as ReadMemoEdit];
    });
    this.items = items;
    this.log.push(...log);
    if (typeof v.next === "number" && v.next > this.next) this.next = v.next;
    this.trim();
  }

  /** 渡す形にする（新しいものから字数の上限まで。古いものを省いたら、そう書く）。無ければ空。 */
  text(max: number, tools = false): string {
    const picked: string[] = [];
    let size = 0;
    for (let i = this.items.length - 1; i >= 0; i--) {
      const m = this.items[i]!;
      const line = `- #${m.id} ［${m.page}］${m.text}`;
      if (size + line.length > max && picked.length > 0) break;
      picked.unshift(line);
      size += line.length + 1;
    }
    if (picked.length === 0) return "";
    const skipped = picked.length < this.items.length ? (tools ? "（新しいものだけ。ほかは memo_list で引けます）" : "（古いものは省きました）") : "";
    return `あなたの読書メモ${skipped}:\n${picked.join("\n")}`;
  }

  private trim(): void {
    if (this.items.length > KEEP) this.items.splice(0, this.items.length - KEEP);
  }
}

/** 書き換えの出来事を page のページまでなぞって、そのときの読書メモを組み立てる（再開するとき、答えの届いた所までに戻す）。 */
export function memoUpto(log: readonly ReadMemoEdit[], page: number): { memo: ReadMemo[]; log: ReadMemoEdit[] } {
  const kept = log.filter((e) => e.page <= page);
  const memo: ReadMemo[] = [];
  for (const e of kept) {
    if (e.op === "add" && e.text !== undefined) {
      memo.push({ id: e.id, page: e.page, text: e.text });
      if (memo.length > KEEP) memo.shift();
    } else if (e.op === "edit" && e.text !== undefined) {
      const m = memo.find((x) => x.id === e.id);
      if (m) m.text = e.text;
    } else if (e.op === "remove") {
      const i = memo.findIndex((x) => x.id === e.id);
      if (i >= 0) memo.splice(i, 1);
    }
  }
  return { memo, log: kept.map((e) => ({ ...e })) };
}
