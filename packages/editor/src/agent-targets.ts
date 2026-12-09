/**
 * 依頼と相談の対象の並び（docs/design/ai-mode.md 第 7 章）。入力欄で固定した対象（行の範囲、シーン、キャラクター、素材、画面パーツ、コメント、
 * チェックの問題、プレビューで選択した要素）を、記録（TaskRecord.targets）と、開発サーバーの口（依頼、相談、追加で依頼）が、この形で持つ。
 *
 * - 記録の `target`（一つの行の範囲かシーン）は、前の版の読み手のために残す。`targets` は省ける項目で、前の版の記録は持たない
 * - 名前（name、label）と問題の文は、画面に出すための写し。エージェントへの前置きには、確かめた id、ファイル名、行だけを入れる
 * - 引用の資料（メモ、使用箇所、コメントの本文、問題の文）は、いままでどおり、画面が頼みに添える文にする
 */

export type TaskTargetItem =
  /** 行の範囲。text は、選んだ行の本文（開発サーバーが、保存したシナリオから取って添える）。 */
  | { kind: "lines"; file: string; line: number; to?: number; label?: string; text?: string }
  /**
   * シーン（label を省くと、ファイル全体）。line と to は、頼んだときのそのシーンの行の範囲、text はその本文
   * （本文を添えるときだけ。開発サーバーが、保存したシナリオから取って添える）。
   */
  | { kind: "scene"; file: string; label?: string; line?: number; to?: number; text?: string }
  /** キャラクター（cast.json の ID）。 */
  | { kind: "character"; id: string; name?: string }
  /** 素材（素材のフォルダからの相対パス。"backgrounds/cape_night.png"）。 */
  | { kind: "asset"; path: string }
  /** 画面パーツ（part を省くと、画面全体）。 */
  | { kind: "part"; screen: string; part?: string; name?: string }
  /** コメント（reviews/ のスレッドの id と、付けたときの場所）。 */
  | { kind: "comment"; id: string; file: string; line: number }
  /** チェックの問題、定期実行の指摘（id を持たないので、渡した時点の写し）。 */
  | { kind: "problem"; message: string; file?: string; line?: number; type?: string; look?: "error" | "warning" }
  /** プレビューで選択した要素（その行と、要素の種類）。 */
  | { kind: "element"; file: string; line: number; element: string; name?: string };

export type TaskTargetKind = TaskTargetItem["kind"];

/** 一つの頼みに持てる対象の数（コメントと問題は、一件ずつ数える。まとめて頼むと数が増えるので、広めに取る）。 */
export const TASK_TARGETS_MAX = 40;

/** 名前や文の長さの上限（文字。一行にして、ここで切る）。 */
const NAME_MAX = 120;
const MESSAGE_MAX = 300;
const PATH_MAX = 300;
/** 記録に持つ、選んだ行の本文の上限（開発サーバーの SELECTED_MAX_CHARS より少し広い。壊れた記録の歯止め）。 */
const TEXT_MAX = 13_000;

const str = (v: unknown, max: number): string | null => (typeof v === "string" && v !== "" && v.length <= max && !v.includes("\0") ? v : null);
/** 画面に出す名前（一行にして、長ければ切る。無ければ undefined）。 */
const shown = (v: unknown, max = NAME_MAX): string | undefined => {
  if (typeof v !== "string") return undefined;
  const one = v.replace(/\s+/g, " ").trim();
  return one === "" ? undefined : one.length > max ? `${one.slice(0, max)}…` : one;
};
const lineNo = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 10_000_000 ? v : null);
/** プロジェクトの中の相対パス（/ 区切り。上へ出ない、絶対パスでない）。 */
const relPath = (v: unknown): string | null => {
  const p = str(v, PATH_MAX);
  if (p === null || /^[\\/]|^[A-Za-z]:|\\/.test(p)) return null;
  return p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..") ? p : null;
};
const idLike = (v: unknown): string | null => (typeof v === "string" && /^[\w.-]{1,64}$/.test(v) ? v : null);

/** 一つの対象を、形の合うものだけにする（合わなければ null）。知っている id かは、開発サーバーが別に確かめる。 */
export function cleanTaskTarget(raw: unknown): TaskTargetItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  switch (r.kind) {
    case "lines": {
      const file = relPath(r.file);
      const line = lineNo(r.line);
      if (file === null || line === null) return null;
      const to = lineNo(r.to);
      const label = shown(r.label);
      const text = typeof r.text === "string" && r.text !== "" && r.text.length <= TEXT_MAX ? r.text : undefined;
      return { kind: "lines", file, line, ...(to !== null && to > line ? { to } : {}), ...(label ? { label } : {}), ...(text ? { text } : {}) };
    }
    case "scene": {
      const file = relPath(r.file);
      if (file === null) return null;
      const label = shown(r.label);
      const line = lineNo(r.line);
      const to = lineNo(r.to);
      const text = typeof r.text === "string" && r.text !== "" && r.text.length <= TEXT_MAX ? r.text : undefined;
      return { kind: "scene", file, ...(label ? { label } : {}), ...(line !== null ? { line, ...(to !== null && to > line ? { to } : {}) } : {}), ...(line !== null && text ? { text } : {}) };
    }
    case "character": {
      const id = str(r.id, NAME_MAX);
      if (id === null || /[\n\r]/.test(id)) return null;
      const name = shown(r.name);
      return { kind: "character", id, ...(name ? { name } : {}) };
    }
    case "asset": {
      const path = relPath(r.path);
      return path !== null && path.includes("/") ? { kind: "asset", path } : null;
    }
    case "part": {
      const screen = idLike(r.screen);
      if (screen === null) return null;
      const part = r.part === undefined ? undefined : idLike(r.part);
      if (part === null) return null;
      const name = shown(r.name);
      return { kind: "part", screen, ...(part ? { part } : {}), ...(name ? { name } : {}) };
    }
    case "comment": {
      const id = idLike(r.id);
      const file = relPath(r.file);
      const line = lineNo(r.line);
      return id !== null && file !== null && line !== null ? { kind: "comment", id, file, line } : null;
    }
    case "problem": {
      const message = shown(r.message, MESSAGE_MAX);
      if (!message) return null;
      const file = r.file === undefined ? undefined : relPath(r.file);
      if (file === null) return null;
      const line = lineNo(r.line);
      const type = shown(r.type, 40);
      return { kind: "problem", message, ...(file ? { file } : {}), ...(file && line !== null ? { line } : {}), ...(type ? { type } : {}), ...(r.look === "error" || r.look === "warning" ? { look: r.look } : {}) };
    }
    case "element": {
      const file = relPath(r.file);
      const line = lineNo(r.line);
      const element = typeof r.element === "string" && /^[\w-]{1,40}$/.test(r.element) ? r.element : null;
      if (file === null || line === null || element === null) return null;
      const name = shown(r.name);
      return { kind: "element", file, line, element, ...(name ? { name } : {}) };
    }
    default:
      return null;
  }
}

/** 同じ対象かを見分ける鍵（同じものを二度固定しない）。 */
export function taskTargetKey(t: TaskTargetItem): string {
  switch (t.kind) {
    case "lines":
      return `lines:${t.file}:${t.line}-${t.to ?? t.line}`;
    case "scene":
      return `scene:${t.file}#${t.label ?? ""}`;
    case "character":
      return `character:${t.id}`;
    case "asset":
      return `asset:${t.path}`;
    case "part":
      return `part:${t.screen}/${t.part ?? ""}`;
    case "comment":
      return `comment:${t.id}`;
    case "problem":
      return `problem:${t.file ?? ""}:${t.line ?? 0}:${t.message}`;
    case "element":
      return `element:${t.file}:${t.line}:${t.element}`;
  }
}

/**
 * 対象の並びを、形の合うものだけにする（記録を読むとき。合わないものは外し、同じものは一つにし、数は上限まで）。
 * 配列でなければ空。
 */
export function cleanTaskTargets(raw: unknown, max = TASK_TARGETS_MAX): TaskTargetItem[] {
  if (!Array.isArray(raw)) return [];
  const out: TaskTargetItem[] = [];
  const seen = new Set<string>();
  for (const v of raw) {
    const t = cleanTaskTarget(v);
    if (!t) continue;
    const key = taskTargetKey(t);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

/** 前の版の読み手のための、一つの対象（記録の target の形）。 */
export interface LegacyTarget {
  file: string;
  line?: number;
  to?: number;
  label?: string;
  text?: string;
}

/** 対象の並びの中の、はじめの行の範囲かシーン（記録の target に入れる。無ければ undefined）。 */
export function primaryTarget(targets: readonly TaskTargetItem[]): LegacyTarget | undefined {
  for (const t of targets) {
    if (t.kind === "lines") return { file: t.file, line: t.line, ...(t.to ? { to: t.to } : {}), ...(t.label ? { label: t.label } : {}), ...(t.text ? { text: t.text } : {}) };
    if (t.kind === "scene") return { file: t.file, ...(t.label ? { label: t.label } : {}) };
  }
  return undefined;
}

/** 記録の対象の並び。`targets` があればそれ、無ければ（前の版の記録）`target` を一つの並びとして読む。 */
export function targetsOf(t: { target?: LegacyTarget | undefined; targets?: readonly TaskTargetItem[] | undefined }): TaskTargetItem[] {
  if (t.targets && t.targets.length > 0) return [...t.targets];
  const one = t.target;
  if (!one) return [];
  if (one.line) return [{ kind: "lines", file: one.file, line: one.line, ...(one.to && one.to > one.line ? { to: one.to } : {}), ...(one.label ? { label: one.label } : {}), ...(one.text ? { text: one.text } : {}) }];
  return [{ kind: "scene", file: one.file, ...(one.label ? { label: one.label } : {}) }];
}

/** 行を持つ対象（行の範囲、シーン。シーンの行は、呼ぶ側がいまのシナリオから引く）。 */
export const isPlaceTarget = (t: TaskTargetItem): t is Extract<TaskTargetItem, { kind: "lines" | "scene" }> => t.kind === "lines" || t.kind === "scene";
