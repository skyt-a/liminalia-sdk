import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { containedPath } from "@liminalia/project/contained-path";
import { storeDir } from "./store-dir.ts";
import { imageHeadSize } from "./image-head.ts";
import type { StudioWorkspace } from "./workspace.ts";

export interface AssetThumbResult {
  data: Uint8Array;
  mime: string;
  etag: string;
}

const RASTER = /\.(png|jpe?g|webp|gif)$/i;
const MAX_MEMORY = 400;
const MAX_CONCURRENT = 6;
const MIN_SIZE = 32;
const MAX_SIZE = 1024;

const memory = new Map<string, AssetThumbResult>();
const inflight = new Map<string, Promise<AssetThumbResult | null>>();

let running = 0;
const queue: (() => void)[] = [];

function acquire(): Promise<void> {
  if (running < MAX_CONCURRENT) {
    running++;
    return Promise.resolve();
  }
  return new Promise((r) => queue.push(r));
}

function release(): void {
  const next = queue.shift();
  if (next) next();
  else running = Math.max(0, running - 1);
}

function remember(key: string, value: AssetThumbResult): void {
  if (memory.has(key)) memory.delete(key);
  memory.set(key, value);
  while (memory.size > MAX_MEMORY) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
}

function runExec(cmd: string, args: string[]): Promise<boolean> {
  return new Promise((resolveDone) => {
    try {
      execFile(cmd, args, { timeout: 15_000 }, (err) => resolveDone(!err));
    } catch {
      // モバイル版 Service Worker など child_process が使えない環境ではクライアント側フォールバックへ委ねる
      resolveDone(false);
    }
  });
}

function mimeForExt(ext: string): string {
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "image/png";
}

/**
 * サーバー側で素材の縮小サムネイルを生成・キャッシュして返す（.liminalia/thumb-cache）。
 * - 既に目標サイズ以下の画像はその場で元ファイルを返す（プロセス起動なし）
 * - macOS は sips、その他環境は ffmpeg を利用し、透過があり得る立ち絵・画像フォルダは PNG、背景・JPEG は軽量な JPEG で保存する
 * - 変換ツールが無い環境（モバイル版 Service Worker 等）は null を返し、クライアント側の縮小処理へフォールバックする
 */
export async function assetThumb(ws: StudioWorkspace, kind: string, relPath: string, rawSize: number): Promise<AssetThumbResult | null> {
  if (!kind || kind.includes("/") || kind.includes("\\") || kind.includes("..")) return null;
  if (!relPath || !RASTER.test(relPath)) return null;
  const size = Math.max(MIN_SIZE, Math.min(MAX_SIZE, Math.round(rawSize || 256)));
  const root = resolve(ws.project.paths.assets, kind);
  const full = resolve(root, relPath);
  if (!containedPath(root, full)) return null;

  let st;
  try {
    st = statSync(full);
    if (!st.isFile()) return null;
  } catch {
    // 対象ファイルが存在しない、または参照できない
    return null;
  }

  const key = createHash("sha256").update(`${full}|${st.ino}|${st.size}|${st.mtimeMs}|${st.ctimeMs}|${size}`).digest("hex").slice(0, 24);
  const hit = memory.get(key);
  if (hit) {
    memory.delete(key);
    memory.set(key, hit);
    return hit;
  }

  const pending = inflight.get(key);
  if (pending) return pending;

  const task = buildThumb(ws, kind, full, st.size, st.mtimeMs, size, key).finally(() => {
    if (inflight.get(key) === task) inflight.delete(key);
  });
  inflight.set(key, task);
  return task;
}

async function buildThumb(
  ws: StudioWorkspace,
  kind: string,
  full: string,
  bytes: number,
  mtime: number,
  size: number,
  key: string,
): Promise<AssetThumbResult | null> {
  const ext = extname(full).toLowerCase();
  const head = imageHeadSize(full, mtime, bytes);
  if (head && Math.max(head.width, head.height) <= size) {
    try {
      const result: AssetThumbResult = { data: readFileSync(full), mime: mimeForExt(ext), etag: `"t-${key}"` };
      remember(key, result);
      return result;
    } catch {
      // 読み込みに失敗した場合はフォールバックへ委ねる
      return null;
    }
  }

  const opaque = kind === "backgrounds" || ext === ".jpg" || ext === ".jpeg";
  const outExt = opaque ? "jpg" : "png";
  const outMime = opaque ? "image/jpeg" : "image/png";
  // キャッシュの置き場（.liminalia/thumb-cache）がリンクなら、読まず書かず、画面側の縮小に任せる（./store-dir.ts）
  const cacheDir = storeDir(ws.project.root, ".liminalia", "thumb-cache");
  if (cacheDir === null) return null;
  const cachePath = join(cacheDir, `${key}.${outExt}`);

  if (existsSync(cachePath)) {
    try {
      const data = readFileSync(cachePath);
      if (data.length > 0) {
        const result: AssetThumbResult = { data, mime: outMime, etag: `"t-${key}"` };
        remember(key, result);
        return result;
      }
    } catch {
      // キャッシュ読み出し失敗時は再生成する
    }
  }

  await acquire();
  try {
    if (existsSync(cachePath)) {
      try {
        const data = readFileSync(cachePath);
        if (data.length > 0) {
          const result: AssetThumbResult = { data, mime: outMime, etag: `"t-${key}"` };
          remember(key, result);
          return result;
        }
      } catch {
        // 再チェック時の失敗は無視して生成に進む
      }
    }
    try {
      mkdirSync(cacheDir, { recursive: true });
    } catch {
      // キャッシュディレクトリを作れない環境（読み取り専用など）ではクライアント側縮小に任せる
      return null;
    }

    const tmpPath = `${cachePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.${outExt}`;
    let ok = false;
    if (process.platform === "darwin") {
      const args = opaque
        ? ["-Z", String(size), "-s", "format", "jpeg", "-s", "formatOptions", "80", full, "--out", tmpPath]
        : ["-Z", String(size), "-s", "format", "png", full, "--out", tmpPath];
      ok = await runExec("/usr/bin/sips", args);
    }
    if (!ok) {
      const scaleFilter = `scale='min(${size},iw)':'min(${size},ih)':force_original_aspect_ratio=decrease`;
      const args = opaque
        ? ["-y", "-loglevel", "error", "-i", full, "-vf", scaleFilter, "-vframes", "1", "-q:v", "5", tmpPath]
        : ["-y", "-loglevel", "error", "-i", full, "-vf", scaleFilter, "-vframes", "1", tmpPath];
      ok = await runExec("ffmpeg", args);
    }
    if (!ok || !existsSync(tmpPath)) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // 一時ファイルの掃除失敗は無視する
      }
      return null;
    }

    const data = readFileSync(tmpPath);
    try {
      // 別リクエストが先に書いていなければキャッシュとして残す
      if (!existsSync(cachePath)) {
        const { renameSync } = await import("node:fs");
        renameSync(tmpPath, cachePath);
      } else {
        unlinkSync(tmpPath);
      }
    } catch {
      // キャッシュ移動失敗時は一時ファイルだけ片づけてデータ自体は返す
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // 掃除失敗は無視する
      }
    }
    if (data.length === 0) return null;
    const result: AssetThumbResult = { data, mime: outMime, etag: `"t-${key}"` };
    remember(key, result);
    return result;
  } finally {
    release();
  }
}
