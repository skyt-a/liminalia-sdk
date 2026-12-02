import { cleanTaskTarget, primaryTarget, taskTargetKey, TASK_TARGETS_MAX, type LegacyTarget, type TaskTargetItem } from "@liminalia/editor/agent-targets";
import { SELECTED_MAX_CHARS, selectedLines } from "./agent-selected-lines.ts";
import type { Project } from "@liminalia/project";
import { listReviews } from "./reviews.ts";
import { screenTable } from "./screens.ts";
import { StudioError, type StudioWorkspace } from "./workspace.ts";

/**
 * 依頼、相談、追加で依頼の口が受け取る、対象の並び（targets）の読み取りと確かめ（docs/design/ai-mode.md 第 7 章）。
 * - 形（種類、長さ、数）を確かめ、合わなければ 400
 * - 知っているものかを確かめる（シナリオのファイル、シーンの名前、キャラクター ID、素材、コメント、画面）。知らなければ 400
 * - 選んだ行の本文は、要求から受け取らず、保存したシナリオから取る（attach が真の行の範囲だけ。合わせて SELECTED_MAX_CHARS 文字まで）
 * 要求を断る文は、ここ（src/server の直下）に置く（英語の表は errors-en.ts。test/errors-en.test.ts が確かめる）。
 */

/** 確かめに使う、いまのプロジェクトの中身。 */
export interface TargetsProject {
  /** シナリオのファイルの名前（拡張子なし）。 */
  files(): readonly string[];
  /** そのシナリオのシーンの名前。 */
  labels(file: string): readonly string[];
  /** キャラクター ID（cast.json）。 */
  characters(): readonly string[];
  /** 素材（種類 → ファイル）。 */
  assets(): Readonly<Record<string, readonly string[]>>;
  /** コメントの id。 */
  comments(): readonly string[];
  /** 画面パーツの画面の id。 */
  screens(): readonly string[];
  /** 保存したシナリオの本文（読めなければ投げる）。 */
  read(file: string): string;
}

/**
 * 要求の targets を読む。送っていなければ空。形か中身が合わなければ 400。
 * 返す並びは、同じ対象を一つにしたもの（行の範囲には、選んだ行の本文を添える）。
 */
export function parseTaskTargets(raw: unknown, p: TargetsProject): TaskTargetItem[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new StudioError(400, "targets を、対象の並びで送ってください");
  if (raw.length > TASK_TARGETS_MAX) throw new StudioError(400, `対象は ${TASK_TARGETS_MAX} 件までです`);
  const files = new Set(p.files());
  const scenario = (file: string) => {
    if (!files.has(file)) throw new StudioError(400, `対象のシナリオ ${file}.lim がありません`);
  };
  const out: TaskTargetItem[] = [];
  const seen = new Set<string>();
  let budget = SELECTED_MAX_CHARS;
  for (const v of raw) {
    // 選んだ行の本文は、要求のものを使わない（保存したシナリオから取り直す）
    const cleaned = cleanTaskTarget(v && typeof v === "object" && !Array.isArray(v) ? { ...(v as Record<string, unknown>), text: undefined } : v);
    if (!cleaned) throw new StudioError(400, "targets に、形の合わない対象があります");
    let item: TaskTargetItem = cleaned;
    switch (item.kind) {
      case "lines": {
        scenario(item.file);
        // シーンの名前は、そのシナリオにあるものだけ残す（前置きに入るので、知らない名前は外す）
        if (item.label && !p.labels(item.file).includes(item.label)) {
          const { label: _label, ...rest } = item;
          item = rest;
        }
        if ((v as { attach?: unknown }).attach === true && budget > 0) {
          const text = selectedLines((f) => p.read(f), item);
          if (text) {
            const cut = text.length > budget ? `${text.slice(0, budget)}…` : text;
            budget -= cut.length;
            item = { ...item, text: cut };
          }
        }
        break;
      }
      case "scene":
        scenario(item.file);
        if (item.label && !p.labels(item.file).includes(item.label)) throw new StudioError(400, `対象のシーン ${item.file}.lim #${item.label} がありません`);
        // シーンの本文（attach が真で、行の範囲を送ってきたとき。行の範囲と同じに、保存したシナリオから取る）
        if ((v as { attach?: unknown }).attach === true && item.line && budget > 0) {
          const text = selectedLines((f) => p.read(f), item);
          if (text) {
            const cut = text.length > budget ? `${text.slice(0, budget)}…` : text;
            budget -= cut.length;
            item = { ...item, text: cut };
          }
        }
        break;
      case "character":
        if (!p.characters().includes(item.id)) throw new StudioError(400, `対象のキャラクター ${item.id} がありません`);
        break;
      case "asset": {
        const at = item.path.indexOf("/");
        if (!(p.assets()[item.path.slice(0, at)] ?? []).includes(item.path.slice(at + 1))) throw new StudioError(400, `対象の素材 ${item.path} がありません`);
        break;
      }
      case "part":
        if (!p.screens().includes(item.screen)) throw new StudioError(400, `対象の画面 ${item.screen} がありません`);
        break;
      case "comment":
        scenario(item.file);
        if (!p.comments().includes(item.id)) throw new StudioError(400, "対象のコメントがありません（削除されたか、まだ保存されていません）");
        break;
      case "problem":
        // シナリオの問題は、そのシナリオがあるものだけ（設定やキャラクター定義の問題は、ファイルを持たせない）
        if (item.file) scenario(item.file);
        break;
      case "element":
        scenario(item.file);
        break;
    }
    const key = taskTargetKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * 記録の target（前の版の読み手も読む、一つの行の範囲かシーン）。要求が target を送っていればそれ、無ければ対象の並びのはじめの行の範囲かシーン。
 */
export function legacyTarget(sent: LegacyTarget | undefined, targets: readonly TaskTargetItem[]): LegacyTarget | undefined {
  return sent ?? primaryTarget(targets);
}

/**
 * 記録に対象の並びを持たせるか。行の範囲かシーンが一つだけ（前の版と同じ頼み）なら持たせない（target だけで表せる。前の版の記録と同じ形のまま）。
 */
export function recordTargets(targets: readonly TaskTargetItem[]): TaskTargetItem[] | undefined {
  if (targets.length === 0) return undefined;
  if (targets.length === 1 && (targets[0]!.kind === "lines" || targets[0]!.kind === "scene")) return undefined;
  return [...targets];
}

/** 読み込み済みのプロジェクトから、確かめに使う中身を作る（どれも、使うときに読む）。 */
export function targetsProject(project: Project, ws: StudioWorkspace): TargetsProject {
  return {
    files: () => ws.files(),
    labels: (file) => ws.script(file).script.body.flatMap((s) => (s.kind === "label" ? [s.name] : [])),
    characters: () => Object.keys(ws.castFile.cast),
    assets: () => ws.assets(),
    comments: () => listReviews(project).threads.map((t) => t.id),
    screens: () => screenTable().map((s) => s.id),
    read: (file) => ws.fileText(file).text,
  };
}
