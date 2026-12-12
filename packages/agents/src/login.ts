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

/**
 * エージェントへの追い打ち呼び出しを即座に止めるべき理由の分類。
 * - auth: 未ログイン、セッション期限切れ、API キー無効
 * - subscription: この接続経路でのサブスクリプション利用が拒否された（oauth_org_not_allowed など）
 * - account: アカウントまたは組織の利用制限・規約違反停止
 * - rate_limit: レート制限・利用枠上限（429、usage limit、quota exceeded など）
 */
export type ProviderStopKind = "auth" | "subscription" | "account" | "rate_limit";

export interface ProviderStop {
  kind: ProviderStopKind;
  message: string;
}

/** サブスクリプション利用不可・非許可クライアント拒否を示す文か。 */
export const isSubscriptionBlockedMessage = (message: string): boolean =>
  /oauth_org_not_allowed|can'?t use your Claude subscription|subscription is not (?:allowed|permitted|supported)|third[- ]party (?:client|app|application|tool)s? (?:(?:are |is )?(?:not allowed|prohibited|blocked)|now draw from extra usage)|unauthorized[ _-]client/i.test(message);

/** アカウント停止・組織無効化・規約違反制限を示す文か。 */
export const isAccountRestrictedMessage = (message: string): boolean =>
  /\baccount[ _-]?(?:has been )?(?:suspended|disabled|banned|deactivated|terminated|restricted)\b|\borganization[ _-]?(?:has been )?(?:disabled|suspended)\b|\bviolation of (?:our )?(?:terms|acceptable use|usage policy)\b/i.test(message);

/** レート制限・利用上限到達を示す文か（日常語との誤一致を避け、制限固有の言い回しだけを拾う）。 */
export const isRateLimitMessage = (message: string): boolean =>
  /\brate[ _-]?limit(?:ed|_error|_exceeded)?\b|^\s*429\s*$|\b(?:HTTP(?:\/\d(?:\.\d)?)?(?:\s+(?:error|status))?|status(?:\s+code)?)\s*[:=]?\s*429\b|\b429\b[\s:.-]*(?:too many|rate|limit|quota)|\btoo many requests\b|\bquota[ _-]?exceeded\b|\busage[ _-]?limit[ _-]?(?:reached|exceeded)\b|\b(?:you'?ve|you have) hit your (?:usage )?limit\b|\bextra usage is required\b|\binsufficient[ _-]quota\b/i.test(message);

/** リセット時刻のヒントから計算するクールダウンの上限（時計のずれで長時間ロックしないよう最大 1 時間）。 */
const MAX_PARSED_COOLDOWN_MS = 60 * 60_000;

/**
 * レート制限メッセージに含まれる待機時間・リセット時刻（retry after 120s、try again in 15 minutes、resets at 2026-...、resets at 5pm など）から
 * クールダウン時間（ミリ秒）を取り出す。読み取れなければ null。
 */
export function parseRateLimitCooldownMs(detail: string, now = Date.now()): number | null {
  const clamp = (ms: number) => Math.min(MAX_PARSED_COOLDOWN_MS, Math.max(1_000, Math.ceil(ms)));
  const rel = /\b(?:retry|try again|resets?)\s+(?:after|in)\s+(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?)\b/i.exec(detail);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    const mult = unit.startsWith("h") ? 3_600_000 : unit.startsWith("m") ? 60_000 : 1_000;
    if (Number.isFinite(n) && n > 0) return clamp(n * mult);
  }
  const iso = /\bresets?(?:[_ ]?at)?[\s:=]+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i.exec(detail);
  if (iso) {
    const at = Date.parse(iso[1]!);
    if (!Number.isNaN(at) && at > now) return clamp(at - now);
  }
  const clock = /\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(detail);
  if (clock) {
    let hour = Number(clock[1]);
    const minute = clock[2] ? Number(clock[2]) : 0;
    const mer = clock[3]!.toLowerCase();
    if (hour >= 1 && hour <= 12 && minute >= 0 && minute < 60) {
      if (mer === "pm" && hour !== 12) hour += 12;
      if (mer === "am" && hour === 12) hour = 0;
      const d = new Date(now);
      d.setHours(hour, minute, 0, 0);
      let target = d.getTime();
      if (target <= now) target += 24 * 3_600_000;
      return clamp(target - now);
    }
  }
  return null;
}

/**
 * 失敗文または（JSON 応答のはずがプレーンテキストで返った）拒否文から、リトライせず即座に止めるべき理由を返す。
 * 通常の失敗（通信の一時切断など）では null を返す。
 */
export function providerStopReason(detail: string): ProviderStop | null {
  const trimmed = detail.replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  const snippet = trimmed.slice(0, 160);
  if (isAccountRestrictedMessage(trimmed)) {
    return {
      kind: "account",
      message: `AI アカウントまたは組織の利用が制限されているため停止しました。契約とアカウント状態を確認してください（${snippet}）`,
    };
  }
  if (isSubscriptionBlockedMessage(trimmed)) {
    return {
      kind: "subscription",
      message: `この接続ではサブスクリプションを利用できません。契約を確認するか、API キーまたは別のエージェントを選んでください（${snippet}）`,
    };
  }
  if (isRateLimitMessage(trimmed)) {
    return {
      kind: "rate_limit",
      message: `AI の利用上限またはレート制限に達したため停止しました。時間を置いてからもう一度実行してください（${snippet}）`,
    };
  }
  if (isAuthMessage(trimmed)) {
    return {
      kind: "auth",
      message: `AI エージェントのログインが切れているようです。ログインし直してから、もう一度始めてください（${snippet}）`,
    };
  }
  return null;
}
