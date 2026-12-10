import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { pluginEntry, resolvePackageDir } from "@liminalia/project";
import { buildPluginTemplate, NEW_PLUGIN_NAME } from "../plugin-templates.ts";
import type { PartWrite, PluginInfo, PluginPart, PluginTemplate } from "../protocol.ts";
import { updateConfigPart } from "./manage-shared.ts";
import { writeAtomic } from "./versions.ts";
import { StudioError, type StudioWorkspace } from "./workspace.ts";

// ---- プラグイン ----

/** 作品のプラグイン（liminalia.json の plugins）と、その中身。 */
export function listPlugins(ws: StudioWorkspace): PluginInfo[] {
  const specs = ws.readConfig().plugins ?? [];
  // 読み込めずに外したプラグインは、上の帯とチェックと同じ理由で出す（Node の生の文を出さない）
  const broken = new Map((ws.project.pluginErrors ?? []).map((e) => [e.spec, e.message]));
  return specs.map((spec) => {
    let dir: string | null = null;
    try {
      dir = resolvePackageDir(ws.project.root, spec);
      if (!existsSync(dir)) throw new Error("フォルダがありません");
      if (!existsSync(join(dir, "package.json"))) throw new Error("package.json がありません");
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string; version?: string; description?: string };
      const entries = (["commands", "web", "import", "studio", "studio-server"] as const).filter((e) => pluginEntry(dir!, e) !== null);
      const commands = Object.entries(ws.commandSources).filter(([, source]) => source === pkg.name).map(([name]) => name).sort();
      const error = broken.get(spec);
      return { spec, name: pkg.name ?? spec, version: pkg.version ?? "", description: pkg.description ?? "", entries, commands, loaded: !error && (ws.project.config.plugins?.includes(spec) ?? false), local: isLocalPlugin(ws, dir), ...(error ? { error } : {}) };
    } catch (e) {
      const error = broken.get(spec) ?? (dir === null ? "パッケージが見つかりません" : e instanceof Error ? e.message : String(e));
      return { spec, name: spec, version: "", description: "", entries: [], commands: [], loaded: false, local: false, error };
    }
  });
}

/**
 * 作品のプラグインの並びを書く。読めないプラグインは書かない。起動し直すと効く。前の内容は変更履歴に残す。
 * baseHash（読んだときの PluginList.hash）を渡したときは、読んだあとにほかで変わっていれば書かずに今の並びを返す。
 */
export function setPlugins(ws: StudioWorkspace, specs: string[], baseHash?: string): PartWrite<string[]> {
  for (const spec of specs) {
    let dir: string;
    try {
      dir = resolvePackageDir(ws.project.root, spec);
    } catch {
      throw new StudioError(400, `プラグイン ${spec} が見つかりません。プロジェクトのフォルダからの相対パス（"./plugins/…"）、プロジェクトの外のフォルダの絶対パス、インストールしたパッケージの名前のどれかを指定します`);
    }
    if (!existsSync(join(dir, "package.json"))) throw new StudioError(400, `プラグイン ${spec} に package.json がありません`);
  }
  if (new Set(specs).size !== specs.length) throw new StudioError(400, "同じプラグインが重複しています");
  const r = updateConfigPart(ws, (raw) => (raw.plugins ?? []) as string[], baseHash, (raw) => {
    if (specs.length === 0) delete raw.plugins;
    else raw.plugins = specs;
  });
  return r;
}

/** 作品のフォルダの中に置いたプラグインか（入れたパッケージ＝node_modules の中のものは書き換えない）。 */
function isLocalPlugin(ws: StudioWorkspace, dir: string): boolean {
  const rel = relative(ws.project.root, dir);
  return !rel.startsWith("..") && !rel.split(sep).includes("node_modules");
}

/** 作品のフォルダの中のプラグインのフォルダ（入れたパッケージなら 400）。 */
export function localPluginDir(ws: StudioWorkspace, spec: string): string {
  if (!(ws.readConfig().plugins ?? []).includes(spec)) throw new StudioError(404, `プラグイン ${spec} はこのプロジェクトにありません`);
  const dir = resolvePackageDir(ws.project.root, spec);
  if (!isLocalPlugin(ws, dir)) throw new StudioError(400, `プラグイン ${spec} はインストールしたパッケージのため、ここでは編集できません`);
  return dir;
}

/** プラグインの名前と説明（package.json の name・description）を書き換える。ほかの項目はそのまま。 */
export function updatePlugin(ws: StudioWorkspace, spec: string, change: { name?: string; description?: string }): void {
  const dir = localPluginDir(ws, spec);
  const path = join(dir, "package.json");
  const pkg = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  if (change.name !== undefined) {
    const name = change.name.trim();
    if (!PACKAGE_NAME.test(name)) throw new StudioError(400, `名前 ${name} は使えません（英小文字、数字、- と、@スコープ/名前の形）`);
    pkg.name = name;
  }
  if (change.description !== undefined) {
    const description = change.description.trim();
    if (description) pkg.description = description;
    else delete pkg.description;
  }
  writeAtomic(path, `${JSON.stringify(pkg, null, 2)}\n`);
}

const PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

/**
 * 新しいプラグインを plugins/<名前> に作り、liminalia.json の plugins の最後に足す（起動し直すと効く）。
 * template が "minigame" のときは、セーブ・巻き戻し・全ルートテスト・録画対応の操作画面ひな形と初期データ（data/<名前>.json）も用意する。
 * language が "en"（英語の制作画面から作るとき）なら、要約、例の文、コメントを英語で書く。
 */
export function createPlugin(
  ws: StudioWorkspace,
  name: string,
  parts: PluginPart[],
  language: "ja" | "en" = "ja",
  template: PluginTemplate = "basic",
): string {
  if (!NEW_PLUGIN_NAME.test(name)) throw new StudioError(400, `名前 ${name} は使えません（英小文字で始め、英小文字、数字、- だけを使います）`);
  const spec = `./plugins/${name}`;
  const dir = join(ws.project.root, "plugins", name);
  if (existsSync(dir)) throw new StudioError(409, `plugins/${name} はすでにあります`);
  const specs = ws.readConfig().plugins ?? [];
  if (specs.includes(spec)) throw new StudioError(409, `${spec} はすでに追加されています`);
  const generated = buildPluginTemplate(name, parts, { english: language === "en", template });
  for (const [file, text] of Object.entries(generated.files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeAtomic(join(dir, file), text);
  }
  if (generated.projectData) {
    const dataPath = join(ws.project.paths.data, generated.projectData.file);
    if (!existsSync(dataPath)) {
      mkdirSync(dirname(dataPath), { recursive: true });
      writeAtomic(dataPath, generated.projectData.content);
    }
  }
  setPlugins(ws, [...specs, spec]);
  return spec;
}
