// @ts-check
/**
 * 書き出したデスクトップ版のセーブのファイル（main.cjs が使い、テストもこのファイルを読む）。
 * - 鍵ごとに一つのファイル。実行ファイルの横に置くときは、遊ぶ人が開いても分かるよう作品の鍵の頭（liminalia:<id>:）を除き、":" を "_" にする
 *   （slot:0 → slot_0.json。もとの "_" は %5F）。標準の場所は前からの名前（鍵をそのまま URL の形に）
 * - 書きかけで落ちても壊れないよう、別の名前に書いてから入れ替える。入れ替える前に直前の正常な世代を .bak に退避し、
 *   読込時に本体が破損・欠損していれば .bak から自動復旧して本体も修復する
 * - Windows でウイルス対策や同期のソフトがファイルを掴んでいると入れ替えが EPERM や EBUSY で失敗するので、少し待って試し直す。
 *   それでも書けなければ理由を返す（ゲームの画面が「セーブできませんでした」と出す）
 * - 書き込みは送られた順に一つずつ行う（試し直しの間に、後から来た同じ鍵の書き込みを先に済ませて、古い値で上書きしないため）
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");

/**
 * @typedef {{ ok: true } | { ok: false, code: string, message: string }} WriteResult
 * @typedef {Pick<typeof fsp, "mkdir" | "writeFile" | "rename" | "rm"> & { readFile?: typeof fsp.readFile }} FileOps
 */

/** 試し直す誤り。Windows はファイルを掴まれていると EPERM・EBUSY・EACCES になる。ほかの OS の EACCES・EPERM は試し直しても変わらない。 */
const RETRY_CODES = process.platform === "win32" ? ["EPERM", "EBUSY", "EACCES", "EAGAIN"] : ["EBUSY", "EAGAIN"];
/** 試し直すまでの待ち（ミリ秒）。合わせて 1.5 秒ほど。 */
const RETRY_DELAYS = [50, 100, 200, 400, 800];
const SEALED_PREFIX = "lm1:";
const DEVICE_ID_FILE = ".device-id";

/** @param {unknown} e */
function errorCode(e) {
  return e && typeof e === "object" && "code" in e && typeof e.code === "string" ? e.code : "";
}

/** @param {unknown} e */
function errorMessage(e) {
  return e instanceof Error ? e.message : String(e);
}

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 文字列の合図（storage.ts の checksum と同じ cyrb53）。
 * @param {string} text
 * @param {string} salt
 */
function checksum(text, salt) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (const s of [salt, "\u0000", text]) {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 2654435761);
      h2 = Math.imul(h2 ^ c, 1597334677);
    }
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * 作品の id から作る鍵の列で混ぜる（storage.ts の mix と同じ）。
 * @param {Uint8Array} bytes
 * @param {string} projectId
 */
function mix(bytes, projectId) {
  const out = Buffer.allocUnsafe(bytes.length);
  let x = Number.parseInt(checksum(projectId, "liminalia").slice(0, 8), 36) >>> 0 || 0x9e3779b9;
  for (let i = 0; i < bytes.length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = (bytes[i] ?? 0) ^ (x & 0xff);
  }
  return out;
}

/**
 * 鍵（liminalia:<projectId>:...）から作品の id を取り出す。分からなければ空文字。
 * @param {string | undefined} key
 */
function projectIdFromKey(key) {
  if (typeof key !== "string" || !key.startsWith("liminalia:")) return "";
  const rest = key.slice("liminalia:".length);
  const sep = rest.indexOf(":");
  return sep > 0 ? rest.slice(0, sep) : "";
}

/**
 * ファイル名から鍵の手がかりを復元する（標準の場所の liminalia%3A<id>%3A... 用）。
 * @param {string} file
 */
function keyHintFromFile(file) {
  const base = path.basename(file);
  const stem = base.endsWith(".json") ? base.slice(0, -".json".length) : base;
  if (!stem.startsWith("liminalia%3A")) return "";
  try {
    return decodeURIComponent(stem);
  } catch {
    // 符号化でない任意の名前は鍵の手がかり無しとして扱う
    return "";
  }
}

/**
 * 保存された文字列が壊れていないか（通常の JSON または saves.protect の lm1: 形式）を確かめる。
 * @param {unknown} raw
 * @param {string} [key]
 * @returns {raw is string}
 */
function isValidSaveValue(raw, key) {
  if (typeof raw !== "string" || raw.trim() === "") return false;
  if (raw.startsWith(SEALED_PREFIX)) {
    const rest = raw.slice(SEALED_PREFIX.length);
    const at = rest.indexOf(":");
    if (at <= 0) return false;
    const tag = rest.slice(0, at);
    const b64 = rest.slice(at + 1);
    if (!/^[0-9a-z]+$/.test(tag) || b64.length === 0 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return false;
    const projectId = projectIdFromKey(key);
    if (!projectId) return true;
    try {
      const json = mix(Buffer.from(b64, "base64"), projectId).toString("utf8");
      if (checksum(json, projectId) !== tag) return false;
      JSON.parse(json);
      return true;
    } catch {
      // 復号後が JSON でない、または Base64 が壊れている場合は破損とみなす
      return false;
    }
  }
  try {
    JSON.parse(raw);
    return true;
  } catch {
    // 途中で切れた JSON や NUL 埋めファイルは破損とみなす
    return false;
  }
}

/**
 * 上書き前に現在のファイルが正常なら .bak 世代として退避する（現在値が壊れていれば健全な .bak を上書きしない）。
 * @param {string} file
 * @param {FileOps} ops
 * @param {boolean} customFs
 */
async function rotateBackupIfHealthy(file, ops, customFs) {
  const reader = ops.readFile ?? fsp.readFile;
  /** @type {string | null} */
  let prev = null;
  try {
    prev = await reader(file, "utf8");
  } catch {
    // 初回書き込みで元ファイルがまだ無い場合は退避不要
    return;
  }
  if (!isValidSaveValue(prev, keyHintFromFile(file))) return;
  const bak = `${file}.bak`;
  try {
    if (customFs) {
      await ops.writeFile(bak, prev);
    } else {
      const bakTmp = `${bak}.tmp`;
      await fsp.writeFile(bakTmp, prev);
      await fsp.rename(bakTmp, bak).catch(async (err) => {
        await fsp.rm(bakTmp, { force: true }).catch(() => {
          // 一時ファイルの片付け失敗は本体の保存に影響させない
        });
        throw err;
      });
    }
  } catch {
    // .bak の退避失敗で本体のセーブ書き込み自体は止めない
  }
}

/**
 * 値をファイルに書く（別の名前に書いてから入れ替える）。入れ替える前に直前の正常世代を .bak に残す。
 * 掴まれているなどの一時の誤りは少し待って試し直す。
 * @param {string} file
 * @param {string} value
 * @param {{ delays?: readonly number[], retry?: readonly string[], fs?: FileOps }} [o] テストで待ちと試し直す誤りとファイルの操作を差し替える
 * @returns {Promise<WriteResult>}
 */
async function writeSafely(file, value, o = {}) {
  const delays = o.delays ?? RETRY_DELAYS;
  const retry = o.retry ?? RETRY_CODES;
  const ops = o.fs ?? fsp;
  const customFs = Boolean(o.fs);
  const tmp = `${file}.tmp`;
  let backedUp = false;
  for (let attempt = 0; ; attempt++) {
    try {
      await ops.mkdir(path.dirname(file), { recursive: true });
      await ops.writeFile(tmp, value);
      if (!backedUp) {
        await rotateBackupIfHealthy(file, ops, customFs);
        backedUp = true;
      }
      await ops.rename(tmp, file);
      return { ok: true };
    } catch (e) {
      const code = errorCode(e);
      const wait = delays[attempt];
      if (retry.includes(code) && wait !== undefined) {
        await sleep(wait);
        continue;
      }
      // 書き込みの失敗を返すのが先。一時ファイルを消せなくても、次の書き込みが上書きする
      await ops.rm(tmp, { force: true }).catch(() => {
        // 一時ファイルの削除失敗は無視して元の失敗コードを返す
      });
      return { ok: false, code, message: errorMessage(e) };
    }
  }
}

/**
 * ファイルを消す（無ければ何もしない。.bak 世代も合わせて消す）。掴まれているなどの一時の誤りは少し待って試し直す。
 * @param {string} file
 * @param {{ delays?: readonly number[], retry?: readonly string[], fs?: FileOps }} [o]
 * @returns {Promise<WriteResult>}
 */
async function removeSafely(file, o = {}) {
  const delays = o.delays ?? RETRY_DELAYS;
  const retry = o.retry ?? RETRY_CODES;
  const ops = o.fs ?? fsp;
  for (let attempt = 0; ; attempt++) {
    try {
      await ops.rm(file, { force: true });
      await ops.rm(`${file}.bak`, { force: true });
      return { ok: true };
    } catch (e) {
      const code = errorCode(e);
      const wait = delays[attempt];
      if (retry.includes(code) && wait !== undefined) {
        await sleep(wait);
        continue;
      }
      return { ok: false, code, message: errorMessage(e) };
    }
  }
}

/**
 * 送られた順に一つずつ行う列。run は前のものが済んでから task を始め、その結果を返す。idle は今までに入れたものが済むまで待つ。
 * @returns {{ run<T>(task: () => Promise<T>): Promise<T>, idle(): Promise<void> }}
 */
function createQueue() {
  /** @type {Promise<unknown>} */
  let tail = Promise.resolve();
  return {
    run(task) {
      const p = tail.then(task, task);
      // 失敗は呼んだ側が p で受ける。列は次の書き込みへ進める
      tail = p.catch(() => {
        // 前のタスクの失敗は呼び出し側へ返しているため列自体は継続する
      });
      return p;
    },
    idle() {
      return tail.then(() => undefined);
    },
  };
}

/**
 * 鍵のファイル。prefix は実行ファイルの横に置くときの作品の鍵の頭（liminalia:<id>:）。標準の場所は null。
 * @param {string} dir
 * @param {string} key
 * @param {string | null} prefix
 */
function fileOf(dir, key, prefix) {
  if (prefix && key.startsWith(prefix)) return path.join(dir, `${encodeURIComponent(key.slice(prefix.length)).replace(/_/g, "%5F").replace(/%3A/g, "_")}.json`);
  return path.join(dir, `${encodeURIComponent(key)}.json`);
}

/**
 * ファイルの幹（.json を除いた名前）から鍵を戻す。
 * @param {string} name
 * @param {string | null} prefix
 */
function keyFromStem(name, prefix) {
  return prefix && !name.startsWith("liminalia%3A") ? prefix + decodeURIComponent(name.replace(/_/g, "%3A")) : decodeURIComponent(name);
}

/**
 * フォルダのセーブを全部読む（鍵 → 中身）。本体（.json）が破損または欠損していて直前世代（.json.bak）が正常なら、
 * .bak から自動復旧して本体ファイルも修復する。両方壊れているファイルは飛ばす。
 * @param {string} dir
 * @param {string | null} prefix
 * @param {{ onRecover?: (key: string) => void }} [o]
 * @returns {Record<string, string>}
 */
function readSaves(dir, prefix, o = {}) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!fs.existsSync(dir)) return out;
  /** @type {Set<string>} */
  const stems = new Set();
  for (const f of fs.readdirSync(dir)) {
    if (f.endsWith(".json")) stems.add(f.slice(0, -".json".length));
    else if (f.endsWith(".json.bak")) stems.add(f.slice(0, -".json.bak".length));
  }
  for (const name of stems) {
    /** @type {string} */
    let key;
    try {
      key = keyFromStem(name, prefix);
    } catch {
      // 復号できない名前のファイルはセーブ対象外として飛ばす
      continue;
    }
    const jsonPath = path.join(dir, `${name}.json`);
    if (fs.existsSync(jsonPath)) {
      try {
        const raw = fs.readFileSync(jsonPath, "utf8");
        if (isValidSaveValue(raw, key)) {
          out[key] = raw;
          continue;
        }
      } catch {
        // 本体を読めない場合は下の .bak からの復旧を試みる
      }
    }
    const bakPath = path.join(dir, `${name}.json.bak`);
    if (!fs.existsSync(bakPath)) continue;
    try {
      const bakRaw = fs.readFileSync(bakPath, "utf8");
      if (!isValidSaveValue(bakRaw, key)) continue;
      out[key] = bakRaw;
      try {
        const healTmp = `${jsonPath}.tmp`;
        fs.writeFileSync(healTmp, bakRaw);
        fs.renameSync(healTmp, jsonPath);
      } catch {
        // 読み取り専用環境などで本体の書き戻しに失敗しても、メモリ上の復旧結果は返す
      }
      const notify = o.onRecover ?? ((/** @type {string} */ k) => console.warn(`破損したセーブデータを直前の世代（.bak）から復旧しました: ${k}`));
      notify(key);
    } catch {
      // .bak も読めない場合は壊れた項目として飛ばす
    }
  }
  return out;
}

/**
 * この端末固有の識別子を保存先フォルダの .device-id（*.json ではないため Steam Auto-Cloud で他端末と上書き競合しない）に用意して返す。
 * @param {string} dir
 * @returns {string}
 */
function ensureDeviceId(dir) {
  const file = path.join(dir, DEVICE_ID_FILE);
  try {
    if (fs.existsSync(file)) {
      const existing = fs.readFileSync(file, "utf8").trim();
      if (/^[a-z0-9]{8,32}$/.test(existing)) return existing;
    }
  } catch {
    // 既存の識別子が読めない場合は新しく採番する
  }
  const id = crypto.randomBytes(8).toString("hex");
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${id}\n`);
    fs.renameSync(tmp, file);
  } catch {
    // 書き込めない環境でも、この起動中は採番した識別子を返す
  }
  return id;
}

/**
 * 前の置き場所のセーブを今の置き場所へ写す（今の置き場所にまだ一つも無いときだけ。前の置き場所は消さない）。写した数を返す。
 * 前の版の既定（Windows と Linux は実行ファイルの横の savedata）から、今の既定（OS の標準の場所）へ移るときに使う。
 * @param {{ dir: string, prefix: string | null }} from
 * @param {{ dir: string, prefix: string | null }} to
 */
function carrySaves(from, to) {
  if (path.resolve(from.dir) === path.resolve(to.dir)) return 0;
  if (Object.keys(readSaves(to.dir, to.prefix)).length > 0) return 0;
  const found = readSaves(from.dir, from.prefix);
  const keys = Object.keys(found);
  if (keys.length === 0) return 0;
  fs.mkdirSync(to.dir, { recursive: true });
  for (const key of keys) {
    const file = fileOf(to.dir, key, to.prefix);
    fs.writeFileSync(`${file}.tmp`, found[key] ?? "");
    fs.renameSync(`${file}.tmp`, file);
  }
  return keys.length;
}

module.exports = {
  RETRY_CODES,
  RETRY_DELAYS,
  isValidSaveValue,
  writeSafely,
  removeSafely,
  createQueue,
  fileOf,
  readSaves,
  ensureDeviceId,
  carrySaves,
};
