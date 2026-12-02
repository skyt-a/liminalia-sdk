import { statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { textFiles } from "@liminalia/agents";
import type { AgentDraftEdge, AgentDraftMap } from "@liminalia/editor/agent-types";
import type { MapEdge, StoryMap } from "@liminalia/lang";
import type { AgentsApi } from "./agents.ts";
import { isFileName, StudioError, type StudioWorkspace } from "./workspace.ts";

/**
 * 案の作業コピーの地図（GET STUDIO_API/agents/map。docs/design/ai-mode.md 第 4.7 章）。今のプロジェクトの地図（GET /map）は、今のシナリオから作るので、
 * 案の作業コピーにしか無いシーンが出ない。ここでは、案のシナリオから作った地図を、依頼したときのシナリオの地図と比べ、案が足した、消した
 * シーンと移り方だけを返す（フローチャートが、追加のカードと破線の線にする）。
 *
 * - 読み取りだけ。要求から受け取るのは、依頼の id だけ（開く場所は、記録の作業コピー）
 * - 読むのは、作業コピーのシナリオのフォルダの .lim（通常のファイルだけ。記号リンクは読まない）。数と大きさに上限がある
 * - 解析と、命令の行き先は、読み込み済みのプロジェクトのもの（作業コピーのプラグインのコードは読み込まない）
 */

/** 読むシナリオの数、一つの大きさ、合わせた大きさの上限。 */
export const DRAFT_MAP_FILES = 2000;
export const DRAFT_MAP_FILE_BYTES = 2 * 1024 * 1024;
export const DRAFT_MAP_BYTES = 32 * 1024 * 1024;
/** 返すシーンと移り方の数の上限（種類ごと）。 */
export const DRAFT_MAP_ITEMS = 200;

const edgeKey = (e: Pick<MapEdge, "from" | "to" | "kind" | "label">) => `${e.from}\n${e.to}\n${e.kind}\n${e.label ?? ""}`;
const plain = (e: MapEdge): AgentDraftEdge => ({ from: e.from, to: e.to, kind: e.kind, ...(e.label ? { label: e.label.slice(0, 120) } : {}) });

/** 二つの地図の違い（before は依頼したとき、after は案）。飛び先の無い移り方は数えない。 */
export function mapDiff(before: StoryMap, after: StoryMap): AgentDraftMap {
  const had = new Set(before.nodes.map((n) => n.id));
  const has = new Set(after.nodes.map((n) => n.id));
  const real = (m: StoryMap) => m.edges.filter((e) => !e.missing);
  const oldEdges = new Set(real(before).map(edgeKey));
  const newEdges = new Set(real(after).map(edgeKey));
  return {
    added: after.nodes
      .filter((n) => !had.has(n.id))
      .slice(0, DRAFT_MAP_ITEMS)
      .map((n) => ({ id: n.id, file: n.file, label: n.label, line: n.line, text: n.text })),
    removed: before.nodes
      .filter((n) => !has.has(n.id))
      .slice(0, DRAFT_MAP_ITEMS)
      .map((n) => n.id),
    edges: real(after)
      .filter((e) => !oldEdges.has(edgeKey(e)))
      .slice(0, DRAFT_MAP_ITEMS)
      .map(plain),
    cut: real(before)
      .filter((e) => !newEdges.has(edgeKey(e)))
      .slice(0, DRAFT_MAP_ITEMS)
      .map(plain),
  };
}

/** その依頼の案の地図の違い。記録か作業コピーが無ければ 404。案のシナリオが多すぎる、大きすぎるなら 413。 */
export function draftMap(agents: AgentsApi, ws: StudioWorkspace, id: unknown): AgentDraftMap {
  if (!agents.enabled) throw new StudioError(403, "この作品では AI に任せる機能を使えません（制限付きで開いています）");
  if (typeof id !== "string" || !/^[\w-]{1,64}$/.test(id)) throw new StudioError(400, "id を送ってください");
  const task = agents.manager().get(id);
  if (!task) throw new StudioError(404, "その仕事はありません");
  const w = agents.manager().workcopyForTask(task.id);
  if (!w) throw new StudioError(404, "作業コピーがありません");
  const prefix = `${agents.scenario}/`;
  const nameOf = (path: string): string | null => {
    if (!path.startsWith(prefix) || !path.endsWith(".lim")) return null;
    const name = path.slice(prefix.length, -4);
    return isFileName(name) ? name : null;
  };
  // 依頼したときのシナリオ（作業コピーを作ったときの中身の控え）
  const before = new Map<string, string>();
  for (const [path, text] of w.base) {
    const name = nameOf(path);
    if (name) before.set(name, text.replace(/\r\n?/g, "\n"));
  }
  // 案のシナリオ（作業コピーのシナリオのフォルダの、通常のファイルだけ。記号リンクは textFiles が外す）
  const after = new Map<string, string>();
  let total = 0;
  for (const path of textFiles(w.path, undefined, agents.scenario)) {
    const name = nameOf(path);
    if (!name) continue;
    const size = statSync(join(w.path, path)).size;
    total += size;
    if (after.size >= DRAFT_MAP_FILES || size > DRAFT_MAP_FILE_BYTES || total > DRAFT_MAP_BYTES) throw new StudioError(413, "案のシナリオが多すぎるか、大きすぎるので、フローチャートに出せません");
    after.set(name, readFileSync(join(w.path, path), "utf8").replace(/\r\n?/g, "\n"));
  }
  return mapDiff(ws.storyMapOf(before), ws.storyMapOf(after));
}
