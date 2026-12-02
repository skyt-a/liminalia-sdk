import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { cp, rm } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { snapshotAssets, workcopyAssets, writeSnapshot } from "./assets.ts";
import { containedFile as workFile, within } from "@liminalia/project/contained-path";
import { findOnPath } from "./catalog.ts";
import type { ChangedFile, WorkcopyKind } from "./types.ts";

/**
 * 作業コピー。作品が git で管理されていて git が入っていれば `git worktree`、そうでなければフォルダの写し。
 * どちらも、作ったときの作者の手元の中身（保存していない変更は含まない。保存済みのファイル）を元にする。
 * worktree は HEAD から作るので、作者の手元で変わっているファイルを上から重ねる。
 *
 * 写さないもの: .liminalia（制作画面の状態）、dist・exports・node_modules（作り直せるもの）。素材（assets）は、ファイルシステムが
 * 独立した写しにし、可能ならファイルシステムの clone を使う。
 * 元にしたファイルの中身のハッシュを base.json に覚え、取り込みのときの三者マージの元（base）にする。
 */

/** 写さないフォルダ（作品のフォルダの直下）。 */
const SKIP_TOP = new Set([".liminalia", "dist", "exports", "node_modules", ".git"]);
/**
 * どの深さにあっても作品の中身ではないフォルダ（取り込んだ部品と、版の管理）。作品の中の別の仕組み（動画を作る道具など）が持つ node_modules は、
 * 数万のファイルになることがある。本文のファイルとして全部読むと、依頼を始めるたびに、サーバーが何十秒も止まる。
 * ただし plugins の中の node_modules は、プラグインが動くために要るので、これまでどおり数える（作業コピーのチェックでプラグインが動く）。
 */
function skippedNested(name: string, rel: string): boolean {
  if (name === ".git") return true;
  return name === "node_modules" && rel !== "plugins" && !rel.startsWith("plugins/");
}
/** 中身を比べるファイル（文字のファイル）。 */
export const TEXT_FILE = /\.(lim|limtest|json|css|html|md|txt|csv|yaml|yml|ts|js|mjs|svg)$/i;
/** 作業コピーの置き場所の中で、元の中身を覚えておくところ。 */
const BASE_DIR = ".liminalia-task";

export interface Workcopy {
  kind: WorkcopyKind;
  path: string;
  /** 素材を作者の素材へのリンクにした（書き換えは作者の素材に届く）。 */
  assetsLinked?: boolean;
  mappedAssets?: string;
  /** 元のファイルの中身（相対パス → 文字）。文字のファイルだけ。 */
  base: Map<string, string>;
}

function walk(root: string, rel: string, out: string[], skipTop = true, assets?: string): void {
  const dir = join(root, rel);
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (r === assets) continue;
    if (skipTop && skippedNested(e.name, rel)) continue;
    if (!rel && skipTop && (SKIP_TOP.has(e.name) || e.name === BASE_DIR)) continue;
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) walk(root, r, out, skipTop, assets);
    else if (e.isFile()) out.push(r);
  }
}

/** 作品の中の文字のファイル（相対パス、/ 区切り）。素材のフォルダは入れない。 */
export function textFiles(root: string, assets = "assets", under = ""): string[] {
  let rel = "";
  if (under) {
    for (const part of under.split("/")) {
      if (!part || part === "." || part === ".." || part.includes("\\") || skippedNested(part, rel) || (!rel && (SKIP_TOP.has(part) || part === BASE_DIR))) return [];
      rel = rel ? `${rel}/${part}` : part;
      if (rel === assets || !lstatSync(join(root, rel), { throwIfNoEntry: false })?.isDirectory()) return [];
    }
  }
  const out: string[] = [];
  walk(root, rel, out, true, assets);
  return out.filter((f) => TEXT_FILE.test(f)).sort();
}

export const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** git が使えるか（.git があり、git 本体が入っている）。Mac の /usr/bin/git は開発ツールが無いとインストールの画面を出すので、それは使わない。 */
export function gitFor(root: string, path: string, platform: NodeJS.Platform = process.platform): string | null {
  if (!existsSync(join(root, ".git"))) return null;
  const git = findOnPath("git", path.split(platform === "win32" ? ";" : ":").filter((d) => !(platform === "darwin" && d === "/usr/bin")).join(platform === "win32" ? ";" : ":"), platform);
  if (git) return git;
  // /usr/bin/git は、開発ツールが入っていれば使う（xcode-select の場所があるか）
  if (platform === "darwin" && existsSync("/usr/bin/git") && existsSync("/Library/Developer/CommandLineTools/usr/bin/git")) return "/usr/bin/git";
  return null;
}

const run = promisify(execFile);

/**
 * 中身を共有する写し（clone。書くまで場所を取らない）で写す（できなければ false）。Mac は cp -c（APFS の clonefile。
 * Node の COPYFILE_FICLONE_FORCE は Mac では使えない）、ほかは Node の FICLONE（Btrfs、XFS、ReFS）。どちらも更新の時刻を保つ
 * （作った時点の素材の一覧と比べて、書き換えた素材を見分けるため。Mac で確かめた。ほかは Node の preserveTimestamps に頼っていて、確かめていない）。
 */
async function cloneTree(from: string, to: string, dereference = false): Promise<boolean> {
  try {
    if (process.platform === "darwin") await run("/bin/cp", [dereference ? "-cpRL" : "-cR", from, to]);
    else await cp(from, to, { recursive: true, mode: constants.COPYFILE_FICLONE_FORCE, dereference, verbatimSymlinks: !dereference, preserveTimestamps: true });
    return true;
  } catch {
    // clone を使えないファイルシステム（NTFS、ext4、別のディスクなど）。途中まで写したものは消す
    await rm(to, { recursive: true, force: true });
    return false;
  }
}

/** 写す（clone できればそれで、できなければふつうに）。 */
async function copyTree(from: string, to: string): Promise<void> {
  if (await cloneTree(from, to)) return;
  await cp(from, to, { recursive: true, verbatimSymlinks: true });
}

/** 写したリンクは、作業コピーの中にある同じ対象への相対リンクに直す。外部へのリンクは引き継がない。 */
function localizeLinks(dir: string, source: string, dest: string): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.name === ".git") continue;
    if (e.isDirectory()) localizeLinks(path, source, dest);
    if (!e.isSymbolicLink()) continue;
    const original = join(source, relative(dest, path));
    rmSync(path, { force: true });
    const target = existsSync(original) ? realpathSync(original) : null;
    if (!target || !within(source, target) || [".git", BASE_DIR, ".liminalia"].includes(relative(source, target).split(sep)[0]!)) continue;
    const local = join(dest, relative(source, target));
    symlinkSync(relative(dirname(path), local) || ".", path, statSync(target).isDirectory() ? "dir" : "file");
  }
}

/** 設定の外部素材を作業コピーで使う場所へ移す。元の設定の文字は base に残す。 */
function configWithAssets(text: string, assets: string): string {
  const config = JSON.parse(text);
  config.paths.assets = assets;
  return JSON.stringify(config, null, 2) + "\n";
}

export function draftText(w: Workcopy, file: string): string {
  const text = readFileSync(workFile(w.path, file), "utf8");
  if (file !== "liminalia.json" || !w.mappedAssets) return text;
  const original = w.base.get(file)!;
  if (text === configWithAssets(original, w.mappedAssets)) return original;
  // 作者が設定の別の項目を変えたときも、作品には作者の素材の場所を戻す。
  try {
    if (JSON.parse(text)?.paths?.assets === w.mappedAssets) return configWithAssets(text, JSON.parse(original).paths.assets);
  } catch {
    // 書きかけの設定は、そのままチェックの対象にする。
  }
  return text;
}

/** 素材の一覧（相対パス → 大きさと時刻）。リンクにしたときに、書き換えられたかを見る。 */
function assetStamp(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  const files: string[] = [];
  walk(dir, "", files, false);
  for (const f of files) {
    const st = statSync(join(dir, f));
    out[f] = `${st.size}:${Math.floor(st.mtimeMs)}`;
  }
  return out;
}

interface WorkcopyOptions {
  path: string;
  assets?: string;
  prefer?: WorkcopyKind;
  /** 計画で先に終わった仕事の本文。元の中身にも重ねる。 */
  overlay?: ReadonlyMap<string, string>;
}

const preparing = new Set<string>();

/** 作業コピーは作品の外の空のフォルダに作り、準備が失敗したら途中の写しを片付ける。 */
export async function createWorkcopy(root: string, dest: string, o: WorkcopyOptions = { path: process.env.PATH ?? "" }): Promise<Workcopy> {
  mkdirSync(dirname(dest), { recursive: true });
  const parent = realpathSync(dirname(dest));
  const actual = join(parent, basename(dest));
  if (within(realpathSync(root), actual)) throw new Error("作業コピーは作品の外に作ります");
  const existing = lstatSync(dest, { throwIfNoEntry: false });
  if (existing && (!existing.isDirectory() || readdirSync(dest).length)) throw new Error("作業コピーのフォルダが空ではありません");
  if (preparing.has(actual)) throw new Error("作業コピーを準備しています");
  preparing.add(actual);
  try {
    return await prepareWorkcopy(root, dest, o);
  } catch (error) {
    const kind = lstatSync(join(dest, ".git"), { throwIfNoEntry: false })?.isFile() ? "worktree" : "copy";
    removeWorkcopy(root, { kind, path: dest }, o.path);
    throw error;
  } finally {
    preparing.delete(actual);
  }
}

async function prepareWorkcopy(root: string, dest: string, o: WorkcopyOptions): Promise<Workcopy> {
  const assets = o.assets ?? "assets";
  const sourceAssets = resolve(root, assets);
  const localAssets = workcopyAssets(assets);
  const files = textFiles(root, localAssets);
  const base = new Map<string, string>();
  // 大きい作品では、本文の読み込みに何秒もかかる。同期のまま読むと、そのあいだサーバーが何も返せないので、少しずつ順番を渡す
  let turn = Date.now();
  for (const f of files) {
    base.set(f, readFileSync(join(root, f), "utf8"));
    if (Date.now() - turn > 30) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      turn = Date.now();
    }
  }
  for (const [f, text] of o.overlay ?? []) base.set(f, text);
  const git = o.prefer === "copy" ? null : gitFor(root, o.path);
  let kind: WorkcopyKind = "copy";
  const source = realpathSync(root);
  if (git) {
    try {
      // 素材は展開しない（大きい作品で何分もかかる）。素材はあとで作者の手元のものの写しを置く
      await run(git, ["worktree", "add", "--detach", "--no-checkout", dest, "HEAD"], { cwd: root });
      await run(git, ["checkout", "HEAD", "--", ".", ...[localAssets, BASE_DIR, ...SKIP_TOP].map((name) => `:(exclude,top,literal)${name}`)], { cwd: dest });
      kind = "worktree";
    } catch {
      // HEAD が無い（コミットが一つも無い）などで作れなければ写しにする
      if (lstatSync(join(dest, ".git"), { throwIfNoEntry: false })?.isFile()) removeWorkcopy(root, { kind: "worktree", path: dest }, o.path);
      else rmSync(dest, { recursive: true, force: true });
    }
  }
  if (kind === "copy") {
    mkdirSync(dest, { recursive: true });
    for (const e of readdirSync(root, { withFileTypes: true })) {
      if (SKIP_TOP.has(e.name) || e.name === BASE_DIR) continue;
      const from = join(root, e.name);
      const to = join(dest, e.name);
      if (e.name === localAssets) continue;
      await copyTree(from, to);
    }
  }
  localizeLinks(dest, source, dest);
  if (kind === "worktree") {
    // worktree は HEAD の中身。作者の手元の中身（保存済みで、コミットしていないもの）を上から重ね、手元で消したものは消す
    for (const [f, text] of base) {
      const to = workFile(dest, f);
      if (!existsSync(to) || readFileSync(to, "utf8") !== text) {
        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, text);
      }
    }
    for (const f of textFiles(dest, assets)) if (!base.has(f)) rmSync(join(dest, f), { force: true });
  }
  const assetDest = workFile(dest, localAssets);
  await rm(assetDest, { recursive: true, force: true });
  if (existsSync(sourceAssets)) {
    mkdirSync(dirname(assetDest), { recursive: true });
    // 素材の場所には、作者が明示してつないだ外部ディスクやフォルダも使える。リンク先の中身を独立して写す。
    const from = realpathSync(sourceAssets);
    if (!await cloneTree(from, assetDest, true)) {
      await cp(from, assetDest, { recursive: true, dereference: true, preserveTimestamps: true });
    }
  }
  // 重ねるファイルは、写したあとで書く（worktree は、元の中身のうち HEAD と違うものをすでに書いている）
  for (const [f, text] of o.overlay ?? []) {
    const to = workFile(dest, f);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, text);
  }
  const config = base.get("liminalia.json");
  const configured = config && JSON.parse(config)?.paths?.assets;
  const mappedAssets = typeof configured === "string" && resolve(dest, configured) !== assetDest ? localAssets : undefined;
  if (mappedAssets && config) writeFileSync(workFile(dest, "liminalia.json"), configWithAssets(config, mappedAssets));
  mkdirSync(workFile(dest, BASE_DIR), { recursive: true });
  writeFileSync(workFile(dest, join(BASE_DIR, "base.json")), JSON.stringify({ kind, mappedAssets, files: Object.fromEntries([...base].map(([f, t]) => [f, hash(t)])) }));
  writeFileSync(workFile(dest, join(BASE_DIR, "base-text.json")), JSON.stringify(Object.fromEntries(base)));
  if (existsSync(sourceAssets)) writeSnapshot(dest, snapshotAssets(assetDest, sourceAssets));
  return { kind, path: dest, base, ...(mappedAssets ? { mappedAssets } : {}) };
}

/** リンクした素材のうち、作業コピーを作ったあとに変わったもの（作者自身が変えたものも入る）。 */
export function assetsTouched(w: Workcopy, root: string, assets = "assets"): string[] {
  if (!w.assetsLinked) return [];
  let before: Record<string, string>;
  try {
    before = JSON.parse(readFileSync(join(w.path, BASE_DIR, "assets.json"), "utf8")) as Record<string, string>;
  } catch {
    // 一覧が無ければ確かめられない
    return [];
  }
  const now = assetStamp(resolve(root, assets));
  const out = new Set<string>();
  for (const [f, v] of Object.entries(now)) if (before[f] !== v) out.add(`${assets}/${f}`);
  for (const f of Object.keys(before)) if (!(f in now)) out.add(`${assets}/${f}`);
  return [...out].sort();
}

/** 作った作業コピーを読み直す。 */
export function openWorkcopy(dest: string): Workcopy | null {
  try {
    const meta = JSON.parse(readFileSync(workFile(dest, join(BASE_DIR, "base.json")), "utf8")) as { kind: WorkcopyKind; assetsLinked?: boolean; mappedAssets?: string };
    const text = JSON.parse(readFileSync(workFile(dest, join(BASE_DIR, "base-text.json")), "utf8")) as Record<string, string>;
    return { kind: meta.kind, path: dest, base: new Map(Object.entries(text)), ...(meta.assetsLinked ? { assetsLinked: true } : {}), ...(typeof meta.mappedAssets === "string" ? { mappedAssets: meta.mappedAssets } : {}) };
  } catch {
    // 壊れた・無い作業コピーは開けない
    return null;
  }
}

/** 行の数の差（足した・消した）。 */
function lineDelta(before: string, after: string): { added: number; removed: number } {
  const a = before.split("\n");
  const b = after.split("\n");
  const count = new Map<string, number>();
  for (const l of a) count.set(l, (count.get(l) ?? 0) + 1);
  let same = 0;
  for (const l of b) {
    const n = count.get(l) ?? 0;
    if (n > 0) {
      same++;
      count.set(l, n - 1);
    }
  }
  return { added: b.length - same, removed: a.length - same };
}

/** 作業コピーで変わったファイル（元の中身と比べる）。 */
export function changedFiles(w: Workcopy, assets = "assets"): ChangedFile[] {
  const now = new Set(textFiles(w.path, assets));
  const out: ChangedFile[] = [];
  for (const f of now) {
    const text = draftText(w, f);
    const before = w.base.get(f);
    if (before === text) continue;
    const d = lineDelta(before ?? "", text);
    out.push({ path: f, kind: before === undefined ? "added" : "modified", text: true, added: before === undefined ? text.split("\n").length : d.added, removed: before === undefined ? 0 : d.removed });
  }
  for (const [f, before] of w.base) if (!now.has(f)) out.push({ path: f, kind: "deleted", text: true, added: 0, removed: before.split("\n").length });
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** 作業コピーを消す（worktree は git から外す）。 */
export function removeWorkcopy(root: string, w: { kind: WorkcopyKind; path: string }, path = process.env.PATH ?? ""): void {
  if (w.kind === "worktree") {
    const git = gitFor(root, path);
    if (git) {
      try {
        // 素材のリンクを先に外す（worktree remove がリンクの先を消さないように）
        unlinkLinks(w.path);
        execFileSync(git, ["worktree", "remove", "--force", w.path], { cwd: root, stdio: "pipe" });
        return;
      } catch {
        // git が外せなければ、フォルダを消してから prune する
      }
      rmSync(w.path, { recursive: true, force: true });
      try {
        execFileSync(git, ["worktree", "prune"], { cwd: root, stdio: "pipe" });
      } catch {
        // prune できなくても、フォルダは消えている
      }
      return;
    }
  }
  unlinkLinks(w.path);
  rmSync(w.path, { recursive: true, force: true });
}

/** 直下のリンク（素材）を外す（リンクの先は消さない）。 */
function unlinkLinks(dir: string): void {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (lstatSync(p).isSymbolicLink()) rmSync(p, { force: true });
  }
}

/** 相対パスが作品の中を指すか。 */
export function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith("..") && !rel.includes(`..${sep}`);
}

/** フォルダの大きさ（素材のリンクは数えない）。 */
export function sizeOf(dir: string): number {
  let n = 0;
  const files: string[] = [];
  walk(dir, "", files, false);
  for (const f of files) n += statSync(join(dir, f)).size;
  return n;
}
