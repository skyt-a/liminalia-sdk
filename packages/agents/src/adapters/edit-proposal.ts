import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

/**
 * 承認の出来事に添える編集の提案（画面の「差分を見る」。before と after から画面が差分を作る）。つなぎ方ごとの形をここでそろえる。
 * before と after は各 EDIT_MAX 字まで（収まらなければ出さない）。path は作業コピーからの相対（外なら絶対のまま）。
 */
export const EDIT_MAX = 20_000;

export type EditProposal = { path: string; before: string; after: string };

/** 作業コピーからの相対パス（/ 区切り）。外なら絶対のまま。 */
export function shortPath(cwd: string, path: string): string {
  if (!isAbsolute(path)) return path.split("\\").join("/");
  const rel = relative(cwd, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel.split("\\").join("/") : path;
}

/**
 * 編集の提案。長いものは、前と後で同じ頭と尾の行を落としてから（前後 2 行は残す）収め、それでも長ければ出さない
 * （前と後を別々に切ると、差分と件数が狂う）。
 */
export function proposal(cwd: string, path: string, before: string, after: string): EditProposal | null {
  const p = shortPath(cwd, path);
  if (before.length <= EDIT_MAX && after.length <= EDIT_MAX) return { path: p, before, after };
  const a = before.split("\n");
  const b = after.split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const from = Math.max(0, head - 2);
  const cut = Math.max(0, tail - 2);
  const x = a.slice(from, a.length - cut).join("\n");
  const y = b.slice(from, b.length - cut).join("\n");
  return x.length <= EDIT_MAX && y.length <= EDIT_MAX ? { path: p, before: x, after: y } : null;
}

/** 作業コピーの中のファイルの今の中身（無い、大きすぎる、外なら空）。 */
export function currentText(cwd: string, path: string): string {
  const abs = isAbsolute(path) ? path : join(cwd, path);
  const rel = relative(cwd, abs);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return "";
  try {
    if (!existsSync(abs) || statSync(abs).size > EDIT_MAX * 4) return "";
    return readFileSync(abs, "utf8");
  } catch {
    // 読めないファイル（権限、文字でない）は、空のファイルからの差分として出す
    return "";
  }
}

/**
 * 一つのファイルの unified diff（Codex の fileChange の diff）を、変わった所の前と後に直す（まとまりの間の行は省く）。
 * まとまりの見出し（@@）が無い文は、足したファイルの中身として読む。
 */
export function unifiedToPair(diff: string): { before: string; after: string } {
  const lines = diff.split("\n");
  if (!lines.some((l) => l.startsWith("@@"))) return { before: "", after: diff };
  const before: string[] = [];
  const after: string[] = [];
  let inHunk = false;
  for (const l of lines) {
    if (l.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk || l.startsWith("\\")) continue;
    if (l.startsWith("+")) after.push(l.slice(1));
    else if (l.startsWith("-")) before.push(l.slice(1));
    else {
      before.push(l.slice(1));
      after.push(l.slice(1));
    }
  }
  return { before: before.join("\n"), after: after.join("\n") };
}
