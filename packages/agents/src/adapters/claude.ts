import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { PROJECT_MCP_READ_TOOLS } from "@liminalia/editor/approval-rules";
import { approvalLevel } from "../approval.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeEnvOverrides } from "../env.ts";
import { SAFE_MCP_TOOLS, startLineProcess, withTimeout } from "../rpc.ts";
import { currentText, proposal, type EditProposal } from "./edit-proposal.ts";
import { imageBase64, withAttachmentNote } from "../attachments.ts";
import type { AgentCapabilities, AgentDefinition, AgentEvent, AgentOption, AgentSession, ApprovalOption, PromptAttachment, SessionStart } from "../types.ts";

/**
 * Claude Code。作者が入れた未改変の `claude` を、作者自身のログインのまま起動する（T3 Code・Orca と同じく、資格情報には触れない）。
 * やり取りは Claude Code の stream-json（Agent SDK が使うのと同じ口）。
 *
 * - claude -p --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio
 *   --mcp-config <作品の MCP> --append-system-prompt <前置き>
 * - 最初に control_request（initialize）、頼みは {type:"user"} の行。assistant の行（文と tool_use）と result の行を出来事に直す
 * - 道具を使う前の許可は control_request（can_use_tool）で来るので、作者に尋ねて control_response で答える
 * - 止めるのは control_request（interrupt）
 */

const START_TIMEOUT = 60_000;


const OPTIONS: ApprovalOption[] = [
  { id: "allow", name: "許可", kind: "allow_once" },
  { id: "deny", name: "断る", kind: "reject_once" },
];

export async function startClaude(def: AgentDefinition, start: SessionStart): Promise<AgentSession> {
  if (start.resumeSessionId && !start.readOnly) {
    try {
      return await openClaude(def, start, start.resumeSessionId);
    } catch {
      // セッションが期限切れ・削除済みのときは新規セッションへフォールバックする
    }
  }
  return openClaude(def, start, undefined);
}

async function openClaude(def: AgentDefinition, start: SessionStart, resumeId: string | undefined): Promise<AgentSession> {
  const temp = mkdtempSync(join(tmpdir(), "liminalia-claude-"));
  const o = start.options ?? {};
  const args = [...def.args, ...(resumeId ? ["--resume", resumeId] : []), ...(o.model ? ["--model", o.model] : []), ...(o.effort ? ["--effort", o.effort] : []), "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-prompt-tool", "stdio"];
  // どの OS でも一時ファイル（0o600）で渡し、ps の引数露出や先頭ハイフンの誤解釈を防ぐ
  const promptFile = join(temp, "instructions.txt");
  writeFileSync(promptFile, start.instructions, { mode: 0o600 });
  args.push("--append-system-prompt-file", promptFile);
  // 作業コピーは作者の作品から切り離されているので、その中の編集と作品の MCP（書く先も作業コピー）は尋ねずに通す。
  // コマンドの実行など、ほかは作者に尋ねる
  // 相談だけなら道具を使わせない（読むのもさせない。渡した文脈だけで答える）
  // 承認を「毎回尋ねる」にしたら、編集も作品の MCP の道具も尋ねる（「すべて任せる」は作業の側で尋ねずに答える）
  const ask = approvalLevel(start.options) === "ask";
  if (start.readOnly) args.push("--tools", "", "--strict-mcp-config", "--no-session-persistence", "--settings", JSON.stringify({ disableAllHooks: true }));
  else if (!ask) args.push("--permission-mode", "acceptEdits");
  if (start.mcp) {
    // 尋ねずに通すのは、読む・検査する・台本を書く道具だけ（毎回尋ねる設定でも読み取り専用ツールは通す）。相談だけなら、許した道具だけ
    const allowed = start.readOnly ? (start.readOnlyMcpTools ?? []) : ask ? PROJECT_MCP_READ_TOOLS : SAFE_MCP_TOOLS;
    args.push("--allowedTools", ...allowed.map((t) => `mcp__${start.mcp!.name}__${t}`));
    const file = join(temp, "mcp.json");
    writeFileSync(file, JSON.stringify({ mcpServers: { [start.mcp.name]: { command: start.mcp.command, args: start.mcp.args, env: start.mcp.env } } }));
    args.push("--mcp-config", file);
  }
  const proc = startLineProcess(def.command, args, { cwd: start.cwd, env: start.env, overrides: claudeEnvOverrides(def.env) });
  const emit = start.onEvent;
  const waiting = new Map<string, { input: unknown }>();
  const controls = new Map<string, { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  let approvalCount = 0;
  let controlCount = 0;
  let closed = false;
  /** プロセスが終わった（このあとの頼みは届かないので、待たずに失敗で返す）。 */
  let exited = false;
  let turnDone: ((e: AgentEvent & { type: "turn-end" }) => void) | null = null;
  let interrupted = false;
  /** --include-partial-messages の thinking_delta で既に思考文を流したか（確定時の assistant で二重に出さない）。 */
  let streamedThinking = false;
  const info: { name?: string; version?: string } = { name: "Claude Code" };
  let providerSessionId = resumeId;
  const toolNames = new Map<string, string>();

  const control = (request: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      if (exited) {
        reject(new Error("Claude Code が終わっていました"));
        return;
      }
      const id = `c${++controlCount}`;
      controls.set(id, { resolve, reject });
      proc.send({ type: "control_request", request_id: id, request });
    });

  proc.onExit((code, stderr) => {
    rmSync(temp, { recursive: true, force: true });
    exited = true;
    const exitError = new Error(stderr.split("\n").slice(-3).join(" ") || `Claude Code が終わりました（${code ?? "?"}）`);
    for (const c of controls.values()) c.reject(exitError);
    controls.clear();
    if (closed) return;
    emit({ type: "log", text: `Claude Code が終わりました（${code ?? "?"}）${stderr ? `: ${stderr.split("\n").slice(-4).join(" / ")}` : ""}` });
    turnDone?.({ type: "turn-end", reason: "failed", error: stderr.split("\n").slice(-3).join(" ") || "Claude Code が終わりました" });
    turnDone = null;
  });

  proc.onMessage((m) => {
    const type = m.type;
    if (type === "control_response") {
      const r = (m.response ?? {}) as Record<string, unknown>;
      const id = String(r.request_id ?? "");
      controls.get(id)?.resolve(r);
      controls.delete(id);
      return;
    }
    if (type === "control_request") {
      const req = (m.request ?? {}) as Record<string, unknown>;
      if (req.subtype === "can_use_tool") {
        if (start.readOnly) {
          // 相談でも、許した MCP の道具だけは使わせる（中身はそのまま）
          const name = String(req.tool_name ?? "");
          if (start.mcp && start.readOnlyMcpTools?.some((t) => name === `mcp__${start.mcp!.name}__${t}`)) {
            proc.send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { behavior: "allow", updatedInput: req.input ?? {} } } });
            return;
          }
          proc.send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { behavior: "deny", message: "相談では道具を使えません" } } });
          return;
        }
        const key = `a${++approvalCount}`;
        waiting.set(key, { input: req.input });
        approvalIds.set(key, String(m.request_id));
        const input = (req.input ?? {}) as Record<string, unknown>;
        const detail = typeof input.command === "string" ? input.command : typeof input.file_path === "string" ? input.file_path : typeof req.description === "string" ? req.description : undefined;
        const description =
          typeof input.description === "string" && input.description.trim()
            ? input.description.trim()
            : typeof req.description === "string" && req.description.trim()
              ? req.description.trim()
              : undefined;
        const tool = String(req.tool_name ?? "");
        const kind = /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool) ? "edit" : tool === "Bash" ? "command" : /^(Read|Glob|Grep|LS)$/.test(tool) ? "read" : "tool";
        // 規則の照合と見立てに使う中身（切り詰めていないコマンド、触れるパス、編集の提案）
        // 場所の無い Glob と Grep は、パスを渡さない（作業フォルダの中なら Claude Code は尋ねないので、尋ねてきたものは読めないものとして作者に尋ねる）。
        // Glob の型が絶対パス、~、.. で始まるなら、それを場所として渡す
        const pattern = tool === "Glob" && typeof input.pattern === "string" && /^(\/|~|\.\.|[A-Za-z]:[\\/])/.test(input.pattern) ? input.pattern : null;
        const path = typeof input.file_path === "string" ? input.file_path : typeof input.notebook_path === "string" ? input.notebook_path : typeof input.path === "string" ? input.path : pattern;
        const edit = claudeEdit(tool, input, start.cwd);
        emit({
          type: "approval",
          id: key,
          title: String(req.display_name ?? req.tool_name ?? "道具を使う"),
          ...(detail ? { detail: String(detail).slice(0, 400) } : {}),
          ...(description ? { description: description.slice(0, 400) } : {}),
          options: OPTIONS,
          kind,
          ...(tool ? { tool } : {}),
          ...(kind === "command" && typeof input.command === "string" ? { command: input.command } : {}),
          ...(path ? { paths: [path] } : {}),
          ...(edit ? { edit } : {}),
        });
      } else {
        // 知らない頼みには「できない」と返す
        proc.send({ type: "control_response", response: { subtype: "error", request_id: m.request_id, error: `unsupported: ${String(req.subtype)}` } });
      }
      return;
    }
    if (type === "system" && m.subtype === "init") {
      if (typeof m.session_id === "string" && m.session_id) providerSessionId = m.session_id;
      if (typeof m.claude_code_version === "string") info.version = m.claude_code_version;
      if (typeof m.model === "string") emit({ type: "status", text: m.model });
      return;
    }
    if (type === "stream_event") {
      // 文の字の流れは出来事にしない（確定した assistant の行で出す）が、答えが流れていることは知らせる
      start.onStream?.();
      const ev = (m.event ?? {}) as Record<string, unknown>;
      if (ev.type === "message_start") streamedThinking = false;
      else if (ev.type === "content_block_delta") {
        const delta = (ev.delta ?? {}) as Record<string, unknown>;
        if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
          streamedThinking = true;
          emit({ type: "thought", text: delta.thinking });
        }
      }
      return;
    }
    if (type === "assistant") {
      const content = ((m.message as { content?: unknown[] } | undefined)?.content ?? []) as Record<string, unknown>[];
      for (const c of content) {
        if (c.type === "text" && typeof c.text === "string") emit({ type: "message", text: c.text, ...(typeof (m.message as { id?: string }).id === "string" ? { id: (m.message as { id: string }).id } : {}), done: true });
        else if (c.type === "thinking" && typeof c.thinking === "string" && !streamedThinking) emit({ type: "thought", text: c.thinking });
        else if (c.type === "tool_use") {
          const name = String(c.name ?? "");
          toolNames.set(String(c.id), name);
          const input = (c.input ?? {}) as Record<string, unknown>;
          const detail = typeof input.file_path === "string" ? input.file_path : typeof input.command === "string" ? input.command : typeof input.pattern === "string" ? input.pattern : undefined;
          emit({ type: "tool", id: String(c.id), title: name, kind: kindOf(name), status: "running", ...(detail ? { detail: String(detail).slice(0, 300) } : {}) });
        }
      }
      streamedThinking = false;
      return;
    }
    if (type === "user") {
      const content = ((m.message as { content?: unknown[] } | undefined)?.content ?? []) as Record<string, unknown>[];
      for (const c of content) {
        if (c.type === "tool_result") {
          const id = String(c.tool_use_id);
          emit({ type: "tool", id, title: toolNames.get(id) ?? "", status: c.is_error ? "failed" : "done" });
        }
      }
      return;
    }
    if (type === "result") {
      if (typeof m.session_id === "string" && m.session_id) providerSessionId = m.session_id;
      const subtype = String(m.subtype ?? "");
      // 認証切れや API の誤りは subtype が success のまま is_error が立ち、誤りの文が答えとして届くので、失敗として返す
      const reason = interrupted ? "cancelled" : subtype === "success" && m.is_error !== true ? "done" : subtype.startsWith("error_max") ? "limit" : "failed";
      interrupted = false;
      const end: AgentEvent & { type: "turn-end" } = { type: "turn-end", reason, ...(reason === "failed" ? { error: String(m.result ?? subtype) } : {}) };
      emit(end);
      turnDone?.(end);
      turnDone = null;
    }
  });
  const approvalIds = new Map<string, string>();

  try {
    const r = await withTimeout(control({ subtype: "initialize" }), START_TIMEOUT, "Claude Code の起動");
    if (r.subtype === "error") throw new Error(String(r.error ?? "initialize"));
  } catch (e) {
    closed = true;
    await proc.close();
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(/login|auth|credential/i.test(msg) ? `Claude Code にログインしていません。ターミナルで claude を一度起動してログインしてください（${msg}）` : msg);
  }

  const CLAUDE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
  const capabilities: AgentCapabilities = { streaming: true, cancel: true, approvals: true, followUp: true, mcp: !!start.mcp, toolEvents: true, images: true };
  return {
    capabilities,
    info,
    get providerSessionId() {
      return providerSessionId;
    },
    prompt(text, attachments) {
      const imageBlocks: { type: "image"; source: { type: "base64"; media_type: string; data: string } }[] = [];
      const sentImages = new Set<PromptAttachment>();
      if (attachments) {
        for (const a of attachments) {
          if (a.kind !== "image" || !CLAUDE_IMAGE_TYPES.has(a.mimeType)) continue;
          const data = imageBase64(a);
          if (data) {
            imageBlocks.push({ type: "image", source: { type: "base64", media_type: a.mimeType, data } });
            sentImages.add(a);
          }
        }
      }
      const body = withAttachmentNote(text, attachments, { includePaths: !start.readOnly, imageSent: (a) => sentImages.has(a) });
      if (exited) return Promise.resolve({ type: "turn-end", reason: "failed", error: "Claude Code が終わっていました" });
      return new Promise((resolve) => {
        turnDone = resolve;
        proc.send({ type: "user", message: { role: "user", content: [{ type: "text", text: body }, ...imageBlocks] } });
      });
    },
    async cancel() {
      interrupted = true;
      for (const key of [...waiting.keys()]) answerWith(key, "deny");
      await control({ subtype: "interrupt" });
    },
    answer(approvalId, optionId) {
      answerWith(approvalId, optionId);
    },
    async close() {
      closed = true;
      await proc.close();
    },
  };

  function answerWith(key: string, optionId: string): void {
    const w = waiting.get(key);
    const requestId = approvalIds.get(key);
    if (!w || !requestId) return;
    waiting.delete(key);
    approvalIds.delete(key);
    const response = optionId === "allow" ? { behavior: "allow", updatedInput: w.input } : { behavior: "deny", message: "作者が断りました" };
    proc.send({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
    emit({ type: "approval-resolved", id: key, choice: optionId });
  }
}

/** Claude Code の編集の道具の入力から、編集の提案（Edit は置き換える前と後、Write は今の中身と書く中身。ほかは出さない）。 */
function claudeEdit(tool: string, input: Record<string, unknown>, cwd: string): EditProposal | null {
  const path = typeof input.file_path === "string" ? input.file_path : null;
  if (!path) return null;
  if (tool === "Edit" && typeof input.old_string === "string" && typeof input.new_string === "string") return proposal(cwd, path, input.old_string, input.new_string);
  if (tool === "Write" && typeof input.content === "string") return proposal(cwd, path, currentText(cwd, path), input.content);
  return null;
}

function kindOf(name: string): string {
  if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(name)) return "edit";
  if (/^(Read|Glob|Grep|LS)$/.test(name)) return "read";
  if (name === "Bash") return "execute";
  if (name.startsWith("mcp__")) return "mcp";
  return "other";
}

/** Claude Code が選ばせる項目（モデルは最新のものの別名、深さは --effort）。 */
export const CLAUDE_OPTIONS: AgentOption[] = [
  { id: "model", name: "Model", category: "model", current: "", choices: [{ value: "", name: "Default" }, { value: "opus", name: "Opus" }, { value: "sonnet", name: "Sonnet" }, { value: "haiku", name: "Haiku" }] },
  { id: "effort", name: "Effort", category: "model_config", current: "", choices: [{ value: "", name: "Default" }, ...["low", "medium", "high", "xhigh", "max"].map((e) => ({ value: e, name: e }))] },
];
