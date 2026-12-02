import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { PromptAttachment, PromptAttachmentKind, TaskAttachment } from "@liminalia/editor/agent-types";
import { StudioError } from "./workspace.ts";

/** 一回の送信で添付できるファイル数の上限。 */
export const AGENT_ATTACHMENTS_MAX = 8;
/** テキストファイルの大きさの上限（512 KB）。 */
export const AGENT_ATTACHMENT_TEXT_MAX_BYTES = 512 * 1024;
/** 画像ファイルの大きさの上限（10 MB）。 */
export const AGENT_ATTACHMENT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** そのほかのファイル（PDF など）の大きさの上限（20 MB）。 */
export const AGENT_ATTACHMENT_FILE_MAX_BYTES = 20 * 1024 * 1024;
/** 1 件のテキスト添付でプロンプトへ引用する文字数の上限。 */
export const AGENT_ATTACHMENT_TEXT_MAX_CHARS = 40_000;
/** 1 回の送信でプロンプトへ引用するテキスト添付の合計文字数の上限。 */
export const AGENT_ATTACHMENT_TOTAL_TEXT_CHARS = 100_000;
/** 使い終わった一時添付ファイルを掃除するまでの保持時間（24 時間）。 */
const ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000;

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const SUPPORTED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

const TEXT_EXTS = new Set([
  ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl", ".yaml", ".yml", ".toml",
  ".xml", ".svg", ".html", ".htm", ".css", ".scss", ".less", ".js", ".mjs", ".cjs",
  ".ts", ".tsx", ".jsx", ".lim", ".py", ".rb", ".go", ".rs", ".java", ".kt", ".swift",
  ".c", ".cc", ".cpp", ".h", ".hpp", ".cs", ".php", ".sh", ".bash", ".zsh", ".ps1",
  ".sql", ".ini", ".conf", ".cfg", ".env", ".log", ".srt", ".vtt", ".ass", ".diff", ".patch",
]);

const TEXT_MIME_EXACT = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/typescript",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "image/svg+xml",
]);

const ID_RE = /^att-[a-f0-9]{12}$/;

export interface UploadedAgentAttachment extends TaskAttachment {
  id: string;
}

interface StoredMeta extends UploadedAgentAttachment {
  file: string;
  created: number;
}

/** 表示用のファイル名を安全な 1 セグメントへ整える。 */
function cleanDisplayName(raw: string): string {
  const base = basename(raw.replace(/\\/g, "/")).replace(/[\0-\x1f\x7f]/g, "").trim();
  return (base || "attachment").slice(0, 160);
}

/** ディスク保存用のファイル名（パストラバーサルや禁止文字を除く）。 */
function safeDiskName(displayName: string): string {
  const cleaned = displayName.replace(/[<>:"/\\|?*\0-\x1f\x7f]/g, "_").replace(/^\.+/, "");
  return (cleaned || "attachment").slice(0, 120);
}

/** 先頭バイトから UTF-8 テキストとして読めるかを見分ける（NUL が無く、UTF-8 として妥当）。 */
function looksLikeUtf8Text(data: Buffer): boolean {
  const sample = data.subarray(0, Math.min(data.length, 8192));
  if (sample.includes(0)) return false;
  try {
    // 末尾がマルチバイト文字の途中で切れないように全文で判定（サイズ上限は呼び出し側で 512KB 以下に絞る）
    new TextDecoder("utf-8", { fatal: true }).decode(data);
    return true;
  } catch {
    // UTF-8 として解釈できない場合はバイナリ扱いとする
    return false;
  }
}

/** ファイル名・MIME・中身から添付の種類と正規化 MIME を決める。 */
export function classifyAttachment(name: string, rawMime: string, data: Buffer): { kind: PromptAttachmentKind; mimeType: string } {
  const ext = extname(name).toLowerCase();
  const mime = rawMime.split(";")[0]?.trim().toLowerCase() ?? "";

  if (ext in IMAGE_MIME_BY_EXT) {
    return { kind: "image", mimeType: IMAGE_MIME_BY_EXT[ext]! };
  }
  if (SUPPORTED_IMAGE_MIMES.has(mime)) {
    return { kind: "image", mimeType: mime };
  }
  if (TEXT_EXTS.has(ext) || mime.startsWith("text/") || TEXT_MIME_EXACT.has(mime) || mime.endsWith("+json") || mime.endsWith("+xml")) {
    return { kind: "text", mimeType: mime || "text/plain" };
  }
  if (data.length <= AGENT_ATTACHMENT_TEXT_MAX_BYTES && looksLikeUtf8Text(data)) {
    return { kind: "text", mimeType: mime || "text/plain" };
  }
  return { kind: "file", mimeType: mime || "application/octet-stream" };
}

/**
 * AI コンポーザーの外部ファイル添付（プロジェクト外のファイル）を一時保存・解決するストア。
 * プロジェクトのフォルダや作業コピーの外（`<agentStore>/attachments`）に置くため、作品や変更差分を汚さない。
 */
export class AgentAttachmentStore {
  readonly dir: string;

  constructor(storeRoot: string) {
    this.dir = join(storeRoot, "attachments");
  }

  /** 添付ファイルを一時保存してメタデータと id を返す。 */
  save(rawName: string, rawMime: string, data: Buffer): UploadedAgentAttachment {
    if (data.length === 0) throw new StudioError(400, "空のファイルは添付できません");
    const name = cleanDisplayName(rawName);
    const { kind, mimeType } = classifyAttachment(name, rawMime, data);
    if (kind === "image" && data.length > AGENT_ATTACHMENT_IMAGE_MAX_BYTES) {
      throw new StudioError(413, "添付できる画像は 10 MB までです");
    }
    if (kind === "text" && data.length > AGENT_ATTACHMENT_TEXT_MAX_BYTES) {
      throw new StudioError(413, "添付できるテキストファイルは 512 KB までです");
    }
    if (data.length > AGENT_ATTACHMENT_FILE_MAX_BYTES) {
      throw new StudioError(413, "添付できるファイルは 20 MB までです");
    }
    this.pruneExpired();
    const id = `att-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const file = `file-${safeDiskName(name)}`;
    const folder = join(this.dir, id);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    mkdirSync(folder, { mode: 0o700 });
    writeFileSync(join(folder, file), data, { mode: 0o600 });
    const meta: StoredMeta = { id, name, kind, mimeType, bytes: data.length, file, created: Date.now() };
    writeFileSync(join(folder, "meta.json"), JSON.stringify(meta), { mode: 0o600 });
    return { id, name, kind, mimeType, bytes: data.length };
  }

  /** id の並びからエージェントへ渡す PromptAttachment[] を組み立てる。 */
  resolve(rawIds: unknown, o: { allowBinary: boolean }): PromptAttachment[] {
    if (rawIds === undefined || rawIds === null) return [];
    if (!Array.isArray(rawIds)) throw new StudioError(400, "attachments を id の並びで送ってください");
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const v of rawIds) {
      if (typeof v !== "string" || !ID_RE.test(v)) throw new StudioError(400, "attachments の id が正しくありません");
      if (seen.has(v)) continue;
      seen.add(v);
      ids.push(v);
    }
    if (ids.length > AGENT_ATTACHMENTS_MAX) throw new StudioError(400, `添付できるファイルは ${AGENT_ATTACHMENTS_MAX} 件までです`);
    const out: PromptAttachment[] = [];
    let remainingChars = AGENT_ATTACHMENT_TOTAL_TEXT_CHARS;
    for (const id of ids) {
      const folder = join(this.dir, id);
      const metaPath = join(folder, "meta.json");
      if (!existsSync(metaPath)) throw new StudioError(400, "添付ファイルが見つかりません（もう一度添付してください）");
      let meta: StoredMeta;
      try {
        meta = JSON.parse(readFileSync(metaPath, "utf8")) as StoredMeta;
      } catch {
        // メタデータが壊れているときは見つからない扱いにして再添付を促す
        throw new StudioError(400, "添付ファイルが見つかりません（もう一度添付してください）");
      }
      // 旧版は表示名で保存していた。管理ファイルと同じ名前の添付は既に上書きされている。
      if (!meta || typeof meta.file !== "string" || !meta.file || /[/\\\0]/.test(meta.file) || meta.file.startsWith(".") || /^meta\.json[. ]*$/i.test(meta.file)) {
        throw new StudioError(400, "添付ファイルが見つかりません（もう一度添付してください）");
      }
      const filePath = join(folder, meta.file);
      if (!existsSync(filePath)) throw new StudioError(400, "添付ファイルが見つかりません（もう一度添付してください）");
      if (meta.kind === "file" && !o.allowBinary) {
        throw new StudioError(400, "相談ではテキストファイルと画像のみ添付できます（そのほかのファイルは依頼で添付してください）");
      }
      if (meta.kind === "text") {
        const rawText = readFileSync(filePath, "utf8");
        const budget = Math.max(0, Math.min(AGENT_ATTACHMENT_TEXT_MAX_CHARS, remainingChars));
        const truncated = rawText.length > budget;
        const text = truncated ? rawText.slice(0, budget) : rawText;
        remainingChars = Math.max(0, remainingChars - text.length);
        out.push({ name: meta.name, kind: "text", mimeType: meta.mimeType, bytes: meta.bytes, path: filePath, text, ...(truncated ? { truncated: true } : {}) });
      } else if (meta.kind === "image") {
        out.push({ name: meta.name, kind: "image", mimeType: meta.mimeType, bytes: meta.bytes, path: filePath });
      } else {
        out.push({ name: meta.name, kind: "file", mimeType: meta.mimeType, bytes: meta.bytes, path: filePath });
      }
    }
    return out;
  }

  /** 保持期限を過ぎた一時添付フォルダを掃除する。 */
  pruneExpired(now = Date.now()): void {
    if (!existsSync(this.dir)) return;
    let entries: string[];
    try {
      entries = readdirSync(this.dir);
    } catch {
      // 一覧が読めなければ掃除を飛ばす
      return;
    }
    for (const entry of entries) {
      const folder = join(this.dir, entry);
      try {
        const st = statSync(folder);
        if (now - st.mtimeMs > ATTACHMENT_TTL_MS) rmSync(folder, { recursive: true, force: true });
      } catch {
        // 既に消えている・権限エラーなどの場合はそのまま無視する
      }
    }
  }
}
