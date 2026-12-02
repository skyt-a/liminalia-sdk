import type { ApprovalKind, ApprovalLevel, ApprovalRisk, ApprovalRule } from "./agent-types.ts";

/**
 * 承認の規則（尋ねずに通す、かならず尋ねる）の表と判定（画面と開発サーバーの両方が読む。持つのは表と小さな関数だけ）。
 * 規則は、承認の求めの id では照合しない（id はつなぎ方の会話ごとの数で、つなぎ直すと重なる）。種類 kind と、正規化した鍵 key で照合する。
 *
 * 判定の順（decideApproval）:
 * 1. 承認の設定が「すべて任せる」なら、すべて通す
 * 2. 固定: 作業コピーの外に出る、ネットワークに出る操作は、かならず尋ねる（どの規則があっても通さない）
 * 3. 依頼ごとの規則（「この依頼の間は許可」で覚えたもの）
 * 4. エージェントごとの規則（設定の権限と承認）
 * 5. 既定: 作業コピーの中の読み取りと、プロジェクトの MCP の読み取りだけのツール、作業コピーの中の読み取りだけのコマンド（ls、cat、grep など）は尋ねない。
 *    作業コピーの中と読み取れた編集は承認の設定に従う。どこを書くか読めない編集と、ほかは尋ねる
 */

/** プロジェクトの MCP（lim mcp）のサーバーの名前（エージェントに渡すときの名前）。 */
export const PROJECT_MCP_SERVER = "liminalia";

/**
 * プロジェクトの MCP のツールのうち、読み取りだけのもの（packages/cli/src/commands/mcp*.ts の定義から選んだ。プロジェクトのファイルを書かず、
 * 素材を写さず、外に出ないもの）。書き出し（build、record_video、playtest）、書き込み（write_scenario、edit_scenario など）、
 * 制作画面を開く、プラグインの追加、素材の取り込みは入れない（尋ねる）。
 */
export const PROJECT_MCP_READ_TOOLS: readonly string[] = [
  "list_projects",
  "list_files",
  "read_scenario",
  "check_text",
  "scenario_guide",
  "check",
  "trace",
  "scene_context",
  "screenshot",
  "command_reference",
  "query",
  "read_settings",
  "list_variables",
  "search",
  "story_map",
  "coverage",
  "text_stats",
  "read_cast",
  "list_macros",
  "line_state",
  "read_translation",
  "run_tests",
  "reach",
  "read_playtest_log",
  "read_crash_report",
  "list_screens",
  "screen_shot",
  "read_screen_files",
  "diff_screen",
];

/**
 * コマンドの見立ての理由に付く印。作業コピーの中の読み取りだけのコマンド（ls、cat、grep など。ファイルを書かず、ほかのコマンドも動かさない）。
 * 読み取りと同じで、既定では尋ねない（packages/agents/src/risk.ts が付ける）。
 */
export const READ_ONLY_REASON = "read-only";

/** 読み取りと編集の鍵（作業コピーの中と読み取れたもの）。 */
export const WORKCOPY_KEY = "workcopy";
/** 読み取りと編集の鍵（どこに触れるか読み取れなかったもの。既定では尋ねる）。 */
export const UNKNOWN_KEY = "unknown";

/**
 * ツールの名前を鍵にそろえる。プロジェクトの MCP のツールは、つなぎ方ごとの書き方（`mcp__liminalia__check`、`mcp_liminalia_check`、
 * `liminalia.check`、`liminalia: check`、`liminalia/check`）を `liminalia.check` にそろえる。ほかのサーバーのツールも
 * `mcp__<server>__<tool>` と `<server>: <tool>` の形なら `<server>.<tool>` にする（一つの下線でつないだ形は、サーバーとツールの境が
 * 決まらないので、プロジェクトの MCP のときだけ分ける）。それ以外は、前後の空白を除いて小文字にしたもの。
 */
export function normalizeToolName(name: string): string {
  const s = name.trim().toLowerCase().slice(0, 200);
  let m = /^mcp__([\w-]+?)__([\w-]+)$/.exec(s);
  if (m) return `${m[1]}.${m[2]}`;
  m = new RegExp(`^mcp_${PROJECT_MCP_SERVER}_([\\w-]+)$`).exec(s);
  if (m) return `${PROJECT_MCP_SERVER}.${m[1]}`;
  m = /^([\w-]+)\s*(?:\.|:|\/)\s*([\w-]+)$/.exec(s);
  if (m) return `${m[1]}.${m[2]}`;
  return s;
}

/** 鍵がプロジェクトの MCP のツールなら、そのツールの名前。 */
export function projectMcpTool(key: string): string | null {
  return key.startsWith(`${PROJECT_MCP_SERVER}.`) ? key.slice(PROJECT_MCP_SERVER.length + 1) : null;
}

/** 鍵（normalizeToolName のもの）が、プロジェクトの MCP の読み取りだけのツールか（文字列全体の一致で見る）。 */
export function isProjectMcpRead(key: string): boolean {
  const tool = projectMcpTool(key);
  return tool !== null && PROJECT_MCP_READ_TOOLS.includes(tool);
}

/** 規則の一覧に出す範囲の言い方（記録に残す文。画面は自分の言葉で出す）。 */
export function ruleLabel(kind: ApprovalKind, key: string): string {
  if (key === WORKCOPY_KEY) return kind === "read" ? "作業コピーの中の読み取り" : kind === "edit" ? "作業コピーの中のファイルの編集" : "作業コピーの中のコマンド";
  if (key === UNKNOWN_KEY) return kind === "read" ? "読み取り" : kind === "edit" ? "ファイルの編集" : key;
  return key;
}

/**
 * 既定の規則と固定の規則（設定の一覧に出すためのもの。判定は decideApproval がこの考えで行う）。
 * 編集は承認の設定に従う（既定は尋ねない、「毎回尋ねる」は尋ねる）。固定の規則は外せない。
 */
export function defaultRules(level: ApprovalLevel): ApprovalRule[] {
  const rule = (id: string, kind: ApprovalKind, key: string, label: string, action: "allow" | "ask", origin: "default" | "fixed"): ApprovalRule => ({ id, kind, key, label, action, origin, created: "" });
  return [
    rule("default-read", "read", WORKCOPY_KEY, ruleLabel("read", WORKCOPY_KEY), "allow", "default"),
    rule("default-mcp-read", "read", `${PROJECT_MCP_SERVER}.*`, "プロジェクトの MCP の読み取り", "allow", "default"),
    rule("default-edit", "edit", WORKCOPY_KEY, ruleLabel("edit", WORKCOPY_KEY), level === "ask" ? "ask" : "allow", "default"),
    rule("default-command-read", "command", READ_ONLY_REASON, "作業コピーの中の読み取りだけのコマンド", level === "ask" ? "ask" : "allow", "default"),
    rule("default-command", "command", WORKCOPY_KEY, ruleLabel("command", WORKCOPY_KEY), "ask", "default"),
    rule("fixed-outside", "command", "outside", "作業コピーの外に出る操作", "ask", "fixed"),
    rule("fixed-network", "command", "network", "ネットワークに出る操作", "ask", "fixed"),
  ];
}

/** 承認で求められたこと（見直した種類、照合する鍵、見立て）。鍵が複数なのは、区切りのあるコマンド（a && b）。 */
export interface ApprovalSubject {
  kind: ApprovalKind;
  /** 照合する鍵。空なら、どの規則にも当たらない（コマンド置換があるなど、読めないもの）。 */
  keys: readonly string[];
  risk: ApprovalRisk;
}

/** 規則は固定（外せない。規則で通さない）か。 */
export const fixedRisk = (risk: ApprovalRisk | undefined): boolean => risk?.level === "outside" || risk?.level === "network";

/**
 * 規則の並びが、求められたことに当たるか。鍵のすべてに同じ種類の許可の規則があれば allow、どれか一つに尋ねる規則があれば ask、
 * ほかは null（この並びでは決まらない）。区切りのあるコマンドは、すべての区切りが当たるときだけ通す（先頭だけで通すと、後ろの読めないコマンドまで通る）。
 */
export function matchRules(rules: readonly ApprovalRule[], kind: ApprovalKind, keys: readonly string[]): "allow" | "ask" | null {
  if (keys.length === 0) return null;
  let all = true;
  for (const key of keys) {
    const hit = rules.filter((r) => r.kind === kind && r.key === key);
    if (hit.some((r) => r.action === "ask")) return "ask";
    if (!hit.some((r) => r.action === "allow")) all = false;
  }
  return all ? "allow" : null;
}

/** 判定の結果。by は、どの段で決まったか（記録と画面の札に使う）。 */
export interface ApprovalDecision {
  action: "allow" | "ask";
  by: "level" | "fixed" | "request" | "agent" | "default";
}

/** 承認を、尋ねずに通すか、作者に尋ねるかを決める（順は、このファイルの頭の説明のとおり）。 */
export function decideApproval(s: ApprovalSubject, o: { level: ApprovalLevel; request?: readonly ApprovalRule[]; agent?: readonly ApprovalRule[] }): ApprovalDecision {
  if (o.level === "all") return { action: "allow", by: "level" };
  if (fixedRisk(s.risk)) return { action: "ask", by: "fixed" };
  const request = matchRules(o.request ?? [], s.kind, s.keys);
  if (request) return { action: request, by: "request" };
  const agent = matchRules(o.agent ?? [], s.kind, s.keys);
  if (agent) return { action: agent, by: "agent" };
  // 既定: 作業コピーの中の読み取り（プロジェクトの MCP の読み取りだけのツールを含む）は尋ねない
  if (s.kind === "read") return { action: s.risk.level === "inside" ? "allow" : "ask", by: "default" };
  // 作業コピーの中の読み取りだけのコマンド（ls、cat、grep など）も、読み取りと同じ。毎回尋ねる設定のときは、コマンドも尋ねる
  if (s.kind === "command" && o.level !== "ask" && s.risk.level === "inside" && s.risk.reasons.includes(READ_ONLY_REASON)) return { action: "allow", by: "default" };
  // 作業コピーの中と読み取れた編集は、承認の設定に従う。どこを書くか読めない編集は尋ねる（Claude Code の acceptEdits、Codex の workspace-write では、
  // 作業コピーの中の編集はそもそも尋ねてこない。尋ねてくる編集は外へ書くものかもしれないので、場所が読めなければ通さない）
  if (s.kind === "edit") return { action: o.level !== "ask" && s.risk.level === "inside" ? "allow" : "ask", by: "default" };
  return { action: "ask", by: "default" };
}

/** 規則として覚えてよいか（作業コピーの外、ネットワークに出るものは覚えない。鍵の無いものも覚えられない）。 */
export const rememberable = (s: Pick<ApprovalSubject, "keys" | "risk">): boolean => !fixedRisk(s.risk) && s.keys.length > 0;
