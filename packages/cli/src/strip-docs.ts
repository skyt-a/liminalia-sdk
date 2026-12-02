import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { parseAst, transformWithOxc, type Plugin } from "vite";

/**
 * 書き出すエンジン（プレイヤーの束）から、命令の説明文（要約、パラメータの説明、例、探す言葉と、その英語）を外す（lim build）。
 * 説明文は制作画面、VS Code、lim reference、AI の手引きが読むもので、遊ぶ側は読まない（lim check の直し方の例（hint）に
 * example を使うが、書き出したゲームでは画面に出さない）。命令の名前、パラメータの名前と型と既定の値は残す。
 *
 * 外すもの:
 * - 命令の表（@liminalia/lang の registry.ts、registry-play.ts、command-meta.ts と、標準の命令 @liminalia/std の commands/*.ts）:
 *   summary、summaryEn、doc、docEn、example、exampleEn、keywords、keywordsEn の文字列（と文字列の並び。中に式のある `…` も）。
 *   パラメータを作る部品の説明の引数（doc・docEn という名前の引数を持つ部品と、SDK の t.text("説明", …) など）と、
 *   作品のデータの形の見出しを作る部品の見出しの引数（label・labelEn という名前の引数。制作画面のフォームと lim check だけが読む）
 * - 英語の表（registry-en.ts と std の commands/en.ts）: 値の文字列すべてと、export した表（オブジェクト）の中身ごと。
 *   遊ぶ側は英語の説明を読まないので、表は空のオブジェクトにする（withEnglish は表に無い命令をそのまま返す）
 */

const DOC_KEYS = new Set(["summary", "summaryEn", "doc", "docEn", "example", "exampleEn", "keywords", "keywordsEn", "preview"]);
/** SDK の t の部品の、説明の引数の位置（ほかは 0）。 */
const T_DOC_ARG: Record<string, number> = { enum: 1, asset: 1, dataKey: 2 };
/** 部品の引数のうち、外す説明と見出しの名前。 */
const DOC_PARAMS = new Set(["doc", "docEn", "label", "labelEn"]);
const T_NO_DOC = new Set(["required", "skip"]);

interface Node {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null && typeof (v as Node).type === "string";
const isString = (n: unknown): boolean => isNode(n) && ((n.type === "Literal" && typeof n.value === "string") || (n.type === "TemplateLiteral" && (n.expressions as unknown[]).length === 0));
const keyName = (n: Node): string | null => {
  const key = n.key as Node;
  if (n.computed) return null;
  if (key.type === "Identifier") return key.name as string;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  return null;
};

function walk(node: unknown, visit: (n: Node) => void): void {
  if (Array.isArray(node)) {
    for (const n of node) walk(n, visit);
    return;
  }
  if (!isNode(node)) return;
  visit(node);
  for (const [k, v] of Object.entries(node)) if (k !== "type" && k !== "start" && k !== "end" && typeof v === "object" && v !== null) walk(v, visit);
}

/** 文字列（中に式のある `…` も）か文字列の並びなら、空のものに置き換える文。違えば null。 */
function emptied(value: Node): string | null {
  if (isString(value) || value.type === "TemplateLiteral") return '""';
  if (value.type === "ArrayExpression" && (value.elements as unknown[]).length > 0 && (value.elements as unknown[]).every(isString)) return "[]";
  return null;
}

/**
 * JS（TypeScript を外したもの）と、その AST（ESTree。start と end を持つ）から説明文を外した JS を返す。
 * table なら英語の表として、値の文字列をすべて外す。
 */
export function stripDocs(code: string, ast: unknown, table: boolean, imported: ImportedHelpers = () => undefined): string {
  const edits: { start: number; end: number; text: string }[] = [];
  const replace = (n: Node, text: string) => edits.push({ start: n.start, end: n.end, text });
  // 英語の表: export const X = { … } は中身ごと空にする（下の文字列の置き換えより外側なので、こちらが残る）
  if (table && isNode(ast)) {
    for (const st of (ast.body as Node[] | undefined) ?? []) {
      const decl = st.type === "ExportNamedDeclaration" && isNode(st.declaration) ? st.declaration : null;
      if (decl?.type !== "VariableDeclaration") continue;
      for (const d of decl.declarations as Node[]) if (isNode(d.init) && d.init.type === "ObjectExpression") replace(d.init, "{}");
    }
  }
  const helpers = docHelpers(ast, imported).local;
  walk(ast, (n) => {
    if (n.type === "Property" && !n.shorthand) {
      const value = n.value as Node;
      const name = keyName(n);
      if (table || (name !== null && DOC_KEYS.has(name))) {
        const text = emptied(value);
        if (text) replace(value, text);
        // パーツの見本（preview: { lines: […], reset: […] }）
        else if (name === "preview" && value.type === "ObjectExpression") {
          for (const p of value.properties as Node[]) {
            const inner = p.type === "Property" ? emptied(p.value as Node) : null;
            if (inner) replace(p.value as Node, inner);
          }
        }
      }
      return;
    }
    if (table && n.type === "VariableDeclarator" && isNode(n.init) && isString(n.init)) {
      replace(n.init, '""');
      return;
    }
    if (n.type === "CallExpression") {
      const args = n.arguments as Node[];
      for (const i of docArgs(n, helpers)) {
        const arg = args[i];
        if (arg && (isString(arg) || arg.type === "TemplateLiteral")) replace(arg, '""');
      }
    }
  });
  // 重なる置き換え（外側を先に）を除き、後ろから当てる
  edits.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: typeof edits = [];
  for (const e of edits) if (!kept.some((k) => e.start >= k.start && e.end <= k.end)) kept.push(e);
  let out = code;
  for (const e of kept.reverse()) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

/** import の読み込み先（"./registry-play.ts" など）で export した説明の部品。分からなければ undefined。 */
export type ImportedHelpers = (source: string) => ReadonlyMap<string, readonly number[]> | undefined;

/** 呼び出しの引数のうち、説明として外す位置（説明の部品と SDK の t の部品）。 */
function docArgs(call: Node, helpers: ReadonlyMap<string, readonly number[]>): readonly number[] {
  const callee = call.callee as Node;
  if (callee.type === "Identifier") return helpers.get(callee.name as string) ?? [];
  if (callee.type === "MemberExpression" && !callee.computed && (callee.object as Node).type === "Identifier" && (callee.object as Node).name === "t") {
    const method = (callee.property as Node).name as string;
    if (!T_NO_DOC.has(method)) return [T_DOC_ARG[method] ?? 0];
  }
  return [];
}

/**
 * 説明の引数を持つ部品と、その引数の位置。local はこのファイルで呼べる名前（読み込んだ部品は、このファイルでの名前）、exported は export した名前。
 * - doc・docEn・label・labelEn という名前の引数（const duration = (doc, def) => …、function f(doc) {…}）
 * - ほかの説明にしか使わない引数（const targetParams = (what) => ({ name: t.string(`${what}対象の名前`) })。呼ぶ側の "動かす" も説明の切れ端）
 * - ほかのファイルの説明の部品を import したもの（imported が、import の読み込み先ごとに、そこで export した部品を返す）
 */
export function docHelpers(ast: unknown, imported: ImportedHelpers = () => undefined): { local: Map<string, number[]>; exported: Map<string, number[]> } {
  const local = new Map<string, number[]>();
  const fns: { name: string; fn: Node }[] = [];
  const exportedNames = new Map<string, string>();
  walk(ast, (n) => {
    if (n.type === "ImportDeclaration") {
      for (const s of n.specifiers as Node[]) {
        const name = s.type === "ImportSpecifier" ? keyOf(s.imported as Node) : null;
        const at = name === null ? undefined : imported((n.source as Node).value as string)?.get(name);
        if (at) local.set((s.local as Node).name as string, [...at]);
      }
      return;
    }
    if (n.type === "ExportNamedDeclaration" && !n.source) {
      const decl = n.declaration as Node | null;
      if (decl?.type === "FunctionDeclaration" && isNode(decl.id)) exportedNames.set(decl.id.name as string, decl.id.name as string);
      if (decl?.type === "VariableDeclaration") for (const d of decl.declarations as Node[]) if ((d.id as Node).type === "Identifier") exportedNames.set((d.id as Node).name as string, (d.id as Node).name as string);
      for (const s of (n.specifiers as Node[] | undefined) ?? []) if ((s.local as Node).type === "Identifier") exportedNames.set((s.local as Node).name as string, keyOf(s.exported as Node) ?? "");
    }
    const fn = n.type === "VariableDeclarator" && (n.id as Node).type === "Identifier" && isNode(n.init) ? n.init : n.type === "FunctionDeclaration" && isNode(n.id) ? n : null;
    if (!fn || (fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression" && fn.type !== "FunctionDeclaration")) return;
    const name = (n.id as Node).name as string;
    fns.push({ name, fn });
    const at = (fn.params as Node[]).flatMap((p, i) => (DOC_PARAMS.has(paramName(p) ?? "") ? [i] : []));
    if (at.length > 0) local.set(name, at);
  });
  // 説明にしか使わない引数。部品が増えると、それを呼ぶ部品の引数も説明だけになることがあるので、増えなくなるまで繰り返す
  for (let changed = true; changed; ) {
    changed = false;
    for (const { name, fn } of fns) {
      const at = local.get(name) ?? [];
      (fn.params as Node[]).forEach((p, i) => {
        const id = paramName(p);
        if (id === null || at.includes(i) || !onlyInDocs(fn.body, id, local)) return;
        at.push(i);
        local.set(name, at);
        changed = true;
      });
    }
  }
  const exported = new Map<string, number[]>();
  for (const [inner, outer] of exportedNames) {
    const at = local.get(inner);
    if (at && outer) exported.set(outer, at);
  }
  return { local, exported };
}

function paramName(p: Node): string | null {
  const id = p.type === "AssignmentPattern" ? (p.left as Node) : p;
  return id.type === "Identifier" ? (id.name as string) : null;
}

function keyOf(n: Node): string | null {
  return n.type === "Identifier" ? (n.name as string) : n.type === "Literal" && typeof n.value === "string" ? n.value : null;
}

/** body の中で name を一度でも使い、使う所がすべて外す説明の中か（説明の部品の引数か、説明の名前の値）。 */
function onlyInDocs(body: unknown, name: string, helpers: ReadonlyMap<string, readonly number[]>): boolean {
  const docs: { start: number; end: number }[] = [];
  const uses: number[] = [];
  walk(body, (n) => {
    if (n.type === "Identifier" && n.name === name) uses.push(n.start);
    if (n.type === "CallExpression") {
      const args = n.arguments as Node[];
      for (const i of docArgs(n, helpers)) {
        const arg = args[i];
        if (arg && arg.type === "TemplateLiteral") docs.push(arg);
      }
    }
    if (n.type === "Property" && !n.shorthand) {
      const key = keyName(n);
      if (key !== null && DOC_KEYS.has(key) && (n.value as Node).type === "TemplateLiteral") docs.push(n.value as Node);
    }
  });
  return uses.length > 0 && uses.every((u) => docs.some((d) => u >= d.start && u < d.end));
}

/** パッケージのフォルダ（入口のファイルから package.json のあるところまで上る）。 */
function packageDir(name: string): string | null {
  try {
    let dir = dirname(realpathSync(createRequire(import.meta.url).resolve(name)));
    while (!existsSync(join(dir, "package.json"))) {
      const up = dirname(dir);
      if (up === dir) return null;
      dir = up;
    }
    return dir;
  } catch {
    // 見つからなければ外さない（説明文が残るだけで、動きは変わらない）
    return null;
  }
}

/** 説明文を外す Vite のプラグイン（書き出しのときだけ）。 */
export function stripCommandDocs(): Plugin {
  const lang = packageDir("@liminalia/lang");
  const std = packageDir("@liminalia/std/commands");
  const specs = new Set([...(lang ? ["registry.ts", "registry-play.ts", "command-meta.ts"].map((f) => join(lang, "src", f)) : [])]);
  const tables = new Set([...(lang ? [join(lang, "src", "registry-en.ts")] : []), ...(std ? [join(std, "src", "commands", "en.ts")] : [])]);
  const stdCommands = std ? join(std, "src", "commands") + sep : null;
  // ファイルごとの、export した説明の部品（registry.ts が registry-play.ts の soundFilterParam を読むように、ほかのファイルの部品も外すため）
  const exported = new Map<string, Map<string, number[]>>();
  const importedFor = (file: string): ImportedHelpers => (source) => (source.startsWith(".") ? exported.get(resolve(dirname(file), source)) : undefined);
  return {
    name: "liminalia-strip-command-docs",
    apply: "build",
    enforce: "post",
    async buildStart() {
      // 束ねる順は決まらないので、始めにすべてのファイルを読んで部品を集める（部品を読む部品もあるので、増えなくなるまで）
      const files = [...specs, ...(stdCommands ? readdirSync(stdCommands).filter((f) => f.endsWith(".ts")).map((f) => join(stdCommands, f)) : [])].filter((f) => existsSync(f) && !tables.has(f));
      const asts = new Map<string, unknown>();
      for (const f of files) asts.set(f, parseAst((await transformWithOxc(readFileSync(f, "utf8"), f, { lang: "ts" })).code));
      exported.clear();
      for (let changed = true; changed; ) {
        changed = false;
        for (const [f, ast] of asts) {
          const next = docHelpers(ast, importedFor(f)).exported;
          if (JSON.stringify([...next]) !== JSON.stringify([...(exported.get(f) ?? [])])) changed = true;
          exported.set(f, next);
        }
      }
    },
    transform(code, id) {
      const file = id.split("?")[0]!;
      const table = tables.has(file);
      if (!table && !specs.has(file) && !(stdCommands && file.startsWith(stdCommands) && file.endsWith(".ts"))) return null;
      return { code: stripDocs(code, this.parse(code), table, importedFor(file)), map: null };
    },
  };
}

/**
 * 標準の画面のテンプレート（@liminalia/screens の src/*.ts）から、要素の間の字下げと改行を外す（書き出しのときだけ）。
 * 遊ぶ側は、改行を含む空白だけの文字を読むときに捨てる（system/template.ts の sanitize）ので、外しても作る画面は同じ。
 * 書き出したエンジンの大きさのため（docs/design/screen-templates.md）。
 */
export function squeezeScreenTemplates(): Plugin {
  const dir = packageDir("@liminalia/screens");
  const screens = dir ? join(dir, "src") + sep : null;
  return {
    name: "liminalia-squeeze-screen-templates",
    apply: "build",
    enforce: "post",
    transform(code, id) {
      const file = id.split("?")[0]!;
      if (!screens || !file.startsWith(screens) || !file.endsWith(".ts")) return null;
      return { code: squeezeTemplates(code), map: null };
    },
  };
}

/** 要素の間の、改行を含む空白だけを外す（`>` と `<` の間）。文の中の空白（改行を含まないもの）は残す。 */
export function squeezeTemplates(code: string): string {
  return code.replace(/>[ \t]*\n\s*</g, "><");
}
