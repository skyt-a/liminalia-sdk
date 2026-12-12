import spawn from "cross-spawn";
import { withAttachmentNote } from "../attachments.ts";
import { cleanAgentEnv } from "../env.ts";
import { terminateChildTree, trackChild } from "../rpc.ts";
import type { AgentCapabilities, AgentDefinition, AgentEvent, AgentSession, SessionStart } from "../types.ts";

/**
 * CLI の段（Orca の起動の一覧と同じ考え）。指示を引数か標準入力で渡して起動し、終わるのを待つだけ。
 * 途中で止める（プロセスを止める）ほかの制御はできないので、できることはそれだけを申告する。
 * 出力は一行ずつそのまま流す。続けて頼むときは、同じ作業コピーでもう一度起動する。
 */

export async function startCli(def: AgentDefinition, start: SessionStart): Promise<AgentSession> {
  const emit = start.onEvent;
  let child: ReturnType<typeof spawn> | null = null;
  let first = true;
  let stopped = false;
  const capabilities: AgentCapabilities = { streaming: true, cancel: true, approvals: false, followUp: true, mcp: false, toolEvents: false };
  return {
    capabilities,
    info: { name: def.name },
    prompt(text, attachments) {
      const body = withAttachmentNote(first ? `${start.instructions}\n\n---\n\n${text}` : text, attachments, { includePaths: !start.readOnly, imageSent: () => false });
      first = false;
      stopped = false;
      return new Promise((resolve) => {
        const viaShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(def.command);
        // cmd.exe を通すときは、改行を含む指示を引数で正しく渡せないので、標準入力で渡す
        const viaStdin = def.prompt === "stdin" || viaShell;
        const args = viaStdin ? def.args : [...def.args, body];
        const c = spawn(def.command, args, { cwd: start.cwd, env: cleanAgentEnv(start.env, def.env) as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
        child = c;
        trackChild(c);
        c.stdout!.setEncoding("utf8");
        c.stderr!.setEncoding("utf8");
        c.stdout!.on("data", (text: string) => emit({ type: "message", text }));
        c.stderr!.on("data", (text: string) => emit({ type: "log", text: text.slice(0, 2000) }));
        c.stdin!.on("error", () => undefined);
        if (viaStdin) c.stdin!.end(body);
        else c.stdin!.end();
        const finish = (end: AgentEvent & { type: "turn-end" }) => {
          if (child !== c) return;
          child = null;
          emit(end);
          resolve(end);
        };
        c.on("error", (e) => finish({ type: "turn-end", reason: "failed", error: e.message }));
        c.on("close", (code) => finish(stopped ? { type: "turn-end", reason: "cancelled" } : code === 0 ? { type: "turn-end", reason: "done" } : { type: "turn-end", reason: "failed", error: `終了コード ${code}` }));
      });
    },
    async cancel() {
      stopped = true;
      await terminateChildTree(child);
    },
    answer() {
      // 承認の中継はできない（申告していない）
    },
    async close() {
      stopped = true;
      await terminateChildTree(child);
    },
  };
}
