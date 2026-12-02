import { RpcError } from "./rpc.ts";
import type { AgentOption, LoginState } from "./types.ts";

/** エージェントに問い合わせた結果（項目と、ログインの見立て）。reached は、エージェントが答えたか（答えたものだけ覚えておく）。 */
export interface AgentProbe {
  options: AgentOption[];
  login: LoginState;
  reached: boolean;
}

/**
 * エージェントのログインの状態の見立て（設定の画面とエージェントの選びに「ログインが必要です」の札を出すため）。
 * 決定的な信号があるときだけ required か ok にし、ほかは unknown。資格情報のファイルや Keychain は読まない。
 * - ACP: session/new が認証の誤り（ACP の auth_required は -32000、またはメッセージが認証を示す）で断られたら required。
 *   作れても ok とは言い切れない（session/prompt で初めて認証の誤りになるエージェントがある）ので unknown。
 * - Codex: app-server の account/read。account があれば ok、account が null で requiresOpenaiAuth が真なら required。
 *   形が違えば unknown（形は codex app-server generate-ts の GetAccountResponse に合わせた）。
 * - Claude Code と CLI: 起動も問い合わせもせず unknown。
 */

/**
 * 認証を求める文か（auth_required、Authentication required、Unauthorized、Not logged in、Sign in など）。
 * author や authors のような、認証でない言葉には当てない。
 */
export const isAuthMessage = (message: string): boolean => /\bauth(?![a-z])|authenticat|authori[sz]ation|unauthori[sz]ed|\blog(ged)?[ -]?in\b|sign[ -]?in/i.test(message);

/** ACP の session/new の失敗から（成功したときは unknown）。 */
export function acpLoginFrom(error: unknown): LoginState {
  if (!(error instanceof RpcError)) return "unknown";
  return error.code === -32000 || isAuthMessage(error.message) ? "required" : "unknown";
}

/** Codex の account/read の結果から。 */
export function codexLoginFrom(result: unknown): LoginState {
  if (!result || typeof result !== "object" || !("account" in result)) return "unknown";
  const r = result as { account: unknown; requiresOpenaiAuth?: unknown };
  if (r.account && typeof r.account === "object" && typeof (r.account as { type?: unknown }).type === "string") return "ok";
  if (r.account === null && r.requiresOpenaiAuth === true) return "required";
  return "unknown";
}

/** 見立てに使う問い合わせの待ち時間（画面を待たせない。過ぎたら unknown）。 */
export const LOGIN_PROBE_TIMEOUT = 5_000;
