import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CORE_COMMANDS, type CommandSpec } from "@liminalia/lang";
import { OPTIONAL_STD_COMMANDS, pluginEntry, resolvePackageDir, STD_PLUGIN } from "@liminalia/project";
import { containedPath } from "@liminalia/project/contained-path";
import { guideCommandName, guideImageFiles, parseGuide, RESTART_STEP, type GuideStep, type GuideStepState, type PluginGuide, type PluginGuideResult, type PluginGuideSummary, type ShownCommand, type ShownGuide } from "../plugin-guide.ts";
import { fetchBytes, readCatalog, RELEASES, type CatalogItem } from "./catalog.ts";
import { writeAtomic } from "./versions.ts";
import { StudioError, type StudioWorkspace } from "./workspace.ts";

/**
 * プラグインの「はじめに」（guide/guide.json）を読み、段の状態を決める。
 * - 読む場所: プラグインのフォルダの guide/。入れていない公式のプラグインの詳細は、ローカルの一覧のフォルダか、公開リリースの <id>.guide.json
 * - 完了の印: .liminalia/plugin-guides.json（プラグインの指定 → 終えた段の id）。その人の手元だけで、共同作者には届かない
 * - 自動の確認: 再起動して読み込んだか、シナリオでコマンドを使っているか、ファイルがあるか
 */

export const GUIDE_DIR = "guide";
const GUIDE_FILE = "guide.json";
/** 完了の印の置き場（プロジェクトのフォルダからの相対パス。.liminalia/ はゲームの書き出しに入らない）。 */
export const GUIDE_STATE_FILE = join(".liminalia", "plugin-guides.json");
const IMAGE_MAX = 1536 * 1024;
const GUIDE_BUNDLE_MAX = 8 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = { webp: "image/webp", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg" };
/** ファイルの置き場所の * を広げるときに見るものの数の上限。 */
const GLOB_VISIT_MAX = 4000;

/** プラグインのフォルダの guide.json（無ければ null。形が誤っていれば投げる）。 */
export function readGuideDir(dir: string): PluginGuide | null {
  const file = join(dir, GUIDE_DIR, GUIDE_FILE);
  if (!existsSync(file)) return null;
  return parseGuide(JSON.parse(readFileSync(file, "utf8")));
}

/** コマンドの説明と例（本体の定義の形）。 */
type CommandDoc = Pick<CommandSpec, "summary" | "summaryEn" | "example" | "exampleEn">;

let stdDocs: Promise<Map<string, CommandDoc>> | undefined;

/** 標準のコマンドの定義（任意の機能で切っているものも含めて）。制作画面が読むのと同じ入口を読む。 */
function stdCommandDocs(): Promise<Map<string, CommandDoc>> {
  stdDocs ??= (async () => {
    const entry = pluginEntry(STD_PLUGIN, "commands");
    if (!entry) return new Map<string, CommandDoc>();
    const mod = (await import(pathToFileURL(entry).href)) as { default?: { commands?: readonly (CommandDoc & { name: string })[] } };
    return new Map((mod.default?.commands ?? []).map((c) => [c.name, c] as const));
  })();
  // 読めなかったら、次に頼まれたときに読み直す（失敗は呼んだ側が受ける）
  stdDocs.catch(() => (stdDocs = undefined));
  return stdDocs;
}

function shownCommand(name: string, doc: CommandDoc): ShownCommand {
  return {
    name,
    summary: { ja: doc.summary, en: doc.summaryEn ?? doc.summary },
    ...(doc.example ? { example: doc.example } : {}),
    ...(doc.exampleEn ? { exampleEn: doc.exampleEn } : {}),
  };
}

/**
 * コマンドの表。guide.json に commands があればその並びで（@ の名前の説明と例は定義から埋める）、無ければ names（@ を付けない
 * コマンドの名前）を定義から作る（止める -off は省く）。定義の見つからない @ の名前は出さない。own はプラグインが自分で足すコマンドの定義。
 */
export async function commandTable(guide: PluginGuide, names: readonly string[], own: ReadonlyMap<string, CommandDoc> = new Map()): Promise<ShownCommand[]> {
  // 標準のコマンドの定義が読めなくても、guide.json に書いた説明だけで表を作る
  const std = await stdCommandDocs().catch(() => new Map<string, CommandDoc>());
  const doc = (name: string) => own.get(name) ?? std.get(name) ?? coreDocs.get(name);
  if (guide.commands) {
    return guide.commands.flatMap((c) => {
      const found = c.name.startsWith("@") ? doc(c.name.slice(1)) : undefined;
      if (c.summary) return [{ name: c.name, summary: c.summary, ...(c.example ?? found?.example ? { example: c.example ?? found!.example } : {}), ...(c.exampleEn ?? found?.exampleEn ? { exampleEn: c.exampleEn ?? found!.exampleEn! } : {}) }];
      if (!found) return [];
      const shown = shownCommand(c.name, found);
      return [{ ...shown, ...(c.example ? { example: c.example } : {}), ...(c.exampleEn ? { exampleEn: c.exampleEn } : {}) }];
    });
  }
  return [...new Set(names)].filter((n) => !n.endsWith("-off")).flatMap((n) => {
    const found = doc(n);
    return found ? [shownCommand(`@${n}`, found)] : [];
  });
}

/** 本体に組み込みのコマンド（@achieve など）の定義。 */
const coreDocs = new Map<string, CommandDoc>(CORE_COMMANDS.map((c) => [c.name, c]));

/** プラグインの package.json の liminalia.enables が有効にする標準のコマンドの名前。 */
export function enabledStdCommands(dir: string): string[] {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { liminalia?: { enables?: unknown } };
    const enables = Array.isArray(pkg.liminalia?.enables) ? pkg.liminalia.enables.filter((x): x is string => typeof x === "string") : [];
    return enables.flatMap((f) => OPTIONAL_STD_COMMANDS[f] ?? []);
  } catch {
    // package.json が読めないプラグインは、有効にするコマンドが無いものとして表を作る
    return [];
  }
}

/** プラグインが自分で足すコマンド（今の開発サーバーが読んだもの）の定義。 */
function ownCommands(ws: StudioWorkspace, dir: string): Map<string, CommandDoc> {
  let name: string | undefined;
  try {
    name = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string }).name;
  } catch {
    // package.json が読めなければ、自分で足すコマンドは無いものとする
    return new Map();
  }
  const out = new Map<string, CommandDoc>();
  for (const [command, source] of Object.entries(ws.commandSources)) {
    const spec = ws.commands.get(command);
    if (source === name && spec) out.set(command, spec);
  }
  return out;
}

/** 画像を data: の URL にして渡す形にする。read は guide/ からのパスの中身（無ければ null）。読めない画像は外す。 */
export function shownGuide(guide: PluginGuide, read: (file: string) => Buffer | null, commands: ShownCommand[]): ShownGuide {
  const urls = new Map<string, string>();
  for (const file of guideImageFiles(guide)) {
    const ext = file.slice(file.lastIndexOf(".") + 1).toLowerCase();
    const type = IMAGE_TYPES[ext];
    const bytes = type ? read(file) : null;
    if (bytes && bytes.length <= IMAGE_MAX) urls.set(file, `data:${type};base64,${bytes.toString("base64")}`);
  }
  const { images, features, commands: _, ...rest } = guide;
  return {
    ...rest,
    commands,
    images: (images ?? []).flatMap((im) => {
      const src = urls.get(im.file);
      return src ? [{ src, caption: im.caption }] : [];
    }),
    features: (features ?? []).map((f) => {
      const src = f.image ? urls.get(f.image) : undefined;
      return { title: f.title, body: f.body, ...(src ? { image: src } : {}) };
    }),
  };
}

/** フォルダの guide/ の中のファイルを読む（guide/ の外、リンクの先、無いものは null）。 */
function guideFileReader(dir: string): (file: string) => Buffer | null {
  const base = join(dir, GUIDE_DIR);
  return (file) => {
    const path = join(base, file);
    if (!containedPath(base, path)) return null;
    try {
      const st = lstatSync(path);
      return st.isFile() ? readFileSync(path) : null;
    } catch {
      // 無い画像、読めない画像は出さない（shownGuide が外す）
      return null;
    }
  };
}

/** 作品のプラグインのフォルダ（liminalia.json の plugins にあるものだけ）。 */
function pluginDir(ws: StudioWorkspace, spec: string): string {
  if (!(ws.readConfig().plugins ?? []).includes(spec)) throw new StudioError(404, `プラグイン ${spec} はこのプロジェクトにありません`);
  try {
    return resolvePackageDir(ws.project.root, spec);
  } catch {
    throw new StudioError(404, `プラグイン ${spec} が見つかりません`);
  }
}

// ---- 完了の印 ----

function readMarks(root: string): Record<string, string[]> {
  const file = join(root, GUIDE_STATE_FILE);
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, string[]> = {};
    for (const [spec, ids] of Object.entries(raw)) {
      if (Array.isArray(ids)) out[spec] = ids.filter((id): id is string => typeof id === "string").slice(0, 40);
    }
    return out;
  } catch {
    // 読めなければ何も終えていないことにする（壊れていても制作画面は止めない）
    return {};
  }
}

/** 段の完了の印を付ける・外す。自動の確認で決まる段（再起動、コマンド、ファイル）は付けない。 */
export async function setGuideStep(ws: StudioWorkspace, spec: string, step: string, done: boolean): Promise<PluginGuideResult> {
  const dir = pluginDir(ws, spec);
  const guide = readGuideDir(dir);
  if (!guide) throw new StudioError(404, `プラグイン ${spec} にははじめにがありません`);
  const target = guide.steps.find((s) => s.id === step);
  if (!target) throw new StudioError(404, `はじめにの段 ${step} はありません`);
  if (target.kind === "command" || target.kind === "file") throw new StudioError(400, "この段は自動で確認します");
  const root = ws.project.root;
  const file = join(root, GUIDE_STATE_FILE);
  if (!containedPath(root, file)) throw new StudioError(409, "完了の印の保存先がプロジェクトの外を指しています");
  const marks = readMarks(root);
  const now = new Set(marks[spec] ?? []);
  if (done) now.add(step);
  else now.delete(step);
  if (now.size > 0) marks[spec] = [...now];
  else delete marks[spec];
  writeAtomic(file, `${JSON.stringify(marks, null, 2)}\n`);
  return guideResult(ws, spec, dir, guide);
}

// ---- 自動の確認 ----

/** 置き場所のパスに当たるファイル（* は名前の一部）。プロジェクトの外とリンクの先は数えない。 */
export function matchFiles(root: string, path: string): string[] {
  const segments = path.split("/");
  let dirs = [root];
  let visits = 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const last = i === segments.length - 1;
    const next: string[] = [];
    for (const dir of dirs) {
      if (!seg.includes("*")) {
        next.push(join(dir, seg));
        continue;
      }
      const re = new RegExp(`^${seg.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`);
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        // 読めないフォルダの中は数えない（見つからないものとして確認する）
        continue;
      }
      for (const name of names) {
        if (++visits > GLOB_VISIT_MAX) break;
        if (!name.startsWith(".") && re.test(name)) next.push(join(dir, name));
      }
    }
    dirs = next.filter((p) => {
      if (!containedPath(root, p)) return false;
      try {
        const st = statSync(p);
        return last ? st.isFile() : st.isDirectory();
      } catch {
        // 無いもの、消えたものは数えない
        return false;
      }
    });
    if (dirs.length === 0) return [];
  }
  return dirs;
}

/** シナリオで使っているコマンドの名前（行の頭の @名前）。 */
function usedCommands(ws: StudioWorkspace): Set<string> {
  const used = new Set<string>();
  for (const file of ws.files()) {
    let text: string;
    try {
      text = readFileSync(ws.path(file), "utf8");
    } catch {
      // 読めないシナリオは飛ばす（そのファイルのコマンドは使っていないものとして確認する）
      continue;
    }
    for (const m of text.matchAll(/^[ \t]*@([A-Za-z][\w-]*)/gm)) used.add(m[1]!);
  }
  return used;
}

/** 今の開発サーバーがそのプラグインを読んでいるか（足したばかり、読み込めなかったものは false）。 */
function pluginLoaded(ws: StudioWorkspace, spec: string): boolean {
  if ((ws.project.pluginErrors ?? []).some((e) => e.spec === spec)) return false;
  return ws.project.config.plugins?.includes(spec) ?? false;
}

/** 段の状態（先頭に「再起動して読み込む」を足したもの）。 */
export function guideSteps(ws: StudioWorkspace, spec: string, guide: PluginGuide, used: () => Set<string>): GuideStepState[] {
  const marks = new Set(readMarks(ws.project.root)[spec] ?? []);
  const loaded = pluginLoaded(ws, spec);
  const state = (step: GuideStep): GuideStepState => {
    if (step.kind === "command") {
      const name = guideCommandName(step);
      const ok = !!name && used().has(name);
      return { id: step.id, done: ok, auto: true, status: { kind: "used", ok } };
    }
    if (step.kind === "file") {
      const count = matchFiles(ws.project.root, step.path!).length;
      return { id: step.id, done: count > 0, auto: true, status: { kind: "file", count, glob: step.path!.includes("*") } };
    }
    return { id: step.id, done: marks.has(step.id) };
  };
  return [{ id: RESTART_STEP, done: loaded, auto: true, status: { kind: "loaded", ok: loaded } }, ...guide.steps.map(state)];
}

async function guideResult(ws: StudioWorkspace, spec: string, dir: string, guide: PluginGuide): Promise<PluginGuideResult> {
  let used: Set<string> | undefined;
  const commands = await commandTable(guide, enabledStdCommands(dir), ownCommands(ws, dir));
  return { spec, guide: shownGuide(guide, guideFileReader(dir), commands), steps: guideSteps(ws, spec, guide, () => (used ??= usedCommands(ws))) };
}

/** 作品のプラグインのはじめに（画像を含む）と段の状態。はじめにが無ければ null。 */
export async function pluginGuide(ws: StudioWorkspace, spec: string): Promise<PluginGuideResult | null> {
  const dir = pluginDir(ws, spec);
  const guide = readGuideDir(dir);
  return guide ? guideResult(ws, spec, dir, guide) : null;
}

/** はじめにを持つ作品のプラグインの進み具合（画像は読まない）。読めないはじめには飛ばす。 */
export function guideSummaries(ws: StudioWorkspace): PluginGuideSummary[] {
  let used: Set<string> | undefined;
  const out: PluginGuideSummary[] = [];
  for (const spec of ws.readConfig().plugins ?? []) {
    try {
      const dir = resolvePackageDir(ws.project.root, spec);
      const guide = readGuideDir(dir);
      if (!guide) continue;
      let name = spec;
      let version = "";
      try {
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string; version?: string };
        name = pkg.name ?? spec;
        version = pkg.version ?? "";
      } catch {
        // 名前が読めなければ指定のまま出す
      }
      const steps = guideSteps(ws, spec, guide, () => (used ??= usedCommands(ws)));
      const missing = guide.steps.flatMap((step) => (step.kind === "file" && step.label && !steps.find((s) => s.id === step.id)?.done ? [step.label] : []));
      out.push({ spec, ...(guide.title ? { title: guide.title } : {}), name, version, done: steps.filter((s) => s.done).length, total: steps.length, missing });
    } catch {
      // はじめにが読めないプラグインは、はじめにを出さない（プラグインそのものは一覧に出る）
    }
  }
  return out;
}

/** file の段の「フォルダを開く」で開くフォルダ（無ければ作る）。プロジェクトの外は断る。 */
export function guideFolder(ws: StudioWorkspace, spec: string, step: string): string {
  const guide = readGuideDir(pluginDir(ws, spec));
  const target = guide?.steps.find((s) => s.id === step);
  if (!target || target.kind !== "file") throw new StudioError(404, `はじめにの段 ${step} はありません`);
  const rel = target.folder ?? target.path!.split("/").slice(0, -1).join("/");
  const parts: string[] = [];
  for (const seg of rel.split("/")) {
    if (seg.includes("*")) break;
    if (seg) parts.push(seg);
  }
  const root = ws.project.root;
  const dir = join(root, ...parts);
  if (!containedPath(root, dir)) throw new StudioError(409, "フォルダがプロジェクトの外を指しています");
  mkdirSync(dir, { recursive: true });
  return dir;
}

// ---- 公式のプラグインの詳細 ----

let releaseGuides = new Map<string, Promise<ShownGuide | null>>();

/** 一覧に書いたコマンドのうち、@ で始まるもの（@ を外した名前）。 */
function catalogCommands(item: CatalogItem): string[] {
  return (item.entry.commands ?? []).flatMap((c) => (/^@[A-Za-z][\w-]*$/.test(c) ? [c.slice(1)] : []));
}

/** 公開リリースの <id>.guide.json（{ schemaVersion: 1, guide, files: [{ path, base64 }] }）を、一覧の guideSha256 で確かめて読む。 */
export function parseGuideBundle(bytes: Buffer): { guide: PluginGuide; read: (file: string) => Buffer | null } {
  const raw = JSON.parse(bytes.toString("utf8")) as { schemaVersion?: unknown; guide?: unknown; files?: unknown };
  if (raw?.schemaVersion !== 1 || !Array.isArray(raw.files)) throw new Error("Invalid plugin guide");
  const guide = parseGuide(raw.guide);
  const files = new Map<string, Buffer>();
  for (const f of raw.files as { path?: unknown; base64?: unknown }[]) {
    if (!f || typeof f.path !== "string" || typeof f.base64 !== "string") throw new Error("Invalid plugin guide file");
    const content = Buffer.from(f.base64, "base64");
    if (content.toString("base64") !== f.base64) throw new Error("Invalid plugin guide file content");
    files.set(f.path, content);
  }
  return { guide, read: (file) => files.get(file) ?? null };
}

async function releaseGuide(item: CatalogItem): Promise<ShownGuide | null> {
  const sha = item.download?.guideSha256;
  if (!item.download || !sha) return null;
  const key = `${item.entry.id}@${item.download.release}`;
  const known = releaseGuides.get(key);
  if (known) return known;
  const loading = fetchBytes(`${RELEASES}/download/${item.download.release}/${item.entry.id}.guide.json`, GUIDE_BUNDLE_MAX).then(async (bytes) => {
    if (createHash("sha256").update(bytes).digest("hex") !== sha) throw new Error("Plugin guide checksum mismatch");
    const { guide, read } = parseGuideBundle(bytes);
    return shownGuide(guide, read, await commandTable(guide, catalogCommands(item)));
  });
  releaseGuides.set(key, loading);
  // 取れなかったら覚えず、次に開いたときに取り直す（失敗は呼んだ側が受ける）
  loading.catch(() => releaseGuides.delete(key));
  return loading;
}

/** テストで、取得した詳細を忘れる。 */
export function forgetReleaseGuides(): void {
  releaseGuides = new Map();
}

/**
 * 公式のプラグインの詳細（はじめにの文と画像）。プロジェクトに同じパッケージを入れてあればそのフォルダから、
 * 無ければローカルの一覧のフォルダか、公開リリースから読む。はじめにを持たなければ null。
 */
export async function catalogGuide(ws: StudioWorkspace, id: string, catalog?: string): Promise<ShownGuide | null> {
  const item = (await readCatalog(catalog)).find((i) => i.entry.id === id);
  if (!item) throw new StudioError(404, `公式のプラグイン ${id} はありません`);
  const installed = join(ws.project.root, "plugins", id);
  try {
    const pkg = JSON.parse(readFileSync(join(installed, "package.json"), "utf8")) as { name?: string };
    if (pkg.name === item.packageName && containedPath(ws.project.root, join(installed, GUIDE_DIR))) {
      const guide = readGuideDir(installed);
      if (guide) return shownGuide(guide, guideFileReader(installed), await commandTable(guide, catalogCommands(item)));
    }
  } catch {
    // 入れていない、読めないときは、一覧の側から読む
  }
  if (item.dir) {
    const guide = readGuideDir(item.dir);
    return guide ? shownGuide(guide, guideFileReader(item.dir), await commandTable(guide, catalogCommands(item))) : null;
  }
  try {
    return await releaseGuide(item);
  } catch (error) {
    throw new Error(`公式のプラグイン ${id} の詳細を取得できませんでした`, { cause: error });
  }
}
