import { acpProbe } from "./adapters/acp.ts";
import { CLAUDE_OPTIONS } from "./adapters/claude.ts";
import { codexProbe } from "./adapters/codex.ts";
import { APPROVAL_OPTION, APPROVAL_OPTION_ID } from "./approval.ts";
import type { AgentProbe } from "./login.ts";
import type { AgentDefinition, AgentOption } from "./types.ts";

/** エージェントが選ばせる項目（モデル、深さ、動き方など）。つなぎ方ごとにエージェント自身から受け取る。CLI の段は無し。 */
export async function agentOptions(def: AgentDefinition, env: Record<string, string | undefined>, cwd: string): Promise<AgentOption[]> {
  return (await agentProbe(def, env, cwd)).options;
}

/**
 * 項目と、ログインの見立て（login.ts）。項目には承認の設定を足す（CLI は許可を尋ねないので足さない）。
 * reached は、エージェントに聞けたか（Claude Code は聞かずに決まった項目なので真、CLI は項目が無いので真）。
 */
export async function agentProbe(def: AgentDefinition, env: Record<string, string | undefined>, cwd: string): Promise<AgentProbe> {
  if (def.protocol === "claude") return { options: [...CLAUDE_OPTIONS, APPROVAL_OPTION], login: "unknown", reached: true };
  if (def.protocol === "codex") {
    const p = await codexProbe(def.command, env, cwd);
    return { ...p, options: [...p.options, APPROVAL_OPTION] };
  }
  if (def.protocol === "acp") {
    const p = await acpProbe(def, env, cwd);
    return { ...p, options: p.options.some((o) => o.id === APPROVAL_OPTION_ID) ? p.options : [...p.options, APPROVAL_OPTION] };
  }
  // CLI は許可を尋ねない（作業コピーの中で動かすだけ）
  return { options: [], login: "unknown", reached: true };
}
