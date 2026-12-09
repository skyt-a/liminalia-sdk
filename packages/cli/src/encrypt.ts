import { SERVICE_WORKER } from "./browser-service-worker.ts";
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

/**
 * 素材とシナリオの暗号化（build.encrypt はデスクトップ版、build.browser.encrypt はブラウザ版、lim pack --encrypt はパック）。
 *
 * 形: 印 "LMEN"（4 バイト）・IV（16 バイト）・AES-256-CTR の中身。読む側は印を見て戻し、印の無いものはそのまま使う。
 * IV は鍵と、ファイルの相対パスと、中身のハッシュから決める（HMAC）。中身が同じなら書き出すたびに同じものになり、Steam や itch の
 * 差分の更新が変わったファイルだけを送る。中身が違えば IV も変わるので、同じ鍵で同じ IV を使い回さない。読む側は IV をファイルから読む。
 * - デスクトップ版: 鍵はアプリの中の game.json。main.cjs が liminalia:// で返すときに戻す
 * - ブラウザ版: 鍵は Service Worker（lm-sw.js）の中。index.html が Service Worker を入れてからエンジンを読み、
 *   Service Worker が assets/・project/・packs/ を取り寄せて戻す（WebCrypto の AES-CTR）
 * 鍵は作品ごとに、デスクトップ版は .liminalia/encrypt-key、ブラウザ版は .liminalia/encrypt-key-browser に控える
 * （ブラウザ版の鍵は公開したページから誰でも読めるので、デスクトップ版の鍵とは分ける）。
 * どちらも鍵を配るゲームの中に持つので、取り出されにくくするだけで、手間をかければ破れる（docs/distribution.md）。
 */

/** 暗号にした中身の頭の印。 */
export const ENCRYPTED_MAGIC = Buffer.from("LMEN");

export type KeyKind = "desktop" | "browser";

/** 作品の暗号の鍵（無ければ作って控える）。 */
export function encryptionKey(root: string, kind: KeyKind = "desktop"): Buffer {
  const file = join(root, ".liminalia", kind === "desktop" ? "encrypt-key" : "encrypt-key-browser");
  try {
    const key = Buffer.from(readFileSync(file, "utf8").trim(), "base64");
    if (key.length === 32) return key;
  } catch {
    // 無ければ作る
  }
  const key = randomBytes(32);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${key.toString("base64")}\n`, { mode: 0o600 });
  return key;
}

/**
 * IV（16 バイト）。鍵から IV のための鍵を分け、ファイルの名前（相対パス）と中身の SHA-256 の HMAC の頭を使う。
 * 同じ鍵、名前、中身なら同じ IV、どれかが違えば別の IV になる。
 */
export function contentIv(data: Buffer, key: Buffer, name = ""): Buffer {
  const ivKey = createHmac("sha256", key).update("liminalia-iv-v1").digest();
  const digest = createHash("sha256").update(data).digest();
  return createHmac("sha256", ivKey).update(name).update("\0").update(digest).digest().subarray(0, 16);
}

/** 中身を暗号にする（印 4 バイト・IV 16 バイト・AES-256-CTR の中身）。name はファイルの相対パス（IV を決めるのに使う）。 */
export function encryptAsset(data: Buffer, key: Buffer, name = ""): Buffer {
  const iv = contentIv(data, key, name);
  const cipher = createCipheriv("aes-256-ctr", key, iv);
  return Buffer.concat([ENCRYPTED_MAGIC, iv, cipher.update(data), cipher.final()]);
}

/** ファイルを少しずつ読む大きさ。 */
const CHUNK = 4 * 1024 * 1024;

/** ファイルを CHUNK ずつ読んで fn に渡す（大きな動画でも、丸ごとメモリに持たない）。 */
function eachChunk(file: string, fn: (chunk: Buffer) => void): void {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    for (let n = readSync(fd, buf, 0, CHUNK, null); n > 0; n = readSync(fd, buf, 0, CHUNK, null)) fn(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
}

/** ファイルの中身のハッシュ（少しずつ読む）。 */
export function hashFile(file: string, algorithm: "sha1" | "sha256"): Buffer {
  const hash = createHash(algorithm);
  eachChunk(file, (chunk) => hash.update(chunk));
  return hash.digest();
}

/** writeSync の部分書き込み（short write）に備え、全バイト書き切るまで繰り返す。 */
function writeAllSync(fd: number, buf: Buffer): void {
  let offset = 0;
  while (offset < buf.length) {
    offset += writeSync(fd, buf, offset, buf.length - offset);
  }
}

/**
 * ファイルを暗号にして to に書く（encryptAsset と同じ中身）。少しずつ読んで書くので、大きな動画でもメモリに丸ごと持たない
 * （IV に中身の SHA-256 を使うので、一度読んでハッシュを取り、もう一度読んで暗号にする）。
 */
export function encryptAssetFile(from: string, to: string, key: Buffer, name = ""): void {
  const ivKey = createHmac("sha256", key).update("liminalia-iv-v1").digest();
  const iv = createHmac("sha256", ivKey).update(name).update("\0").update(hashFile(from, "sha256")).digest().subarray(0, 16);
  const cipher = createCipheriv("aes-256-ctr", key, iv);
  const tmp = `${to}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const fd = openSync(tmp, "w");
  try {
    writeAllSync(fd, ENCRYPTED_MAGIC);
    writeAllSync(fd, iv);
    eachChunk(from, (chunk) => writeAllSync(fd, cipher.update(chunk)));
    writeAllSync(fd, cipher.final());
  } catch (e) {
    closeSync(fd);
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw e;
  }
  closeSync(fd);
  renameSync(tmp, to);
}

/** 暗号にしたもの（LMEN で始まる）を戻す。そうでなければそのまま。 */
export function decryptBuffer(data: Buffer, key: Buffer): Buffer {
  if (!isEncrypted(data)) return data;
  const decipher = createDecipheriv("aes-256-ctr", key, data.subarray(4, 20));
  return Buffer.concat([decipher.update(data.subarray(20)), decipher.final()]);
}

export function isEncrypted(data: Buffer): boolean {
  return data.length >= 20 && data.subarray(0, 4).equals(ENCRYPTED_MAGIC);
}

function walk(dir: string, out: string[] = [], seen = new Set<string>()): string[] {
  if (!existsSync(dir)) return out;
  let real: string;
  try {
    real = realpathSync(dir);
  } catch {
    // リンク切れフォルダは飛ばす
    return out;
  }
  if (seen.has(real)) return out;
  seen.add(real);
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isSymbolicLink()) {
      let st;
      try {
        st = statSync(p);
      } catch {
        // リンク切れエントリは飛ばす
        continue;
      }
      if (st.isDirectory()) walk(p, out, seen);
      else if (st.isFile()) out.push(p);
    } else if (e.isDirectory()) walk(p, out, seen);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/** root から見たファイルの名前（"/" 区切り）。IV を決めるのに使う。 */
export const relativeName = (root: string, file: string): string => relative(root, file).split(sep).join("/");

/** ファイルを暗号にする（もう暗号のものは二重にしない）。root はファイルの名前（IV）を決める元のフォルダ。 */
function encryptFile(f: string, key: Buffer, root: string): void {
  const data = readFileSync(f);
  if (isEncrypted(data)) return;
  const encrypted = encryptAsset(data, key, relativeName(root, f));
  // シンボリックリンクを直接上書きするとリンク元の原本が破壊されるため、リンクを外して実体として書き出す
  if (lstatSync(f).isSymbolicLink()) unlinkSync(f);
  writeFileSync(f, encrypted);
}

/**
 * root（project/ かパックのフォルダ）の中のシナリオ・データ・訳・キャスト・フローチャート（assets なら素材も）を暗号にする。
 * pack.json、素材の一覧（assets.json など）、build.json は読む側が鍵の前に読むので、そのまま。
 */
export function encryptContent(root: string, key: Buffer, assets: boolean): void {
  const dirs = ["scenario", "data", "lang", ...(assets ? ["assets"] : [])];
  const targets = [...dirs.flatMap((d) => walk(join(root, d))), join(root, "cast.json"), join(root, "flow.json")];
  for (const f of targets) if (existsSync(f)) encryptFile(f, key, root);
}

/** 書き出しの web の中の、作品の中身（project/ と、入れたパック packs/<id>/。パックは素材も）を暗号にする。 */
export function encryptProjectFiles(web: string, key: Buffer): void {
  encryptContent(join(web, "project"), key, false);
  if (existsSync(join(web, "packs"))) for (const e of readdirSync(join(web, "packs"), { withFileTypes: true })) if (e.isDirectory()) encryptContent(join(web, "packs", e.name), key, true);
}

/** ブラウザ版の Service Worker のファイル名（書き出しの一番上）。暗号化（build.browser.encrypt）とオフライン（build.browser.offline）で一つ。 */
export { SERVICE_WORKER, precacheAtInstall, serviceWorkerSource, injectServiceWorkerRegister, injectServiceWorkerLoader, type OfflineCache } from "./browser-service-worker.ts";

/** ブラウザ版の書き出し（web のフォルダ）の Service Worker から鍵を読む（lim patch が前の書き出しを戻すのに使う）。 */
export function keyFromServiceWorker(web: string): Buffer | null {
  const file = join(web, SERVICE_WORKER);
  if (!existsSync(file)) return null;
  const m = /const KEY = "([A-Za-z0-9+/=]+)";/.exec(readFileSync(file, "utf8"));
  const key = m ? Buffer.from(m[1]!, "base64") : null;
  return key && key.length === 32 ? key : null;
}

/** フォルダの中のファイルをすべて暗号にする（ブラウザ版の assets/）。 */
export function encryptFolder(dir: string, key: Buffer): void {
  for (const f of walk(dir)) encryptFile(f, key, dir);
}
