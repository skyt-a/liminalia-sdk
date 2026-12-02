import { existsSync, statSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";
import { containedPath } from "@liminalia/project/contained-path";

/**
 * 開発サーバーの配る口（/project/scenario、/project/lang、/assets など。vite.config.ts の serve）が、要求の URL から配るファイル。
 * 配らないものは null（次の口へ回す）。
 * - 置き場の外（..）、. で始まる区切り（.ssh、.git、.liminalia などの隠しフォルダと隠しファイル）、NUL と \ を含むもの、読めない % は断る
 * - exts を渡したら、その拡張子のファイルだけ（台本は .lim、訳は .json。クライアントが読むものだけ）
 * - confine を渡したら（制限付き）、リンクをたどった実体のパスが confine（作品のフォルダ）の中のものだけ。制限なしは今までどおり
 *   リンクをたどる（素材のフォルダの中のリンクで作品の外の素材を置く使い方がある。dev-allow.ts）
 * single なら target そのもの（cast.json）。
 */
export function servedFile(url: string, target: string, o: { single?: boolean; exts?: readonly string[]; confine?: string } = {}): string | null {
  let rel: string;
  try {
    rel = decodeURIComponent(url.split("?")[0]!);
  } catch {
    // 読めない %（%E0%A4%A など）は配らない
    return null;
  }
  if (/[\0\\]/.test(rel) || rel.split("/").some((s) => s.startsWith("."))) return null;
  const file = o.single ? target : normalize(join(target, rel));
  if (!o.single && file !== target && !file.startsWith(target + sep)) return null;
  if (!existsSync(file) || !statSync(file).isFile()) return null;
  if (o.exts && !o.exts.includes(extname(file).toLowerCase())) return null;
  if (o.confine !== undefined && !containedPath(o.confine, file)) return null;
  return file;
}
