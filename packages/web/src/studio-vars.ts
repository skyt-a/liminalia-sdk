import { FORBIDDEN_PROPERTIES, VARIABLE_PATH } from "@liminalia/lang";
import type { SaveData, Value } from "@liminalia/runtime";

/**
 * 制作画面のプレビュー（`?studio=1`）で、動いている実行器の変数の値を変える（stage-set-var）。main.ts の connectStudio だけが使うので、書き出しには入らない。
 * ファイルや初期値には書かない。値を入れた行として知らせない（`Runtime.setVariable` を通さず、onAssign を呼ばない）。
 * 各スコープはプレビューの実行器に属する。別のスナップショットを開くときは実行器ごと捨てる。
 */

/** 実行器のうち、ここで使うところ。 */
export interface VariableScopes {
  state: { game: Record<string, Value>; temp: Record<string, Value> };
  system: Record<string, Value>;
}

function scopeOf(rt: VariableScopes, name: string): Record<string, Value> | null {
  return name === "game" ? rt.state.game : name === "temp" ? rt.state.temp : name === "system" ? rt.system : null;
}

function read(root: Record<string, Value>, keys: readonly string[]): Value | undefined {
  let at: Value | undefined = root;
  for (const key of keys) {
    if (at === null || typeof at !== "object") return undefined;
    at = (at as Record<string, Value>)[key];
  }
  return at;
}

function write(root: Record<string, Value>, keys: readonly string[], value: Value | undefined): void {
  let at = root;
  for (const key of keys.slice(0, -1)) {
    const next = at[key];
    at = (next !== null && typeof next === "object" ? next : (at[key] = {})) as Record<string, Value>;
  }
  const last = keys.at(-1)!;
  if (value === undefined) delete at[last];
  else at[last] = value;
}

export class StageVariables {
  /** ページ途中で変えた変数は、ページの頭のセーブにも足す。 */
  private readonly edited = new Set<string>();

  /** 値を入れる。入れられないパスなら理由を返す。 */
  set(rt: VariableScopes, path: string, value: Value): string | null {
    if (!VARIABLE_PATH.test(path)) return `bad-path: ${path}`;
    const [scope = "", ...keys] = path.split(".");
    if (keys.some((k) => FORBIDDEN_PROPERTIES.has(k))) return `bad-path: ${path}`;
    const root = scopeOf(rt, scope);
    if (!root) return `bad-path: ${path}`;
    this.edited.add(path);
    write(root, keys, value);
    return null;
  }

  patch(rt: VariableScopes, save: SaveData): SaveData {
    if (this.edited.size === 0) return save;
    const out = structuredClone(save);
    for (const path of this.edited) {
      const [scope, ...keys] = path.split(".") as ["game" | "system" | "temp", ...string[]];
      write(out[scope] ??= {}, keys, structuredClone(read(scopeOf(rt, scope)!, keys)));
    }
    return out;
  }
}
