import { existsSync } from "node:fs";
import { join } from "node:path";
import { readAdopted, writeAdopted, type AdoptState, type TaskRecord } from "@liminalia/agents";
import { applyAdoptUndo, assetStamp, type AdoptUndoAsset, type AdoptUndoFile } from "./agent-adopt-undo.ts";
import { assetContext, restoreOverwritten } from "./agent-assets.ts";
import type { AgentsApi } from "./agents.ts";
import type { DataStore } from "./data-store.ts";
import { listTrash, trashAssets } from "./manage.ts";
import { phoneScenarioPath } from "../phone-agents.ts";
import { StudioError, type StudioWorkspace } from "./workspace.ts";

/**
 * 反映と、その「元に戻す」のつなぎ（docs/design/ai-mode.md 第 9 章）。反映の四つの入口（会話の確認カードとシナリオの中の差分、素材の画面、
 * 計画のまとめての反映、つないだスマホ）は、どれもここを通って、反映の直前の中身を控える（./agent-adopt-undo.ts）。
 */

/**
 * 反映を、控えを取りながら行う。run は、待つ所を挟まずに反映する（TaskManager.adopt、素材の反映）。
 * record は、run が記録（状態、取り込みの結果）を変えるか（素材だけの反映は変えない）。assets は、反映した素材（run の結果から）。
 * 途中で投げても、そこまでに書いた分の控えは残す。控えの id（書いたものが無ければ null）を返す。
 */
export function adoptWithUndo<T>(agents: AgentsApi, id: string, o: { record: boolean; assets?(result: T): AdoptUndoAsset[] }, run: () => T): { result: T; undo: string | null } {
  const m = agents.manager();
  let before: AdoptState | null = null;
  if (o.record) {
    try {
      before = m.adoptState(id);
    } catch {
      // 記録か作業コピーが無い（反映そのものが、同じ理由で断る）
      before = null;
    }
  }
  const stop = agents.recordAdoptWrites();
  let assets: AdoptUndoAsset[] = [];
  let undo: string | null = null;
  let result: T;
  try {
    result = run();
    assets = o.assets?.(result) ?? [];
  } finally {
    const files: AdoptUndoFile[] = stop();
    const t = m.get(id);
    try {
      undo = agents.adoptUndo.save({ task: id, files, assets, before, after: before && t ? { status: t.status, adopted: JSON.stringify(t.adopted ?? null) } : null });
    } catch (e) {
      // 控えを書けなくても、反映は済んでいる（元に戻すが出ないだけ）
      console.warn("Studio: 反映の控えを書けませんでした", e);
    }
  }
  return { result, undo };
}

/** 反映した素材（素材の反映の結果から）。from は案の中の場所、to は反映した先。 */
export function adoptedAssets(root: string, assetsDir: string, r: { written: readonly string[]; renamed: readonly { from: string; to: string }[]; overwritten: readonly { path: string }[] }): AdoptUndoAsset[] {
  return r.written.flatMap((to) => {
    const now = assetStamp(join(root, assetsDir, ...to.split("/")));
    return now ? [{ from: r.renamed.find((x) => x.to === to)?.from ?? to, to, overwrote: r.overwritten.some((x) => x.path === to), ...now }] : [];
  });
}

/**
 * 直前の反映を元に戻す。要求から受け取るのは、依頼の id と、控えの id だけ（戻す中身と場所は、控えと記録が持つ）。
 * - その依頼のいちばん新しい控えだけを戻せる（前の反映は、あとの反映を戻してから）
 * - 反映のあとで依頼が進んでいたら（状態や、取り込みの結果が変わった）、断る
 * - 反映のあとで編集されたファイル、変わった素材があれば、何も戻さずに断る（./agent-adopt-undo.ts の applyAdoptUndo）
 * 戻したら、記録を反映の直前の状態へ戻し（確認待ちへ）、控えを消す。
 */
export function undoAdopt(agents: AgentsApi, ws: StudioWorkspace, data: DataStore, id: unknown, undo: unknown, remote = false): { task: TaskRecord; files: string[]; assets: string[] } {
  if (!agents.enabled) throw new StudioError(403, "この作品では AI に任せる機能を使えません（制限付きで開いています）");
  if (typeof id !== "string" || !/^[\w-]{1,64}$/.test(id) || typeof undo !== "string" || !/^[\w-]{1,64}$/.test(undo)) throw new StudioError(400, "id と undo を送ってください");
  const m = agents.manager();
  const task = m.get(id);
  if (!task) throw new StudioError(404, "その仕事はありません");
  const list = agents.adoptUndo.list(id);
  const entry = list.find((e) => e.id === undo);
  if (!entry) throw new StudioError(404, "反映の控えがありません（もう元に戻したか、古くなって片付けました）");
  if (remote && (entry.assets.length || entry.files.some((f) => f.after === null || !phoneScenarioPath(f.path, agents.scenario)))) {
    throw new StudioError(403, "この操作はPCで実行してください");
  }
  if (list[0]!.id !== entry.id) throw new StudioError(409, "あとの反映を先に元に戻してください");
  if (!task.workcopy || !existsSync(task.workcopy.path)) throw new StudioError(409, "案を破棄したので、反映を元に戻せません");
  if (entry.after && (task.status !== entry.after.status || JSON.stringify(task.adopted ?? null) !== entry.after.adopted)) throw new StudioError(409, "反映のあとで依頼が進んだので、元に戻せません");
  // 素材の口（作業コピーと、作者の素材の置き場）
  const c = assetContext(agents, ws, data, id);
  const assetFile = (path: string) => join(c.root, c.assets, ...path.split("/"));
  const done = applyAdoptUndo(entry, {
    ...agents.undoWriter(),
    assetFile,
    canRestoreAsset: (from) => {
      const trash = readAdopted(c.workcopy.path)[from]?.overwrote?.trash;
      return typeof trash === "string" && listTrash(ws).some((e) => e.id === trash);
    },
    restoreAsset: (from) => void restoreOverwritten(c, from),
    trashAsset: (from, to) => {
      const at = to.indexOf("/");
      if (existsSync(assetFile(to))) trashAssets(ws, [{ kind: to.slice(0, at), path: to.slice(at + 1) }]);
      const record = readAdopted(c.workcopy.path);
      delete record[from];
      writeAdopted(c.workcopy.path, record);
    },
  });
  if (done.assets.length > 0) ws.forgetAssets();
  const restored = entry.before ? m.restoreAdopt(id, entry.before) : task;
  // 記録を変えない反映（素材だけ）を戻したときも、記録の更新を知らせる（素材の画面が、案の素材の一覧を読み直す）
  if (!entry.before) m.touch(task);
  agents.adoptUndo.remove(id, entry.id);
  return { task: restored, ...done };
}
