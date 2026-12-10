import { threadOf, type ApprovalKind, type ApprovalOption, type ChangedFile, type TaskRecord } from "@liminalia/editor/agent-types";
import { STUDIO_API } from "@liminalia/editor/protocol";

/**
 * Studio につないだスマホ（LAN 共有の中継を通った要求）が使える AI の口の許可表。docs/design/ai-mode.md 第 21 章「スマホに開けた口と開けなかった口」。
 *
 * AI に任せる口は、手元のコマンドを起動する（エージェントの起動、チェックの lim gate）ので、この機械の制作画面からだけにしてあった
 * （2026-11 の点検。packages/cli/src/origin-split.ts）。スマホから Mac のエージェントを操作できるように、承認への答え、変更の確認、反映、
 * 案の破棄、止めるだけを、スマホ専用の狭い口として開ける。頼みを始める口（依頼、相談、続けて頼む）、チェックのし直し、エージェントの追加は開けない。
 *
 * - 関門が見られるのは method と path だけ。POST /agents/task は action（本文）で分かれるので、この口は丸ごと通さず、スマホには action ごとに
 *   口を分けて足す（/agents/phone/…）。本文の中身を関門で読まないので、action が増えても、スマホには開かない
 * - 許可表はこの一か所だけ。method と path の完全一致だけを通し、書いていない口は通さない（前方一致、末尾の斜線、大文字、問い合わせの文字列つきも通さない）
 * - 口が通ったあとの細かい決まり（どの承認に答えてよいか、どのファイルを反映してよいか）は、サーバーの口の中で、この関数群で決める。画面の「押せない」に頼らない
 * - 迷ったら通さない側に倒す（種類の無い承認、想定の外の種類、触るファイルが分からない承認、作業コピーの外、許可の選択肢の種類が想定の外のものは通さない）
 */

export interface PhoneAgentRoute {
  method: "GET" | "POST";
  /** 制作画面の API（STUDIO_API）からの相対。 */
  path: string;
  /** スマホ（中継を通った要求）に通すか。 */
  open: boolean;
  /** 通す理由、通さない理由。 */
  why: string;
}

/** 開発サーバー（server/index.ts）にある AI の口のすべて。増やしたら、ここに通すか通さないかを書く（書かないとテストが落ちる）。 */
export const PHONE_AGENT_ROUTES: readonly PhoneAgentRoute[] = [
  // ---- スマホ専用の口（server/phone-agents.ts）。ほかの口と違い、中で決まりを守る ----
  { method: "GET", path: "/agents/phone/tasks", open: true, why: "依頼の一覧と状態を読む。記録だけを返し、エージェントの一覧（手元のコマンドの置き場所）は返さず、外の Registry にも問い合わせない。記録は、開発サーバーの知らせ（agent-task）でもスマホへ届いている" },
  { method: "GET", path: "/agents/phone/diff", open: true, why: "変更の確認。その仕事の変更に載っているファイルの、元と今と案の中身だけを返す。プロジェクトの中のほかのファイルは返さない" },
  { method: "POST", path: "/agents/phone/answer", open: true, why: "承認への答え。ファイルの編集とそのほかの道具だけ、一回の許可か断るだけ答えられる。コマンドの実行（と種類の無い承認）は Mac で答える。以後は尋ねない許可（この依頼の間は許可）は出さない" },
  { method: "POST", path: "/agents/phone/cancel", open: true, why: "動いている仕事を止める。止めるだけで、何も起動しない" },
  { method: "POST", path: "/agents/phone/adopt", open: true, why: "反映。サーバーが、シナリオ（.lim）の追加と変更だけを選んで反映する（本文の paths は読まない）。設定やプラグインなど、コードの実行につながるファイルは Mac で反映する" },
  { method: "POST", path: "/agents/phone/discard", open: true, why: "案の破棄（作業コピーを消す。記録は残る）。エージェントは起動しない。作業コピーが git の worktree のときだけ、決まった git の操作（worktree remove と prune）を動かす。コマンドも引数も、スマホからは来ない（作業コピーの場所は記録が持つ）" },
  // ---- スマホからの AI 相談・依頼・AI テストプレイ（LAN 接続の制作画面からスタジオ同等に利用可能） ----
  { method: "GET", path: "/agents", open: true, why: "LAN 接続スマホでスタジオ同等の AI 相談・依頼・AI テストプレイを使うため、利用可能なエージェント一覧と依頼一覧を取得する" },
  { method: "GET", path: "/agents/options", open: true, why: "LAN 接続スマホでエージェントのモデルや推論レベルなどの選択肢を表示する" },
  { method: "GET", path: "/agents/diff", open: true, why: "LAN 接続スマホのシナリオ上で AI の変更差分をインライン表示する" },
  { method: "POST", path: "/agents/tasks", open: true, why: "LAN 接続スマホから AI へシナリオ執筆・編集を依頼する" },
  { method: "POST", path: "/agents/consult", open: true, why: "LAN 接続スマホからシナリオ行の AI 相談・クイック操作を実行する" },
  { method: "POST", path: "/agents/character/reach", open: true, why: "LAN 接続スマホからキャラクターに聞く際の到達行を確認する" },
  { method: "GET", path: "/agents/character-knowledge", open: false, why: "本文の複数ルートを分析した記録は PC の確認画面で扱う" },
  { method: "POST", path: "/agents/character-knowledge", open: false, why: "複数ルートの比較は PC の確認画面からだけ実行する" },
  { method: "POST", path: "/agents/task", open: true, why: "LAN 接続スマホから依頼の承認・反映・破棄・中止・追加相談・削除を行う" },
  { method: "POST", path: "/agents/adopt/undo", open: true, why: "LAN 接続スマホから直前の AI 反映を元に戻す" },
  { method: "GET", path: "/agents/playtests", open: true, why: "LAN 接続スマホから AI でテストプレイの履歴一覧を読む" },
  { method: "GET", path: "/agents/playtests/run", open: true, why: "LAN 接続スマホから AI でテストプレイの記録・反応・評価を読む" },
  { method: "GET", path: "/agents/playtests/scene", open: true, why: "LAN 接続スマホから AI テストプレイの該当ページの舞台控えを読む" },
  { method: "POST", path: "/agents/playtests/start", open: true, why: "LAN 接続スマホから AI でテストプレイを開始する" },
  { method: "POST", path: "/agents/playtests/resume", open: true, why: "LAN 接続スマホから中断した AI でテストプレイを再開する" },
  { method: "POST", path: "/agents/playtests/pause", open: true, why: "LAN 接続スマホから実行中の AI でテストプレイを一時停止する" },
  { method: "POST", path: "/agents/playtests/unpause", open: true, why: "LAN 接続スマホから一時停止中の AI でテストプレイを再開する" },
  { method: "POST", path: "/agents/playtests/cancel", open: true, why: "LAN 接続スマホから実行中の AI でテストプレイを中止する" },
  { method: "POST", path: "/agents/playtests/ignore", open: true, why: "LAN 接続スマホから AI でテストプレイの指摘を無視する" },
  { method: "POST", path: "/agents/playtests/remove", open: true, why: "LAN 接続スマホから AI でテストプレイの記録を削除する" },
  { method: "POST", path: "/agents/playtests/evaluate", open: true, why: "LAN 接続スマホから AI シナリオ多観点評価を実行する" },
  { method: "POST", path: "/agents/playtests/chat", open: true, why: "LAN 接続スマホからテストプレイ後の AI 読者とチャットする" },
  { method: "POST", path: "/agents/playtests/chat/reset", open: true, why: "LAN 接続スマホからテストプレイ後の AI 読者チャットをリセットする" },
  // ---- 通さない口（この機械の制作画面からだけ） ----
  { method: "GET", path: "/agents/draft-image", open: false, why: "PC で案をテストプレイするときに作業コピーの画像を読む口" },
  { method: "GET", path: "/agents/draft", open: false, why: "案のシナリオを読む口で、案で遊ぶ画面（PC の制作画面）が使う。スマホに、案で遊ぶ画面は無い" },
  { method: "POST", path: "/agents/play", open: false, why: "案の作業コピーで「ここからテストプレイ」のセーブを作る口。PC の制作画面の確認カードと素材確認が使い、スマホに案で遊ぶ画面は無い" },
  { method: "GET", path: "/agents/map", open: false, why: "案の作業コピーのシナリオから作った地図（案が足した、消したシーンと移り方）。フローチャート（PC の制作画面）が使う。スマホにフローチャートの画面は無い" },
  { method: "POST", path: "/agents/local", open: false, why: "手元のコマンドをエージェントとして登録する。任意のコマンドの実行に届く" },
  { method: "POST", path: "/agents/local/remove", open: false, why: "登録した手元のコマンドを外す（登録の一覧のファイルを書き換える）。登録する口と対で、この機械の制作画面からだけにする" },
  { method: "GET", path: "/agents/preface", open: false, why: "AI に渡る前置きの全文（プロジェクトの指示が入る）。設定の画面の「全文を見る」が使う口で、スマホには AI の設定の画面が無い" },
  { method: "GET", path: "/agents/routines", open: false, why: "定期実行の結果（履歴、無視した指摘、動いているもの）を読む。スマホには定期実行の画面が無い" },
  { method: "GET", path: "/agents/lore-harvest", open: false, why: "設定候補を読む。スマホには設定抽出の画面が無い" },
  { method: "POST", path: "/agents/lore-harvest/run", open: false, why: "設定を抽出するためにエージェントを起動する" },
  { method: "POST", path: "/agents/lore-harvest/ignore", open: false, why: "設定候補を無視する操作は設定抽出の画面から行う" },
  { method: "POST", path: "/agents/lore-harvest/apply", open: false, why: "設定候補から承認済みの資料に追記する" },
  { method: "POST", path: "/agents/routines/run", open: false, why: "保存した定期実行を動かす。エージェント（手元のコマンド）を起動する" },
  { method: "POST", path: "/agents/routines/ignore", open: false, why: "定期実行の指摘を無視する記録を書く（.liminalia）。スマホには定期実行の画面が無い" },
  { method: "GET", path: "/agents/assets", open: false, why: "案で増えた、変わった素材の一覧。スマホには素材の変更の面が無い" },
  { method: "GET", path: "/agents/assets/file", open: false, why: "案の素材の中身（見本の画像と音）を返す。スマホに返すのは、その仕事の変更に載っているシナリオの差分だけ（/agents/phone/diff）" },
  { method: "POST", path: "/agents/assets/adopt", open: false, why: "案の素材を作者の素材へ書く（上書きもする）。素材は作者の素材へのリンクのことがあるので、Mac で確かめて反映する" },
  { method: "POST", path: "/agents/assets/restore", open: false, why: "上書きした素材を元に戻す。素材の変更の面（Mac）の操作" },
  { method: "POST", path: "/agents/reveal", open: false, why: "案の作業コピーのフォルダを、Mac のファイルの画面で開く。Mac の前で行う操作で、スマホから開いても意味が無い" },
  { method: "POST", path: "/agents/plan", open: false, why: "計画を始める。親のエージェント（手元のコマンド）を起動する" },
  { method: "POST", path: "/agents/plan/update", open: false, why: "計画の子の仕事を直す。スマホには計画の画面が無い" },
  { method: "POST", path: "/agents/plan/start", open: false, why: "計画の子の仕事を動かし始める。エージェント（手元のコマンド）を起動する" },
  { method: "POST", path: "/agents/plan/stop", open: false, why: "計画の全体を止める。スマホに計画の画面は無い（動いている一つの仕事を止める口は、/agents/phone/cancel）" },
  { method: "GET", path: "/agents/reference-info", open: false, why: "設定の「資料と指示」の表（資料の種類と大きさ）。送られたパスの先を調べる口で、スマホには AI の設定の画面が無い" },
  { method: "POST", path: "/agents/attachments", open: false, why: "この機械のファイル選択ダイアログやドラッグで渡されたプロジェクト外ファイルを添付用に保存する口。スマホからの任意ファイルアップロードには開けない" },
];

/** POST /agents/task の action ごとの、スマホでの扱い。phone は、スマホ専用の口の path（無ければ開けない）。 */
export const PHONE_TASK_ACTIONS: Readonly<Record<string, { phone: string | null; why: string }>> = {
  answer: { phone: "/agents/phone/answer", why: "承認への答え。スマホには、答えてよい承認だけを通す口を足した" },
  cancel: { phone: "/agents/phone/cancel", why: "止める。止めるだけで、何も起動しない" },
  adopt: { phone: "/agents/phone/adopt", why: "反映。スマホには、シナリオの追加と変更だけを通す口を足した" },
  "rule-remove": { phone: null, why: "依頼ごとの規則（この依頼の間は許可）を外す。承認の受信箱の札の操作で、スマホには、規則を覚えさせる口も出していない" },
  discard: { phone: "/agents/phone/discard", why: "案の破棄。エージェントは起動しない（作業コピーが git の worktree のときだけ、決まった git の操作で外す）" },
  "follow-up": { phone: null, why: "続けて頼む。エージェントを起動し直す" },
  recheck: { phone: null, why: "チェックし直す。作業コピーで lim gate を動かし、作業コピーのプラグインのコードも動く（2026-11-27 の点検の N-H3）" },
  remove: { phone: null, why: "記録を削除する。作業コピーも消えて、元に戻せない。案の破棄（記録は残る）で足りる" },
  applied: { phone: null, why: "相談の案を入れたしるしを付ける。相談の案をシナリオへ入れる操作は、スマホには出さない" },
};

/** AI の口の範囲（制作画面の API の agents の下。前方一致で、agentsx のような名前も含める）。 */
export const PHONE_AGENTS_PREFIX = `${STUDIO_API}/agents`;

export const isAgentsPath = (path: string): boolean => path.startsWith(PHONE_AGENTS_PREFIX);

/**
 * 中継を通った要求に、この口を通してよいか。許可表の通す口と、method と path が完全に一致するものだけ。
 * path は要求の pathname（問い合わせの文字列を含まない。正規化したもの）。書いていない口は、通さない。
 */
export function phoneAgentsAllowed(method: string, path: string): boolean {
  return PHONE_AGENT_ROUTES.some((r) => r.open && r.method === method && `${STUDIO_API}${r.path}` === path);
}

// ---- 承認 ----

/**
 * スマホで答えてよい承認の種類。ただし、種類だけでは決めない（phoneCanAnswer）。触るファイルが求めに構造として届いていて、すべて作業コピーの中にあるものだけ。
 * - edit（ファイルの編集）: 書く先がシナリオのフォルダの .lim だけ。設定、プラグイン、画面の JS、素材、作業コピーの外は Mac で答える
 *   （書いたコードは、チェックや MCP の道具が作業コピーで動かす。素材は、作者の素材へのリンクのことがあり、書くと作者の素材が変わる）
 * - read（ファイルの読み取り。道具の名前か種類で、読み取りだけと分かるもの）: 読む先が作業コピーの中だけ。外のファイル（鍵など）は読ませない
 * - command（コマンドの実行）、tool（ネットワーク、別のエージェント、MCP の道具など）、種類の無い承認: 触るファイルが作業コピーの中に見えても、Mac で答える
 */
export const PHONE_APPROVAL_KINDS: readonly ApprovalKind[] = ["edit", "read"];

/** 答える相手の承認（承認の出来事のうち、種類、触るファイル、選択肢だけ）。 */
export interface PhoneApproval {
  kind?: ApprovalKind;
  paths?: readonly string[];
  options: readonly ApprovalOption[];
}

/** 承認に答えてよいかを決めるための、作業コピーの場所。 */
export interface PhoneApprovalContext {
  /** 作業コピーのフォルダ（絶対パス）。 */
  workcopy: string;
  /** シナリオのフォルダ（作品からの相対）。 */
  scenario: string;
}

/** パスを、絶対かと、分けた部分にする（円記号は斜線に。「.」と「..」は、書いてある順に直す。根より上や、頭の「..」は、「..」のまま残す）。 */
function segments(path: string): { abs: boolean; segs: string[] } {
  const s = path.replace(/\\/g, "/");
  const segs: string[] = [];
  for (const seg of s.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === ".." && segs.length > 0 && segs.at(-1) !== "..") segs.pop();
    else segs.push(seg);
  }
  return { abs: s.startsWith("/") || /^[A-Za-z]:(\/|$)/.test(s), segs };
}

/**
 * 作業コピーの中の場所を、作業コピーからの相対（分けた部分）で返す。中でなければ（外、道をさかのぼる、場所が読めない）null。
 * 文字だけで見る（リンクはたどらない）。作業コピーの素材は、作者の素材へのリンクのことがあるが、素材の読み取りは中として扱う。
 * ホームや環境変数の書き方（~、$）と、ドライブだけの書き方（C:x）は、エージェントが外へ読み替えるかもしれないので、中として扱わない。
 */
export function insideWorkcopy(workcopy: string, path: string): string[] | null {
  if (path === "" || path.includes("\0") || path.startsWith("~") || path.includes("$")) return null;
  const root = segments(workcopy);
  if (!root.abs || root.segs.length === 0 || root.segs.includes("..")) return null;
  const p = segments(path);
  if (!p.abs && /^[A-Za-z]:/.test(p.segs[0] ?? "")) return null;
  const full = p.abs ? p.segs : segments(`/${root.segs.join("/")}/${path}`).segs;
  if (full.includes("..") || full.length < root.segs.length || !root.segs.every((x, i) => full[i] === x)) return null;
  return full.slice(root.segs.length);
}

/** 作業コピーの中の、シナリオのフォルダの .lim か。rel は、作業コピーからの相対（分けた部分）。 */
function scenarioLim(rel: readonly string[], scenario: string): boolean {
  const dir = segments(scenario).segs;
  return dir.length > 0 && !dir.includes("..") && rel.length > dir.length && dir.every((x, i) => rel[i] === x) && rel.at(-1)!.endsWith(".lim");
}

/**
 * スマホから答えてよい承認か。種類が edit か read で、触るファイルが求めに構造として届いていて、すべて作業コピーの中にあり、
 * edit ならさらにシナリオの .lim だけ。それ以外（触るファイルが分からない、外にある、command、tool、種類の無い承認、作業コピーの場所が分からない）は、
 * Mac で答える。
 */
export function phoneCanAnswer(ask: Pick<PhoneApproval, "kind" | "paths">, ctx: PhoneApprovalContext | null): boolean {
  if (!ctx || (ask.kind !== "edit" && ask.kind !== "read") || !ask.paths || ask.paths.length === 0) return false;
  return ask.paths.every((p) => {
    const rel = insideWorkcopy(ctx.workcopy, p);
    return rel !== null && (ask.kind === "read" || scenarioLim(rel, ctx.scenario));
  });
}

/** スマホで答えられる選択肢の種類（許可は一回だけ。断るは二種類とも。以後は尋ねない許可 allow_always は出さない）。 */
const PHONE_OPTION_KINDS: readonly ApprovalOption["kind"][] = ["allow_once", "reject_once", "reject_always"];

/** スマホで出す、承認の選択肢（答えてよい承認でなければ、無い）。 */
export function phoneOptions(ask: PhoneApproval, ctx: PhoneApprovalContext | null): ApprovalOption[] {
  return phoneCanAnswer(ask, ctx) ? ask.options.filter((o) => PHONE_OPTION_KINDS.includes(o.kind)) : [];
}

/** スマホから答えてよい選択肢（無ければ null）。 */
export function phoneOption(ask: PhoneApproval, id: string, ctx: PhoneApprovalContext | null): ApprovalOption | null {
  return phoneOptions(ask, ctx).find((o) => o.id === id) ?? null;
}

// ---- 反映と差分 ----

/**
 * スマホで反映してよい変更と、Mac で反映する残り。シナリオのフォルダの中の .lim の追加と変更だけを反映する。
 * 設定（liminalia.json）、プラグイン、画面の HTML や JS、package.json、そのほかの設定は、コードの実行につながるので Mac で反映する。
 * 消したシナリオも Mac で反映する。paths は変更の一覧の並び、パスは作品からの相対（/ 区切り）。
 */
export function phoneAdoptable(changes: readonly ChangedFile[], scenario: string): { paths: string[]; rest: string[] } {
  const dir = scenario.replace(/\/+$/, "");
  const paths: string[] = [];
  const rest: string[] = [];
  for (const c of changes) (adoptableByPhone(c, dir) ? paths : rest).push(c.path);
  return { paths, rest };
}

function adoptableByPhone(c: ChangedFile, dir: string): boolean {
  if (c.kind === "deleted" || !c.path.startsWith(`${dir}/`) || !c.path.endsWith(".lim") || c.path.includes("\\")) return false;
  return c.path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** この仕事の変更に載っているファイルか（スマホの差分は、プロジェクトの中のほかのファイルを返さない）。 */
export function phoneCanSeeFile(task: Pick<TaskRecord, "changes">, path: string): boolean {
  return task.changes.some((c) => c.path === path);
}

// ---- 操作 ----

/** 動いている途中（止められる。承認待ちとチェック中を含む）。 */
const ACTIVE_STATUS: readonly TaskRecord["status"][] = ["preparing", "running", "waiting", "checking"];

/** その仕事に、スマホでできる操作。 */
export interface PhoneActions {
  /** 止める（動いている仕事）。 */
  cancel: boolean;
  /** 案の破棄（動いていない、作業コピーのある仕事）。 */
  discard: boolean;
  /** 反映（確認待ちで、スマホで反映できる変更があり、まだ反映していない仕事）。 */
  adopt: boolean;
}

/**
 * 計画（親のエージェントが子の仕事に分ける。設計書 第 21 章の「計画」）の親と子の記録の id。子は、親と同じ thread を持ち、親の plan.group と同じ group に並ぶ
 * （TaskManager の parentOf と同じ見分け方）。tasks は、その thread の記録でも、全部の一覧でもよい。
 */
export function planMemberIds(tasks: readonly Pick<TaskRecord, "id" | "thread" | "group" | "plan">[]): Set<string> {
  const parents = tasks.filter((t) => t.plan);
  const ids = new Set<string>(parents.map((t) => t.id));
  for (const t of tasks) if (t.thread && parents.some((p) => p.plan!.group === t.group && threadOf(p) === t.thread)) ids.add(t.id);
  return ids;
}

/**
 * その仕事に、スマホでできる操作。画面のボタンと、サーバーの口（server/phone-agents.ts）が同じ決まりを読む（ボタンを隠すだけでなく、
 * 口も同じ決まりで断る）。相談の記録には、どの操作もない（読むだけ）。scenario は、シナリオのフォルダ（作品からの相対）。
 * inPlan は、計画の親か子か（planMemberIds）。計画の親と子には、承認への答えのほかの操作を開かない。
 */
export function phoneActions(task: Pick<TaskRecord, "status" | "stage" | "workcopy" | "changes" | "adopted">, scenario: string, inPlan = false): PhoneActions {
  // 計画の親と子は、スマホでは承認に答えるだけ。止める、反映、破棄は、子の結果のまとめ直し（まとめの作業コピーで lim gate が動く）や、計画全体に及ぶ
  if (inPlan) return { cancel: false, discard: false, adopt: false };
  if (task.stage === "consult") return { cancel: ACTIVE_STATUS.includes(task.status), discard: false, adopt: false };
  const active = ACTIVE_STATUS.includes(task.status);
  const { paths } = phoneAdoptable(task.changes, scenario);
  // 反映できる変更を、もう全部反映した（残りは Mac で反映する）。反映の結果は、最後に反映したときのもの
  const reflected = paths.length > 0 && paths.every((p) => task.adopted?.written.includes(p));
  return { cancel: active, discard: !active && task.workcopy !== null, adopt: task.status === "ready" && task.workcopy !== null && paths.length > 0 && !reflected };
}
