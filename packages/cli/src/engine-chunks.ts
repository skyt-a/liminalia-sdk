import { parseAst, type Plugin } from "vite";

/** Rolldown の ModuleInfo のうち、ここで使うもの。 */
interface ModuleInfo {
  isEntry: boolean;
  /** 変換したあとの JS（外のモジュールと、まだ読んでいないものは null）。 */
  code: string | null;
}

interface ChunkingContext {
  getModuleInfo(id: string): ModuleInfo | null;
}

/**
 * 書き出すエンジンの束の分け方。入口（index.html と、始めに await する遊ぶ側の main.ts）のほかの、入口から import でたどれるものを
 * 一つの束（engine/core-<鍵>.js と core-<鍵>.css）にまとめる。標準の命令の描画の部品（@liminalia/std の web/index.ts が import() で読むもの）は、
 * それぞれ別の束のまま残る。
 * まとめないと、Rolldown は入口と部品が共に使うものを細かい束に分ける（数十のファイルになり、CSS も部品の数だけ分かれて並びが変わる）。
 * 入口のほかには始めに await するものが無いので、部品の束が core を読んでも止まらず、CSS は一つのファイルに同じ並びで入る。
 * Rolldown の codeSplitting の組で書く。入口から import でたどれるもの（$initial）のうち、入口と、関数の外で await するものは組に選ばない。
 * ただし core に入るものが import するものは、Rolldown が依存ごと core に入れる（作品のプラグインの "./web" が import する、await するモジュールなど。
 * Rollup の manualChunks で書いていたときも同じ束に入っていた）。
 */
export function engineChunks(): Plugin {
  return {
    name: "liminalia-engine-chunks",
    apply: "build",
    config: () => ({ build: { rolldownOptions: { output: { codeSplitting: { groups: [{ name: coreChunk, tags: ["$initial"] }] } } } } }),
  };
}

/** core の束に入れるものなら "core"。 */
function coreChunk(id: string, ctx: ChunkingContext): string | null {
  const info = ctx.getModuleInfo(id);
  if (!info || info.isEntry || info.code === null) return null;
  let ast: unknown;
  try {
    ast = parseAst(info.code);
  } catch {
    // 読めなければ、await があるものとして core に入れない
    return null;
  }
  return hasTopLevelAwait(ast) ? null : "core";
}

/** 関数の外に await があるか（構文木。関数とクラスのメソッドの中は見ない）。構文木が無ければ、あるものとして core に入れない。 */
export function hasTopLevelAwait(node: unknown): boolean {
  if (node === null || node === undefined) return true;
  const visit = (n: unknown): boolean => {
    if (!n || typeof n !== "object") return false;
    if (Array.isArray(n)) return n.some(visit);
    const type = (n as { type?: unknown }).type;
    if (type === "FunctionDeclaration" || type === "FunctionExpression" || type === "ArrowFunctionExpression") return false;
    if (type === "AwaitExpression") return true;
    if (type === "ForOfStatement" && (n as { await?: unknown }).await === true) return true;
    for (const [key, value] of Object.entries(n)) if (key !== "parent" && value && typeof value === "object" && visit(value)) return true;
    return false;
  };
  return visit(node);
}
