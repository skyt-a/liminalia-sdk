import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadProject } from "@liminalia/project";

/**
 * 制作画面に足すプラグインの入口（仮想モジュール virtual:liminalia/studio。packages/web/vite.config.ts の studioModule）は、
 * それぞれの入口に、パッケージの名前（package.json の name）を付けて渡す。制作画面は、公式プラグイン「AI 相談」（liminalia-ai）を
 * 本体の AI と重ねて出さないために、プラグインの名前や欄の id ではなく、このパッケージ名で見分ける（studio/src/client/model/legacy-ai-plugin.ts）。
 */
const TEMPLATE = resolve(import.meta.dirname, "../../../templates/default");
let dir: string;

/** 作品のフォルダの中に、制作画面の入口だけを持つプラグインを置く（package.json が無ければ name は書かない）。 */
function plugin(folder: string, pkg: object | null): string {
  const root = join(dir, "plugins", folder);
  mkdirSync(join(root, "src"), { recursive: true });
  if (pkg) writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", exports: { "./studio": "./src/studio.ts" }, ...pkg }));
  writeFileSync(join(root, "src/studio.ts"), `export default { name: ${JSON.stringify(folder)} };\n`);
  return root;
}

function setPlugins(plugins: string[]): void {
  const path = join(dir, "liminalia.json");
  const config = JSON.parse(readFileSync(path, "utf8")) as object;
  writeFileSync(path, JSON.stringify({ ...config, plugins }));
}

async function studioModuleText(skipBroken = false): Promise<string> {
  process.env.LIMINALIA_PROJECT = dir;
  const { studioModule } = await import("../../web/vite.config.ts");
  const project = loadProject(dir, { skipBrokenPlugins: skipBroken });
  const mod = studioModule(project);
  return (mod.load as (id: string) => string | null)("\0virtual:liminalia/studio") ?? "";
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "liminalia-studio-module-"));
  cpSync(TEMPLATE, dir, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("制作画面の入口に付けるパッケージの名前", () => {
  it("入口ごとに package.json の name を付ける", async () => {
    const ai = plugin("ai", { name: "liminalia-ai" });
    const notes = plugin("notes", { name: "@me/notes" });
    setPlugins(["./plugins/ai", "./plugins/notes"]);
    const text = await studioModuleText();
    expect(text).toContain(join(ai, "src/studio.ts"));
    expect(text).toContain(join(notes, "src/studio.ts"));
    const exported = /export const studioPlugins = \[(.*)\];/.exec(text)?.[1] ?? "";
    expect(exported).toMatch(/tagged\(s\d+, "liminalia-ai"\)/);
    expect(exported).toMatch(/tagged\(s\d+, "@me\/notes"\)/);
  });

  it("package.json が読めない、name が無いプラグインには付けない（null）", async () => {
    plugin("nameless", { description: "name を書いていない" });
    setPlugins(["./plugins/nameless"]);
    // package.json に exports だけがあり name が無い。読み込めるが、パッケージ名は無い
    const text = await studioModuleText();
    expect(/export const studioPlugins = \[(.*)\];/.exec(text)?.[1]).toMatch(/tagged\(s\d+, null\)/);
  });

  it("読み込めないプラグインを抜いて開くときも、付ける名前は入口と同じ並びで、抜けた分は空のまま渡す（filter で落ちる）", async () => {
    plugin("ai", { name: "liminalia-ai" });
    setPlugins(["./plugins/ai"]);
    const text = await studioModuleText(true);
    expect(text).toContain("tryImport");
    expect(text).toMatch(/export const studioPlugins = \[tagged\(s\d+, "liminalia-ai"\)\]\.filter\(Boolean\);/);
  });

  it("付ける関数は、空（読み込めなかった入口）と名前の無いときはそのまま返し、名前があるときは入口の写しに packageName を足す", async () => {
    plugin("ai", { name: "liminalia-ai" });
    setPlugins(["./plugins/ai"]);
    const text = await studioModuleText();
    const body = /const tagged = ([^\n]+);/.exec(text)?.[1];
    expect(body).toBeDefined();
    const tagged = new Function(`return ${body}`)() as (plugin: unknown, name: string | null) => unknown;
    const original = { name: "ai", panes: [1] };
    expect(tagged(undefined, "liminalia-ai")).toBeUndefined();
    expect(tagged(original, null)).toBe(original);
    const out = tagged(original, "liminalia-ai") as { name: string; panes: number[]; packageName: string };
    expect(out).toEqual({ name: "ai", panes: [1], packageName: "liminalia-ai" });
    expect(out).not.toBe(original);
    expect("packageName" in original).toBe(false);
  });
});
