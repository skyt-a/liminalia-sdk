import { translateDiagnosticText } from "@liminalia/lang";
import { createTranslator, type CatalogEntry } from "@liminalia/lang/message-catalog";

/**
 * AI の仕事の記録（TaskRecord）に、書いたときの日本語のまま残る文の英語。作業の経過（status の出来事）、失敗の理由（error）、承認で求められたことの題、
 * 相談の答えに添える注意（warnings）、校閲の結果の見出しなど。記録は書いた時点の言葉で残るので、画面が英語の表示のとき、見せる手前でこの表を通す
 * （client/strings.ts の recordText）。表に無い文（エージェントが書いた文、プラグインの文）は原文のまま。
 * 表は、記録に文を書く場所（packages/agents、studio/src/server/consult、model/lim-lines.ts）の日本語の文に当てはまる。漏れは test/record-text.test.ts が確かめる。
 */

const CATALOG: readonly CatalogEntry[] = [
  ["設定抽出の回答を読み取れませんでした", "Couldn't read the story fact extraction response"],
  ["出典が変更されています。設定を抽出し直してください", "The source changed. Extract the story facts again"],
  // ---- 作業の経過と失敗の理由（packages/agents/src/tasks.ts） ----
  ["制作画面を閉じたので止まりました", "Stopped because Studio was closed"],
  ["作業コピーを作っています", "Making the working copy"],
  ["git worktree で作業コピーを作りました", "Made the working copy with git worktree"],
  ["作品を写して作業コピーを作りました", "Made the working copy by copying the project"],
  ["エージェントを起こしています", "Starting the agent"],
  ["エージェントが失敗しました", "The agent failed"],
  ["相談には承認の設定はありません", "Consultations don't have approval settings"],
  // 計画（親のエージェントが子の仕事に分ける。tasks.ts の計画の流れ）
  ["制作画面を閉じたので、計画を作れませんでした", "Couldn't make the plan because Studio was closed"],
  ["子の仕事に分けています", "Splitting the request into child jobs"],
  ["止めました", "Stopped"],
  ["親のエージェントの答えから、子の仕事の一覧を読めませんでした", "Couldn't read the list of child jobs from the parent agent's answer"],
  ["子の仕事 {0} 件に分けました", "Split the request into {0} child job(s)"],
  ["子の仕事 {0} 件を、同時に {1} 件まで動かします", "Running {0} child job(s), up to {1} at a time"],
  ["子の仕事のどれも、まとめられませんでした", "None of the child jobs could be combined"],
  ["その仕事はありません", "There's no such task"],
  ["失敗または中止したサブタスクだけ再実行できます", "Only failed or stopped child jobs can be rerun"],
  // ---- つなぎ方ごとの、終わり方と、ログインと、承認で求められたこと（packages/agents/src/adapters、rpc.ts） ----
  ["エージェントが終わりました（{0}）", "The agent exited ({0})"],
  ["エージェントが終わりました（{0}）: {1}", "The agent exited ({0}): {1}"],
  ["Claude Code が終わりました（{0}）", "Claude Code exited ({0})"],
  ["Claude Code が終わりました（{0}）: {1}", "Claude Code exited ({0}): {1}"],
  ["Claude Code が終わりました", "Claude Code exited"],
  ["Claude Code が終わっていました", "Claude Code had already exited"],
  ["Codex が終わりました（{0}）", "Codex exited ({0})"],
  ["Codex が終わりました（{0}）: {1}", "Codex exited ({0}): {1}"],
  ["Codex が終わりました", "Codex exited"],
  ["{0} にログインしていません。ターミナルで {1} を一度起動してログインしてください（{2}）", "Not logged in to {0}. Start {1} once in a terminal to log in ({2})"],
  ["Claude Code にログインしていません。ターミナルで claude を一度起動してログインしてください（{0}）", "Not logged in to Claude Code. Start claude once in a terminal to log in ({0})"],
  ["Claude Code でサブスクリプションを利用できません。契約を確認するか、別のエージェントを選んでください", "Claude Code can't use this subscription. Check the subscription or choose another agent."],
  ["Codex にログインしていません。ターミナルで codex login を実行してください（{0}）", "Not logged in to Codex. Run codex login in a terminal ({0})"],
  ["{0}が {1} 秒たっても返りません", "{0} didn't respond within {1} seconds"],
  ["エージェントの起動（initialize）", "Starting the agent (initialize)"],
  ["作業の始まり（session/new）", "Starting the work (session/new)"],
  ["Claude Code の起動", "Starting Claude Code"],
  ["Codex の起動（initialize）", "Starting Codex (initialize)"],
  ["Codex の起動", "Starting Codex"],
  ["作業の始まり（thread/start）", "Starting the work (thread/start)"],
  ["モデルの一覧", "Model list"],
  ["アカウントの確認", "Account check"],
  ["終了コード {0}", "Exit code {0}"],
  ["作業コピーの外は読めません", "Files outside the working copy can't be read"],
  ["Liminalia Studio はこの頼みに答えられません", "Liminalia Studio can't answer this request"],
  ["作者が断りました", "The author denied it"],
  ["道具を使う許可", "Permission to use a tool"],
  ["道具を使う", "Use a tool"],
  ["ファイルを書き換える", "Edit a file"],
  ["コマンドを動かす: {0}", "Run a command: {0}"],
  ["コマンドを動かす", "Run a command"],
  ["コマンド", "Command"],
  ["許可", "Allow"],
  ["この作業の間は許可", "Allow for this task"],
  ["断る", "Deny"],
  // ---- 案の名前に添わる、選んだ設定の名前（承認の段階。画面の英語（S.agents.approvalLevels）と同じ。旧表記も互換のため残す） ----
  ["編集を自動許可", "Allow edits"],
  ["毎回確認", "Ask every time"],
  ["すべて自動許可", "Allow everything"],
  ["編集は任せる", "Allow edits"],
  ["毎回尋ねる", "Ask every time"],
  ["すべて任せる", "Allow everything"],
  // ---- 相談（packages/studio/src/server/consult） ----
  ["相談では道具を使えません", "Tools are unavailable during consultations"],
  ["前の相談が終わっていません", "The previous consultation hasn't finished"],
  ["{0} は相談に使えません（CLI の段は答えを受け取る口が無い）", "{0} can't be used for consultations (a CLI agent has no way to return an answer)"],
  ["AI の返事が {0} 分を超えたので止めました", "Stopped because the AI's reply took more than {0} minutes"],
  ["AI の相談が失敗しました", "The AI consultation failed"],
  ["AI が答えるのを断りました", "The AI declined to answer"],
  ["AI が答えられる長さか回数の上限に届きました", "The AI reached its limit on length or number of replies"],
  // キャラクターに聞く（consult/service.ts、consult-request.ts）
  ["この行に届くルートが見つかりません", "No route reaches this line"],
  ["この行までの話を集めるのに時間がかかりすぎたので中止しました", "Canceled because gathering the story up to this line took too long"],
  ["回答に台詞がありませんでした", "The answer had no lines of dialogue"],
  ["整合性チェックの結果を読み取れませんでした（答えをそのまま出しています）", "Couldn't read the consistency check result (the answer is shown as it is)"],
  ["膨らませた案が、もとのコマンド・話者・ラベルを保てませんでした（{0}）。もう一度お試しください。", "The expanded proposal didn't keep the original commands, speakers and labels ({0}). Please try again."],
  ["校閲した全文を受け取れませんでした。 校閲していない案は出していません。もう一度お試しください。", "Couldn't receive the full reviewed text. No unreviewed proposal is shown. Please try again."],
  ["校閲結果が行の作りを保てませんでした（{0}）。 校閲していない案は出していません。もう一度お試しください。", "The review didn't keep the structure of the lines ({0}). No unreviewed proposal is shown. Please try again."],
  ["全行を監査し、校正案を確かめました。", "Audited every line and confirmed the proofread proposal."],
  ["### 案の意図", "### Intent of the proposal"],
  ["### 校閲結果", "### Review result"],
  // ---- 案のチェック（model/lim-lines.ts。校閲と膨らませた案の確かめ、案に添える注意） ----
  ["行数が {0} 行から {1} 行に変わっています", "The number of lines changed from {0} to {1}"],
  ["{0} 行目（{1}）が変わっています", "Line {0} ({1}) has changed"],
  ["{0} 行目の話者が変わっています", "The speaker on line {0} has changed"],
  ["{0} 行目が本文でなくなっています", "Line {0} is no longer text"],
  ["{0} 行目の本文の中のコマンド、クリック待ちなどが変わっています", "The commands and click waits inside the text of line {0} have changed"],
  ["もとの行が残っていません: {0}", "An original line is missing: {0}"],
  ["本文の中の {0} が残っていません", "{0} inside the text is missing"],
  ["話者に登録していない名前の台詞の形です: {0}", "Looks like dialogue by a name that isn't a registered speaker: {0}"],
  ["コマンドにありません: @{0}", "Not a known command: @{0}"],
  ["素材にないファイルです: {0}", "Not a file in the assets: {0}"],
  ["コマンドの行", "command line"],
  ["ラベル", "label"],
  ["コメント", "comment"],
  ["空行", "empty line"],
  ["選択肢の行", "choice line"],
  ["台詞", "dialogue"],
  ["地の文", "narration"],
];

const translate = createTranslator(CATALOG);

/** 相談の案に添えたエンジンのチェックの注意（「チェック: 構文チェックの文」）。構文チェックの文は、構文チェックの英語の表で訳す。 */
const CHECK_PREFIX = "チェック: ";

/** 尋ねずに許可したときの経過（「尋ねずに許可しました: 題 中身（見立て）」）。題は、承認で求められたことの題の表で訳し、中身（コマンドやパス）はそのまま。 */
const ALLOWED_PREFIX = "尋ねずに許可しました: ";
const NOTES: Record<string, string> = { 作業コピーの中: "inside the working copy", 作業コピーの外: "outside the working copy", ネットワーク: "network" };
/** 承認で求められたことの題（あとに中身が続くもの）。 */
const TITLES = ["ファイルを書き換える", "コマンドを動かす", "道具を使う許可", "道具を使う"];

function englishAllowed(line: string): string {
  let rest = line.slice(ALLOWED_PREFIX.length);
  let note = "";
  const m = /（(作業コピーの中|作業コピーの外|ネットワーク)）$/.exec(rest);
  if (m) {
    rest = rest.slice(0, m.index);
    note = ` (${NOTES[m[1]!]})`;
  }
  const exact = translate(rest);
  const title = TITLES.find((t) => rest === t || rest.startsWith(`${t} `) || rest.startsWith(`${t}: `));
  const done = exact ?? (title ? `${translate(title) ?? title}${rest.slice(title.length)}` : rest);
  return `Allowed without asking: ${done}${note}`;
}

/** 校閲と膨らませた案の確かめが、直した所を並べた文（「…を保てませんでした（直した所、直した所）。…」）。直した所を一つずつ訳してから、文の形を訳す。 */
const LIST_PREFIXES = ["校閲結果が行の作りを保てませんでした（", "膨らませた案が、もとのコマンド・話者・ラベルを保てませんでした（"];
/** 直した所の区切り（直した所の文の中の読点とは見分ける）。 */
const ITEM_BREAK = /、(?=\d+ 行目|行数が|もとの行が|本文の中の)/;

function englishListed(line: string): string | null {
  const prefix = LIST_PREFIXES.find((p) => line.startsWith(p));
  const end = line.lastIndexOf("）。");
  if (!prefix || end < prefix.length) return null;
  const items = line.slice(prefix.length, end).split(ITEM_BREAK).map((i) => translate(i) ?? i);
  return translate(`${prefix}${items.join(", ")}${line.slice(end)}`);
}

/** 記録に残った文を英語にする（表 → 構文チェックの英語 → 原文。複数行は一行ずつ）。表に無い文は、そのまま。 */
export function englishRecordText(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      if (line.startsWith(CHECK_PREFIX)) return `Check: ${translateDiagnosticText(line.slice(CHECK_PREFIX.length)) ?? line.slice(CHECK_PREFIX.length)}`;
      if (line.startsWith(ALLOWED_PREFIX)) return englishAllowed(line);
      return englishListed(line) ?? translate(line) ?? translateDiagnosticText(line) ?? line;
    })
    .join("\n");
}

/** 案の名前に添わる、選んだ設定の名前（「Opus high 毎回尋ねる」のように空白でつないだ並び）を、一つずつ英語にする。 */
export function englishLabel(label: string): string {
  return label
    .split(" ")
    .map((part) => englishRecordText(part))
    .join(" ");
}

