/** 移した先（@liminalia/editor/protocol）を読み直す。VS Code の拡張機能と共有するため、公開する部品（packages/editor）に移した。 */
export * from "@liminalia/editor/protocol";
export { PLAYTEST_KNOWLEDGE_MAX } from "@liminalia/editor/playtest-types";
export * from "./model-thumbnail.ts";
// つないだスマホの AI の口の許可表と、承認、反映、差分の決まり（開発サーバーの関門、口、スマホの画面が同じものを読む）
export * from "./phone-agents.ts";

/** AI の案の「ここからテストプレイ」（POST STUDIO_API/agents/play）の結果。 */
export interface AgentPlayResult {
  /** 預けたセーブの id（始められない行だったときは null。そのときは start から始める）。 */
  from: string | null;
  /** セーブを読めなかったときの開始位置（ファイル または ファイル#ラベル）。 */
  start: string;
  /** 実際に始めるファイルと行（行から始められないときは line が null）。 */
  file: string;
  line: number | null;
}

export type ImportReportKind = "tyrano" | "renpy" | "ink" | "yarn" | "twine";

/** インポート報告（GET STUDIO_API/import-report）の要約。 */
export interface ImportReportSummary {
  /** プロジェクトのルートからの相対パス（import-report.md、renpy-import-report.md など）。 */
  file: string;
  /** インポート元の形式。 */
  kind: ImportReportKind;
  /** 対応が必要な項目の合計数。 */
  count: number;
  /** 依頼の指示に添える先頭の項目。 */
  items: string[];
}
