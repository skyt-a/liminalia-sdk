import type { PlanScope } from "@liminalia/editor/agent-types";
import { hunks } from "@liminalia/editor/line-diff";
import { merge3, mergedText } from "@liminalia/editor/merge3";
import { scopeRanges } from "@liminalia/editor/plan";

/**
 * 計画の子の結果を、一つの変更セットにまとめる（docs/design/ai-mode.md 第 10 章 1）。作者の今の台本を起点に、子の変更を番号の順に重ねる。
 * 子ごとに、その子が作業コピーを作ったときの中身（base）と比べた変更だけを、三者マージで重ねる。担当が重ならなければ、ぶつからない。
 * - 一つの子が一つのファイルでもぶつかったら、その子は一つも重ねない（半分だけ入るのを避ける。作者が子ごとに確認して反映する）。
 * - 同じ位置への挿入どうし（隣り合う担当の境目に、それぞれが行を足した）は、番号の順に両方を残す。
 * - 消したファイルは、まとめられない（ぶつかったものとして出す）。
 * - 担当の外を変えた行は、数えて知らせる（まとめるのは止めない）。
 */

export interface ChildResult {
  /** 子の仕事の番号（重ねる順）。 */
  job: number;
  scope: PlanScope;
  /** 子の作業コピーを作ったときの中身（相対パス → 文字）。 */
  base: ReadonlyMap<string, string>;
  /** 子の作業コピーの、変わったファイルの今の中身（相対パス → 文字。消したファイルは null）。 */
  files: ReadonlyMap<string, string | null>;
}

export interface MergeOutcome {
  /** まとめた結果の、変わったファイル（相対パス → 文字）。 */
  files: Map<string, string>;
  /** 重ねた子の番号。 */
  merged: number[];
  /** ぶつかって、重ねなかった子と、そのファイル。 */
  conflicts: { path: string; job: number }[];
  /** 担当の外を変えた行（子、ファイル、行の数）。 */
  outside: { job: number; path: string; lines: number }[];
}

/** 一つのファイルの三者マージ（base が無いのは、子が新しく作ったファイル）。まとめられなければ null。 */
function mergeFile(base: string | null, mine: string | null, theirs: string | null): string | null {
  if (theirs === null) return null;
  if (base === null) return mine === null || mine === theirs ? theirs : null;
  if (mine === null) return null;
  if (mine === base) return theirs;
  if (mine === theirs) return mine;
  const m = merge3(base, mine, theirs);
  if (m.clean) return mergedText(m);
  // 同じ位置への挿入どうし（base に当たる行が無い）だけがぶつかったときは、両方を残す
  if (m.chunks.every((c) => c.kind === "same" || c.base.length === 0)) return mergedText(m, m.chunks.flatMap((c) => (c.kind === "conflict" ? ["both" as const] : [])));
  return null;
}

/** 子が変えた行のうち、担当の外にあるものの数。担当のファイルでなければ、変えた行のすべて。 */
function outsideLines(base: string, theirs: string, inScope: [number, number][] | null): number {
  const b = base.split("\n");
  const t = theirs.split("\n");
  let n = 0;
  for (const h of hunks(b, t)) {
    const size = Math.max(h.aEnd - h.aStart, h.bEnd - h.bStart);
    const inside = inScope?.some(([from, to]) => (h.aStart === h.aEnd ? from - 1 <= h.aStart && h.aStart <= to : from - 1 <= h.aStart && h.aEnd <= to));
    if (!inside) n += size;
  }
  return n;
}

/**
 * current は作者の今のファイルの中身（無ければ null）。scenario は台本のフォルダ（作品からの相対）。
 * 子は番号の順に重ねる（先の子の結果の上に、次の子の変更を重ねる）。
 */
export function mergeChildren(current: (path: string) => string | null, children: readonly ChildResult[], scenario: string): MergeOutcome {
  const out: MergeOutcome = { files: new Map(), merged: [], conflicts: [], outside: [] };
  for (const child of [...children].sort((a, b) => a.job - b.job)) {
    const staged = new Map<string, string>();
    let clash = false;
    for (const [path, theirs] of child.files) {
      const base = child.base.get(path) ?? null;
      const mine = out.files.get(path) ?? current(path);
      const merged = mergeFile(base, mine, theirs);
      if (merged === null) {
        out.conflicts.push({ path, job: child.job });
        clash = true;
        continue;
      }
      staged.set(path, merged);
      if (theirs !== null && base !== null) {
        const own = path === `${scenario}/${child.scope.file}.lim`;
        const lines = outsideLines(base, theirs, own ? scopeRanges(base, child.scope) : null);
        if (lines > 0) out.outside.push({ job: child.job, path, lines });
      } else if (theirs !== null && !(path === `${scenario}/${child.scope.file}.lim`)) out.outside.push({ job: child.job, path, lines: theirs.split("\n").length });
    }
    if (clash) continue;
    for (const [path, text] of staged) out.files.set(path, text);
    out.merged.push(child.job);
  }
  return out;
}
