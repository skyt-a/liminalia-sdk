/**
 * 行単位の差分。両方に一度ずつだけ現れる行を目印に並べ（patience diff）、目印のあいだは小さければ LCS で詰める。
 * 三方向の合わせ直しと、ディスクの内容をエディタに当てるとき（カーソルを保つため、変わった行だけを置き換える）に使う。
 */

/** 変わった範囲。a の [aStart, aEnd) が b の [bStart, bEnd) になった。 */
export interface Hunk {
  aStart: number;
  aEnd: number;
  bStart: number;
  bEnd: number;
}

/** LCS の表を作ってよい大きさ（行数の積）。これを超える目印のない範囲は丸ごと置き換えとみなす。 */
const DP_LIMIT = 250_000;

/** 一致する行の組（a の添字, b の添字）を、どちらも増える順に返す。 */
export function matchLines(a: readonly string[], b: readonly string[]): [number, number][] {
  const out: [number, number][] = [];
  match(a, 0, a.length, b, 0, b.length, out);
  return out;
}

function match(a: readonly string[], a0: number, a1: number, b: readonly string[], b0: number, b1: number, out: [number, number][]): void {
  // 先頭と末尾の共通部分。
  while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) out.push([a0++, b0++]);
  const tail: [number, number][] = [];
  while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) tail.push([--a1, --b1]);
  if (a0 < a1 && b0 < b1) {
    const anchors = uniqueAnchors(a, a0, a1, b, b0, b1);
    if (anchors.length > 0) {
      let pa = a0;
      let pb = b0;
      for (const [i, j] of anchors) {
        match(a, pa, i, b, pb, j, out);
        out.push([i, j]);
        pa = i + 1;
        pb = j + 1;
      }
      match(a, pa, a1, b, pb, b1, out);
    } else if ((a1 - a0) * (b1 - b0) <= DP_LIMIT) {
      lcs(a, a0, a1, b, b0, b1, out);
    }
  }
  for (let k = tail.length - 1; k >= 0; k--) out.push(tail[k]!);
}

/** 範囲の中で両方に一度ずつだけ出る行を、順序を保つ最長の並び（LIS）にして返す。 */
function uniqueAnchors(a: readonly string[], a0: number, a1: number, b: readonly string[], b0: number, b1: number): [number, number][] {
  const count = new Map<string, { a: number; b: number; ai: number; bi: number }>();
  for (let i = a0; i < a1; i++) {
    const c = count.get(a[i]!) ?? { a: 0, b: 0, ai: -1, bi: -1 };
    c.a++;
    c.ai = i;
    count.set(a[i]!, c);
  }
  for (let j = b0; j < b1; j++) {
    const c = count.get(b[j]!);
    if (!c) continue;
    c.b++;
    c.bi = j;
  }
  const pairs: [number, number][] = [];
  for (const c of count.values()) if (c.a === 1 && c.b === 1) pairs.push([c.ai, c.bi]);
  pairs.sort((x, y) => x[0] - y[0]);
  // b の添字の最長増加部分列。
  const tails: number[] = [];
  const prev: number[] = new Array(pairs.length).fill(-1);
  for (let k = 0; k < pairs.length; k++) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]!]![1] < pairs[k]![1]) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[k] = tails[lo - 1]!;
    tails[lo] = k;
  }
  const seq: [number, number][] = [];
  for (let k = tails.length > 0 ? tails.at(-1)! : -1; k >= 0; k = prev[k]!) seq.push(pairs[k]!);
  return seq.reverse();
}

function lcs(a: readonly string[], a0: number, a1: number, b: readonly string[], b0: number, b1: number, out: [number, number][]): void {
  const n = a1 - a0;
  const m = b1 - b0;
  const t = new Uint32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      t[i * (m + 1) + j] = a[a0 + i] === b[b0 + j] ? t[(i + 1) * (m + 1) + j + 1]! + 1 : Math.max(t[(i + 1) * (m + 1) + j]!, t[i * (m + 1) + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[a0 + i] === b[b0 + j]) {
      out.push([a0 + i, b0 + j]);
      i++;
      j++;
    } else if (t[(i + 1) * (m + 1) + j]! >= t[i * (m + 1) + j + 1]!) i++;
    else j++;
  }
}

/** 一致の組から、変わった範囲を作る。 */
export function hunks(a: readonly string[], b: readonly string[]): Hunk[] {
  const out: Hunk[] = [];
  let pa = 0;
  let pb = 0;
  for (const [i, j] of [...matchLines(a, b), [a.length, b.length] as [number, number]]) {
    if (i > pa || j > pb) out.push({ aStart: pa, aEnd: i, bStart: pb, bEnd: j });
    pa = i + 1;
    pb = j + 1;
  }
  return out;
}

/** a を b にする最小限の置き換え（文字の位置）。エディタに当てるときに使う。 */
export function textChanges(a: string, b: string): { from: number; to: number; insert: string }[] {
  if (a === b) return [];
  const al = a.split("\n");
  const bl = b.split("\n");
  // 行の頭の位置。
  const starts = new Array<number>(al.length + 1);
  starts[0] = 0;
  for (let i = 0; i < al.length; i++) starts[i + 1] = starts[i]! + al[i]!.length + 1;
  const out: { from: number; to: number; insert: string }[] = [];
  for (const h of hunks(al, bl)) {
    const inserted = bl.slice(h.bStart, h.bEnd);
    if (h.aStart === h.aEnd) {
      // 挿入だけ。行の頭に「行＋改行」を入れる（末尾なら改行＋行）。
      if (h.aStart < al.length) out.push({ from: starts[h.aStart]!, to: starts[h.aStart]!, insert: inserted.map((l) => `${l}\n`).join("") });
      else out.push({ from: a.length, to: a.length, insert: inserted.map((l) => `\n${l}`).join("") });
    } else if (h.bStart === h.bEnd) {
      // 削除だけ。
      if (h.aEnd < al.length) out.push({ from: starts[h.aStart]!, to: starts[h.aEnd]!, insert: "" });
      else out.push({ from: Math.max(0, starts[h.aStart]! - 1), to: a.length, insert: "" });
    } else {
      out.push({ from: starts[h.aStart]!, to: starts[h.aEnd]! - 1, insert: inserted.join("\n") });
    }
  }
  return out;
}
