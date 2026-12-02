import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { importStoryProject, renpyGame, STORY_LABELS, storySource, type EndMode, type RenpyResult, type StoryKind } from "@liminalia/story-import/node";
import { CONFIG_FILE, listScenarioFiles, loadProject, type ProjectConfig } from "@liminalia/project";
import { assetCopySummary } from "@liminalia/project/asset-copy";
import { loadContext } from "../context.ts";
import { runNew, type NewOptions } from "./new.ts";

/**
 * lim import-ink  [プロジェクト] <ファイル.ink> [--name 名前] [--end title|stop|return] [--force]
 * lim import-yarn [プロジェクト] <ファイル.yarn かフォルダ…> [--name 名前] [--end title|stop|return] [--force]
 * lim import-renpy [プロジェクト] <ファイル.rpy かフォルダ…> [--name 名前] [--end title|stop|return] [--force]
 * lim import-twine [プロジェクト] <ファイル.twee かフォルダ…> [--name 名前] [--end title|stop|return] [--force]
 *
 * Ink・Yarn Spinner・Ren'Py・Twine（Twee 3）のシナリオを .lim にしてシナリオのフォルダに書き、話者を cast.json に、変数の初期値を liminalia.json に足す。
 * タグ・コマンドは組み込みの対応表と liminalia.json の import.ink.commands / import.yarn.commands で .lim のコマンドにし（Ink と Yarn）、
 * 対応表に無いものと変換しない構文はコメントにして報告（<ink|yarn|renpy|twine>-import-report.md）に出す。
 */
export async function runImportStory(dir: string, kind: StoryKind, inputs: string[], o: { name?: string; end?: string; force: boolean; assets?: boolean }): Promise<boolean> {
  if (o.end !== undefined && !["title", "stop", "return"].includes(o.end)) throw new Error("--end には title、stop、return のどれかを指定してください");
  if (inputs.length === 0) throw new Error(MISSING_INPUT[kind]);
  const ctx = await loadContext(dir);
  const r = importStoryProject(dir, kind, inputs, {
    registry: ctx.registry,
    force: o.force,
    ...(o.assets === false ? { assets: false } : {}),
    ...(o.name ? { name: o.name } : {}),
    ...(o.end ? { end: o.end as EndMode } : {}),
  });
  console.log(r.report.split("\n").slice(0, 14).join("\n"));
  if (r.written.length > 0) console.log(`書き出したファイル: ${r.written.join("、")}`);
  if (r.refused.length > 0) console.log(`上書きしなかったファイル: ${r.refused.join("、")}（--force で上書きします）`);
  if (r.assets) console.log(assetCopySummary(r.assets));
  for (const t of r.translations) console.log(`訳: ${t.file}（${t.total} 項目のうち ${t.filled} 項目）`);
  console.log(`詳細: ${r.reportPath}`);
  return r.ok;
}

const MISSING_INPUT: Record<StoryKind, string> = {
  ink: "取り込む .ink のファイルを指定してください（lim import-ink story.ink）",
  yarn: "取り込む .yarn のファイルかフォルダを指定してください（lim import-yarn dialogue/）",
  renpy: "取り込む .rpy のファイルかフォルダを指定してください（lim import-renpy game/）",
  twine: "取り込む .twee のファイルかフォルダを指定してください（lim import-twine story.twee）",
};

/** ほかの制作ツールの作品から新しい作品を作るときの選び方（lim new --from-renpy / --from-ink / --from-yarn / --from-twine と、制作アプリのはじめの画面）。 */
export interface StoryNewOptions extends Omit<NewOptions, "blank" | "novel"> {
  /** 取り込む作品（Ren'Py は game/ のあるフォルダかその game/。Ink、Yarn Spinner、Twine はファイルかフォルダ）。 */
  source: string;
}

/** 取り込みの数（制作アプリが、取り込んだあとに知らせる）。 */
export interface StoryImportCounts {
  /** 書き出した .lim の数。 */
  files: number;
  /** 変換できた文の割合（0〜100。報告の mapped）。 */
  mapped: number;
  /** 手作業が必要な箇所と、構文と命令の検査のエラーの数。 */
  issues: number;
  /** 写した素材の数と大きさ、取り込み元に見つからなかった数（素材を写すのは Ren'Py だけ。ほかは 0）。 */
  copied: number;
  bytes: number;
  missing: number;
  /** 訳を取り込んだ言語（lang/<言語>.json。Ren'Py の tl/）。 */
  languages: string[];
}

export interface StoryNewResult {
  root: string;
  reportPath: string;
  summary: string[];
  counts: StoryImportCounts;
  /** 未対応、手作業、エラーが無い。 */
  ok: boolean;
  /** 「はじめから」の位置（liminalia.json の entry。ファイル[#ラベル]）。 */
  entry: string;
}

/** 取り込む前に作品から読むもの。 */
function sourceOf(kind: StoryKind, source: string): { root: string; inputs: string[]; title: string; screen: { width: number; height: number } | null; english: boolean } {
  if (kind === "renpy") {
    const info = renpyGame(source);
    if (!info) throw new Error(`${source} は Ren'Py のプロジェクトフォルダではありません（game フォルダに .rpy ファイルがありません）`);
    return { root: info.root, inputs: [info.game], title: info.title, screen: info.screen, english: info.english };
  }
  const info = storySource(kind, source);
  if (!info) throw new Error(`${source} に ${STORY_LABELS[kind]} のファイル（${STORY_EXTENSIONS[kind]}）がありません`);
  return { ...info, screen: null };
}

const STORY_EXTENSIONS: Record<StoryKind, string> = { ink: ".ink", yarn: ".yarn", renpy: ".rpy", twine: ".twee、.tw" };

/**
 * ほかの制作ツールの作品から新しい作品を作る（lim new --from-renpy / --from-ink / --from-yarn / --from-twine と、制作アプリの「ほかの制作ツールのプロジェクトから」）。
 * 白紙の作品を作り（題名は作品の設定から、原文の言語は台本にかなが無ければ英語。Ren'Py は画面の大きさも gui.init から）、lim import-<形式> と同じく取り込み
 * （Ren'Py は素材と tl/ の訳も）、「はじめから」を始まりの場所（Ren'Py は label start、Yarn Spinner は Start のノード、Twine は始まりのパッセージ、
 * Ink は始まりのファイルの先頭）にして、取り込みの報告を書く。一度だけの取り込み。
 */
export async function createFromStory(kind: StoryKind, dir: string, o: StoryNewOptions): Promise<StoryNewResult> {
  const info = sourceOf(kind, o.source);
  const { source: _source, ...rest } = o;
  runNew(dir, {
    ...rest,
    title: o.title ?? info.title,
    ...(o.id ? { id: o.id } : {}),
    ...(o.screen ? { screen: o.screen } : info.screen ? { screen: info.screen } : {}),
    language: o.language ?? (info.english ? "en" : "ja"),
    blank: true,
  });
  const project = loadProject(dir);
  // 白紙の台本は外す（取り込んだ台本と # start が重なるため。Ren'Py と Yarn Spinner のラベルはファイルをまたいで共通）
  rmSync(join(project.paths.scenario, "start.lim"), { force: true });
  const ctx = await loadContext(dir);
  const r = importStoryProject(dir, kind, info.inputs, { registry: ctx.registry, force: true });
  const scenarios = listScenarioFiles(project.paths.scenario).map((f) => f.name);
  const firstLabel = (file: string) => /^# (\S+)/m.exec(readFileSync(join(project.paths.scenario, `${file}.lim`), "utf8"))?.[1];
  const written = r.result.files.map((f) => f.name).filter((n) => scenarios.includes(n));
  let entry: string | null = null;
  let how: string;
  if (kind === "renpy") {
    const start = (r.result as RenpyResult).start;
    if (start && scenarios.includes(start.file)) entry = firstLabel(start.file) === start.label ? start.file : `${start.file}#${start.label}`;
    how = entry ? "label start" : "label start が見つからないため、最初のシナリオ";
    entry ??= scenarios.includes("script") ? "script" : null;
  } else if (kind === "yarn") {
    // Start のノードは、そのファイルの先頭に置かれる
    entry = written.find((n) => firstLabel(n)?.toLowerCase() === "start") ?? null;
    how = entry ? "Start のノード" : "Start のノードが見つからないため、最初のシナリオ";
  } else how = kind === "twine" ? "始まりのパッセージ" : "始まりのファイル";
  entry ??= written[0] ?? [...scenarios].sort((a, b) => a.localeCompare(b, "en", { numeric: true }))[0] ?? "start";
  if (scenarios.length === 0) writeFileSync(join(project.paths.scenario, "start.lim"), "# start\n");
  const configFile = join(project.root, CONFIG_FILE);
  const config = JSON.parse(readFileSync(configFile, "utf8")) as ProjectConfig;
  writeFileSync(configFile, `${JSON.stringify({ ...config, entry }, null, 2)}\n`);
  appendFileSync(r.reportPath, ["", "## 新しいプロジェクト", "", `- インポート元: ${info.root}`, `- 「はじめから」: ${entry}（${how}）`, "- 一度だけのインポートです", ""].join("\n"));
  const t = r.result.totals;
  const total = t.mapped + t.dropped + t.generic + t.manual;
  const counts: StoryImportCounts = {
    files: r.written.length,
    mapped: total === 0 ? 100 : Math.floor((t.mapped / total) * 100),
    issues: t.generic + t.manual + r.check.syntaxErrors.length + r.check.checkErrors.length,
    copied: r.assets?.copied.length ?? 0,
    bytes: r.assets?.bytes ?? 0,
    missing: r.assets?.missing.length ?? 0,
    languages: r.translations.map((x) => x.language),
  };
  return { root: project.root, reportPath: r.reportPath, summary: storySummary(counts), counts, ok: r.ok, entry };
}

/** 取り込みの要約（lim new --from-<形式> が出す数行。en なら英語）。素材の行は写したか見つからなかったものがあるときだけ。 */
export function storySummary(c: StoryImportCounts, language: "ja" | "en" = "ja"): string[] {
  const mb = (c.bytes / 1024 / 1024).toFixed(1);
  const assets = c.copied > 0 || c.missing > 0;
  if (language === "en") {
    const n = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
    return [
      `Imported ${n(c.files, "script file")} (${c.mapped}% of statements converted)`,
      c.issues > 0 ? `${n(c.issues, "place")} need manual work or have errors` : "Nothing needs manual work",
      ...(assets ? [`Copied ${n(c.copied, "asset")} (${mb} MB)${c.missing > 0 ? `, ${c.missing} not found in the source` : ""}`] : []),
      ...(c.languages.length > 0 ? [`Imported translations: ${c.languages.join(", ")}`] : []),
    ];
  }
  return [
    `シナリオ ${c.files} ファイルをインポートしました（変換できた文 ${c.mapped}%）`,
    c.issues > 0 ? `手作業が必要な箇所とエラーが ${c.issues} 件あります` : "手作業が必要な箇所はありません",
    ...(assets ? [`素材 ${c.copied} 件をコピーしました（${mb} MB）${c.missing > 0 ? `。インポート元に見つからなかったもの ${c.missing} 件` : ""}`] : []),
    ...(c.languages.length > 0 ? [`翻訳をインポートした言語: ${c.languages.join("、")}`] : []),
  ];
}

/** lim new --from-<形式>。作って、要約と報告の場所を出す。 */
export async function runNewFromStory(kind: StoryKind, dir: string, o: StoryNewOptions): Promise<boolean> {
  const r = await createFromStory(kind, dir, o);
  const en = o.language === "en";
  console.log([...storySummary(r.counts, en ? "en" : "ja"), en ? `New Game starts at ${r.entry}` : `「はじめから」: ${r.entry}`, en ? `Full report (in Japanese): ${r.reportPath}` : `詳細: ${r.reportPath}`].join("\n"));
  return r.ok;
}
