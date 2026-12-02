import { lstatSync, watch, type FSWatcher } from "node:fs";
import type { Workcopy } from "@liminalia/agents";
import type { AgentPlayResult } from "../protocol.ts";
import type { DraftAssetReads } from "./agent-assets.ts";

export interface DraftReads extends DraftAssetReads {
  play?: { key: string; result: AgentPlayResult };
}

/** 確認中の案だけを見張る。外で作業コピーを書き替えたときも、次の表示から読み直す。 */
export class DraftCache {
  private readonly entries = new Map<string, { watch: FSWatcher; ino: number; dev: number; updated: string; reads: DraftReads }>();

  read(workcopy: Workcopy, updated: string): DraftReads | undefined {
    if (workcopy.assetsLinked) return;
    const path = workcopy.path;
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) return;
    const prev = this.entries.get(path);
    if (prev && prev.ino === stat.ino && prev.dev === stat.dev && prev.updated === updated) {
      this.entries.delete(path);
      this.entries.set(path, prev);
      return prev.reads;
    }
    this.drop(path);
    try {
      const invalidate = () => { if (this.entries.get(path)?.watch === watcher) this.drop(path); };
      const watcher = watch(path, { recursive: true, persistent: false }, invalidate);
      watcher.on("error", invalidate);
      const reads: DraftReads = {};
      this.entries.set(path, { watch: watcher, ino: stat.ino, dev: stat.dev, updated, reads });
      if (this.entries.size > 12) this.drop(this.entries.keys().next().value!);
      return reads;
    } catch {
      // 見張れないディスクでは、表示するたびに実ファイルから読む。
      return;
    }
  }

  private drop(path: string): void {
    this.entries.get(path)?.watch.close();
    this.entries.delete(path);
  }

  close(): void {
    for (const path of this.entries.keys()) this.drop(path);
  }
}
