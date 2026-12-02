/**
 * 定期実行（docs/design/ai-mode.md 第 10 章 2、第 4.7 章）の形。予定、実行するもの、結果の知らせ方（制作画面のデータ .liminalia/studio.json の
 * aiRoutines。手元だけ）と、実行の結果（.liminalia/routine-runs.json。開発サーバーが書く。手元だけ）。
 * 画面と開発サーバーが共有する。持つ値は、決まった名前の表だけ（整える関数と次の実行の計算は packages/studio/src/model/ai-routines.ts）。
 *
 * 動くのは制作画面を開いているあいだだけ（時計は画面が持ち、開発サーバーは頼まれた実行と二重実行の断りだけを受け持つ）。
 * AI は読み取りだけで、プロジェクトのファイルを書き換えない。書き換えは、指摘から作る依頼の中で作者が決める。
 */

/**
 * 実行するもの。routeTest: 全ルートテスト（はじめから自動で何通りも流して、問題を見つける）、check: チェック、
 * unreached: 未到達の行（全ルートテストで通らなかった行）、aiReview: AI の読み直し（表記ゆれ、矛盾の疑い。読み取りだけ）。
 */
export const ROUTINE_KINDS = ["routeTest", "check", "unreached", "aiReview"] as const;
export type RoutineKind = (typeof ROUTINE_KINDS)[number];

/**
 * 予定。time は "HH:MM"（24 時間、手元の時刻）。day は曜日（0 が日曜）。
 * save は、シナリオを保存してから minutes 分後（続けて保存したら、最後の保存から数える）。open は、制作画面を開いたとき。
 */
export type RoutineSchedule =
  | { kind: "daily"; time: string }
  | { kind: "weekdays"; time: string }
  | { kind: "weekly"; day: number; time: string }
  | { kind: "save"; minutes: number }
  | { kind: "open" };

export const ROUTINE_SCHEDULE_KINDS = ["daily", "weekdays", "weekly", "save", "open"] as const;

/** 一つの定期実行（studio.json の aiRoutines の一つ）。 */
export interface AiRoutine {
  /** 英数字、_、- の 64 字まで。 */
  id: string;
  name: string;
  enabled: boolean;
  schedule: RoutineSchedule;
  /** 実行するもの（一つ以上。画面の並びの順）。 */
  run: RoutineKind[];
  /** AI の読み直しに使うエージェントと選んだ項目（aiReview を実行するとき。無ければ実行できない）。 */
  agent?: { id: string; options?: Record<string, string> };
  /** 知らせるとき: found は指摘があったとき、clean は指摘がなくても。 */
  notify: { found: boolean; clean: boolean };
}

/** 保存できる定期実行の数と、名前の長さの上限。 */
export const ROUTINES_MAX = 20;
export const ROUTINE_NAME_MAX = 60;

/** 指摘の種類。error と warning はチェックと全ルートテストの診断、contradiction と variant は AI の読み直し。 */
export const FINDING_KINDS = ["error", "warning", "unreached", "contradiction", "variant"] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

/** 実行の結果の指摘一つ。 */
export interface RoutineFinding {
  /** 無視を覚える鍵（種類、ファイル、中身から決まる。行の番号が動いても同じ）。 */
  id: string;
  kind: FindingKind;
  /** シナリオのファイル名（拡張子なし）。プロジェクト全体の指摘は null。 */
  file: string | null;
  line: number | null;
  /** 同じ指摘のほかの場所の数（「25 行ほか 2 件」の 2）。 */
  more: number;
  message: string;
  detail?: string;
  /** その行の中身（画面が話者と台詞に分けて出す。実行したときの中身）。 */
  quote?: string;
}

export const RUN_TRIGGERS = ["manual", "schedule", "save", "open"] as const;
export type RunTrigger = (typeof RUN_TRIGGERS)[number];

/** 実行できなかった部分の理由（画面が自分の言葉で出す）。agent: 使えるエージェントがない、failed: 失敗した、unreadable: 答えを読み取れなかった。 */
export type SkipReason = "agent" | "failed" | "unreadable";

/** 一回の実行の結果。 */
export interface RoutineRun {
  id: string;
  routine: string;
  /** 実行したときの名前（あとで名前を変えても、履歴は変わらない）。 */
  name: string;
  at: string;
  /** かかった時間（ミリ秒）。 */
  ms: number;
  trigger: RunTrigger;
  /** ok: すべて実行できた、partial: 一部だけ実行できた（skipped に理由）、failed: 実行できなかった（error に理由）。 */
  status: "ok" | "partial" | "failed";
  error?: string;
  ran: RoutineKind[];
  skipped: { kind: RoutineKind; reason: SkipReason }[];
  findings: RoutineFinding[];
}

/** GET agents/routines の答え。 */
export interface RoutinesState {
  /** 新しい順（定期実行ごとに 30 件まで）。 */
  runs: RoutineRun[];
  /** 無視した指摘（RoutineFinding.id）。 */
  ignored: string[];
  /** 定期実行ごとの、最後に実行を始めた時刻と、動いているもの（無ければ null）。 */
  last: Record<string, { at: string; trigger: RunTrigger }>;
  running: { routine: string; at: string } | null;
}

/** 履歴に残す件数（定期実行ごと）と、無視を覚える件数。 */
export const ROUTINE_RUNS_KEEP = 30;
export const ROUTINE_IGNORED_MAX = 500;
