import { containedFile as workFile, containedPath } from "@liminalia/project/contained-path";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

/**
 * 作業コピーで増えた・変わった素材（docs/design/ai-mode.md 第 10 章 3）。素材には変更履歴がないので、作業コピーを作るとき、作者の素材の
 * 一覧（大きさと更新の時刻。どれも stat だけで読める）を覚えておき、あとで作業コピーの素材と比べる。
 * 素材の写し（APFS などの clone、ふつうの写し）は更新の時刻を保つので、書き換えていない素材は一覧と同じになる。
 * 以前の版で作った作業コピーの素材が作者の素材へのリンクなら、書いた素材がもう作者の素材に入っているので、
 * 比べず、assetsTouched の一覧（書き換えられたもの）だけを返す（反映の選びは成り立たない）。
 *
 * 作業コピーの素材は、エージェントが置いたものなので信用しない: 記号リンクはたどらない、素材のフォルダの外へ出ない（比べるのも、読むのも）。
 */

/** 作業コピーの中の、作った時点の素材の一覧の置き場（作業コピーの置き場所からの相対）。 */
export const ASSET_SNAPSHOT = join(".liminalia-task", "assets-base.json");

/** 外部の素材も、案では専用フォルダの中に置く。 */
export function workcopyAssets(assets: string): string {
  return isAbsolute(assets) || assets.split(/[\\/]/).includes("..") ? ".liminalia-task/assets" : assets;
}

/** 素材の一覧の一つ（大きさと、更新の時刻のミリ秒）。 */
export type AssetStamp = [size: number, mtimeMs: number, authorMtimeMs?: number];

/** 反映しない素材（動くコードと、制作画面の状態。素材のフォルダの中にあっても）。 */
export const ASSET_SKIP = /\.(?:[cm]?[jt]sx?)$/i;

/** 素材のフォルダの中の通常のファイル（相対パスは / 区切り）。記号リンクとその先、通常でないものは入れない。 */
export function assetFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    let entries;
    try {
      entries = readdirSync(join(dir, rel), { withFileTypes: true });
    } catch {
      // 読めないフォルダは飛ばす
      return;
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) out.push(r);
    }
  };
  if (existsSync(dir)) walk("");
  return out.sort();
}

/** 素材の一覧を作る（stat だけ。大きな作品でも、中身は読まない）。 */
export function snapshotAssets(dir: string, sourceDir?: string): Record<string, AssetStamp> {
  const out: Record<string, AssetStamp> = {};
  for (const f of assetFiles(dir)) {
    const st = lstatSync(join(dir, f));
    const time = Math.floor(st.mtimeMs);
    // 通常コピーでは更新時刻の精度がディスクごとに異なる。作者側と案側をそれぞれの時刻で比べる。
    const original = sourceDir ? statSync(join(sourceDir, f), { throwIfNoEntry: false }) : undefined;
    const sourceTime = original ? Math.floor(original.mtimeMs) : time;
    out[f] = time === sourceTime ? [st.size, time] : [st.size, time, sourceTime];
  }
  return out;
}

/** 作業コピーを作るときの素材の一覧を、作業コピーの中に書く。 */
export function writeSnapshot(workcopy: string, snapshot: Record<string, AssetStamp>): void {
  writeFileSync(workFile(workcopy, ASSET_SNAPSHOT), JSON.stringify(snapshot));
}

/** 素材のフォルダの外の、反映した素材の記録の置き場（作業コピーの置き場所からの相対）。作業コピーといっしょに消える。 */
const ASSET_ADOPTED = join(".liminalia-task", "assets-adopted.json");

/** 反映した素材（作業コピーの中の素材のパス → どこへ入れたか）。 */
export interface AssetAdopted {
  /** 反映した先（素材のフォルダからの相対パス。別の名前で足したときは、その名前）。 */
  to: string;
  /** 反映した時刻（ISO 8601）。 */
  at: string;
  /** 同じ名前の素材を上書きしたとき。trash は、元の素材を入れたごみ箱の id（残さなかったときは null）。 */
  overwrote?: { trash: string | null };
}

/** 反映した素材の記録を読む（無いか読めなければ空。形の違う項目はその項目だけ捨てる）。 */
export function readAdopted(workcopy: string): Record<string, AssetAdopted> {
  const out: Record<string, AssetAdopted> = {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(workFile(workcopy, ASSET_ADOPTED), "utf8"));
  } catch {
    // まだ何も反映していない、または壊れた記録
    return out;
  }
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw)) {
    const r = v as { to?: unknown; at?: unknown; overwrote?: { trash?: unknown } };
    if (!r || typeof r !== "object" || typeof r.to !== "string" || typeof r.at !== "string") continue;
    if (r.overwrote !== undefined) {
      const trash = r.overwrote && typeof r.overwrote === "object" ? r.overwrote.trash : undefined;
      if (trash !== null && typeof trash !== "string") continue;
      out[k] = { to: r.to, at: r.at, overwrote: { trash } };
    } else out[k] = { to: r.to, at: r.at };
  }
  return out;
}

/** 反映した素材の記録を書く。 */
export function writeAdopted(workcopy: string, record: Record<string, AssetAdopted>): void {
  writeFileSync(workFile(workcopy, ASSET_ADOPTED), JSON.stringify(record));
}

function readSnapshot(workcopy: string): Record<string, AssetStamp> | null {
  try {
    const raw = JSON.parse(readFileSync(workFile(workcopy, ASSET_SNAPSHOT), "utf8")) as Record<string, unknown>;
    const out: Record<string, AssetStamp> = {};
    for (const [k, v] of Object.entries(raw)) if (Array.isArray(v) && typeof v[0] === "number" && typeof v[1] === "number") out[k] = typeof v[2] === "number" ? [v[0], v[1], v[2]] : [v[0], v[1]];
    return out;
  } catch {
    // 一覧の無い（前の版で作った）作業コピー
    return null;
  }
}

/** 作業コピーの素材の変わり方。added: 作者の素材に無い（か、作った時点に無かった）、modified: 作った時点と大きさか更新の時刻が違う。 */
export interface AssetChangeRaw {
  /** 素材のフォルダからの相対パス（/ 区切り。"backgrounds/cape_dawn.png"）。 */
  path: string;
  status: "added" | "modified";
  /** 作業コピーのファイルの大きさ。 */
  size: number;
  /** いまの作者の素材の大きさ（同じパスに無ければ null）。 */
  existing: number | null;
  /** 作業コピーを作ったあとに、作者も同じ素材を変えている（作った時点の一覧と、いまの作者の素材が違う）。 */
  authorChanged: boolean;
  /** 作った時点の一覧が無い作業コピーで、作った時点が分からないまま比べた（大きさだけ）。 */
  unsure?: true;
}

export interface AssetDiff {
  /** 作業コピーが素材を作者の素材へのリンクにしていた（書いた素材はもう作者の素材に入っている。反映は選べない）。 */
  linked: boolean;
  changes: AssetChangeRaw[];
  /** 作業コピーに無くなっていた素材（反映では消さない。数だけ知らせる）。 */
  removed: number;
}

/**
 * 作業コピーの素材を、作った時点の一覧と、いまの作者の素材と比べる。リンクのときは changes は空で linked を立てる。
 * 動くコード（.js、.ts など）は、素材のフォルダの中でも数えない。
 */
export function diffAssets(w: { path: string; assetsLinked?: boolean }, root: string, assets = "assets"): AssetDiff {
  if (w.assetsLinked) return { linked: true, changes: [], removed: 0 };
  const mine = join(w.path, workcopyAssets(assets));
  const author = resolve(root, assets);
  if (!containedPath(w.path, mine) || lstatSync(mine, { throwIfNoEntry: false })?.isSymbolicLink()) return { linked: false, changes: [], removed: 0 };
  const base = readSnapshot(w.path);
  const changes: AssetChangeRaw[] = [];
  const present = new Set<string>();
  for (const f of assetFiles(mine)) {
    present.add(f);
    if (ASSET_SKIP.test(f)) continue;
    const st = lstatSync(join(mine, f));
    const was = base?.[f];
    // 写したままの素材では、作者側のファイルを調べる必要がない。
    if (was && st.size === was[0] && Math.floor(st.mtimeMs) === was[1]) continue;
    let now: { size: number; mtimeMs: number } | null = null;
    try {
      const a = lstatSync(join(author, f));
      if (a.isFile()) now = { size: a.size, mtimeMs: Math.floor(a.mtimeMs) };
    } catch {
      // 作者の素材に同じパスが無い
    }
    const authorChanged = !!was && !!now && (now.size !== was[0] || now.mtimeMs !== (was[2] ?? was[1]));
    if (base) {
      if (!was) changes.push({ path: f, status: "added", size: st.size, existing: now?.size ?? null, authorChanged: false });
      else changes.push({ path: f, status: "modified", size: st.size, existing: now?.size ?? null, authorChanged });
    } else if (!now) changes.push({ path: f, status: "added", size: st.size, existing: null, authorChanged: false });
    else if (now.size !== st.size) changes.push({ path: f, status: "modified", size: st.size, existing: now.size, authorChanged: false, unsure: true });
  }
  const removed = base ? Object.keys(base).filter((f) => !present.has(f) && !ASSET_SKIP.test(f)).length : 0;
  return { linked: false, changes, removed };
}
