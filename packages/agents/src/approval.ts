import { APPROVAL_OPTION_ID, type AgentOption, type ApprovalLevel } from "./types.ts";

export { APPROVAL_OPTION_ID };

/**
 * 承認の設定（どのつなぎ方でも同じ項目）。エージェント自身の設定で決められる所はそれを使い（Claude の --permission-mode、
 * Codex の approvalPolicy）、決められない所は作業の側で尋ねずに答える（TaskManager の autoAnswer）。
 */
export const APPROVAL_OPTION: AgentOption = {
  id: APPROVAL_OPTION_ID,
  name: "承認",
  category: "permission",
  current: "",
  choices: [
    { value: "", name: "編集を自動許可", description: "作業コピー内のファイル編集は自動許可し、コマンド実行などは確認します" },
    { value: "ask", name: "毎回確認", description: "ファイル編集とコマンド実行を毎回確認します" },
    { value: "all", name: "すべて自動許可", description: "すべて自動許可します（作業コピー外へのアクセスやネットワークコマンドも確認しません）" },
  ],
};

/** 選んだ承認の設定。 */
export function approvalLevel(options: Record<string, string> | undefined): ApprovalLevel {
  const v = options?.[APPROVAL_OPTION_ID];
  return v === "ask" || v === "all" ? v : "";
}
