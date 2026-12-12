import { readFileSync, statSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { isProjectMcpRead, normalizeToolName, PROJECT_MCP_READ_TOOLS } from "@liminalia/editor/approval-rules";
import { containedPath } from "@liminalia/project/contained-path";
import { acpLoginFrom, type AgentProbe } from "../login.ts";
import { CLIENT_VERSION } from "../env.ts";
import { jsonRpc, LATER, RpcError, startLineProcess, withTimeout } from "../rpc.ts";
import { isAuthMessage } from "../login.ts";
import { proposal, type EditProposal } from "./edit-proposal.ts";
import { imageBase64, withAttachmentNote } from "../attachments.ts";
import type { AgentCapabilities, AgentDefinition, AgentEvent, AgentOption, AgentSession, ApprovalOption, PromptAttachment, SessionStart } from "../types.ts";

/**
 * Agent Client Protocol（https://agentclientprotocol.com）。stdio の JSON-RPC 2.0。仕様どおりにだけ話し、エージェントごとの分け方は入れない
 * （T3 Code の docs/internals/03_providers.md の「非一次のエージェントは ACP の仕様に厳密に」と同じ考え）。
 *
 * - initialize（protocolVersion 1）→ session/new（cwd と、作品の MCP を stdio で渡す）→ session/prompt
 * - session/update の知らせ（agent_message_chunk、agent_thought_chunk、tool_call、tool_call_update、plan）を出来事に直す
 * - session/request_permission は作者に尋ねる（approval の出来事を出し、answer で答える）
 * - session/cancel で止める
 * - ファイルの読み取りと書き込み（fs/*）とターミナルは申告しない（エージェントが自分で作業コピーのファイルを開き、書き換える）
 */

const PROTOCOL_VERSION = 1;
const START_TIMEOUT = 60_000;

export async function startAcp(def: AgentDefinition, start: SessionStart): Promise<AgentSession> {
  const proc = startLineProcess(def.command, def.args, { cwd: start.cwd, env: start.env, overrides: def.env });
  const rpc = jsonRpc(proc);
  const emit = start.onEvent;
  const approvals = new Map<string, string | number>();
  let sessionId = "";
  let closed = false;
  let approvalCount = 0;
  /** 道具の種類（tool_call で届く。許可の求めには付かないことがあるので覚えておく）。 */
  const toolKinds = new Map<string, string>();
  /** 動いている途中の道具の中身（tool_call と tool_call_update を重ねたもの。許可の求めに足りない中身を補う）。 */
  const toolCalls = new Map<string, Record<string, unknown>>();
  proc.onExit((code, stderr) => {
    if (closed) return;
    emit({ type: "log", text: `エージェントが終わりました（${code ?? "?"}）${stderr ? `: ${stderr.split("\n").slice(-4).join(" / ")}` : ""}` });
  });

  rpc.onRequest((method, params, id) => {
    if (method === "session/request_permission") {
      const tool = (params.toolCall ?? {}) as Record<string, unknown>;
      // 許可の求めの toolCall は一部だけのことがあるので、先に届いた tool_call の中身（種類、場所、入力、提案）と重ねる
      const seen = toolCalls.get(String(tool.toolCallId ?? "")) ?? {};
      const full: Record<string, unknown> = { ...seen, ...Object.fromEntries(Object.entries(tool).filter(([, v]) => v !== undefined && v !== null)) };
      const rawKind = approvalKind(typeof full.kind === "string" ? full.kind : toolKinds.get(String(tool.toolCallId ?? "")));
      const paths = acpPaths(full);
      const mcpTool = start.mcp ? acpProjectMcpTool(full, start.mcp.name, rawKind, start.readOnlyMcpTools) : null;
      const command = rawKind === "command" ? acpCommand(full.rawInput) : null;
      // agy 1.5.27 などは call_mcp_tool を kind: "execute" で送る（コマンド文字列は無い）。プロジェクト MCP と確定できればツール扱いに直す
      const kind = rawKind === "command" && mcpTool && !command ? "tool" : rawKind;
      const options: ApprovalOption[] = [];
      if (Array.isArray(params.options)) for (const option of params.options) {
        if (!option || typeof option.optionId !== "string" || !option.optionId) continue;
        const { kind, optionId, name } = option;
        if (kind === "allow_once" || kind === "reject_once" || kind === "allow_always" || kind === "reject_always") {
          options.push({ id: optionId, name: typeof name === "string" ? name : optionId, kind });
        }
      }
      // 相談では、許された読み取りだけを一度許可する。エージェントの永続設定は変えない。
      if (start.readOnly || options.length === 0) {
        const named = mcpTool ? normalizeToolName(mcpTool) : "";
        // 相談でも、許した MCP の道具だけは使わせる
        const allowed = !!start.mcp && !!start.readOnlyMcpTools?.some((t) => named === `${start.mcp!.name.toLowerCase()}.${t.toLowerCase()}`);
        const readable = allowed || (mcpTool && isProjectMcpRead(named) && paths.every((p) => inside(start.cwd, p) && containedPath(start.cwd, p)));
        const answer = (readable && options.find((o) => o.kind === "allow_once")) || options.find((o) => o.kind === "reject_once");
        return answer ? { outcome: { outcome: "selected", optionId: answer.id } } : { outcome: { outcome: "cancelled" } };
      }
      const key = `a${++approvalCount}`;
      approvals.set(key, id);
      const detail = toolDetail(full, start.cwd);
      const edit = acpEdit(full.content, start.cwd);
      const title = String(tool.title ?? full.title ?? tool.toolCallId ?? "道具を使う許可");
      const description = acpDescription(full, command, title);
      emit({
        type: "approval",
        id: key,
        title,
        ...(mcpTool ? { tool: mcpTool } : {}),
        ...(detail ? { detail } : {}),
        ...(description ? { description: description.slice(0, 400) } : {}),
        options,
        kind,
        ...(command ? { command } : {}),
        ...(paths.length > 0 ? { paths } : {}),
        ...(edit ? { edit } : {}),
      });
      return LATER;
    }
    // 申告していない口（fs、terminal）を呼ばれたら、仕様どおり「無い」と返す
    if (method === "fs/read_text_file") {
      // 申告していないが、呼ばれたら作業コピーの中だけ読む（作業コピーの外は断る）
      const path = String(params.path ?? "");
      if (!inside(start.cwd, path) || !containedPath(start.cwd, path) || !statSync(path, { throwIfNoEntry: false })?.isFile()) throw new RpcError("作業コピーの外は読めません", -32602);
      return { content: readFileSync(path, "utf8") };
    }
    throw new RpcError(`Method not found: ${method}`, -32601);
  });

  rpc.onNotification((method, params) => {
    if (method !== "session/update") return;
    const u = (params.update ?? {}) as Record<string, unknown>;
    const kind = String(u.sessionUpdate ?? "");
    if (kind === "agent_message_chunk") emit({ type: "message", text: textOf(u.content), ...(typeof u.messageId === "string" ? { id: u.messageId } : {}) });
    else if (kind === "agent_thought_chunk") emit({ type: "thought", text: textOf(u.content) });
    else if (kind === "tool_call" || kind === "tool_call_update") {
      if (typeof u.kind === "string" && u.toolCallId !== undefined) toolKinds.set(String(u.toolCallId), u.kind);
      if (u.toolCallId !== undefined) {
        const id = String(u.toolCallId);
        const status = String(u.status ?? "");
        // 終わった道具は忘れる（許可の求めは、終わる前に来る）
        if (status === "completed" || status === "failed") toolCalls.delete(id);
        else toolCalls.set(id, { ...(toolCalls.get(id) ?? {}), ...Object.fromEntries(["kind", "title", "name", "toolName", "_meta", "locations", "rawInput", "args", "content"].filter((k) => u[k] !== undefined && u[k] !== null).map((k) => [k, u[k]])) });
      }
      const status = String(u.status ?? (kind === "tool_call" ? "pending" : "in_progress"));
      emit({
        type: "tool",
        id: String(u.toolCallId ?? ""),
        title: String(u.title ?? ""),
        ...(typeof u.kind === "string" ? { kind: u.kind } : {}),
        status: status === "completed" ? "done" : status === "failed" ? "failed" : status === "in_progress" ? "running" : "pending",
        ...(Array.isArray(u.locations) ? { detail: (u.locations as { path?: string; line?: number }[]).map((l) => `${shortPath(start.cwd, l.path ?? "")}${l.line ? `:${l.line}` : ""}`).join(", ") } : {}),
      });
    } else if (kind === "plan") emit({ type: "plan", entries: ((u.entries ?? []) as Record<string, unknown>[]).map((e) => ({ text: String(e.content ?? ""), status: String(e.status ?? "") })) });
  });

  let init: Record<string, unknown>;
  let resumed = false;
  try {
    init = await withTimeout(
      rpc.request<Record<string, unknown>>("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "liminalia-studio", title: "Liminalia Studio", version: CLIENT_VERSION },
      }),
      START_TIMEOUT,
      "エージェントの起動（initialize）",
    );
    const mcpServers = start.mcp ? [{ name: start.mcp.name, command: start.mcp.command, args: start.mcp.args, env: Object.entries(start.mcp.env).map(([name, value]) => ({ name, value })) }] : [];
    const canLoad = ((init.agentCapabilities as Record<string, unknown> | undefined)?.loadSession) === true;
    let opened: Record<string, unknown> | null = null;
    if (start.resumeSessionId && canLoad) {
      try {
        opened = await withTimeout(
          rpc.request<Record<string, unknown>>("session/load", { sessionId: start.resumeSessionId, cwd: start.cwd, mcpServers }),
          START_TIMEOUT,
          "作業の始まり（session/new）",
        );
        sessionId = typeof opened?.sessionId === "string" && opened.sessionId ? opened.sessionId : start.resumeSessionId;
        resumed = true;
      } catch {
        // 前のセッションが期限切れや未保存のときは session/new で新しく始める
        opened = null;
      }
    }
    if (!opened) {
      const created = await withTimeout(
        rpc.request<{ sessionId: string }>("session/new", {
          cwd: start.cwd,
          // stdio の MCP はどのエージェントも受ける（仕様の MUST）
          mcpServers,
        }),
        START_TIMEOUT,
        "作業の始まり（session/new）",
      );
      sessionId = created.sessionId;
      opened = created;
    }
    // 選んだ項目を設定する（configOptions があれば session/set_config_option、無ければ models・modes の口）
    await applyAcpOptions(rpc, sessionId, readAcpOptions(opened), start.options ?? {});
  } catch (e) {
    closed = true;
    await proc.close();
    const auth = e instanceof RpcError && (e.code === -32000 || isAuthMessage(e.message));
    throw new Error(auth ? `${def.name} にログインしていません。ターミナルで ${def.command} を一度起動してログインしてください（${e instanceof Error ? e.message : String(e)}）` : e instanceof Error ? e.message : String(e));
  }

  const info = (init.agentInfo ?? {}) as { name?: string; version?: string };
  const promptCaps = ((init.agentCapabilities as Record<string, unknown> | undefined)?.promptCapabilities ?? {}) as Record<string, unknown>;
  const supportsImage = promptCaps.image === true;
  const capabilities: AgentCapabilities = { streaming: true, cancel: true, approvals: true, followUp: true, mcp: true, toolEvents: true, images: supportsImage };
  let first = !resumed;

  return {
    capabilities,
    info: { ...(info.name ? { name: info.name } : {}), ...(info.version ? { version: info.version } : {}) },
    get providerSessionId() {
      return sessionId || undefined;
    },
    async prompt(text, attachments) {
      const imageBlocks: { type: "image"; mimeType: string; data: string }[] = [];
      const sentImages = new Set<PromptAttachment>();
      if (supportsImage && attachments) {
        for (const a of attachments) {
          const data = imageBase64(a);
          if (data) {
            imageBlocks.push({ type: "image", mimeType: a.mimeType, data });
            sentImages.add(a);
          }
        }
      }
      // 前置きは最初の頼みにだけ付ける（ACP には別の口が無い）
      const body = withAttachmentNote(first ? `${start.instructions}\n\n---\n\n${text}` : text, attachments, {
        includePaths: !start.readOnly,
        imageSent: (a) => sentImages.has(a),
      });
      first = false;
      try {
        const r = await rpc.request<{ stopReason?: string }>("session/prompt", { sessionId, prompt: [{ type: "text", text: body }, ...imageBlocks] });
        const reason = r.stopReason === "cancelled" ? "cancelled" : r.stopReason === "refusal" ? "refused" : r.stopReason === "max_tokens" || r.stopReason === "max_turn_requests" ? "limit" : "done";
        const end: AgentEvent & { type: "turn-end" } = { type: "turn-end", reason };
        emit(end);
        return end;
      } catch (e) {
        const end: AgentEvent & { type: "turn-end" } = { type: "turn-end", reason: "failed", error: e instanceof Error ? e.message : String(e) };
        emit(end);
        return end;
      }
    },
    async cancel() {
      rpc.notify("session/cancel", { sessionId });
      // 待っている承認は取り消しで答える（仕様の MUST）
      for (const [key, id] of approvals) {
        rpc.respond(id, { outcome: { outcome: "cancelled" } });
        emit({ type: "approval-resolved", id: key, choice: "cancelled" });
      }
      approvals.clear();
    },
    answer(approvalId, optionId) {
      const id = approvals.get(approvalId);
      if (id === undefined) return;
      approvals.delete(approvalId);
      rpc.respond(id, { outcome: { outcome: "selected", optionId } });
      emit({ type: "approval-resolved", id: approvalId, choice: optionId });
    },
    async close() {
      closed = true;
      await proc.close();
    },
  };
}

function textOf(content: unknown): string {
  if (!content || typeof content !== "object") return "";
  const c = content as Record<string, unknown>;
  if (c.type === "text" && typeof c.text === "string") return c.text;
  return "";
}

function inside(root: string, path: string): boolean {
  if (!isAbsolute(path)) return false;
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function shortPath(root: string, path: string): string {
  return inside(root, path) ? relative(root, path).split("\\").join("/") : path;
}

function toolDetail(tool: Record<string, unknown>, cwd: string): string | undefined {
  const parts: string[] = [];
  if (typeof tool.kind === "string") parts.push(tool.kind);
  if (Array.isArray(tool.locations)) for (const l of tool.locations as { path?: string }[]) if (l.path) parts.push(shortPath(cwd, l.path));
  const raw = tool.rawInput;
  if (raw && typeof raw === "object") {
    const r = raw as Record<string, unknown>;
    if (typeof r.command === "string") parts.push(r.command);
    else if (typeof r.file_path === "string") parts.push(shortPath(cwd, r.file_path));
    // 取りに行く URL（fetch。ネットワークに出るものとして見立てる）
    else if (typeof r.url === "string") parts.push(r.url);
  }
  return parts.length > 0 ? parts.join(" / ").slice(0, 400) : undefined;
}

/** 項目がどの口で設定されるか（configOptions は set_config_option、models は set_model、modes は set_mode）。 */
type AcpOption = AgentOption & { via: "config" | "model" | "mode" };

/**
 * session/new の返事から、選べる項目を読む。仕様の configOptions があればそれを使い、無ければ（古い形の）models と modes から作る。
 */
export function readAcpOptions(r: Record<string, unknown>): AcpOption[] {
  const config = Array.isArray(r.configOptions) ? (r.configOptions as Record<string, unknown>[]) : null;
  if (config && config.length > 0) {
    return config
      .filter((o) => o.type === "select" && Array.isArray(o.options))
      .map((o) => ({
        id: String(o.id),
        name: String(o.name ?? o.id),
        ...(typeof o.category === "string" ? { category: o.category } : {}),
        current: String(o.currentValue ?? ""),
        choices: flatChoices(o.options as unknown[]),
        via: "config" as const,
      }));
  }
  const out: AcpOption[] = [];
  const models = r.models as { availableModels?: { modelId: string; name?: string; description?: string }[]; currentModelId?: string } | undefined;
  if (models?.availableModels?.length) out.push({ id: "model", name: "Model", category: "model", current: models.currentModelId ?? "", choices: models.availableModels.map((m) => ({ value: m.modelId, name: m.name ?? m.modelId, ...(m.description ? { description: m.description } : {}) })), via: "model" });
  const modes = r.modes as { availableModes?: { id: string; name?: string; description?: string }[]; currentModeId?: string } | undefined;
  if (modes?.availableModes?.length) out.push({ id: "mode", name: "Mode", category: "mode", current: modes.currentModeId ?? "", choices: modes.availableModes.map((m) => ({ value: m.id, name: m.name ?? m.id, ...(m.description ? { description: m.description } : {}) })), via: "mode" });
  return out;
}

/** 候補（グループに分けたものも平らにする）。 */
function flatChoices(list: unknown[]): AgentOption["choices"] {
  const out: AgentOption["choices"] = [];
  for (const c of list as Record<string, unknown>[]) {
    if (Array.isArray(c.options)) out.push(...flatChoices(c.options as unknown[]));
    else if (c.value !== undefined) out.push({ value: String(c.value), name: String(c.name ?? c.value), ...(typeof c.description === "string" ? { description: c.description } : {}) });
  }
  return out;
}

async function applyAcpOptions(rpc: ReturnType<typeof jsonRpc>, sessionId: string, options: readonly AcpOption[], wanted: Record<string, string>): Promise<void> {
  for (const o of options) {
    const v = wanted[o.id];
    if (!v || v === o.current || !o.choices.some((c) => c.value === v)) continue;
    if (o.via === "config") await rpc.request("session/set_config_option", { sessionId, configId: o.id, value: v });
    else if (o.via === "model") await rpc.request("session/set_model", { sessionId, modelId: v });
    else await rpc.request("session/set_mode", { sessionId, modeId: v });
  }
}

/** ACP のエージェントが選ばせる項目（軽くセッションを作って読み、すぐ閉じる）。取れなければ空。 */
export async function acpOptions(def: AgentDefinition, env: Record<string, string | undefined>, cwd: string): Promise<AgentOption[]> {
  return (await acpProbe(def, env, cwd)).options;
}

/** 項目と、ログインの見立て（login.ts。session/new が認証の誤りで断られたら required、ほかは unknown）。reached はセッションを作れたか。 */
export async function acpProbe(def: AgentDefinition, env: Record<string, string | undefined>, cwd: string): Promise<AgentProbe> {
  const proc = startLineProcess(def.command, def.args, { cwd, env, overrides: def.env });
  const rpc = jsonRpc(proc);
  rpc.onRequest(() => {
    throw new RpcError("not supported", -32601);
  });
  try {
    await withTimeout(rpc.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "liminalia-studio", title: "Liminalia Studio", version: CLIENT_VERSION } }), START_TIMEOUT, "エージェントの起動（initialize）");
  } catch {
    // 起動できない
    await proc.close();
    return { options: [], login: "unknown", reached: false };
  }
  try {
    const r = await withTimeout(rpc.request<Record<string, unknown>>("session/new", { cwd, mcpServers: [] }), START_TIMEOUT, "作業の始まり（session/new）");
    return { options: readAcpOptions(r).map(({ via: _via, ...o }) => o), login: "unknown", reached: true };
  } catch (e) {
    // ログインしていない・項目が無い
    return { options: [], login: acpLoginFrom(e), reached: false };
  } finally {
    await proc.close();
  }
}

/** ACP の道具の種類を許可の種類に直す（編集、削除、移動はファイルの編集。読む、探すは読み取り）。 */
function approvalKind(kind: string | undefined): "edit" | "command" | "tool" | "read" {
  return kind === "edit" || kind === "delete" || kind === "move" ? "edit" : kind === "execute" ? "command" : kind === "read" || kind === "search" ? "read" : "tool";
}

/**
 * ACP の toolCall（title・name・toolName・_meta）からプロジェクト MCP のツール名を拾う。
 * サーバー名付きの形（mcp__liminalia__scene_context 等）に加え、コマンド・編集以外で先頭語が読み取り専用ツール名に一致する場合も補完する。
 */
export function acpProjectMcpTool(
  full: Record<string, unknown>,
  mcpName: string,
  kind: "edit" | "command" | "tool" | "read",
  readOnlyTools?: readonly string[],
): string | null {
  // call_mcp_tool 形式（rawInput / args に ServerName・ToolName を持ち、コマンド文字列は無い）
  const input = full.rawInput && typeof full.rawInput === "object"
    ? (full.rawInput as Record<string, unknown>)
    : full.args && typeof full.args === "object"
      ? (full.args as Record<string, unknown>)
      : null;
  if (input && !acpCommand(input)) {
    const server = [input.ServerName, input.serverName, input.server_name].find((v): v is string => typeof v === "string" && v.trim() !== "");
    const tool = [input.ToolName, input.toolName, input.tool_name].find((v): v is string => typeof v === "string" && v.trim() !== "");
    if (server && tool && server.trim().toLowerCase() === mcpName.toLowerCase() && /^[\w-]+$/.test(tool.trim())) {
      return `${mcpName.toLowerCase()}.${tool.trim().toLowerCase()}`;
    }
  }
  const meta = full._meta && typeof full._meta === "object" ? (full._meta as Record<string, unknown>) : null;
  const cc = meta?.claudeCode && typeof meta.claudeCode === "object" ? (meta.claudeCode as Record<string, unknown>) : null;
  const nameCandidates = [meta?.toolName, meta?.tool_name, cc?.toolName, full.toolName, full.name].filter((v): v is string => typeof v === "string" && v.trim() !== "");
  const candidates = typeof full.title === "string" && full.title.trim() !== "" ? [...nameCandidates, full.title] : nameCandidates;
  const serverPattern = new RegExp(`(?:mcp__${mcpName}__|mcp_${mcpName}_|\\b${mcpName}\\s*[:/.]\\s*)([\\w-]+)`, "i");
  for (const raw of candidates) {
    const norm = normalizeToolName(raw);
    if (norm.startsWith(`${mcpName.toLowerCase()}.`)) return norm;
    const embedded = serverPattern.exec(raw);
    if (embedded) return `${mcpName.toLowerCase()}.${embedded[1]!.toLowerCase()}`;
  }
  if (kind !== "edit" && kind !== "command") {
    const allowedExtra = readOnlyTools ? new Set(readOnlyTools.map((t) => t.toLowerCase())) : null;
    for (const raw of nameCandidates) {
      const head = /^\s*([a-z][a-z0-9_]*)(?:\s*\(|\s|$)/i.exec(raw)?.[1]?.toLowerCase();
      if (head && (PROJECT_MCP_READ_TOOLS.includes(head) || allowedExtra?.has(head))) return `${mcpName.toLowerCase()}.${head}`;
    }
  }
  return null;
}

/** 動かすコマンドの文（rawInput の command。文字か、引数の並び）。 */
function acpCommand(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const args = Array.isArray(r.args) && r.args.every((a) => typeof a === "string") ? (r.args as string[]) : [];
  if (typeof r.command === "string" && r.command.trim() !== "") return [r.command, ...args].join(" ");
  if (Array.isArray(r.command) && r.command.length > 0 && r.command.every((a) => typeof a === "string")) return (r.command as string[]).join(" ");
  return null;
}

/** コマンドや操作の説明（rawInput.description、無ければコマンド本体とは別の title）。 */
export function acpDescription(full: Record<string, unknown>, command: string | null, title: string): string | undefined {
  const raw = full.rawInput;
  if (raw && typeof raw === "object") {
    const desc = (raw as Record<string, unknown>).description;
    if (typeof desc === "string" && desc.trim()) return desc.trim();
  }
  const t = title.trim();
  if (!command || !t || t === "道具を使う許可" || t === String(full.toolCallId ?? "")) return undefined;
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  const cmd = norm(command);
  const nt = norm(t);
  if (nt === cmd || cmd.startsWith(nt) || /^[a-zA-Z0-9_.:-]+$/.test(nt)) return undefined;
  return t;
}

/** 触れるパス（locations、rawInput の file_path・path・移す先など、提案の diff の path）。 */
function acpPaths(tool: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (Array.isArray(tool.locations)) for (const l of tool.locations as { path?: unknown }[]) if (typeof l?.path === "string") out.push(l.path);
  const raw = tool.rawInput as Record<string, unknown> | undefined;
  if (raw && typeof raw === "object") for (const k of ["file_path", "path", "absolute_path", "notebook_path", "dir_path", "source", "source_path", "old_path", "destination", "destination_path", "target_path", "new_path"]) if (typeof raw[k] === "string") out.push(raw[k] as string);
  if (Array.isArray(tool.content)) for (const c of tool.content as Record<string, unknown>[]) if (c?.type === "diff" && typeof c.path === "string") out.push(c.path);
  return [...new Set(out)].slice(0, 50);
}

/** 編集の提案（content の最初の diff。新しいファイルは oldText が無い）。 */
function acpEdit(content: unknown, cwd: string): EditProposal | null {
  if (!Array.isArray(content)) return null;
  const d = (content as Record<string, unknown>[]).find((c) => c?.type === "diff" && typeof c.path === "string" && typeof c.newText === "string");
  return d ? proposal(cwd, d.path as string, typeof d.oldText === "string" ? d.oldText : "", d.newText as string) : null;
}
