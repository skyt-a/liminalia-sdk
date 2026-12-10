/**
 * AI でテストプレイ（AI の読者が、作品を遊ぶ順に読み、選択肢を自分で選び、読みながらの反応と感想を残す）の形。
 * 実行と記録は開発サーバー（packages/studio/src/server/playtest/）が受け持ち、記録は .liminalia/playtests.json（手元だけ）に置く。
 * 画面と開発サーバーが共有する。AI は読み取りだけで、プロジェクトのファイルを書き換えない（直すのは、指摘から作る依頼の中で作者が決める）。
 */

/** 反応の種類。moved 感動、funny 笑い、surprised 驚き、bored 退屈、confused 分かりにくい、odd 違和感、guess 予想、guessed 答え合わせ。 */
export const PLAYTEST_REACTIONS = ["moved", "funny", "surprised", "bored", "confused", "odd", "guess", "guessed"] as const;
export type PlaytestReactionKind = (typeof PLAYTEST_REACTIONS)[number];

/** 指摘になる反応（読み飛ばしたくなった、話を見失った、引っかかった）。 */
export const PLAYTEST_FINDING_KINDS: readonly PlaytestReactionKind[] = ["odd", "bored", "confused"];

/** 反応の色の組（画面の札と行の印）。good は心が動いた、warn は指摘になる、guess は予想と答え合わせ。 */
export function reactionTone(kind: PlaytestReactionKind): "good" | "warn" | "guess" {
  if (kind === "guess" || kind === "guessed") return "guess";
  return PLAYTEST_FINDING_KINDS.includes(kind) ? "warn" : "good";
}

/** 読んだ一ページ（遊ぶ人が見る本文。ファイルと行は、そのページの始まり）。 */
export interface PlaytestPage {
  /** はじめから 1 で数えたページの番号。 */
  n: number;
  file: string;
  line: number;
  speaker: string | null;
  /** 名前欄の名前（話者と違うときだけ）。 */
  name?: string;
  text: string;
  /**
   * このページを出したときの舞台（実行の舞台の控えの番号。GET STUDIO_API/agents/playtests/scene で取る）。遊んでいる様子のプレビューに使う。
   * 控えを取れなかったページと、前の版の記録には無い。
   */
  scene?: number;
  /** AI に、このページの画面写真を渡した（画面を見せる）。 */
  seen?: true;
}

/** 読みながらの反応一つ。 */
export interface PlaytestReaction {
  /** 無視を覚える鍵（実行と、ページと、種類と、文から決まる）。 */
  id: string;
  page: number;
  kind: PlaytestReactionKind;
  text: string;
  /** 答え合わせで、前の予想が当たったか。 */
  hit?: boolean;
  file: string;
  line: number;
  /** その行の、実行したときの中身（シナリオの行の字面。あとで行が変わったかを見る）。 */
  source: string;
}

/** 読者が選んだ選択肢一つ。 */
export interface PlaytestChoice {
  /** 選択肢の直前に読んだページの番号（選択肢から始まれば 0）。 */
  after: number;
  file: string;
  line: number;
  options: string[];
  picked: number;
  reason: string;
  /** 読者の答えから選べなかったので、選べる最初の選択肢で進めた。 */
  fallback?: true;
  /** どれを選んでも同じ所へ進む（実行器の判定。読者の反応ではない）。行き先（ファイル#ラベル）。 */
  same?: string;
  /** AI に、この選択肢の画面写真を渡した（画面を見せる）。 */
  seen?: true;
  /** 指定エンディングへのルート誘導で自動的に選ばれた選択肢。 */
  guided?: true;
}

/** テストプレイのモード。blind は初見プレイ（事前情報なし）、goal は指定エンディング到達。 */
export const PLAYTEST_MODES = ["blind", "goal"] as const;
export type PlaytestMode = (typeof PLAYTEST_MODES)[number];

/** 指定エンディングモードの選択肢の扱い。fixed はルート固定（鑑賞重視）、hybrid は必須分岐だけ誘導。 */
export const PLAYTEST_GOAL_STRATEGIES = ["fixed", "hybrid"] as const;
export type PlaytestGoalStrategy = (typeof PLAYTEST_GOAL_STRATEGIES)[number];

/** 初見プレイ時のバッドエンドやり直し上限の既定値と最大値。 */
export const PLAYTEST_DEFAULT_MAX_RETRIES = 3;
export const PLAYTEST_MAX_RETRIES_LIMIT = 50;

/** 読者に渡した区切り一つ（読んだ順の記録の見出し）。 */
export interface PlaytestTurn {
  /** この区切りで渡した最初と最後のページ（ページを渡さなかった区切りは from が to より大きい）。 */
  from: number;
  to: number;
  /** 続きを読みたいと思った強さ（0〜4）。答えが読めなければ null。 */
  interest: number | null;
}

/**
 * 会話の引き継ぎ一つ（会話が長くなったとき、AI がそこまでのあらすじと予想を書き、新しい会話のはじめに渡したもの）。
 * after は、引き継いだときに読み終えていたページの数（そのページのあとに出す）。choices は、そのときの選択肢の数（同じページのあとの選択肢との前後）。
 * feeling、best、worst は新しい会話に渡しただけで、画面には出さない。
 */
export interface PlaytestHandoff {
  after: number;
  choices: number;
  summary: string;
  feeling: string;
  guesses: string[];
  best: { page: number; why: string } | null;
  worst: { page: number; why: string } | null;
}

/**
 * 作品が終わった結末（プレイを終える命令の ending= と title=）。bad は、選択肢からやり直す結末（避けるエンディング。種類 bad と、名前に
 * DEAD END、GAME OVER を含むものと、liminalia.json の playtest.avoidEndings）に当たる。
 */
export interface PlaytestEnding {
  kind: string;
  title?: string;
  bad?: true;
}

/**
 * バッドエンドからのやり直し一つ（AI が、選択肢のセーブを読み込んで、まだ選んでいない選択肢を選び直したこと）。after は、バッドエンドになったときに
 * 読み終えていたページの数（そのページのあとに出す）。choices は、そのときの選択肢の数（同じページのあとの選択肢との前後）。
 * back は、戻った選択肢（choices の番号。その選択肢で前に選んだもの）。at は、結末の命令の場所。
 */
export interface PlaytestRetry {
  after: number;
  choices: number;
  ending: PlaytestEnding;
  at: { file: string; line: number } | null;
  back: number;
}

/** 感想の良かった所、良くなかった所（そのページの場所）。source は、そのときの行の中身（シナリオを変えたあとに、いまの行を探す）。 */
export interface PlaytestSpot {
  page: number;
  why: string;
  file: string;
  line: number;
  source?: string;
}

export interface PlaytestFinal {
  overall: string;
  best: PlaytestSpot | null;
  worst: PlaytestSpot | null;
  recommend: number | null;
}

/** シナリオ評価のランク（S+〜D）。 */
export const PLAYTEST_GRADES = ["S+", "S", "A", "B", "C", "D"] as const;
export type PlaytestGrade = (typeof PLAYTEST_GRADES)[number];

/** シナリオ評価の 6 観点（レーダーチャートの軸）。 */
export const PLAYTEST_EVAL_AXES = ["story", "characters", "writing", "choices", "presentation", "aftertaste"] as const;
export type PlaytestEvalAxisKey = (typeof PLAYTEST_EVAL_AXES)[number];

/** 0〜100 の点数を S+〜D のランクへ換算する。 */
export function scoreToGrade(score: number): PlaytestGrade {
  if (score >= 95) return "S+";
  if (score >= 88) return "S";
  if (score >= 78) return "A";
  if (score >= 65) return "B";
  if (score >= 50) return "C";
  return "D";
}

/** 観点ごとの評価一つ。 */
export interface PlaytestEvalAxis {
  key: PlaytestEvalAxisKey;
  /** 0〜100 の点数。 */
  score: number;
  grade: PlaytestGrade;
  comment: string;
}

/** AI による多観点のシナリオ評価（S+〜D ランクとレーダーチャート）。 */
export interface PlaytestEvaluation {
  at: string;
  grade: PlaytestGrade;
  score: number;
  summary: string;
  axes: PlaytestEvalAxis[];
  strengths: string[];
  improvements: string[];
}

/** テストプレイ後の AI 読者とのチャット履歴の一言。 */
export interface PlaytestChatMessage {
  role: "user" | "assistant";
  text: string;
  at: string;
}

/** 渡して答えを待っている区切り（実行中だけ）。ページと、選択肢ならその場所。 */
export interface PlaytestPending {
  from: number;
  to: number;
  /** 区切りのページの場所（ファイルごとの最初と最後の行）。 */
  places: { file: string; from: number; to: number }[];
  choice?: { file: string; line: number };
  /** 最後の感想を聞いている。 */
  final?: true;
  /** 会話を引き継いでいる（AI がここまでのあらすじと予想を書いている）。 */
  handoff?: true;
}

/** 画面を見せるで始めて、文だけに戻した理由（PlaytestRun.screenNote）。 */
export type PlaytestScreenNote = "shot" | "agent";

/**
 * 状態。running 実行中、paused 一時停止中、done 最後まで、loop 繰り返しで中止（新しい行が出ないまま、同じ所を繰り返していた）、cancelled 中止、failed 失敗。
 * limit（上限で中止）は、読む字数に上限があった前の版の記録だけにある。
 */
export type PlaytestStatus = "running" | "paused" | "done" | "loop" | "limit" | "cancelled" | "failed";

/** 遊ぶ人の決まった言い方（入力欄の札）。custom は、作者が書いたもの。 */
export const PLAYTEST_PERSONAS = ["casual", "new"] as const;
export type PlaytestPersonaKind = (typeof PLAYTEST_PERSONAS)[number] | "custom";

/** 決まった遊ぶ人の文（読者に渡す読者像）。 */
export const PLAYTEST_PERSONA_TEXT: Record<(typeof PLAYTEST_PERSONAS)[number], string> = {
  casual: "ノベルゲームをときどき遊ぶ人",
  new: "ノベルゲームをふだん遊ばない人。長い説明や同じことの繰り返しが苦手で、話が進まないとすぐ飽きる",
};

/** 読書メモの一つ。 */
export interface PlaytestMemo {
  id: number;
  page: number;
  text: string;
}

/** 読書メモの書き換えの出来事。 */
export interface PlaytestMemoEdit {
  op: "add" | "edit" | "remove";
  id: number;
  page: number;
  text?: string;
  before?: string;
}

/** 一つの実行（記録）。 */
export interface PlaytestRun {
  id: string;
  /** 始めた時刻（ISO）。 */
  at: string;
  /** 始めた場所（ファイルか、ファイル#ラベル）。entry は「はじめから」か。 */
  start: string;
  entry: boolean;
  persona: string;
  personaKind: PlaytestPersonaKind;
  agent: { id: string; name: string; options?: Record<string, string>; label?: string };
  status: PlaytestStatus;
  error?: string;
  /** 失敗が、一回の問い合わせの時間の上限を越えたことによる（画面は「（エージェント）の回答がタイムアウトしました」と出す）。 */
  timeout?: true;
  /** かかった時間（ミリ秒。実行中は、それまで）。 */
  ms: number;
  /** 画面を見せる（ページと選択肢の画面写真を AI に渡す）で始めた。 */
  screen?: true;
  /** 画面を見せる実行で、画面写真を渡さない箇所（ファイル、ファイル#ラベル、#ラベル）。 */
  screenExclude?: string[];
  /**
   * 画面を見せるで始めたが、途中から文だけを渡した理由。shot はスクリーンショットを撮れなかった、agent はエージェントが画像を受け取れない。
   */
  screenNote?: PlaytestScreenNote;
  /** 攻略メモ（作者が読者に渡した、選択肢の選び方。読者はメモのある所はメモに従い、無い所は自分で考えて選ぶ）。 */
  guide?: string;
  /** 目指すエンディング（そのエンディングで終わる場面の、地図の場面の名前）。ほかの結末になったら、選択肢へ戻ってやり直す。 */
  goal?: string;
  /** テストプレイのモード（初見プレイ / 指定エンディング到達）。省くと goal の有無で決まる。 */
  mode?: PlaytestMode;
  /** 指定エンディングモードの選択肢の扱い（ルート固定 / 必須分岐だけ誘導）。省くと fixed。 */
  goalStrategy?: PlaytestGoalStrategy;
  /** 初見プレイモードでのバッドエンドやり直し上限回数（0 でやり直しなし）。 */
  maxRetries?: number;
  /** 2 周目の読者に渡した、前作の内容や真相の写し。 */
  priorKnowledge?: string;
  /** 終わったときに読んでいたシーン（ラベルの名前）と、その次のシーン（ファイル#ラベル。前の版の「上限で中止」の「から始める」に使う）。 */
  upto?: { scene: string | null; next: string | null };
  /** 繰り返しで中止したときの、繰り返していた所（止めたときのページか命令の行）。 */
  loop?: { file: string; line: number };
  pages: PlaytestPage[];
  reactions: PlaytestReaction[];
  choices: PlaytestChoice[];
  turns: PlaytestTurn[];
  /** 会話の引き継ぎ（読んだ順）。引き継がなかった実行と、前の版の記録には無い。 */
  handoffs?: PlaytestHandoff[];
  /** バッドエンドからのやり直し（読んだ順）。やり直さなかった実行と、前の版の記録には無い。 */
  retries?: PlaytestRetry[];
  /**
   * 読書メモ（読者が書きためた手がかりや事実のいまの中身。id は番号、page は書いたときに読み終えていたページ）と、その書き換えの出来事
   * （書き足す、書き直す、消す。読んだ順。before は書き直す、消す前の中身）。書かなかった実行と、前の版の記録には無い。
   */
  memo?: PlaytestMemo[];
  memoLog?: PlaytestMemoEdit[];
  /**
   * 終わった結末（プレイを終える命令で終わったとき）。最後までのほかの終わり方（台本の終わり、選べる選択肢が無い）は null。
   * 実行中、中止、失敗と、結末を記録しなかった前の版の記録には無い。
   */
  ending?: PlaytestEnding | null;
  pending?: PlaytestPending;
  final: PlaytestFinal | null;
  /** AI による多観点のシナリオ評価（S+〜D ランクとレーダーチャート）。 */
  evaluation?: PlaytestEvaluation | null;
  /** テストプレイ後の AI 読者とのチャット履歴。 */
  chat?: PlaytestChatMessage[];
  /** 実行したときの、シナリオのファイルごとの中身のハッシュ（あとでシナリオが変わったかを見る）。 */
  hashes: Record<string, string>;
}

/** 一覧に出す実行（ページと反応の中身を持たない）。 */
export interface PlaytestSummary {
  id: string;
  at: string;
  start: string;
  entry: boolean;
  persona: string;
  personaKind: PlaytestPersonaKind;
  agent: PlaytestRun["agent"];
  status: PlaytestStatus;
  error?: string;
  timeout?: true;
  ms: number;
  upto?: PlaytestRun["upto"];
  loop?: PlaytestRun["loop"];
  /** 画面を見せるで始めた（記録の見出しの札）。 */
  screen?: true;
  /** 画面を見せる実行で、画面写真を渡さない箇所（もう一度始めるときに引き継ぐ）。 */
  screenExclude?: string[];
  /** 画面を見せるで始めて、途中から文だけを渡した理由。 */
  screenNote?: PlaytestScreenNote;
  /** 攻略メモと、目指すエンディング（PlaytestRun の guide と goal。もう一度始めるときに引き継ぐ）。 */
  guide?: string;
  goal?: string;
  mode?: PlaytestMode;
  goalStrategy?: PlaytestGoalStrategy;
  maxRetries?: number;
  hasPriorKnowledge?: true;
  pages: number;
  /** 無視していない指摘の数。 */
  findings: number;
  /** 終わった結末（PlaytestRun.ending）。最後までで、プレイを終える命令で終わったときだけ。 */
  ending?: PlaytestEnding;
  /**
   * 失敗、中止、前の版の上限で中止のあと、続きを再開できるページ（AI の答えが届いたページの次）。記録の選び方をなぞって早送りし、そこから読ませる。
   * なぞれるか（記録のあとにシナリオを変えても、同じ所へ戻れるか）は、再開するときに確かめる。
   */
  resumeFrom?: number;
  /**
   * 選択肢から再開できる（エンディングの指定のある命令を通らずに終えた、最後までの記録。記録をなぞり、いまのシナリオでバッドエンドになれば、
   * まだ選んでいない選択肢から読ませる）。
   */
  resumeChoice?: true;
  /** 実行中の変更番号（中身が変わるたびに増える。画面が変化のない読み直しを省くのに使う）。 */
  rev?: number;
  /** 最後に読んだページの場所（繰り返しで中止、失敗、中止の「どこまで」）。 */
  last: { file: string; line: number } | null;
}

/** 画面に出す今の状態（GET STUDIO_API/agents/playtests）。 */
export interface PlaytestsState {
  /** 新しい順。 */
  runs: PlaytestSummary[];
  /** 無視した反応の鍵。 */
  ignored: string[];
  /** 動いている実行の id。 */
  running: string | null;
  /** 作品の始まり（ファイルか、ファイル#ラベル。「はじめから」の場所。一覧の読み込みにだけ付く）。 */
  entry?: string;
}

/** 一つの実行の全部と、いまのシナリオとの違い（GET STUDIO_API/agents/playtests/run）。 */
export interface PlaytestRunView extends PlaytestRun {
  /** 実行したあとに、シナリオのどれかのファイルが変わったか。 */
  changed: boolean;
  /** 行の中身が変わった反応の鍵（その行が無くなったものも含む）。 */
  stale: string[];
  /** 行が動いた反応の鍵 → いまの行（中身は同じで、上に行を足したり消したりして番号だけ変わったもの）。 */
  moved: Record<string, number>;
  /** 感想の場所のうち、行が動いたもののいまの行。 */
  finalMoved: { best?: number; worst?: number };
  /** 実行中の変更番号（増分取得で使う）。 */
  rev?: number;
}

/** 実行中の増分取得（GET STUDIO_API/agents/playtests/run に since を付けたときの戻り値）。 */
export interface PlaytestRunDelta {
  delta: true;
  id: string;
  rev: number;
  ms: number;
  status: "running" | "paused";
  screenNote?: PlaytestScreenNote;
  pending: PlaytestPending | null;
  pages: PlaytestPage[];
  /** すでに渡したページに seen（画面写真を渡した印）が後から付いたページ番号。 */
  seenPages?: number[];
  reactions: PlaytestReaction[];
  choices: PlaytestChoice[];
  turns: PlaytestTurn[];
  handoffs: PlaytestHandoff[];
  retries: PlaytestRetry[];
  /** メモに変更があったときだけ、現在の内容と今回増えた変更履歴を返す。 */
  memo?: PlaytestMemo[];
  memoLog?: PlaytestMemoEdit[];
}

/** POST STUDIO_API/agents/playtests/start の本体。 */
export interface PlaytestStartBody {
  /** 始める場所（ファイルか、ファイル#ラベル）。省くと「はじめから」。 */
  start?: string;
  persona: string;
  personaKind?: PlaytestPersonaKind;
  agent: string | { id: string; options?: Record<string, string> };
  /** 画面を見せる（ページと選択肢の画面写真を AI に渡す）。省くと切。 */
  screen?: boolean;
  /** 画面を見せる実行で、画面写真を渡さない箇所（ファイル、ファイル#ラベル、#ラベル）。 */
  screenExclude?: string[];
  /** 攻略メモ（PlaytestRun.guide）。省くと無し。 */
  guide?: string;
  /** 目指すエンディングの場面（PlaytestRun.goal）。省くと、避けるエンディング以外ならどの結末でもよい。 */
  goal?: string;
  /** テストプレイのモード（blind: 初見プレイ、goal: 指定エンディング到達）。 */
  mode?: PlaytestMode;
  /** 指定エンディングモードの選択肢の扱い（fixed: ルート固定、hybrid: 必須分岐だけ誘導）。 */
  goalStrategy?: PlaytestGoalStrategy;
  /** 初見プレイモードでのバッドエンドやり直し上限回数（0〜PLAYTEST_MAX_RETRIES_LIMIT）。 */
  maxRetries?: number;
  /** 作者が指定した前提知識。シーン指定時は、その本文をサーバーで読み込む。 */
  priorKnowledge?: string;
  priorScene?: string;
}

/**
 * POST STUDIO_API/agents/playtests/resume の本体（失敗、中止、前の版の上限で中止の実行を、答えの届いた所の次から続ける。結末を記録しなかった前の版の、
 * 最後までの記録は、バッドエンドなら選択肢から続ける）。
 */
export interface PlaytestResumeBody {
  id: string;
}

/** 記録に残す実行の数と、無視した反応の数の上限。 */
export const PLAYTEST_RUNS_KEEP = 12;
/** 攻略メモの字数の上限。 */
export const PLAYTEST_GUIDE_MAX = 4000;
export const PLAYTEST_KNOWLEDGE_MAX = 16000;
export const PLAYTEST_IGNORED_MAX = 1000;
/** 画面を見ない箇所に指定できる件数の上限。 */
export const PLAYTEST_SCREEN_EXCLUDE_MAX = 100;
