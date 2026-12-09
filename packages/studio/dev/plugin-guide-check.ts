/**
 * プラグインのはじめに（guide/guide.json）の文面を確かめる（形、名前、画面、コマンドの例、lim のコマンド、画像、文の書き方）。
 * check-plugin-guides.ts（liminalia-plugin のリポジトリを見る道具）と、サイトに写した分を見るテストが使う。
 *
 * 見ること:
 * - parseGuide が通る（段の種類、id、日英の文、https、パス）
 * - title が一覧の name と nameEn に同じ（catalog を渡したとき）
 * - view の段の画面が制作画面にあり、任意の画面ならプラグインの liminalia.enables で有効になる
 * - command の段の行と、コマンドの表の例が構文と検査を通り、任意の標準コマンドならプラグインの enables で有効になる
 * - cli の段は lim のコマンドで、任意のコマンドならこのプラグインのもの
 * - 画像が guide/ にあり、大きすぎない
 * - 英語の文に日本語が混ざらない。日本語の段の文に中点を使わない
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { check, CORE_COMMANDS, createRegistry, parse, type CommandSpec } from "@liminalia/lang";
import { OPTIONAL_CLI_COMMANDS, OPTIONAL_STD_COMMANDS, OPTIONAL_STUDIO_VIEWS } from "@liminalia/project";
import std from "@liminalia/std/commands";
import { CORE_CLI_COMMANDS } from "../../cli/src/usage.ts";
import { guideCommandName, guideImageFiles, parseGuide, type GuideText, type PluginGuide } from "../src/plugin-guide.ts";

/** 制作画面の組み込みの画面（任意の画面は OPTIONAL_STUDIO_VIEWS）と、標準のデータの画面（data-<ファイル名>）。 */
const BUILTIN_VIEWS = new Set(["desk", "map", "check", "cast", "assets", "project", "plugins", "trash", "screens", "variables", "timeline", "voices", "reviews"]);
const DATA_VIEWS = new Set(["data-investigation", "data-archive"]);
/** lim のサブコマンド（任意のものは OPTIONAL_CLI_COMMANDS）。lim の使い方の表と同じもの。 */
const CORE_CLI = CORE_CLI_COMMANDS;
const IMAGE_MAX = 1536 * 1024;
const JAPANESE = /[぀-ヿ㐀-鿿！-｠]/;

// 標準のコマンドは定義のまま（positional や params を省いたもの）なので、本体の命令表と同じ形にそろえる
const registry = createRegistry(CORE_COMMANDS, (std as { commands: readonly CommandSpec[] }).commands.map((c) => ({ ...c, positional: c.positional ?? [], params: c.params ?? {} })));
const optionalCommand = new Map(Object.entries(OPTIONAL_STD_COMMANDS).flatMap(([feature, names]) => names.map((n) => [n, feature] as const)));

export interface GuideCheckInput {
  id: string;
  /** プラグインのフォルダ（guide/ と package.json を読む）。 */
  dir: string;
  /** 一覧の名前（あれば title と比べる）。 */
  catalog?: { name: string; nameEn: string };
}

/** 一行のコマンドの例が構文と検査を通るか（誤りの文。通れば null）。 */
function scriptProblem(code: string): string | null {
  const script = parse(code, "guide", {});
  const errors = [...script.diagnostics, ...check(script, { registry })].filter((d) => d.severity === "error");
  return errors.length > 0 ? errors.map((d) => `${d.line} 行目: ${d.message}`).join(" / ") : null;
}

function texts(guide: PluginGuide): { where: string; text: GuideText; strict: boolean }[] {
  const out: { where: string; text: GuideText; strict: boolean }[] = [];
  if (guide.caption) out.push({ where: "caption", text: guide.caption, strict: true });
  guide.steps.forEach((s, i) => {
    out.push({ where: `steps[${i}].title`, text: s.title, strict: true });
    if (s.body) out.push({ where: `steps[${i}].body`, text: s.body, strict: true });
    if (s.label) out.push({ where: `steps[${i}].label`, text: s.label, strict: false });
  });
  (guide.images ?? []).forEach((im, i) => out.push({ where: `images[${i}].caption`, text: im.caption, strict: true }));
  (guide.features ?? []).forEach((f, i) => {
    out.push({ where: `features[${i}].title`, text: f.title, strict: true });
    out.push({ where: `features[${i}].body`, text: f.body, strict: true });
  });
  (guide.links ?? []).forEach((l, i) => out.push({ where: `links[${i}].title`, text: l.title, strict: false }));
  (guide.notes ?? []).forEach((n, i) => {
    out.push({ where: `notes[${i}].title`, text: n.title, strict: true });
    out.push({ where: `notes[${i}].body`, text: n.body, strict: true });
  });
  (guide.commands ?? []).forEach((c, i) => c.summary && out.push({ where: `commands[${i}].summary`, text: c.summary, strict: true }));
  return out;
}

/** はじめにの問題（無ければ空）。guide/guide.json が無ければ「無い」と返す。 */
export function guideProblems(input: GuideCheckInput): string[] {
  const file = join(input.dir, "guide", "guide.json");
  if (!existsSync(file)) return [`${input.id}: guide/guide.json がありません`];
  const problems: string[] = [];
  const add = (text: string) => problems.push(`${input.id}: ${text}`);
  let guide: PluginGuide;
  try {
    guide = parseGuide(JSON.parse(readFileSync(file, "utf8")));
  } catch (e) {
    return [`${input.id}: ${e instanceof Error ? e.message : String(e)}`];
  }
  const pkg = JSON.parse(readFileSync(join(input.dir, "package.json"), "utf8")) as { liminalia?: { enables?: string[] } };
  const enables = new Set(pkg.liminalia?.enables ?? []);
  if (input.catalog) {
    if (guide.title?.ja !== input.catalog.name || guide.title?.en !== input.catalog.nameEn) add(`title が一覧の名前（${input.catalog.name} / ${input.catalog.nameEn}）と違います`);
  }
  const enabledCommand = (name: string, where: string) => {
    const feature = optionalCommand.get(name);
    if (!registry.has(name)) add(`${where}: @${name} は本体のコマンドにありません`);
    else if (feature && !enables.has(feature)) add(`${where}: @${name} は ${feature} で有効になりますが、package.json の liminalia.enables にありません`);
  };
  guide.steps.forEach((step, i) => {
    const where = `steps[${i}]（${step.id}）`;
    if (step.kind === "view") {
      const view = step.view!;
      if (!BUILTIN_VIEWS.has(view) && !DATA_VIEWS.has(view)) add(`${where}: 画面 ${view} は制作画面にありません`);
      const token = OPTIONAL_STUDIO_VIEWS[view];
      if (token && !enables.has(token)) add(`${where}: 画面 ${view} は ${token} で有効になりますが、liminalia.enables にありません`);
    }
    if (step.kind === "command") {
      const problem = scriptProblem(step.code!);
      if (problem) add(`${where}: シナリオに足す行が通りません（${problem}）`);
      const name = guideCommandName(step);
      if (name) enabledCommand(name, where);
    }
    if (step.kind === "cli") {
      const m = /^lim ([a-z][a-z0-9-]*)/.exec(step.code!);
      if (!m) add(`${where}: lim のコマンドで書いてください`);
      else {
        const optional = OPTIONAL_CLI_COMMANDS[m[1]!];
        if (optional && optional.plugin !== input.id) add(`${where}: lim ${m[1]} は ${optional.plugin} のコマンドです`);
        if (!optional && !CORE_CLI.has(m[1]!)) add(`${where}: lim ${m[1]} はありません`);
        if (optional && !enables.has(optional.feature)) add(`${where}: lim ${m[1]} は ${optional.feature} で有効になりますが、liminalia.enables にありません`);
      }
    }
  });
  (guide.commands ?? []).forEach((c, i) => {
    if (!c.name.startsWith("@")) return;
    const name = c.name.slice(1);
    enabledCommand(name, `commands[${i}]`);
    for (const example of [c.example, c.exampleEn]) {
      const problem = example ? scriptProblem(example) : null;
      if (problem) add(`commands[${i}]: 例が通りません（${problem}）`);
    }
  });
  for (const image of guideImageFiles(guide)) {
    const path = join(input.dir, "guide", image);
    if (!existsSync(path)) add(`画像 ${image} がありません`);
    else if (statSync(path).size > IMAGE_MAX) add(`画像 ${image} が大きすぎます（${IMAGE_MAX} バイトまで）`);
  }
  for (const t of texts(guide)) {
    if (JAPANESE.test(t.text.en.replace(/<[^>]*>/g, ""))) add(`${t.where}.en に日本語が混ざっています`);
    if (t.strict && /[・·]/.test(t.text.ja)) add(`${t.where}.ja に中点があります（読点か「と」でつなぎます）`);
  }
  return problems;
}
