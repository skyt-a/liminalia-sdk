import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AdoptState } from "@liminalia/agents";
import { storeDir } from "./store-dir.ts";
import { writeAtomic } from "./versions.ts";
import { StudioError } from "./workspace.ts";

/**
 * 反映の「元に戻す」の控え（docs/design/ai-mode.md 第 9 章）。反映が書いたファイルごとの、反映の直前と直後の中身、反映した素材、
 * 反映の直前の記録の状態を、プロジェクトの .liminalia/adopt-undo/ に置く（手元だけ。ゲーム本体には混ぜない）。
 *
 * - 置き場: .liminalia/adopt-undo/<依頼の id>.<控えの id>.json（一回の反映で一つ）
 * - 元に戻せるのは、その依頼のいちばん新しい控えだけ（新しい順に戻す）。戻したら、その控えを消す
 * - 反映のあとで、作者がそのファイルを編集していたら（いまの中身が、反映の直後の中身と違う）、黙って上書きせず、全体を断る（409）。
 *   一つでも違えば、どのファイルも戻さない（シナリオは、変更履歴から戻せる）
 * - 片付け: 依頼に追加で依頼した、再チェックした、案を破棄した、履歴を削除したら、その依頼の控えを消す（案の中身が変わるので、戻せない）。
 *   全体で ADOPT_UNDO_KEEP 件まで、ADOPT_UNDO_DAYS 日まで（新しく控えるときと、開発サーバーが控えをはじめて使うときに、古いものを消す）
 * 要求を断る文は、ここ（src/server の直下）に置く（英語の表は errors-en.ts）。
 */

/** 置き場（プロジェクトからの相対）。 */
export const ADOPT_UNDO_DIR = join(".liminalia", "adopt-undo");
/** 残す控えの数と、日数。 */
export const ADOPT_UNDO_KEEP = 20;
export const ADOPT_UNDO_DAYS = 7;
/** 一つの控えに持つ中身の上限（文字。超える反映は、控えを取らない。元に戻すは出ない）。 */
export const ADOPT_UNDO_MAX_CHARS = 8_000_000;

/** 反映が書いたファイル（プロジェクトからの相対パス）の、反映の直前と直後の中身（null は、無いこと）。 */
export interface AdoptUndoFile {
  path: string;
  before: string | null;
  after: string | null;
}

/** 反映した素材。from は案の中の場所、to は反映した先（どちらも素材のフォルダからの相対）。size と stamp は、反映した直後の大きさと更新の時刻。 */
export interface AdoptUndoAsset {
  from: string;
  to: string;
  /** 同じ名前の素材を上書きした（元の素材はごみ箱にある。残さなかったときは、戻せない）。 */
  overwrote: boolean;
  size: number;
  stamp: number;
}

/** 控えの一つ。 */
export interface AdoptUndoEntry {
  id: string;
  /** 依頼（記録）の id。 */
  task: string;
  /** 反映した時刻（ISO 8601）。 */
  at: string;
  files: AdoptUndoFile[];
  assets: AdoptUndoAsset[];
  /** 反映の直前の記録の状態（記録を変えない反映（素材だけ）は null）。 */
  before: AdoptState | null;
  /** 反映の直後の記録の状態と取り込みの結果（そのあとで依頼が進んでいないかを確かめる。before が null なら null）。 */
  after: { status: string; adopted: string } | null;
}

const ID = /^[\w-]{1,64}$/;

/**
 * プロジェクトの中を指す相対パスか（/ 区切り。上へ出ない、絶対パスでない）。控えのファイルは、プロジェクトのフォルダの中にあるので、
 * 配られたプロジェクトに入っていることがある。元に戻すときは、控えのパスへ書き、消すので、外を指す控えは読まずに捨てる。
 */
export const insideProject = (p: unknown): p is string => typeof p === "string" && p !== "" && p.length <= 1024 && !p.includes("\0") && !/^[\\/]|^[A-Za-z]:|\\/.test(p) && p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");

const isFile = (v: unknown): v is AdoptUndoFile => {
  const f = v as Partial<AdoptUndoFile> | null;
  return !!f && typeof f === "object" && insideProject(f.path) && (f.before === null || typeof f.before === "string") && (f.after === null || typeof f.after === "string");
};
const isAsset = (v: unknown): v is AdoptUndoAsset => {
  const a = v as Partial<AdoptUndoAsset> | null;
  return !!a && typeof a === "object" && insideProject(a.from) && insideProject(a.to) && typeof a.overwrote === "boolean" && typeof a.size === "number" && typeof a.stamp === "number";
};

/** 控えの置き場への出し入れと片付け。 */
export class AdoptUndoStore {
  private swept = false;

  constructor(
    private readonly root: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** 置き場。.liminalia や置き場がリンクなら null（リンク先を並べたり、消したり、そこへ書いたりしない。./store-dir.ts）。 */
  private get dir(): string | null {
    return storeDir(this.root, ADOPT_UNDO_DIR);
  }

  private fileOf(task: string, id: string): string | null {
    const dir = this.dir;
    return dir === null ? null : join(dir, `${task}.${id}.json`);
  }

  /** 置き場の控えの名前（依頼の id と控えの id）。リンクの控えは入れない。 */
  private names(): { task: string; id: string; file: string }[] {
    const dir = this.dir;
    if (dir === null || !existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const m = e.isFile() ? /^([\w-]{1,64})\.([\w-]{1,64})\.json$/.exec(e.name) : null;
      return m ? [{ task: m[1]!, id: m[2]!, file: join(dir, e.name) }] : [];
    });
  }

  private read(file: string): AdoptUndoEntry | null {
    try {
      const v = JSON.parse(readFileSync(file, "utf8")) as Partial<AdoptUndoEntry> | null;
      // 形の合わない控え、プロジェクトの外を指すパスを持つ控えは、読まない（片付けで消える）
      if (!v || typeof v.id !== "string" || !ID.test(v.id) || typeof v.task !== "string" || !ID.test(v.task) || typeof v.at !== "string" || !Array.isArray(v.files) || !v.files.every(isFile) || !Array.isArray(v.assets) || !v.assets.every(isAsset)) return null;
      return { id: v.id, task: v.task, at: v.at, files: v.files, assets: v.assets, before: v.before ?? null, after: v.after ?? null };
    } catch {
      // 読めない控えは、無いものとして扱う（片付けで消える）
      return null;
    }
  }

  /** その依頼の控え（新しい順）。 */
  list(task: string): AdoptUndoEntry[] {
    if (!ID.test(task)) return [];
    this.sweep();
    return this.names()
      .filter((n) => n.task === task)
      .flatMap((n) => this.read(n.file) ?? [])
      .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  }

  /** 控えを書く。書いたものが無い、大きすぎる反映は、控えずに null。 */
  save(entry: Omit<AdoptUndoEntry, "id" | "at">): string | null {
    if (!ID.test(entry.task) || (entry.files.length === 0 && entry.assets.length === 0)) return null;
    const size = entry.files.reduce((n, f) => n + (f.before?.length ?? 0) + (f.after?.length ?? 0), 0);
    if (size > ADOPT_UNDO_MAX_CHARS) return null;
    const at = new Date(this.now());
    // 同じ依頼の前の控えより、あとの時刻にする（同じミリ秒に続けて反映しても、新しい順が決まる）
    const last = this.list(entry.task)[0];
    const stamp = last && last.at >= at.toISOString() ? new Date(Date.parse(last.at) + 1) : at;
    const id = `${stamp.getTime().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const dir = this.dir;
    const file = this.fileOf(entry.task, id);
    if (dir === null || file === null) return null;
    mkdirSync(dir, { recursive: true });
    writeAtomic(file, JSON.stringify({ ...entry, id, at: stamp.toISOString() }));
    this.sweep(true);
    return id;
  }

  /** 控えを一つ消す。 */
  remove(task: string, id: string): void {
    const file = ID.test(task) && ID.test(id) ? this.fileOf(task, id) : null;
    if (file !== null) rmSync(file, { force: true });
  }

  /** その依頼の控えをすべて消す（追加で依頼した、再チェックした、破棄した、履歴を削除した）。 */
  forget(task: string): void {
    for (const n of this.names()) if (n.task === task) rmSync(n.file, { force: true });
  }

  /** 古い控え（数と日数を超えたもの、読めないもの）を消す。force を渡さなければ、開発サーバーごとに一度だけ。 */
  sweep(force = false): void {
    if (this.swept && !force) return;
    this.swept = true;
    const limit = this.now() - ADOPT_UNDO_DAYS * 24 * 3600_000;
    const kept: { at: number; file: string }[] = [];
    for (const n of this.names()) {
      const e = this.read(n.file);
      const at = e ? Date.parse(e.at) : Number.NaN;
      if (!e || !Number.isFinite(at) || at < limit) rmSync(n.file, { force: true });
      else kept.push({ at, file: n.file });
    }
    kept.sort((a, b) => b.at - a.at);
    for (const old of kept.slice(ADOPT_UNDO_KEEP)) rmSync(old.file, { force: true });
  }
}

/** 素材のファイルの、いまの大きさと更新の時刻（無ければ null）。 */
export function assetStamp(file: string): { size: number; stamp: number } | null {
  try {
    const st = statSync(file);
    return st.isFile() ? { size: st.size, stamp: Math.floor(st.mtimeMs) } : null;
  } catch {
    // 無い
    return null;
  }
}

/** 元に戻すときに使う、プロジェクトへの書き込み（開発サーバーが渡す）。 */
export interface AdoptUndoHost {
  /** いまの中身（無ければ null）。 */
  read(path: string): string | null;
  /** 中身を書く（シナリオは、制作画面の書き込みで、変更履歴に残す）。 */
  write(path: string, text: string): void;
  /** 消す（反映で足したファイル。シナリオは、ごみ箱へ）。 */
  remove(path: string): void;
  /** 素材のファイルの場所（素材のフォルダからの相対パスから）。 */
  assetFile(path: string): string;
  /** 上書きした素材を戻せるか（元の素材が、ごみ箱に残っているか）。from は、案の中の場所。 */
  canRestoreAsset(from: string): boolean;
  /** 上書きした素材を戻す（新しい素材はごみ箱へ、元の素材をごみ箱から）。 */
  restoreAsset(from: string): void;
  /** 反映で足した素材を、ごみ箱へ入れ、反映の記録から外す。 */
  trashAsset(from: string, to: string): void;
}

/**
 * 控えを使って、反映を元に戻す。確かめ（どれか一つでも合わなければ、何も戻さずに 409）のあと、ファイル、素材の順に戻す。
 * 記録を戻すのは呼ぶ側（TaskManager.restoreAdopt）。戻したファイルと素材のパスを返す。
 */
export function applyAdoptUndo(entry: AdoptUndoEntry, host: AdoptUndoHost): { files: string[]; assets: string[] } {
  // 反映のあとで編集されたファイル（いまの中身が、反映の直後と違う）があれば、黙って上書きせず、全体を断る
  const edited = entry.files.filter((f) => host.read(f.path) !== f.after).map((f) => f.path);
  if (edited.length > 0) throw new StudioError(409, `反映のあとで編集されたファイルがあるので、元に戻せません: ${edited.join("、")}`);
  const changed = entry.assets.filter((a) => {
    const now = assetStamp(host.assetFile(a.to));
    return !now || now.size !== a.size || now.stamp !== a.stamp;
  });
  if (changed.length > 0) throw new StudioError(409, `反映のあとで変わった素材があるので、元に戻せません: ${changed.map((a) => a.to).join("、")}`);
  const lost = entry.assets.filter((a) => a.overwrote && !host.canRestoreAsset(a.from));
  if (lost.length > 0) throw new StudioError(409, `上書きする前の素材がごみ箱に無いので、元に戻せません: ${lost.map((a) => a.to).join("、")}`);
  // ファイルは、書いた順の逆に戻す。途中で書けなくなったら、そこまでを反映の直後へ戻してから断る
  const done: AdoptUndoFile[] = [];
  try {
    for (const f of [...entry.files].reverse()) {
      if (f.before === null) host.remove(f.path);
      else host.write(f.path, f.before);
      done.push(f);
    }
  } catch (e) {
    console.error(e);
    for (const f of done.reverse()) {
      try {
        if (f.after === null) host.remove(f.path);
        else host.write(f.path, f.after);
      } catch (back) {
        console.error(`Studio: 反映を元に戻す途中で書き戻せませんでした: ${f.path}`, back);
      }
    }
    throw new StudioError(409, "反映を元に戻せませんでした。.liminalia やシナリオのフォルダに書き込めるか確認してください");
  }
  for (const a of [...entry.assets].reverse()) {
    if (a.overwrote) host.restoreAsset(a.from);
    else host.trashAsset(a.from, a.to);
  }
  return { files: entry.files.map((f) => f.path), assets: entry.assets.map((a) => a.to) };
}
