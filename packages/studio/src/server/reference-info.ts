import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { ReferenceInfo } from "../protocol.ts";

/**
 * 正本の資料の、種類と大きさ（読み取りだけ。ReferenceInfo は protocol.ts）。
 * フォルダは中のファイルの数と合計の大きさ（隠しファイル、node_modules は数えない。数えるのは MAX_ENTRIES 件まで）。
 * プロジェクトの外を指すもの（記号リンクで出るもの）と、無いものは missing。
 */
const MAX_ENTRIES = 1000;

/** パスが root の中か（記号リンクをたどった先で確かめる）。 */
export function visibleReference(root: string, real: string): boolean {
  const rel = relative(root, real);
  return rel !== "" && !isAbsolute(rel) && rel.split(sep).every((part) => !part.startsWith(".") && part !== "node_modules");
}

export function referenceInfo(root: string, paths: readonly string[]): ReferenceInfo[] {
  let base: string;
  try {
    base = realpathSync(root);
  } catch {
    // プロジェクトのフォルダが読めなければ、どれも無いものとして返す
    return paths.map((path) => ({ path, kind: "missing", size: 0 }));
  }
  return paths.map((path) => {
    try {
      const full = join(root, path);
      const real = realpathSync(full);
      if (!visibleReference(base, real)) return { path, kind: "missing" as const, size: 0 };
      const st = lstatSync(real);
      if (st.isFile()) return { path, kind: "file" as const, size: st.size };
      if (!st.isDirectory()) return { path, kind: "missing" as const, size: 0 };
      let size = 0;
      let count = 0;
      let more = false;
      const walk = (dir: string): void => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          if (more) return;
          if (e.name.startsWith(".") || e.name === "node_modules") continue;
          const p = join(dir, e.name);
          if (e.isDirectory()) walk(p);
          else if (e.isFile()) {
            if (count >= MAX_ENTRIES) {
              more = true;
              return;
            }
            count++;
            size += lstatSync(p).size;
          }
        }
      };
      walk(real);
      return { path, kind: "dir" as const, size, count, ...(more ? { more: true as const } : {}) };
    } catch {
      // 読めない、途中で消えたものは、無いものとして出す
      return { path, kind: "missing" as const, size: 0 };
    }
  });
}
