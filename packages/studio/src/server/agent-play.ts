import { lstatSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { textFiles, type ChangedFile, type TaskRecord } from "@liminalia/agents";
import { hunks } from "@liminalia/editor/line-diff";
import { classifyLines, type LineInfo } from "@liminalia/editor/lines";
import { startLine } from "@liminalia/editor/play-from";
import type { AgentPlayResult } from "../protocol.ts";
import { DRAFT_MAP_BYTES, DRAFT_MAP_FILE_BYTES, DRAFT_MAP_FILES } from "./agent-map.ts";
import type { AgentsApi } from "./agents.ts";
import type { DraftCache } from "./draft-cache.ts";
import type { PlayFromStore } from "./play-from.ts";
import { isFileName, StudioError, type StudioWorkspace } from "./workspace.ts";

/**
 * AI の案（作業コピー）の「ここからテストプレイ」（POST STUDIO_API/agents/play）。
 *
 * 選んだ行（target.line）や変更した行を直前のラベルへ戻さず、その場所か数行前の区切りのいい位置
 * （空行・コメント・背景切替・ラベル・分岐の境界の直後、見つからなければ 2 ページ前と直前の演出命令）から
 * 始めるセーブを作業コピーの台本で組み立て、PlayFromStore に預けて id を返す。
 * プレイヤーは `?play=1&draft=<仕事の id>&from=<預けた id>&start=<シーン>` で開く。
 */

/** 区切り（空行・コメント・ラベル・背景切替・分岐境界）を探すときの最大ページ数。 */
const LEAD_PAGES_BREAK = 3;
/** 区切りが見つからないときに戻るページ数。 */
const LEAD_PAGES_FALLBACK = 2;
/** 戻る行数の上限（演出命令が連続していても離れすぎない）。 */
const LEAD_LINES_MAX = 8;

/** 流れを分断するため、さかのぼって越えてはいけない行。 */
function isHardWall(info: LineInfo): boolean {
  if (info.inDefine) return true;
  if (info.kind === "label" || info.kind === "option" || info.kind === "script") return true;
  return info.kind === "flow" && info.name !== "set" && info.name !== "let";
}

/** 場面の区切りになる命令（ここから始めると転換の演出も確認できる）。 */
function isSceneCommand(info: LineInfo): boolean {
  return info.kind === "command" && (info.name === "bg" || info.name === "scene-change");
}

/** 段落・区切りとして扱う行。 */
function isBreak(info: LineInfo): boolean {
  return info.kind === "blank" || info.kind === "comment";
}

/**
 * 狙った行（1 から）に対し、実際にテストプレイを始める行を決める。
 * - マクロ（@define）の中は始められない（null）
 * - ラベルや @bg・@scene-change の行そのものは、そのままそこから始める
 * - 同じ流れの塊の中で最大 LEAD_PAGES_BREAK ページ・LEAD_LINES_MAX 行までさかのぼり、
 *   空行・コメント・ラベル・分岐境界の直後、または @bg・@scene-change の行が見つかればそこから始める
 * - 区切りが見つからなければ最大 LEAD_PAGES_FALLBACK ページ前（直前に付く演出命令を含む）から始める
 */
export function pickPlayStartLine(lines: readonly string[], speakers: readonly string[], targetLine: number, table = classifyLines(lines, speakers)): number | null {
  if (lines.length === 0) return null;
  const from = startLine(lines, speakers, targetLine, table);
  if (from === null) return null;
  let anchor = from;
  while (anchor < lines.length && (table[anchor - 1]?.kind === "blank" || table[anchor - 1]?.kind === "comment")) anchor++;
  const anchorInfo = table[anchor - 1];
  if (!anchorInfo || anchorInfo.inDefine) return null;
  if (anchorInfo.kind === "label" || isSceneCommand(anchorInfo)) return anchor;

  let candidate = anchor;
  let fallback = anchor;
  let pages = 0;
  let fallbackDone = false;

  for (let l = anchor - 1; l >= 1; l--) {
    const info = table[l - 1]!;
    if (isHardWall(info) || isBreak(info)) return candidate;
    if (isSceneCommand(info)) return l;
    if (anchor - l > LEAD_LINES_MAX) return fallback;
    if (info.kind === "say" || info.kind === "prose") {
      if (pages >= LEAD_PAGES_BREAK) return fallback;
      pages++;
      candidate = l;
      if (pages <= LEAD_PAGES_FALLBACK) fallback = l;
      else fallbackDone = true;
    } else {
      candidate = l;
      if (!fallbackDone) fallback = l;
    }
  }
  return candidate;
}

/** 依頼前の行番号（1 から）を、案の台本での対応する行番号（1 から）へ移す。 */
export function mapLine(before: string, after: string, line: number): number {
  const a = before.split("\n");
  const b = after.split("\n");
  if (b.length === 0) return 1;
  if (before === after) return Math.max(1, Math.min(line, b.length));
  const idx = Math.max(0, Math.min(line - 1, a.length));
  let shift = 0;
  for (const h of hunks(a, b)) {
    if (idx < h.aStart) return Math.min(Math.max(1, idx + shift + 1), b.length);
    if (idx < h.aEnd || (h.aStart === h.aEnd && idx === h.aStart)) return Math.min(Math.max(1, h.bStart + 1), b.length);
    shift = h.bEnd - h.aEnd;
  }
  return Math.min(Math.max(1, idx + shift + 1), b.length);
}

/** 案の台本で最初に変わった行（1 から）。range を渡せばその範囲に掛かる最初の変更。無ければ null。 */
export function firstChangedLine(before: string, after: string, range?: { from: number; to: number }): number | null {
  if (before === after) return null;
  const a = before.split("\n");
  const b = after.split("\n");
  if (b.length === 0) return null;
  for (const h of hunks(a, b)) {
    const line = Math.min(Math.max(1, h.bStart + 1), b.length);
    const end = Math.min(Math.max(line, h.bEnd), b.length);
    if (!range) return line;
    if (end >= range.from && line <= range.to) return Math.max(line, range.from);
  }
  return null;
}

/** 台本の中の、指定したラベルの範囲（1 から、両端を含む。@define の中は除く）。無ければ null。 */
export function labelRange(lines: readonly string[], speakers: readonly string[], label: string): { from: number; to: number } | null {
  const table = classifyLines(lines, speakers);
  let from = -1;
  for (let i = 0; i < table.length; i++) {
    const info = table[i]!;
    if (info.kind !== "label" || info.inDefine) continue;
    if (from >= 0) return { from, to: i };
    if (info.name === label) from = i + 1;
  }
  return from >= 0 ? { from, to: lines.length } : null;
}

/** その行を含むシーン（`ファイル#ラベル`。ラベルより前ならファイル）。 */
export function sceneAt(file: string, lines: readonly string[], speakers: readonly string[], line: number, table = classifyLines(lines, speakers)): string {
  for (let l = Math.min(Math.max(line, 1), table.length); l >= 1; l--) {
    const info = table[l - 1]!;
    if (info.kind === "label" && info.name && !info.inDefine) return `${file}#${info.name}`;
  }
  return file;
}

/** 作業コピーの中の通常の .lim ファイルを読む（記号リンクやフォルダ外は読まない）。無ければ null。 */
function readRegularDraft(workcopyPath: string, scenario: string, file: string): string | null {
  if (!isFileName(file)) return null;
  const full = join(workcopyPath, scenario, `${file}.lim`);
  try {
    const st = lstatSync(full);
    if (!st.isFile() || st.size > DRAFT_MAP_FILE_BYTES) return null;
    return readFileSync(full, "utf8").replace(/\r\n?/g, "\n");
  } catch {
    // 作業コピーに無い・読めないファイルは null として扱う
    return null;
  }
}

export interface DraftPlayTarget {
  file: string;
  line: number;
}

/** 案の記録・変更・任意の指定から、テストプレイの起点にするファイルと行（案の台本での 1 始まりの行）を決める。 */
export function resolveDraftPlayTarget(o: {
  target?: TaskRecord["target"];
  changes: readonly ChangedFile[];
  scenario: string;
  speakers: readonly string[];
  base(file: string): string | null;
  draft(file: string): string | null;
  override?: { file?: string; line?: number };
}): DraftPlayTarget | null {
  const { target, changes, scenario, speakers, base, draft, override } = o;
  const pickChanged = (file: string, label?: string): number => {
    const after = draft(file);
    if (after === null) return 1;
    const lines = after.split("\n");
    const range = label ? labelRange(lines, speakers, label) : null;
    const before = base(file);
    if (before !== null) {
      const hit = firstChangedLine(before, after, range ?? undefined);
      if (hit !== null) return hit;
    }
    return range ? range.from : 1;
  };

  if (override?.file !== undefined) {
    const after = draft(override.file);
    if (after === null) return null;
    if (override.line !== undefined) {
      const len = Math.max(1, after.split("\n").length);
      return { file: override.file, line: Math.min(Math.max(1, override.line), len) };
    }
    return { file: override.file, line: pickChanged(override.file) };
  }

  if (target?.file && draft(target.file) !== null) {
    const after = draft(target.file)!;
    if (target.line !== undefined) {
      const before = base(target.file);
      const mapped = before !== null ? mapLine(before, after, target.line) : Math.min(Math.max(1, target.line), Math.max(1, after.split("\n").length));
      return { file: target.file, line: mapped };
    }
    return { file: target.file, line: pickChanged(target.file, target.label) };
  }

  const prefix = `${scenario}/`;
  for (const c of changes) {
    if (c.kind === "deleted" || !c.path.startsWith(prefix) || !c.path.endsWith(".lim")) continue;
    const name = c.path.slice(prefix.length, -4);
    if (!isFileName(name) || draft(name) === null) continue;
    return { file: name, line: pickChanged(name) };
  }
  return null;
}

/** 案の作業コピーで「ここからテストプレイ」のセーブを組み立て、PlayFromStore に預ける。 */
export async function prepareAgentPlay(
  agents: AgentsApi,
  ws: StudioWorkspace,
  playFrom: PlayFromStore,
  body: { id?: unknown; file?: unknown; line?: unknown },
  signal?: AbortSignal,
  drafts?: DraftCache,
): Promise<AgentPlayResult> {
  if (!agents.enabled) throw new StudioError(403, "この作品では AI に任せる機能を使えません（制限付きで開いています）");
  if (typeof body.id !== "string" || !/^[\w-]{1,64}$/.test(body.id)) throw new StudioError(400, "id を送ってください");
  if (body.file !== undefined && (typeof body.file !== "string" || !isFileName(body.file))) throw new StudioError(400, "file は文字で送ってください");
  if (body.line !== undefined && (typeof body.line !== "number" || !Number.isInteger(body.line) || body.line < 1)) throw new StudioError(400, "line（1 から）を送ってください");

  const task = agents.manager().get(body.id);
  if (!task) throw new StudioError(404, "その仕事はありません");
  const w = agents.manager().workcopyForTask(task.id);
  if (!w) throw new StudioError(404, "作業コピーがありません");

  const reads = ws.assetListCacheEnabled && (task.status === "ready" || task.status === "adopted") ? drafts?.read(w, task.updated) : undefined;
  const key = JSON.stringify([ws.previewRevision, body.file, body.line]);
  if (reads?.play?.key === key && playFrom.get(reads.play.result.from)) return reads.play.result;

  const scenario = agents.scenario;
  const prefix = `${scenario}/`;
  const cache = new Map<string, string | null>();
  const draft = (name: string): string | null => {
    if (cache.has(name)) return cache.get(name)!;
    const text = readRegularDraft(w.path, scenario, name);
    cache.set(name, text);
    return text;
  };
  const base = (name: string): string | null => {
    const raw = w.base.get(`${prefix}${name}.lim`);
    return raw !== undefined ? raw.replace(/\r\n?/g, "\n") : null;
  };
  const speakers = ws.castFile.speakers;

  const resolved = resolveDraftPlayTarget({
    target: task.target,
    changes: task.changes,
    scenario,
    speakers,
    base,
    draft,
    ...(body.file !== undefined ? { override: { file: body.file, ...(body.line !== undefined ? { line: body.line } : {}) } } : {}),
  });
  if (!resolved) {
    if (body.file !== undefined) throw new StudioError(404, `${body.file}.lim がありません`);
    const entry = ws.project.config.entry;
    return { from: null, start: entry, file: entry.split("#")[0]!, line: null };
  }

  const text = draft(resolved.file)!;
  const lines = text.split("\n");
  const table = classifyLines(lines, speakers);
  const picked = pickPlayStartLine(lines, speakers, resolved.line, table);
  const start = sceneAt(resolved.file, lines, speakers, picked ?? resolved.line, table);

  if (picked === null) return { from: null, start, file: resolved.file, line: null };

  const changedFiles = new Set<string>();
  for (const c of task.changes) {
    if (!c.path.startsWith(prefix) || !c.path.endsWith(".lim")) continue;
    const name = c.path.slice(prefix.length, -4);
    if (isFileName(name)) changedFiles.add(name);
  }
  const allWorkcopyTexts = (): Map<string, string> => {
    const out = new Map<string, string>();
    let total = 0;
    for (const path of textFiles(w.path, undefined, scenario)) {
      if (!path.startsWith(prefix) || !path.endsWith(".lim")) continue;
      const name = path.slice(prefix.length, -4);
      if (!isFileName(name)) continue;
      const size = statSync(join(w.path, path)).size;
      total += size;
      if (out.size >= DRAFT_MAP_FILES || size > DRAFT_MAP_FILE_BYTES || total > DRAFT_MAP_BYTES) break;
      const content = draft(name);
      if (content !== null) out.set(name, content);
    }
    return out;
  };

  const play = await ws.workcopyPlayStart(resolved.file, picked, draft, changedFiles, allWorkcopyTexts, signal);
  if (!play) return { from: null, start, file: resolved.file, line: null };
  const from = playFrom.put({ save: play.save, file: resolved.file, line: play.line });
  const result = { from, start, file: resolved.file, line: play.line };
  if (reads) reads.play = { key, result };
  return result;
}
