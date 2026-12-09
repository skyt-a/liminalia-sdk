import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAcp } from "./adapters/acp.ts";
import { startClaude } from "./adapters/claude.ts";
import { startCodex } from "./adapters/codex.ts";
import type { AgentDefinition, AgentEvent, AgentSession, PromptAttachment } from "./types.ts";

/**
 * 相談（ファイルを書かせない一回分のやり取り）。プラグインの「AI 相談」など、渡した文脈だけで答えの文を受け取るときに使う。
 * エージェントは空のフォルダで動かし、作品は読ませない（渡すのは instructions と prompt の文だけ）。続けて頼むときは同じ会話を使う。
 */
export interface ConsultSession {
  /** 頼んで、答えの文を返す（止めたら cancelled）。onDelta は答えを少しずつ受ける。 */
  ask(
    prompt: string,
    o?: {
      onDelta?(delta: string): void;
      onThought?(delta: string): void;
      onTool?(event: Extract<AgentEvent, { type: "tool" }>): void;
      /** 答えが流れているあいだ、字が届くたびに呼ぶ（onDelta と onThought に出ない字の流れも含む。止まっていないかを見るのに使う）。 */
      onProgress?(): void;
      signal?: AbortSignal;
      attachments?: readonly PromptAttachment[];
    },
  ): Promise<{ text: string; reason: "done" | "cancelled" | "failed" | "refused" | "limit"; error?: string }>;
  close(): Promise<void>;
  /** 添えた画像を、画像として受け取れる（エージェントの能力。受け取れなければ、画像は文の案内だけになる）。 */
  readonly images?: boolean;
  /** 開くときに渡した MCP の道具を、この会話に渡せた（渡さなかったときと、渡せないつなぎ方では無い）。 */
  readonly tools?: boolean;
}

/** 相談に渡す MCP（tools は使わせる道具の名前。ほかの道具は断る）。 */
export interface ConsultMcp {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  tools: readonly string[];
}

export async function startConsult(def: AgentDefinition, o: { instructions: string; options?: Record<string, string>; env: Record<string, string | undefined>; mcp?: ConsultMcp }): Promise<ConsultSession> {
  if (def.protocol === "cli") throw new Error(`${def.name} は相談に使えません（CLI の段は答えを受け取る口が無い）`);
  const cwd = mkdtempSync(join(tmpdir(), "liminalia-consult-"));
  mkdirSync(cwd, { recursive: true });
  let onEvent: (e: AgentEvent) => void = () => undefined;
  let onStream: () => void = () => undefined;
  const mcp = o.mcp ? { mcp: { name: o.mcp.name, command: o.mcp.command, args: o.mcp.args, env: o.mcp.env }, readOnlyMcpTools: o.mcp.tools } : {};
  const start = { cwd, instructions: o.instructions, env: o.env, readOnly: true, ...mcp, ...(o.options ? { options: o.options } : {}), onEvent: (e: AgentEvent) => onEvent(e), onStream: () => onStream() };
  let session: AgentSession;
  try {
    session = def.protocol === "acp" ? await startAcp(def, start) : def.protocol === "codex" ? await startCodex(def, start) : await startClaude(def, start);
  } catch (e) {
    rmSync(cwd, { recursive: true, force: true });
    throw e;
  }
  let busy = false;
  return {
    images: session.capabilities.images === true,
    tools: !!o.mcp && session.capabilities.mcp === true,
    async ask(prompt, a = {}) {
      if (a.signal?.aborted) return { text: "", reason: "cancelled" };
      if (busy) throw new Error("前の相談が終わっていません");
      busy = true;
      let text = "";
      let lastId: string | undefined;
      onStream = () => a.onProgress?.();
      onEvent = (e) => {
        if (e.type === "message" || e.type === "thought" || e.type === "tool") a.onProgress?.();
        if (e.type === "message") {
          // 道具を使う前の一言と最後の答えが分かれて来ることがある。別の返事が始まったら、それまでを捨てて最後の答えだけを返す
          if (e.id !== undefined && lastId !== undefined && e.id !== lastId && e.text) text = "";
          if (e.id !== undefined) lastId = e.id;
          if (e.text) {
            text += e.text;
            a.onDelta?.(e.text);
          }
        } else if (e.type === "thought") a.onThought?.(e.text);
        else if (e.type === "tool") a.onTool?.(e);
      };
      const abort = () => void session.cancel();
      a.signal?.addEventListener("abort", abort);
      try {
        const end = await session.prompt(prompt, a.attachments);
        return { text: text.trim(), reason: end.reason, ...(end.error ? { error: end.error } : {}) };
      } finally {
        a.signal?.removeEventListener("abort", abort);
        onEvent = () => undefined;
        onStream = () => undefined;
        busy = false;
      }
    },
    async close() {
      try {
        await session.close();
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  };
}
