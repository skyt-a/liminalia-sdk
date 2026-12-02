import { hunks, type Hunk } from "./line-diff.ts";

/**
 * 行単位の三方向の合わせ直し。base（編集を始めたときの内容）から、ours（ここで書いたもの）と
 * theirs（ほかで書き換えられたもの）がそれぞれ変わったとき、重ならない変更は両方とも取り込み、
 * 重なった変更は conflict として両方を返す（画面で選ばせる）。両方が同じ変更をしたなら一つにする。
 */

/** label は重なった項目の名前（行でない合わせ直し。訳や設定。merge-json.ts）。 */
export type MergeChunk = { kind: "same"; lines: string[] } | { kind: "conflict"; base: string[]; ours: string[]; theirs: string[]; label?: string };

export interface MergeResult {
  /** 重なった変更が無いか。 */
  clean: boolean;
  chunks: MergeChunk[];
}

interface SideHunk extends Hunk {
  side: "ours" | "theirs";
}

/** 二つの変更が base の上で重なるか。挿入どうしが同じ位置なら重なる。 */
function overlaps(x: Hunk, y: Hunk): boolean {
  if (x.aStart === y.aStart) return true;
  const xEmpty = x.aStart === x.aEnd;
  const yEmpty = y.aStart === y.aEnd;
  if (xEmpty && !yEmpty) return y.aStart < x.aStart && x.aStart < y.aEnd;
  if (yEmpty && !xEmpty) return x.aStart < y.aStart && y.aStart < x.aEnd;
  return Math.max(x.aStart, y.aStart) < Math.min(x.aEnd, y.aEnd);
}

/** side の変更を当てたときの、base の [from, to) に当たる行。 */
function apply(base: readonly string[], side: readonly string[], list: readonly SideHunk[], from: number, to: number): string[] {
  const out: string[] = [];
  let at = from;
  for (const h of list) {
    out.push(...base.slice(at, h.aStart));
    out.push(...side.slice(h.bStart, h.bEnd));
    at = h.aEnd;
  }
  out.push(...base.slice(at, to));
  return out;
}

/**
 * base から theirs への変更（`hunks(base, theirs)` の並び。添字は 0 から）のうち、take に入る添字のものだけを base に当てた文。
 * 差分のまとまりを選んで一部だけ取り込むときに使う（範囲の外の添字は無視する）。すべて選べば theirs、何も選ばなければ base と同じ。
 */
export function applyHunks(base: string, theirs: string, take: Iterable<number>): string {
  const b = base.split("\n");
  const t = theirs.split("\n");
  const want = new Set(take);
  const list = hunks(b, t)
    .filter((_, i) => want.has(i))
    .map((h) => ({ ...h, side: "theirs" as const }));
  return apply(b, t, list, 0, b.length).join("\n");
}

export function merge3(base: string, ours: string, theirs: string): MergeResult {
  const b = base.split("\n");
  const o = ours.split("\n");
  const t = theirs.split("\n");
  const all: SideHunk[] = [...hunks(b, o).map((h) => ({ ...h, side: "ours" as const })), ...hunks(b, t).map((h) => ({ ...h, side: "theirs" as const }))].sort(
    (x, y) => x.aStart - y.aStart || x.aEnd - y.aEnd,
  );

  const chunks: MergeChunk[] = [];
  const pushSame = (lines: string[]) => {
    if (lines.length === 0) return;
    const last = chunks.at(-1);
    if (last?.kind === "same") last.lines.push(...lines);
    else chunks.push({ kind: "same", lines });
  };

  let at = 0;
  let clean = true;
  let k = 0;
  while (k < all.length) {
    // 重なり合う変更をひとまとまりにする。
    const group = [all[k]!];
    let start = all[k]!.aStart;
    let end = all[k]!.aEnd;
    k++;
    while (k < all.length && group.some((g) => overlaps(g, all[k]!))) {
      start = Math.min(start, all[k]!.aStart);
      end = Math.max(end, all[k]!.aEnd);
      group.push(all[k]!);
      k++;
    }
    pushSame(b.slice(at, start));
    const mine = group.filter((g) => g.side === "ours");
    const other = group.filter((g) => g.side === "theirs");
    const oursLines = apply(b, o, mine, start, end);
    const theirsLines = apply(b, t, other, start, end);
    if (mine.length === 0) pushSame(theirsLines);
    else if (other.length === 0) pushSame(oursLines);
    else if (oursLines.join("\n") === theirsLines.join("\n")) pushSame(oursLines);
    else {
      clean = false;
      chunks.push({ kind: "conflict", base: b.slice(start, end), ours: oursLines, theirs: theirsLines });
    }
    at = end;
  }
  pushSame(b.slice(at));
  return { clean, chunks };
}

/** 衝突の選び方。manual は手で書いた行の並び（両方の直しを合わせたいとき）。 */
export type Resolution = "ours" | "theirs" | "both" | { manual: string[] };

/** 合わせ直しの結果を文字列にする。conflict は resolutions の順に選んだ側を使う（足りなければ ours）。 */
export function mergedText(result: MergeResult, resolutions: readonly Resolution[] = []): string {
  const lines: string[] = [];
  let n = 0;
  for (const c of result.chunks) {
    if (c.kind === "same") {
      lines.push(...c.lines);
      continue;
    }
    const r = resolutions[n++] ?? "ours";
    if (typeof r === "object") lines.push(...r.manual);
    else if (r === "ours") lines.push(...c.ours);
    else if (r === "theirs") lines.push(...c.theirs);
    else lines.push(...c.ours, ...c.theirs);
  }
  return lines.join("\n");
}

/** 衝突の前後に添える行の数。 */
const CONTEXT_LINES = 2;

/**
 * index 番目の衝突の前後の行（変わっていない所から CONTEXT_LINES 行ずつ）と、その衝突のあるシーン（前の `# ラベル`。無ければ null）。
 * 手で合わせ直すときに、どこの話かが分かるように添える。
 */
export function conflictContext(result: MergeResult, index: number): { before: string[]; after: string[]; scene: string | null } {
  let n = -1;
  const at = result.chunks.findIndex((c) => c.kind === "conflict" && ++n === index);
  if (at < 0) return { before: [], after: [], scene: null };
  const prev = result.chunks[at - 1];
  const next = result.chunks[at + 1];
  const before = prev?.kind === "same" ? prev.lines.slice(-CONTEXT_LINES) : [];
  const after = next?.kind === "same" ? next.lines.slice(0, CONTEXT_LINES) : [];
  let scene: string | null = null;
  for (const c of result.chunks.slice(0, at)) {
    for (const l of c.kind === "same" ? c.lines : c.ours) {
      const m = /^#\s*([^\s#]\S*)\s*$/.exec(l);
      if (m) scene = m[1]!;
    }
  }
  return { before, after, scene };
}
