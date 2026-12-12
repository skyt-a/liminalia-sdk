/**
 * AI のエージェントに仕事を任せる部品の形（画面・Electron・制作画面のサーバーが共有する。持つ値は、決まった名前の表と、記録を読む小さな関数だけ）。
 *
 * 考え方（T3 Code・Orca と同じ）: エージェントは作者が契約しているものを、作者自身の認証で動かす。資格情報には触れない。
 * つなぎ方は三段（ACP、専用、CLI）で、できること（AgentCapabilities）はつないだあとに分かったものだけを申告する。
 * 画面はエージェントの名前ではなく、できることで出し分ける。
 */

import type { TaskTargetItem } from "./agent-targets.ts";

export type { TaskTargetItem, TaskTargetKind } from "./agent-targets.ts";

/** つなぎ方。acp: Agent Client Protocol（stdio の JSON-RPC）、codex: Codex App Server、claude: Claude Code の stream-json、cli: 指示を渡して終わるのを待つだけ。 */
export type AgentProtocol = "acp" | "codex" | "claude" | "cli";

/** エージェントの定義（どう起動するか）。 */
export interface AgentDefinition {
  /** 一意の名前（acp:opencode、codex、claude、cli:aider など）。 */
  id: string;
  name: string;
  protocol: AgentProtocol;
  /** 起動するコマンド（PATH から探す名前か絶対パス）。 */
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** CLI の段: 指示の渡し方（argv: 引数の最後に足す、stdin: 標準入力に書いて閉じる）。 */
  prompt?: "argv" | "stdin";
  /** どこから来た定義か（built-in、registry: ACP Registry、local: 作者が足した）。 */
  source: "built-in" | "registry" | "local";
  /** 説明（一覧に出す。任意）。 */
  description?: string;
  /** 出所（ACP Registry の版や、リポジトリ）。 */
  homepage?: string;
}

/**
 * エージェントが選ばせる項目（モデル、考える深さ、動き方など）。エージェント自身から受け取ったものを出す（ACP の Session Config Options と同じ形）。
 * category は並べ方の手がかり（model、model_config、mode、ほか）。value は選んだ値（id）。
 */
export interface AgentOption {
  id: string;
  name: string;
  category?: string;
  current: string;
  choices: { value: string; name: string; description?: string }[];
  /** ほかの項目の値で候補が変わる（Codex の深さはモデルで変わる）。値の組 → 候補。 */
  dependsOn?: { option: string; choices: Record<string, { value: string; name: string; description?: string }[]>; current: Record<string, string> };
}

/** 頼むエージェントと、選んだ項目の値（無い項目はそのエージェントの既定）。 */
export interface AgentPick {
  id: string;
  options?: Record<string, string>;
}

/** つないだあとに分かった、そのエージェントでできること。申告していないことは画面に出さない。 */
export interface AgentCapabilities {
  /** 返事を少しずつ見せられる。 */
  streaming: boolean;
  /** 動いている途中で止められる。 */
  cancel: boolean;
  /** ファイルの書き込みやコマンドの前に、作者の許可を求めてくる（承認の中継）。 */
  approvals: boolean;
  /** 終わったあとに続けて頼める。 */
  followUp: boolean;
  /** 作品の MCP（lim mcp）を渡せる。 */
  mcp: boolean;
  /** 道具を使った記録（ファイルを読んだ、書いた、コマンドを動かした）を見せられる。 */
  toolEvents: boolean;
  /** 頼みに添えた画像（画面写真など）を、画像として受け取れる（省けば受け取れない。添えても、文の案内だけになる）。 */
  images?: boolean;
}

/** 仕事の途中の出来事（画面に流す）。 */
/** 許可を求める操作の種類（ファイルの編集、コマンドの実行、作業コピーの読み取り、そのほかの道具）。 */
export type ApprovalKind = "edit" | "command" | "tool" | "read";

/**
 * 承認で求められた操作が、作業コピーの外に出るかの見立て（コマンドの意味を読めない所は unknown にする。読める範囲の判断だけ）。
 * inside は、作業コピーの中だけで済むと読み取れたもの。outside は、作業コピーの外のパスに触れるもの。network は、ネットワークに出るもの。
 */
export type ApprovalRiskLevel = "inside" | "outside" | "network" | "unknown";
export interface ApprovalRisk {
  level: ApprovalRiskLevel;
  /** 見立ての理由（画面の札の言葉は画面が決める。ここは短い識別子か、決め手になったコマンド）。 */
  reasons: string[];
}

/**
 * 承認の規則（尋ねずに通す、かならず尋ねる）。承認の求めの id では照合しない（種類 kind と、正規化した鍵 key で照合する）。
 * origin: default は既定（コードにある。一覧にだけ出す）、fixed は固定（作業コピーの外とネットワーク。外せない）、
 * request は「この依頼の間は許可」で覚えたもの（TaskRecord.approvalRules。依頼が終わると外れる）、
 * agent はエージェントごとの規則（.liminalia/studio.json の aiApprovalRules。手元だけ）。
 */
export interface ApprovalRule {
  id: string;
  kind: ApprovalKind;
  /** 照合する鍵。read と edit は "workcopy"（作業コピーの中）、tool はツールの名前（正規化したもの）、command は先頭のコマンドと副コマンド（例: lim check）。 */
  key: string;
  /** 一覧に出す範囲の言い方（例: 作業コピーの中、lim check）。 */
  label: string;
  action: "allow" | "ask";
  origin: "default" | "fixed" | "request" | "agent";
  /** origin が agent のとき、規則を持つエージェントの id。 */
  agent?: string;
  created: string;
}

/** エージェントのログインの状態（決定的な信号があるときだけ ok か required。それ以外は unknown）。 */
export type LoginState = "ok" | "required" | "unknown";

/**
 * 承認の設定（どのエージェントにも出す項目。id は APPROVAL_OPTION_ID）。
 * "" は既定（作業コピーの編集は任せ、コマンドなどは尋ねる）、"ask" は編集も尋ねる、"all" はすべて任せる。
 */
export type ApprovalLevel = "" | "ask" | "all";
export const APPROVAL_OPTION_ID = "approvals";

/** 添付ファイルの種類。text は本文を引用、image は画像ブロック、file は一時ファイルのパス（依頼のみ）で渡す。 */
export type PromptAttachmentKind = "text" | "image" | "file";

/** 記録に残す添付ファイルの控え（中身や一時パスは持たない）。 */
export interface TaskAttachment {
  name: string;
  kind: PromptAttachmentKind;
  mimeType: string;
  bytes: number;
}

/** 作業コピーに用意する添付の原本。素材の差分には含めない。 */
export const TASK_ATTACHMENTS_DIR = ".liminalia-task/attachments";

/** エージェントへ一回の頼みの中で渡す添付ファイル。 */
export interface PromptAttachment extends TaskAttachment {
  /** 原本の絶対パス。依頼では作業コピー内の写しを渡す。 */
  path?: string;
  /** テキストの中身（kind が text のとき）。 */
  text?: string;
  /** テキストが上限を超えて先頭だけを切り出したか。 */
  truncated?: boolean;
  /** base64 の画像データ（kind が image のとき。path があれば読み込める）。 */
  data?: string;
}

export type AgentEvent =
  | { type: "status"; text: string; /** 追加で依頼したときの対象（./agent-targets.ts。対象を渡さなければ無い）。 */ targets?: TaskTargetItem[]; /** 追加で依頼したときに添えた添付ファイル。 */ attachments?: TaskAttachment[]; /** 追加で依頼したときに切り替えたエージェント。 */ agent?: TaskRecord["agent"] }
  | { type: "message"; text: string; id?: string; done?: boolean }
  | { type: "thought"; text: string }
  | { type: "tool"; id: string; title: string; kind?: string; status: "pending" | "running" | "done" | "failed"; detail?: string }
  | { type: "plan"; entries: { text: string; status: string }[] }
  | {
      type: "approval";
      id: string;
      title: string;
      detail?: string;
      options: ApprovalOption[];
      /** 何の許可か（承認の設定で、尋ねずに通すかを決める）。 */
      kind?: ApprovalKind;
      /** コマンドの実行のとき、切り詰めていないコマンドの文。 */
      command?: string;
      /** コマンドや操作の説明（エージェントから渡された場合）。 */
      description?: string;
      /** 触れるパス（作業コピーからの相対か、絶対パス）。 */
      paths?: string[];
      /** 作業コピーの外に出るかの見立て（TaskManager が付ける）。 */
      risk?: ApprovalRisk;
      /** 規則と照合する鍵（TaskManager が付ける。区切りのあるコマンドは区切りごと）。空なら、どの規則にも当たらない。 */
      keys?: string[];
      /** ツールの名前（アダプタが知っていれば。Claude Code の tool_name など）。無ければ title から読む。 */
      tool?: string;
      /** 編集の提案の中身（アダプタが渡せるときだけ。before と after は各 20000 字まで。差分は画面が作る）。 */
      edit?: { path: string; before: string; after: string };
    }
  | { type: "approval-resolved"; id: string; choice: string }
  | { type: "turn-end"; reason: "done" | "cancelled" | "failed" | "refused" | "limit"; error?: string }
  | { type: "log"; text: string };

export interface ApprovalOption {
  id: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

/** 起動するときに渡すもの。 */
export interface SessionStart {
  /** 作業コピーのフォルダ（エージェントはここで動く）。 */
  cwd: string;
  /** 作品の MCP（lim mcp --root <作業コピー>）。渡せるつなぎ方だけが使う。 */
  mcp?: { name: string; command: string; args: string[]; env: Record<string, string> };
  /** 選んだ項目の値（AgentOption の id → value）。 */
  options?: Record<string, string>;
  /** エージェントへの前置き（作品の決まり、触ってよい場所など）。 */
  instructions: string;
  /** 起動に使う PATH（アプリの PATH は短いので、ログインシェルの PATH を渡す）。 */
  env: Record<string, string | undefined>;
  /** 出来事を受ける。 */
  onEvent(e: AgentEvent): void;
  /**
   * 答えが流れているしるし（出来事にしない字の流れも含めて、字が届くたびに呼ぶ）。答えが途中で止まっていないかを見るのに使う。
   * 呼ぶのは、流れを出来事より細かく受け取れるつなぎ方だけ（Claude Code）。
   */
  onStream?(): void;
  /**
   * 相談だけ（ファイルを書かせない、コマンドを動かさせない）。Codex は read-only の sandbox、Claude Code は道具を使わせず、
   * ACP は書く・動かす許可の求めをすべて断る。プラグインの「AI 相談」など、答えの文だけを受け取るときに使う。
   */
  readOnly?: boolean;
  /**
   * 相談だけ（readOnly）でも使わせる、mcp の道具の名前（サーバー名を付けない名前）。ほかの道具は今までどおり断る。
   * AI でテストプレイの読書メモの道具など、渡した MCP の道具だけを使わせるときに使う。
   */
  readOnlyMcpTools?: readonly string[];
  /** 前回のネイティブセッションを引き継ぐときのセッション ID（対応していないか失敗したら新しく始める）。 */
  resumeSessionId?: string;
}

/** 動いている一つのエージェント。 */
export interface AgentSession {
  readonly capabilities: AgentCapabilities;
  /** エージェント自身が名乗った名前と版（分かれば）。 */
  readonly info: { name?: string; version?: string };
  /** エージェント側のネイティブセッション ID（Claude Code の session_id、Codex の thread.id、ACP の sessionId）。 */
  readonly providerSessionId?: string | undefined;
  /** 頼む。終わったら（止めた・失敗したも）解決する。 */
  prompt(text: string, attachments?: readonly PromptAttachment[]): Promise<AgentEvent & { type: "turn-end" }>;
  /** 止める（capabilities.cancel のときだけ効く。ほかは close）。 */
  cancel(): Promise<void>;
  /** 承認の求めに答える（capabilities.approvals のときだけ）。 */
  answer(approvalId: string, optionId: string): void;
  /** 終える（プロセスを止める）。 */
  close(): Promise<void>;
}

// ---- 仕事（タスク） ----

export type TaskStatus = "preparing" | "running" | "waiting" | "checking" | "ready" | "failed" | "cancelled" | "adopted" | "discarded";

/** 作業コピーの作り方。 */
export type WorkcopyKind = "worktree" | "copy";

/** 検査の結果（作業コピーで流す。lim check・lim test・届かない行）。 */
export interface GateResult {
  ok: boolean;
  check: { errors: number; warnings: number; items: { file: string; line: number; severity: string; code: string; message: string }[] };
  tests: { files: number; passed: number; failed: number; items: { file: string; name: string; ok: boolean; message?: string }[] };
  /** 変えた台本の行のうち、どの道筋からも届かない行（新しく増えたもの）。 */
  unreachable: { file: string; line: number; /** 探索を上限で打ち切ったファイル（届かないと言い切れない）。 */ maybe?: boolean }[];
  /** 検査で起きた失敗（読めなかったなど）。 */
  error?: string;
}

/** 作業コピーで変わったファイル。 */
export interface ChangedFile {
  /** 作品のフォルダからの相対パス（/ 区切り）。 */
  path: string;
  kind: "added" | "modified" | "deleted";
  /** 台本（.lim）か。台本は三者マージで取り込む。 */
  text: boolean;
  /** 足した行と消した行の数（文字のファイル）。 */
  added: number;
  removed: number;
}

export interface TaskRecord {
  id: string;
  /** 中継から始めた依頼は PC の自動許可の規則を引き継がない。 */
  remote?: boolean;
  /** 頼んだこと（作者が書いた文）。 */
  prompt: string;
  /** 並べて比べる組（同じ頼みを複数のエージェントに出したとき同じ値）。 */
  group: string;
  /** 目隠しで比べる組（頼む前に決める。明かすまで、どのエージェントの案かを画面に出さない）。 */
  blind?: boolean;
  /** 組の中で並べる順（目隠しのときは頼んだときに混ぜた順。0 から）。 */
  slot?: number;
  agent: { id: string; name: string; protocol: AgentProtocol; options?: Record<string, string>; /** 画面に出す、選んだ項目の名前（例: Sonnet、high）。 */ label?: string };
  capabilities: AgentCapabilities | null;
  status: TaskStatus;
  workcopy: { kind: WorkcopyKind; path: string } | null;
  created: string;
  updated: string;
  /**
   * 対象（任意）。シーンの頭やファイルの行。対象が複数あるとき（targets）は、そのはじめの行の範囲かシーン（前の版の読み手は、これだけを読む）。
   */
  target?: {
    file: string;
    line?: number;
    /** 範囲の終わりの行（選んだ行を頼むとき）。 */
    to?: number;
    label?: string;
    /** 選んだ行の本文（頼んだときの保存した台本から。頼みに添える。作者が添えないと決めたときは無い）。 */
    text?: string;
  };
  /**
   * 対象の並び（固定した対象が二つ以上か、行のほかの対象があるとき。./agent-targets.ts）。省けば、対象は target の一つ（か、無い）。
   * 前の版の記録は持たない。
   */
  targets?: TaskTargetItem[];
  /** プロジェクトの外から添えた添付ファイルの控え（名前、種類、MIME、大きさ）。前の版の記録は持たない。 */
  attachments?: TaskAttachment[];
  /** 流れた出来事（多すぎれば古いものから削る）。 */
  events: AgentEvent[];
  changes: ChangedFile[];
  gate: GateResult | null;
  /** 失敗の理由。 */
  error?: string;
  /**
   * 止めた案に、そこまでの変更が残っているしるし（状態は確認待ち ready のまま。変更を見て、反映、破棄、再実行できる）。
   * 変更の無いまま止めた案は、状態が cancelled になる。次の頼み（続けて頼む）で外れる。前の版の記録は持たない。
   */
  stopped?: true;
  /** 取り込んだときの結果（ぶつかったファイルなど）。 */
  adopted?: AdoptResult;
  /**
   * 作業コピーの素材は作者の素材へのリンク（中身を共有する写しを作れないファイルシステム）で、作業のあとに変わっていた素材。
   * エージェントが書き換えたなら、作者の素材そのものが変わっている（取り込みとは関係なく）。
   */
  assetsTouched?: string[];
  /**
   * 段。無ければ依頼（作業コピーで書かせる）。"consult" は相談（読み取りだけ。作業コピーを作らず、答えの文を受け取る。
   * workcopy は null、changes は空）。前の版の記録は持たない（依頼として読む）。
   */
  stage?: "consult";
  /**
   * 依頼（一つの会話）の id。無ければ group（threadOf）。続けて相談したとき、新しい組が前の組と同じ値を持つ。
   * 前の版の記録は持たない（一つの頼みだけの会話として読む）。
   */
  thread?: string;
  /** 相談の中身（stage が consult のとき）。 */
  consult?: ConsultInfo;
  /** キャラクターの視点・記憶を引き継いだ依頼（stage が無いとき。相談は consult.character に持つ）。 */
  character?: CharacterAsk;
  /** 「この依頼の間は許可」で覚えた規則（origin が request。依頼が終わると外れる）。空なら持たない。 */
  approvalRules?: ApprovalRule[];
  /** ハーネスごとのネイティブセッション ID と同期済みのターン位置（モデル切り替え時の2層デルタ同期と再起動後の再開に使う）。 */
  providerThreads?: Record<string, { sessionId?: string; turnCursor: number; name?: string }>;
  /**
   * 計画（親の記録だけが持つ。省けば普通の依頼）。大きな依頼を、親が子の仕事の一覧に分け、作者が確認してから、子が別々の作業コピーで動く。
   * 子の記録は普通の依頼で、親の thread を持ち、一つの group（plan.group）に並ぶ。親の workcopy、changes、gate は、子の結果をまとめた作業コピー
   * （子が終わるたびに作り直す）のもの。前の版の記録は持たない（普通の依頼として読む）。
   */
  plan?: Plan;
}

// ---- 計画（親子の振り分け。docs/design/ai-mode.md 第 10 章 1） ----

/** 子の仕事の担当。シナリオのファイル（scenario/ の中の名前。拡張子なし）の、シーン（`# ラベル`）か、ファイル全体。行の範囲は表示のためで、その時点の台本から引き直す。 */
export interface PlanScope {
  file: string;
  /** 担当のシーン（ラベルの名前）。省くと、ファイル全体。 */
  scenes?: string[];
}

export interface PlanJob {
  /** 子の仕事の名前（画面に出す）。 */
  title: string;
  scope: PlanScope;
  /** 子に頼む文。 */
  prompt: string;
  /** 子のエージェント（省くと親と同じ）。 */
  agent?: { id: string; options?: Record<string, string> };
  /** この仕事より前に終わっていてほしい仕事の番号（0 始まり）。この仕事の作業コピーは、先の仕事の結果を重ねた台本から始まる。 */
  after?: number[];
  /** 動かし始めたあとの、子の記録の id。 */
  task?: string;
}

/**
 * 計画の段。planning: 親が分けている、review: 作者の確認を待つ、running: 子が動いている（待っている子もいる）、
 * merging: 子の結果をまとめている、done: すべての子が終わって、まとめた結果の確認を待つ（または反映した）、
 * paused: 制作画面を閉じて止まった（続きを動かせる）、stopped: 作者が全体を止めた、failed: 親が分けられなかった。
 */
export type PlanPhase = "planning" | "review" | "running" | "merging" | "done" | "paused" | "stopped" | "failed";

/** 統合後に確認する変数、ラベル、シーン間で引き継ぐ演出。 */
export type PlanIssue =
  | { kind: "variable" | "label"; file: string; line: number; name: string }
  | { kind: "stage"; file: string; line: number; name: string; before: string; after: string };

/** 子の結果をまとめた状態（作り直すたびに替わる）。 */
export interface PlanMerge {
  issues?: PlanIssue[];
  /** まとめた子の番号。 */
  merged: number[];
  /** まとめられなかったファイル（作者が子ごとに確認して反映する）。 */
  conflicts: { path: string; job: number }[];
  /** 担当の外を変えた子と、外で変えたファイルの行の数。 */
  outside: { job: number; path: string; lines: number }[];
}

export interface Plan {
  /** 親が決めた新しい名前やシーン間の取り決め。 */
  shared?: string;
  /** 実行開始時のシナリオから作った共通の参照情報。再開時も引き継ぐ。 */
  context?: string;
  phase: PlanPhase;
  jobs: PlanJob[];
  /** 同時に動かす子の数（1 から PLAN_PARALLEL_MAX）。 */
  parallel: number;
  /** 子の組の id（始めたあと）。 */
  group?: string;
  merge?: PlanMerge;
}

/** 子の仕事の数と、同時に動かす数の上限、既定。 */
export const PLAN_JOBS_MAX = 12;
export const PLAN_PARALLEL_MAX = 6;
export const PLAN_PARALLEL_DEFAULT = 3;

export interface AdoptResult {
  written: string[];
  /** 三者マージでぶつかって、取り込まなかったファイル。 */
  conflicts: string[];
  /** 作業コピーを作ったあとに作者が変えていて、作業コピーでも変わったので三者マージしたファイル。 */
  merged: string[];
  /** 差分のまとまりを選んで、一部だけ取り込んだファイル（残りのまとまりは取り込んでいない）。無ければ持たない。 */
  partial?: string[];
}

// ---- 相談（読み取りだけ。作業コピーを作らず、答えの文を受け取る） ----

/** 決まった操作の id（画面の操作の並びの順）。 */
export const CONSULT_ACTIONS = ["continue", "polish", "expand", "scenery", "direction", "expandMemo", "command", "consistency", "proofread"] as const;
export type ConsultActionId = (typeof CONSULT_ACTIONS)[number];

/** 指示（やりたいこと）を添えないと頼めない操作。 */
export const CONSULT_NEEDS_INSTRUCTION: readonly ConsultActionId[] = ["command"];

/** 案を、選んだ行と置き換えるだけの操作（ほかは選んだ行の後ろに追加するのが既定で、置き換えもできる）。 */
export const CONSULT_REPLACE_ONLY: readonly ConsultActionId[] = ["polish", "expand", "expandMemo", "proofread"];

/** 動いているあいだの段階（画面が自分の言葉で出す。文はサーバーが持たない）。 */
export type ConsultPhase = "connecting" | "writing" | "reviewing" | "fixing";

/** 案の出どころ。反映するとき、その行がまだ同じかを expect で確かめる。行は 1 から数え、両端を含む。 */
export interface ConsultSource {
  file: string;
  from: number;
  to: number;
  /** 選んだ行の、案を作ったときの中身（改行でつないだもの）。 */
  expect: string;
}

export interface ConsultIssue {
  severity: "error" | "warning" | "info";
  line: number | null;
  title: string;
  detail: string;
}

export interface ConsultResult {
  /** text: 答えの文だけ、lim: シナリオの案つき、issues: 整合性チェックの指摘。 */
  kind: "text" | "lim" | "issues";
  /** 答え、説明（Markdown に近いもの）。 */
  text: string;
  /** シナリオの案（kind が lim のとき。囲みの中身）。 */
  lim: string;
  issues: ConsultIssue[];
  /** 案のチェック（話者、コマンド、素材、エンジンのチェックで見つかったもの）。 */
  warnings: { line: number | null; message: string }[];
  /** 校閲した印。案はかならず校閲を通してから出す（校正の操作は automatic が false）。changed は校閲で案が変わったか。 */
  review: { automatic: boolean; changed: boolean } | null;
  /** キャラクターに聞くの答え（その人物の台詞。一行に一つ、かっこと名前は付けない）。kind は text で、text は台詞をかっこでくくって並べたもの。 */
  say?: string[];
  /** 読み合わせの台詞。話者は、読み合わせで選んだキャラクター ID。 */
  dialogue?: RehearsalLine[];
}

export const REHEARSAL_CAST_MAX = 6;
export const REHEARSAL_SEPARATE_MAX = 4;

/** 読み合わせの進め方（single: 1 つの AI でまとめて生成、separate: キャラ数分の AI で議論）。 */
export type RehearsalMode = "single" | "separate";

export interface RehearsalLine {
  character: string;
  text: string;
}

export interface RehearsalCast {
  id: string;
  speaker: string;
  /** キャラ別 AI モードでこのキャラクターを担当するエージェント（省くと会話全体のエージェント）。 */
  agent?: { id: string; name?: string; options?: Record<string, string>; label?: string };
}

/**
 * キャラクターに聞く（作者の問いに、登場人物が、その人物として台詞で答える相談）。読み取りだけで、渡すのは、キャラクターの定義とメモ、
 * 台詞、話の範囲までの話（遊ぶ順）だけ（選んだ行の周りの本文や、正本の資料は渡さない）。聞いた行（source）があれば、問いに引用して添える。
 */
export interface CharacterAsk {
  /** キャラクター ID（cast.json のキャラクターの名前）。 */
  id: string;
  /** 台詞の話者名（シナリオに書く名前。画面がキャラクターから引いたもの）。 */
  speakers: string[];
  /** 表示名（記録に残す。会話の題と回答の名前に使う。頼むときは送らなくてよい。開発サーバーが cast.json から決める）。 */
  name?: string;
  /**
   * 話の範囲。この行の手前までの話（遊ぶ順）を知っている。省くと、台詞とメモだけ（話は渡さない）。
   * 命令の無い行（空行、コメント、選択肢の項目、@else、@end）は、同じファイルでそれより後ろの、命令のある最初の行の手前まで。
   */
  until?: { file: string; line: number };
}

/** 失敗の理由（画面が自分の言葉で出せるもの。それ以外は記録の error の文をそのまま出す）。 */
export interface ConsultFailure {
  /** unreachable は、キャラクターに聞くの話の範囲の行に、はじめから届く道筋が無かった。 */
  code: "expansion" | "proofread" | "timeout" | "refused" | "unreachable";
  detail?: string;
}

export interface ConsultInfo {
  /** chat: 自由な相談、action: 決まった操作。 */
  mode: "chat" | "action";
  action?: ConsultActionId;
  /** 自由な相談の文（mode が chat のとき）。 */
  message?: string;
  /** 操作に添えた指示（やりたいことからコマンドでは、やりたいこと）。 */
  instruction?: string;
  /** 頼みに添えた正本の資料の件数（無ければ添えていない。前の版の記録は持たない）。 */
  references?: number;
  /**
   * 選んだ行（案の出どころ）。行の範囲なしの相談（素材、画面パーツなど、シナリオの行でないものについての相談）は持たない。
   * 持たない相談は、答えの文だけを受け取る（置き換えや追加の案は作らない）。
   */
  source?: ConsultSource;
  /** 動いているあいだの段階。 */
  phase?: ConsultPhase;
  result?: ConsultResult;
  failure?: ConsultFailure;
  /**
   * 案をシナリオに入れたしるし（入れ方）。画面が入れたあとに付け、元に戻したときに外す。同じ案を入れ直さないために、記録に持つ
   * （カードを畳んで開き直しても、画面を読み直しても、ほかのウィンドウでも、押せなくなる。追加は選んだ行が変わらないので、
   * 行の確かめだけでは二度入ってしまう）。
   */
  applied?: "replace" | "insert";
  /** キャラクターに聞く（無ければ、いつもの相談）。前の版の記録は持たない。 */
  character?: CharacterAsk;
  /** 読み合わせに参加するキャラクターと、シナリオに書く話者名。 */
  rehearsal?: RehearsalCast[];
  /** 読み合わせの進め方（省いたときは single）。 */
  rehearsalMode?: RehearsalMode;
}

/**
 * POST agents/consult の本体（画面が送る）。選んだ行は 1 から数え、両端を含む。thread は続けて相談するときだけ。
 * file、from、to を三つとも省くと、行の範囲なしの相談（自由な相談だけ。決まった操作は行が要る）。
 */
export interface ConsultRequestBody {
  mode: "chat" | "action";
  action?: ConsultActionId;
  message?: string;
  instruction?: string;
  file?: string;
  from?: number;
  to?: number;
  thread?: string;
  blind?: boolean;
  /** 選んだ行の前後に渡す行数（0 は周りを渡さない。送らなければ、文字数で区切った広い周り）。 */
  around?: number;
  /** 渡す正本の資料（設定の資料のうち、この相談に渡すもの。空なら渡さない。送らなければ、渡す設定の資料すべて）。 */
  references?: string[];
  /**
   * 対象の並び（./agent-targets.ts）。行のほかの対象（素材、キャラクター、コメントなど）と、行の範囲が二つ以上あるときの行の範囲
   * （そのときは file、from、to を送らない。答えは文だけ）。行の範囲の attach が真なら、開発サーバーが、保存したシナリオから本文を取って添える。
   */
  targets?: (TaskTargetItem & { attach?: boolean })[];
  /** プロジェクトの外から添える添付ファイルの id の並び（POST /agents/attachments の返り値。相談はテキストと画像だけ）。 */
  attachments?: string[];
  agents: (string | AgentPick)[];
  /** キャラクターに聞く（mode は chat、message が問い）。file、from、to は聞いた行（問いに引用する。省けば、行を聞かない）。 */
  character?: CharacterAsk;
  /** 読み合わせを始めるときのキャラクター ID。続けるときは同じ参加者を指定する。 */
  rehearsal?: string[];
  /** 読み合わせの進め方（single か separate。省いたときは single）。 */
  rehearsalMode?: RehearsalMode;
  /** キャラ別 AI モードでのキャラクター ID ごとの担当エージェント（省いたキャラクターは agents[0] を使う）。 */
  rehearsalAgents?: Record<string, string | AgentPick>;
  /** 通信リトライ時の重複起動を防ぐクライアント要求 ID（任意）。 */
  requestId?: string;
}

/**
 * 案の作業コピーのシナリオから作った地図と、依頼したときの地図の違い（GET STUDIO_API/agents/map。フローチャートに、案が足したシーンのカードと、
 * 足したジャンプの破線の線を出す。docs/design/ai-mode.md 第 4.7 章）。場面の id は、地図（GET /map）と同じ形（`ファイル#ラベル`。ファイルの頭は、ファイルの名前）。
 */
export interface AgentDraftMap {
  /** 案が足したシーン（依頼したときのシナリオに無く、案にある）。 */
  added: { id: string; file: string; label: string | null; line: number; text: string }[];
  /** 案が消したシーン（依頼したときのシナリオにあり、案に無い）。 */
  removed: string[];
  /** 案が足した移り方（ジャンプ、選択肢など。飛び先のあるものだけ）。 */
  edges: AgentDraftEdge[];
  /** 案が消した移り方。 */
  cut: AgentDraftEdge[];
}

/** 案の地図の移り方の一つ（選択肢は、その文を label に持つ）。 */
export interface AgentDraftEdge {
  from: string;
  to: string;
  kind: "next" | "jump" | "call" | "choice" | "command";
  label?: string;
}

/** 記録の依頼（一つの会話）の id。前の版の記録は thread を持たないので、頼みの組の id を使う。 */
export const threadOf = (t: Pick<TaskRecord, "thread" | "group">): string => t.thread ?? t.group;

/** 続けて頼んだとき、記録の出来事（status）に残す文の頭（そのあとに頼みの文が続く）。画面は、会話の「作者の頼み」として出す。 */
export const FOLLOW_UP_PREFIX = "続けて頼みました: ";

/** 記録に残った、続けて頼んだ頼みの文（頼んだ順）。出来事は古いものから削られるので、長く続いた仕事では先の分が無いことがある。 */
export const followUpsOf = (t: Pick<TaskRecord, "events">): string[] => t.events.flatMap((e) => (e.type === "status" && e.text.startsWith(FOLLOW_UP_PREFIX) ? [e.text.slice(FOLLOW_UP_PREFIX.length)] : []));

/** 記録に残った、続けて頼んだ頼み（頼んだ順。文と、そのときの対象の並び、添付ファイル、切り替えたエージェント）。 */
export const followUpAsksOf = (t: Pick<TaskRecord, "events">): { text: string; targets: TaskTargetItem[]; attachments: TaskAttachment[]; agent?: TaskRecord["agent"] }[] =>
  t.events.flatMap((e) => (e.type === "status" && e.text.startsWith(FOLLOW_UP_PREFIX) ? [{ text: e.text.slice(FOLLOW_UP_PREFIX.length), targets: e.targets ?? [], attachments: e.attachments ?? [], ...(e.agent ? { agent: e.agent } : {}) }] : []));

/** 相談の記録か（stage が consult で、中身がある）。 */
export const isConsult = (t: Pick<TaskRecord, "stage" | "consult">): t is Pick<TaskRecord, "stage" | "consult"> & { stage: "consult"; consult: ConsultInfo } => t.stage === "consult" && !!t.consult;

/** キャラクターに聞く（相談または依頼）の記録なら、聞いた相手と話の範囲（いつもの相談と依頼は null）。 */
export const characterOf = (t: Pick<TaskRecord, "stage" | "consult" | "character">): CharacterAsk | null => (t.stage === "consult" ? (t.consult?.character ?? null) : (t.character ?? null));

/** 個人サブスクリプションの OAuth 流用が規約違反になりうるサードパーティ製ハーネスの組込 ID。 */
export const THIRD_PARTY_HARNESS_IDS: ReadonlySet<string> = new Set([
  "acp:opencode",
  "acp:kilo",
  "acp:goose",
  "cli:aider",
]);

/** サードパーティ製ハーネス（組込の外部ハーネスまたは ACP Registry 由来）か判定する。 */
export const isThirdPartyHarness = (a: Pick<AgentDefinition, "id" | "source">): boolean =>
  a.source === "registry" || THIRD_PARTY_HARNESS_IDS.has(a.id);
