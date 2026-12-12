import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { constants, open, type FileHandle } from "node:fs/promises";
import { containedPath } from "@liminalia/project/contained-path";
import { extname, join, relative, sep } from "node:path";
import { assetsTouched, diffAssets, openWorkcopy, readAdopted, textFiles, workcopyAssets, writeAdopted, type AdoptResult, type AdoptRewrite, type Workcopy } from "@liminalia/agents";
import type { AssetAdoptItem, AssetAdoptRequest, AssetAdoptResult, AssetChange, AssetChangeList, AssetMedia, AssetSkipReason } from "@liminalia/editor/asset-change-types";
import { matchLines } from "@liminalia/editor/line-diff";
import { rewriteAssetInScript } from "@liminalia/editor/name-rename";
import { assetReferences, MEDIA_EXTENSIONS, MEDIA_TYPES, projectMacros } from "@liminalia/lang";
import type { AssetUse } from "../protocol.ts";
import type { AgentsApi } from "./agents.ts";
import { assetProblem, type DataStore } from "./data-store.ts";
import { imageHeadSize } from "./image-head.ts";
import { assetUsage, listTrash, restoreTrash, trashAssets } from "./manage.ts";
import { StudioError, type StudioWorkspace } from "./workspace.ts";

/**
 * AI の案（作業コピー）で増えた、変わった素材の一覧と反映（docs/design/ai-mode.md 第 10 章 3。画面案「素材の変更」）。
 * 増えた素材と書き換えた素材の見分けは @liminalia/agents の assets.ts（作業コピーを作った時点の一覧と比べる）。ここは、それを画面に出す形にし、
 * 選んだ素材を作者の素材へ書く。
 *
 * - 作業コピーの素材はエージェントが置いたものなので信用しない。名前は素材の決まり（./data-store.ts の assetProblem。upload と同じ）、
 *   読むのは通常のファイルだけ（記号リンクと、作業コピーの素材のフォルダの外へ出るものは読まない）。コード（.js、.ts）と、隠しフォルダ
 *   （.liminalia など）は出さず、書かない。置き場は、その素材と同じ種類のフォルダの中だけ。
 * - 素材には変更履歴がないので、上書きの元の素材は制作画面のごみ箱（.liminalia/trash）へ入れてから書く（一つの素材ごとに別の id。残さない指定もできる）。
 *   書けなければ元の場所へ戻す。ごみ箱の「戻す」は戻す先に新しい素材があると断るので、「元に戻す」（restoreOverwritten）は、新しい素材をごみ箱へ入れてから戻す。
 * - 別の名前や別の置き場にして足したものは、台本を反映するときに、案で変えた行の素材の指定だけを新しい名前にする（案で変えていない行は、
 *   いまのプロジェクトの素材を指したまま）。案の作業コピーは書き換えない。
 * - 反映したものは、作業コピーの中に記録する（反映済みの表示と、「元に戻す」に使う）。
 */

/** 作業コピーを読む・反映する前の用意（仕事の記録と作業コピー、作者の作品）。 */
export interface AssetContext {
  ws: StudioWorkspace;
  data: DataStore;
  workcopy: Workcopy;
  /** 作品のフォルダ。 */
  root: string;
  /** 素材のフォルダ（作品からの相対、/ 区切り）。 */
  assets: string;
  /** 台本のフォルダ（作品からの相対、/ 区切り）。 */
  scenario: string;
  /** 仕事が動いている途中（反映しない）。 */
  busy?: boolean;
}

/** 見本にする素材の大きさの上限（画像と音を、画面へそのまま返す）。 */
const PREVIEW_LIMIT = 64 * 1024 * 1024;
/** 置き場の選びに出すフォルダの数と深さの上限。 */
const FOLDER_LIMIT = 60;
const FOLDER_DEPTH = 4;

const hiddenPath = (p: string) => p.split("/").some((s) => s === "" || s.startsWith("."));
const nfc = (s: string) => s.normalize("NFC");

const mediaOf = (path: string): AssetMedia => {
  const ext = extname(path).toLowerCase();
  return MEDIA_EXTENSIONS.image.includes(ext) ? "image" : MEDIA_EXTENSIONS.audio.includes(ext) ? "audio" : "other";
};

/** 作者の素材のフォルダ（作品の外のディスクにあってもよい）。 */
const projectAssets = (c: AssetContext) => c.ws.project.paths.assets;
const draftAssets = (c: AssetContext) => join(c.workcopy.path, workcopyAssets(c.assets));

/** 作業コピーの素材のファイル。通常のファイルで、作業コピーの素材のフォルダの中にあるものだけ（読めなければ null）。 */
function draftFile(c: AssetContext, path: string): { file: string; size: number; mtimeMs: number; ino: number; dev: number } | null {
  if (!containedPath(c.workcopy.path, draftAssets(c))) return null;
  if (hiddenPath(path) || path.includes("\\") || path.includes("\0")) return null;
  const file = join(draftAssets(c), ...path.split("/"));
  try {
    const st = lstatSync(file);
    if (!st.isFile()) return null;
    // 途中のフォルダが記号リンクで外を指していても、実際の場所が素材のフォルダの中にあることを確かめる
    const real = realpathSync(file);
    const top = realpathSync(draftAssets(c));
    if (!real.startsWith(top + sep)) return null;
    return { file, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, dev: st.dev };
  } catch {
    // 無い・読めない
    return null;
  }
}

/**
 * 同じ置き場で、別の名前で足すときの名前（cape_dusk.png → cape_dusk_2.png。_2 が使われていれば _3。すでに _2 の名前なら次の番号から）。
 * taken は、この一覧か反映で使う名前（reserve が true のとき、選んだ名前を足す）。
 */
function freeName(c: AssetContext, path: string, taken: Set<string>, reserve = true): string {
  const at = path.lastIndexOf("/");
  const dir = at < 0 ? "" : path.slice(0, at + 1);
  const file = path.slice(at + 1);
  const ext = extname(file);
  const stem = file.slice(0, file.length - ext.length);
  const m = /^(.*)_(\d+)$/.exec(stem);
  const name = m ? m[1]! : stem;
  for (let n = m ? Number(m[2]) + 1 : 2; ; n++) {
    const candidate = `${dir}${name}_${n}${ext}`;
    if (taken.has(candidate) || existsSync(join(projectAssets(c), ...candidate.split("/"))) || existsSync(join(draftAssets(c), ...candidate.split("/")))) continue;
    if (reserve) taken.add(candidate);
    return candidate.slice(dir.length);
  }
}

/** 置き場の選び（その種類のフォルダと、その中のフォルダ。作者の素材と案の素材のどちらにあるものも）。 */
function folderChoices(c: AssetContext, kind: string, current: string): string[] {
  const out = new Set<string>([kind, current]);
  for (const root of [projectAssets(c), draftAssets(c)]) {
    const walk = (rel: string, depth: number): void => {
      if (depth > FOLDER_DEPTH || out.size >= FOLDER_LIMIT) return;
      let entries;
      try {
        entries = readdirSync(join(root, ...rel.split("/")), { withFileTypes: true });
      } catch {
        // まだ無い種類のフォルダ
        return;
      }
      for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (!e.isDirectory() || e.isSymbolicLink() || e.name.startsWith(".")) continue;
        out.add(`${rel}/${e.name}`);
        walk(`${rel}/${e.name}`, depth + 1);
      }
    };
    walk(kind, 0);
  }
  return [...out];
}

/** 案の台本（作業コピーの scenario の .lim）の、素材の使われ方（"種類/パス" → 最初の場所と数）。 */
function draftUses(c: AssetContext): Map<string, { first: AssetUse; count: number }> {
  const names = textFiles(c.workcopy.path, workcopyAssets(c.assets), c.scenario)
    .filter((f) => f.startsWith(`${c.scenario}/`) && f.endsWith(".lim"))
    .map((f) => f.slice(c.scenario.length + 1, -4));
  const scripts = names.map((name) => [name, c.ws.parseText(name, readFileSync(join(c.workcopy.path, c.scenario, `${name}.lim`), "utf8"))] as const);
  const macros = projectMacros(scripts, (n) => c.ws.commands.get(n));
  const out = new Map<string, { first: AssetUse; count: number }>();
  for (const [file, script] of scripts) {
    for (const r of assetReferences(script, c.ws.commands, macros)) {
      const key = nfc(`${r.folder}/${r.path}`);
      const hit = out.get(key);
      if (hit) hit.count++;
      else out.set(key, { first: { in: "script", file, line: r.line }, count: 1 });
    }
  }
  return out;
}

/** 見張っている作業コピーの読み取り結果。反映時の検査には使わない。 */
export interface DraftAssetReads {
  diff?: { revision: number; value: ReturnType<typeof diffAssets> };
  uses?: { cast: StudioWorkspace["castFile"]; commands: StudioWorkspace["commands"]; value: ReturnType<typeof draftUses> };
  count?: { revision: number; value: number };
}

function readDiff(c: AssetContext, cache?: DraftAssetReads) {
  if (cache?.diff?.revision === c.ws.assetRevision) return cache.diff.value;
  const value = diffAssets(c.workcopy, c.root, c.assets);
  if (cache) cache.diff = { revision: c.ws.assetRevision, value };
  return value;
}

export function assetChangeCount(c: AssetContext, cache?: DraftAssetReads): number {
  if (cache?.count?.revision === c.ws.assetRevision) return cache.count.value;
  const value = readDiff(c, cache).changes.filter(ch => ch.path.indexOf("/") > 0 && draftFile(c, ch.path)).length;
  if (cache) cache.count = { revision: c.ws.assetRevision, value };
  return value;
}

function readDraftUses(c: AssetContext, cache?: DraftAssetReads) {
  if (cache?.uses?.cast === c.ws.castFile && cache.uses.commands === c.ws.commands) return cache.uses.value;
  const value = draftUses(c);
  if (cache) cache.uses = { cast: c.ws.castFile, commands: c.ws.commands, value };
  return value;
}

/** 作業コピーで増えた、変わった素材の一覧（uses を false にすると、使われ方を調べない。反映の前の確かめに使う）。 */
export function listAssetChanges(c: AssetContext, uses = true, cache?: DraftAssetReads): AssetChangeList {
  const diff = readDiff(c, cache);
  if (diff.linked) return { linked: true, touched: assetsTouched(c.workcopy, c.root, c.assets), removed: 0, items: [] };
  const adopted = readAdopted(c.workcopy.path);
  const wanted = uses ? diff.changes.filter(x => x.existing !== null || adopted[x.path]).map(x => adopted[x.path]?.to ?? x.path) : [];
  const current = wanted.length ? assetUsage(c.ws, wanted) : {};
  const draft = uses ? readDraftUses(c, cache) : new Map<string, { first: AssetUse; count: number }>();
  const taken = new Set<string>();
  const items: AssetChange[] = [];
  for (const ch of diff.changes) {
    const slash = ch.path.indexOf("/");
    // 種類のフォルダの外のファイルと、隠しフォルダの中は素材として扱わない
    if (slash <= 0 || hiddenPath(ch.path)) continue;
    const kind = ch.path.slice(0, slash);
    const rest = ch.path.slice(slash + 1);
    const file = draftFile(c, ch.path);
    if (!file) continue;
    const size = imageHeadSize(file.file, file.mtimeMs, file.size);
    const problem = assetProblem(projectAssets(c), kind, rest, file.size);
    const saved = adopted[ch.path];
    const found = saved || ch.existing !== null ? current[saved?.to ?? ch.path] : null;
    const dd = draft.get(nfc(ch.path));
    const at = ch.path.lastIndexOf("/");
    const item: AssetChange = {
      path: ch.path,
      kind,
      name: ch.path.slice(at + 1),
      status: ch.status,
      media: mediaOf(ch.path),
      size: file.size,
      stamp: Math.floor(file.mtimeMs),
      ...(size ?? {}),
      existing: ch.existing === null ? null : { size: ch.existing },
      authorChanged: ch.authorChanged,
      ...(ch.unsure ? { unsure: true as const } : {}),
      uses: found && found.length > 0 ? { first: found[0]!, more: found.length - 1 } : !saved && dd && ch.existing === null ? { first: dd.first, more: dd.count - 1 } : null,
      ...(uses ? { draft: dd ? { first: dd.first, more: dd.count - 1 } : null } : {}),
      alt: freeName(c, ch.path, taken, ch.existing !== null),
      folders: folderChoices(c, kind, ch.path.slice(0, at)),
      ...(problem ? { refused: problem.code } : {}),
      ...(adopted[ch.path] ? { adopted: { to: adopted[ch.path]!.to, ...(adopted[ch.path]!.overwrote ? { overwrote: adopted[ch.path]!.overwrote! } : {}) } } : {}),
    };
    items.push(item);
  }
  // 新しい素材、同じ名前があるもの、の順（それぞれ名前順）
  items.sort((a, b) => Number(a.existing !== null) - Number(b.existing !== null) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { linked: false, touched: [], removed: diff.removed, items, ...(uses ? { draftUses: Object.fromEntries([...draft].map(([key, v]) => [key, v.count])) } : {}) };
}

/**
 * 確認カードの「すべて反映」で、台本といっしょに反映する素材の選び。
 * 新しく追加された競合のない素材はそのまま足し、作業コピーを作った時点の素材を書き換えたものは、作者があとから変えていなければ
 * 同じパスへ上書きする（素材の画面の既定と同じ。元の素材はごみ箱へ残る）。同じ名前の追加、作者も変えた素材、作成時の一覧がなく
 * 書き換えか確かめられない素材は、どちらを残すかを作者に選ばせるため、ここでは反映しない。
 */
export function automaticAssetAdoptItems(c: AssetContext): AssetAdoptItem[] {
  const list = listAssetChanges(c, false);
  if (list.linked) return [];
  return list.items.flatMap((i) => {
    if (i.adopted || i.refused) return [];
    if (i.status === "added" && i.existing === null && !i.unsure) return [{ path: i.path }];
    if (i.status === "modified" && i.existing !== null && !i.authorChanged && !i.unsure) return [{ path: i.path, conflict: "replace-original" as const }];
    return [];
  });
}

/** 見本にする素材（作業コピーの、画像と音のファイル）。見つからない、外を指す、記号リンク、画像と音のほかの種類は断る。 */
export function assetChangeFile(c: AssetContext, path: string): { file: string; type: string; size: number } {
  const file = draftFile(c, path);
  if (!file) throw new StudioError(404, "案の素材がありません");
  const ext = extname(path).toLowerCase();
  if (!MEDIA_EXTENSIONS.image.includes(ext) && !MEDIA_EXTENSIONS.audio.includes(ext)) throw new StudioError(415, "見本を出せない種類の素材です");
  if (file.size > PREVIEW_LIMIT) throw new StudioError(413, "見本にするには大きすぎる素材です");
  return { file: file.file, type: MEDIA_TYPES[ext] ?? "application/octet-stream", size: file.size };
}

/** 案のテストプレイに出す画像。古いリンク式の案だけは作品の素材 URL を使う。 */
export async function openDraftPlayImage(c: AssetContext, path: string): Promise<{ handle: FileHandle; type: string } | { location: string }> {
  const ext = extname(path).toLowerCase();
  if (!MEDIA_EXTENSIONS.image.includes(ext)) throw new StudioError(415, "画像を指定してください");
  if (!path.includes("/") || hiddenPath(path) || /[\\\p{Cc}]/u.test(path)) throw new StudioError(400, "画像のパスが不正です");
  if (c.workcopy.assetsLinked) return { location: `/assets/${path.split("/").map(encodeURIComponent).join("/")}` };
  const image = draftFile(c, path);
  if (!image) throw new StudioError(404, "案の画像がありません");
  // 読み出す直前に消えた画像やリンクは、どちらも下で 404 として返す。
  const handle = await open(image.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(() => null);
  if (!handle) throw new StudioError(404, "案の画像がありません");
  try {
    const st = await handle.stat();
    // 検査後に入れ替わったファイルを配らない。配信には検査したハンドルをそのまま使う。
    if (!st.isFile() || st.ino !== image.ino || st.dev !== image.dev || !containedPath(c.workcopy.path, image.file) || !containedPath(draftAssets(c), image.file)) throw new StudioError(404, "案の画像がありません");
    return { handle, type: MEDIA_TYPES[ext]! };
  } catch (e) {
    await handle.close();
    throw e;
  }
}

/** 反映済みの記録（別の名前や別の置き場にして足したもの）から、種類ごとの「案の中の名前 → 反映した名前」の対応を作る。 */
function recordedMoves(record: ReturnType<typeof readAdopted>): Map<string, Map<string, string>> {
  const moves = new Map<string, Map<string, string>>();
  for (const [from, done] of Object.entries(record)) {
    const kind = from.slice(0, from.indexOf("/"));
    if (done.to === from || !done.to.startsWith(`${kind}/`)) continue;
    const map = moves.get(kind) ?? new Map<string, string>();
    map.set(from.slice(kind.length + 1), done.to.slice(kind.length + 1));
    moves.set(kind, map);
  }
  return moves;
}

/**
 * これまでに反映した素材（記録）に合わせて、案の台本の素材の指定を書き換える取り込みの書き換え（別の名前や別の置き場にした素材が無ければ undefined）。
 * 素材を先に反映し、台本を後で反映するとき（確認の面の「反映」を含む）にも、台本の指定が合うようにする。
 */
export function adoptedAssetRewrite(c: AssetContext): AdoptRewrite | undefined {
  const moves = recordedMoves(readAdopted(c.workcopy.path));
  return moves.size > 0 ? scenarioRewrite(c, moves) : undefined;
}

/** 反映する素材を、書き換えた置き場と名前に合わせて台本の指定に反映する書き換え（案で変えた行だけ）。 */
function scenarioRewrite(c: AssetContext, moves: ReadonlyMap<string, ReadonlyMap<string, string>>): AdoptRewrite {
  return (path, theirs, base) => {
    if (!path.startsWith(`${c.scenario}/`) || !path.endsWith(".lim")) return theirs;
    const name = path.slice(c.scenario.length + 1, -4);
    const lines = theirs.split("\n");
    // 案で変えていない行（作業コピーを作ったときと同じ行）は、いまのプロジェクトの素材を指したままにする
    const kept = new Set(matchLines((base ?? "").split("\n"), lines).map(([, j]) => j));
    let text = theirs;
    for (const [kind, map] of moves) {
      const script = c.ws.parseText(name, text);
      const others = c.ws.files().filter((f) => f !== name).map((f) => [f, c.ws.script(f).script] as const);
      const macros = projectMacros([[name, script] as const, ...others], (n) => c.ws.commands.get(n));
      const r = rewriteAssetInScript(text, script, c.ws.commands, kind, map, macros);
      if (r.changed.length === 0) continue;
      const before = text.split("\n");
      const after = r.text.split("\n");
      // 台本の書き換えは行の数を変えない。変わっていれば、安全のため替えない
      if (after.length !== before.length) continue;
      text = before.map((l, i) => (kept.has(i) ? l : after[i]!)).join("\n");
    }
    return text;
  };
}

/**
 * 選んだ素材を作者の素材へ反映する。scenario を渡して req.scenario が true のときは、そのあとに案の台本なども反映する
 * （渡された関数が書き換えを受けて取り込み、結果を返す）。
 */
export function adoptAssetChanges(c: AssetContext, req: AssetAdoptRequest, scenario?: (rewrite: AdoptRewrite | undefined) => AdoptResult): AssetAdoptResult {
  if (c.busy) throw new StudioError(409, "仕事の途中です。終わってから反映してください");
  const list = listAssetChanges(c, false);
  if (list.linked) throw new StudioError(409, "この案の素材は作者の素材へのリンクなので、選んで反映できません");
  const byPath = new Map(list.items.map((i) => [i.path, i] as const));
  const record = readAdopted(c.workcopy.path);
  const result: AssetAdoptResult = { written: [], renamed: [], overwritten: [], skipped: [] };
  const taken = new Set<string>();
  const keep = req.keepOriginals !== false;
  const skip = (path: string, reason: AssetSkipReason) => result.skipped.push({ path, reason });
  for (const item of req.items) {
    const change = byPath.get(item.path);
    if (!change) {
      skip(item.path, "unchanged");
      continue;
    }
    if (change.adopted) {
      skip(item.path, "adopted");
      continue;
    }
    if (change.refused) {
      skip(item.path, change.refused);
      continue;
    }
    const at = change.path.lastIndexOf("/");
    const dir = item.dest ?? change.path.slice(0, at);
    // 置き場は、その素材と同じ種類のフォルダの中だけ（別の種類のフォルダへ移すと、台本の指定が合わなくなる）
    if (dir !== change.kind && !dir.startsWith(`${change.kind}/`)) {
      skip(item.path, "dest");
      continue;
    }
    const wanted = `${dir}/${change.name}`;
    const problem = assetProblem(projectAssets(c), change.kind, wanted.slice(change.kind.length + 1), change.size);
    if (problem) {
      skip(item.path, problem.code === "name" ? "dest" : problem.code);
      continue;
    }
    const target = join(projectAssets(c), ...wanted.split("/"));
    let isFile = false;
    try {
      const st = lstatSync(target);
      if (!st.isFile()) {
        skip(item.path, "dest");
        continue;
      }
      isFile = true;
    } catch {
      // 置き場に同じ名前が無い
    }
    const draft = draftFile(c, change.path);
    const bytes = draft ? readFileSync(draft.file) : null;
    if (!bytes) {
      skip(item.path, "read");
      continue;
    }
    let to = wanted;
    let trash: string | null = null;
    if (item.conflict === "replace-original" && (wanted !== change.path || change.status !== "modified" || !isFile || change.authorChanged || change.unsure)) {
      skip(item.path, "changed");
      continue;
    }
    const overwrite = isFile && (item.conflict === "overwrite" || item.conflict === "replace-original");
    if (isFile && !overwrite) to = `${dir}/${freeName(c, wanted, taken)}`;
    try {
      // 元の素材はごみ箱へ（書けなければ戻す）。残さない指定のときは、そのまま上書きする
      if (overwrite && keep) trash = trashAssets(c.ws, [{ kind: change.kind, path: wanted.slice(change.kind.length + 1) }]).id;
      try {
        c.data.upload(change.kind, to.slice(change.kind.length + 1), bytes, overwrite && !keep, { journals: c.ws.journals, after: () => c.ws.forgetAssets() });
      } catch (e) {
        if (trash) restoreTrash(c.ws, trash);
        throw e;
      }
    } catch {
      // 書けなかった（元の素材は元の場所にある）
      skip(item.path, "write");
      continue;
    }
    result.written.push(to);
    if (to !== change.path) result.renamed.push({ from: change.path, to });
    if (overwrite) result.overwritten.push({ path: to, trash });
    record[change.path] = { to, at: new Date().toISOString(), ...(overwrite ? { overwrote: { trash } } : {}) };
  }
  writeAdopted(c.workcopy.path, record);
  c.ws.forgetAssets();
  // 台本の書き換えは、これまでに反映した素材も含めて（前の呼び出しで別の名前や別の置き場にしたものも）
  if (req.scenario && scenario) result.scenario = scenario(adoptedAssetRewrite(c));
  return result;
}

/**
 * 上書きした素材を元に戻す。新しい素材をごみ箱へ入れてから、元の素材をごみ箱から戻す（ごみ箱の「戻す」は、戻す先に同じ名前があると断るため）。
 * 元の素材がごみ箱に無ければ（古いものから消えた）、新しい素材には触らずに断る。
 */
export function restoreOverwritten(c: AssetContext, path: string): { restored: string } {
  const record = readAdopted(c.workcopy.path);
  const done = record[path];
  if (!done?.overwrote) throw new StudioError(404, "上書きした記録がありません");
  const id = done.overwrote.trash;
  if (id === null) throw new StudioError(409, "元の素材をごみ箱に残さずに上書きしたので、戻せません");
  const slash = done.to.indexOf("/");
  const kind = done.to.slice(0, slash);
  const rest = done.to.slice(slash + 1);
  if (!listTrash(c.ws).find((e) => e.id === id)?.items.some((i) => i.kind === kind && i.path === rest)) throw new StudioError(404, "ごみ箱に元の素材がありません（古いものから消えました）");
  if (existsSync(join(projectAssets(c), ...done.to.split("/")))) trashAssets(c.ws, [{ kind, path: rest }]);
  restoreTrash(c.ws, id);
  delete record[path];
  writeAdopted(c.workcopy.path, record);
  return { restored: done.to };
}

const ITEMS_MAX = 500;
const PATH_MAX = 512;

/** 反映の頼みを、決まった形のものだけにする（形の違うものは 400）。 */
export function parseAssetAdopt(raw: unknown): AssetAdoptRequest {
  const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  if (!body || typeof body.id !== "string" || !/^[\w-]{1,64}$/.test(body.id)) throw new StudioError(400, "id を送ってください");
  if (!Array.isArray(body.items) || body.items.length > ITEMS_MAX) throw new StudioError(400, "items を { path, dest, conflict } の並びで送ってください");
  const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= PATH_MAX && !v.includes("\0");
  const items: AssetAdoptRequest["items"] = body.items.map((i: unknown) => {
    const x = i && typeof i === "object" ? (i as Record<string, unknown>) : null;
    if (!x || !text(x.path) || (x.dest !== undefined && !text(x.dest)) || (x.conflict !== undefined && x.conflict !== "rename" && x.conflict !== "overwrite" && x.conflict !== "replace-original")) {
      throw new StudioError(400, "items を { path, dest, conflict } の並びで送ってください");
    }
    return { path: x.path, ...(x.dest !== undefined ? { dest: x.dest as string } : {}), ...(x.conflict !== undefined ? { conflict: x.conflict as "rename" | "overwrite" | "replace-original" } : {}) };
  });
  if ((body.scenario !== undefined && typeof body.scenario !== "boolean") || (body.keepOriginals !== undefined && typeof body.keepOriginals !== "boolean")) throw new StudioError(400, "scenario と keepOriginals は true か false で送ってください");
  return { id: body.id, items, ...(body.scenario !== undefined ? { scenario: body.scenario } : {}), ...(body.keepOriginals !== undefined ? { keepOriginals: body.keepOriginals } : {}) };
}

/** 仕事の id から、作業コピーと作者の作品をまとめる（口の入り口）。使えない作品、無い仕事、作業コピーが無い仕事は断る。 */
export function assetContext(agents: AgentsApi, ws: StudioWorkspace, data: DataStore, id: unknown): AssetContext {
  if (!agents.enabled) throw new StudioError(403, "この作品では AI に任せる機能を使えません（制限付きで開いています）");
  if (typeof id !== "string" || !/^[\w-]{1,64}$/.test(id)) throw new StudioError(400, "id を送ってください");
  const manager = agents.manager();
  const task = manager.get(id);
  if (!task) throw new StudioError(404, "その仕事はありません");
  const workcopy = manager.workcopyForTask(id);
  if (!workcopy) throw new StudioError(404, "作業コピーがありません");
  const assets = relativeSlash(ws.project.root, ws.project.paths.assets);
  return { ws, data, workcopy, root: ws.project.root, assets, scenario: agents.scenario, busy: ["preparing", "running", "waiting", "checking"].includes(task.status) };
}

/** 仕事の id から、反映した素材に合わせた台本の書き換えを作る（作業コピーが無い、素材の変更が無ければ undefined。確認の面の「反映」が使う）。 */
export function adoptedRewriteOf(agents: AgentsApi, ws: StudioWorkspace, data: DataStore, id: unknown): AdoptRewrite | undefined {
  if (!agents.enabled || typeof id !== "string") return undefined;
  const path = agents.manager().workcopyPath(id);
  const workcopy = path ? openWorkcopy(path) : null;
  if (!workcopy) return undefined;
  return adoptedAssetRewrite({ ws, data, workcopy, root: ws.project.root, assets: relativeSlash(ws.project.root, ws.project.paths.assets), scenario: agents.scenario });
}

/**
 * 差分（agents.pair）の案の側にも、取り込みと同じ書き換えを当てる。素材を別の名前や別の置き場で反映したあとに台本を一部だけ反映すると、
 * 取り込みは書き換えたあとの案でまとまりを数える。差分を書き換え前の案のまま見せると、前に取り込んだまとまりが、変わった箇所として
 * もう一度出て、番号が取り込みの数え方とずれる。書き換えが無い（素材を別の名前で反映していない）ときは、そのまま返す。
 */
export function rewrittenPair<T extends { base: string | null; theirs: string | null }>(pair: T, path: string, rewrite: AdoptRewrite | undefined): T {
  return rewrite && pair.theirs !== null ? { ...pair, theirs: rewrite(path, pair.theirs, pair.base) } : pair;
}

function relativeSlash(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}
