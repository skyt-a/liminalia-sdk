import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";
import type { Plugin } from "vite";

/**
 * 制作画面の .tsx（Solid 2 の JSX）を DOM の組み立てに変える Vite のプラグイン。開発サーバー（packages/web/vite.config.ts）、
 * スマホ版の組み立て（packages/studio-mobile/scripts/build.ts）、テスト（vitest.config.ts）が使う。
 * - 変換器（@solidjs/compiler）を直接呼ぶ。変換器は JSX だけを書き換え、型は残す。残った型は、このあと Vite（Oxc）が .tsx として落とす（enforce: "pre"）。
 *   公式の @solidjs/vite-plugin は使わない。開発サーバー全体（遊ぶ側のページにも）に診断や Performance の印を差し込み、Solid の export の条件を
 *   すべての環境に足す、アプリを作るための大きなもの（SSR、サーバーの関数など）で、制作画面の .tsx だけを変えたいここには合わない
 * - 変換するのは制作画面（src/client）の .tsx だけ。作品のプラグインやゲームの .tsx には手を出さない
 * - イベントは document へまとめない（delegateEvents: false）。素の DOM の欄と並んでいる間は、途中の stopPropagation で届かなくなるため
 */
// npm 版には制作画面がない。ここで必要なのは JSX を変換する範囲の比較用のパスだけ。
const CLIENT = join(import.meta.dirname, "client") + sep;

/**
 * 開発用の Solid（反応の誤りを知らせる。遅い）を使うか。リポジトリで制作画面を作っているとき（ソースのまま）だけ使い、
 * 配るアプリと npm で入れた lim（制作画面が node_modules の中にある）では本番用にする。LIMINALIA_STUDIO_SOLID_DEV=1/0 で決めてもよい
 */
export function solidDevByDefault(): boolean {
  const env = process.env.LIMINALIA_STUDIO_SOLID_DEV;
  if (env === "1" || env === "0") return env === "1";
  return !normal(CLIENT).includes("/node_modules/");
}

type Transform = (code: string, options: Record<string, unknown>) => { code: string; map?: string | null };
let compiler: Transform | null = null;

/** 変換器（ネイティブの部品）は、制作画面の .tsx を初めて変えるときに読む。ゲームの開発サーバーと書き出しでは読まない。 */
function compile(): Transform {
  compiler ??= (createRequire(import.meta.url)("@solidjs/compiler") as { transform: Transform }).transform;
  return compiler;
}

/** Studio の入口は公開プレイヤーの HTML から辿れないので、遅れて見つかるエディターの依存を先に束ねる。 */
function optimizedStudioDeps(): string[] {
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "../package.json"), "utf8")) as { dependencies: Record<string, string> };
  const editor = Object.keys(pkg.dependencies).filter((name) => name.startsWith("@codemirror/") || name.startsWith("@lezer/"));
  return ["solid-js", "@solidjs/web", ...editor];
}

export function studioSolid(options: { dev?: boolean } = {}): Plugin {
  let dev = options.dev ?? solidDevByDefault();
  return {
    name: "liminalia-studio-solid",
    enforce: "pre",
    config(_config, env) {
      // 組み立て（スマホ版）はいつも本番用
      if (options.dev === undefined && env.command === "build") dev = false;
      return {
        // 同じ Solid を二つ読まない（作品の node_modules にあっても、制作画面と同じものを使う）。本番用なら、開発サーバーでも本番用の版を読む
        resolve: { dedupe: ["solid-js", "@solidjs/web", "@solidjs/signals"], ...(dev || env.command === "build" ? {} : { alias: solidAliases(false) }) },
        optimizeDeps: { include: optimizedStudioDeps() },
        // 制作画面の main.ts が、開発用の Solid の知らせを console.error に出し直すかを決める印
        define: { __LIMINALIA_SOLID_DEV__: JSON.stringify(dev) },
      };
    },
    transform(code, id) {
      const file = id.split("?")[0] ?? id;
      if (!file.endsWith(".tsx") || !normal(file).startsWith(normal(CLIENT))) return null;
      const out = compile()(code, { filename: file, generate: "dom", dev, delegateEvents: false, sourceMap: true });
      return { code: out.code, map: out.map ?? null };
    },
  };
}

/** パスを比べる形にする（Windows は区切りを / にして、ドライブの大文字と小文字をそろえる。Vite の id は / で書く）。 */
function normal(path: string): string {
  const p = path.replaceAll("\\", "/");
  return sep === "\\" || /^[a-zA-Z]:\//.test(p) ? p.toLowerCase() : p;
}

/**
 * テスト（vitest。Node の上で動く）で、Solid のブラウザ用の版を読ませる。何もしなければ Node の決まりでサーバー用の版を読み、
 * DOM を組む所で止まる。Solid のパッケージは Vite を通して読み（server.deps.inline）、互いの import もこの版へ向ける。
 */
/** Solid のパッケージの口ごとに、ブラウザ用の開発用（dev）か本番用の版を指す alias。 */
export function solidAliases(dev: boolean): { find: RegExp; replacement: string }[] {
  const require = createRequire(import.meta.url);
  const alias: { find: RegExp; replacement: string }[] = [];
  for (const name of ["solid-js", "@solidjs/web", "@solidjs/signals"]) {
    // パッケージの入口（Node の決まりで選ばれたもの）から、パッケージのフォルダを探す
    let dir = dirname(require.resolve(name));
    while (!existsSync(join(dir, "package.json")) || JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name !== name) dir = dirname(dir);
    const exports = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).exports as Record<string, unknown>;
    for (const [sub, exp] of Object.entries(exports)) {
      const target = pick(exp, dev ? ["browser", "development", "import", "default"] : ["browser", "import", "default"]);
      if (!target || sub.includes("*")) continue;
      const spec = sub === "." ? name : `${name}/${sub.slice(2)}`;
      alias.push({ find: new RegExp(`^${spec.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$`), replacement: join(dir, target) });
    }
  }
  return alias;
}

/**
 * テスト（vitest。Node の上で動く）で、Solid のブラウザ用の版を読ませる。何もしなければ Node の決まりでサーバー用の版を読み、
 * DOM を組む所で止まる。Solid のパッケージは Vite を通して読み（server.deps.inline）、互いの import もこの版へ向ける。
 */
export function solidTestConfig(): { alias: { find: RegExp; replacement: string }[]; inline: RegExp[] } {
  return { alias: solidAliases(true), inline: [/[\\/]solid-js[\\/]/, /[\\/]@solidjs[\\/]/] };
}

/** package.json の exports の一つの口から、keys の順に条件を選ぶ。 */
function pick(exp: unknown, keys: readonly string[]): string | null {
  if (typeof exp === "string") return exp;
  if (!exp || typeof exp !== "object") return null;
  const e = exp as Record<string, unknown>;
  for (const key of keys) if (key in e) return pick(e[key], keys);
  return null;
}
