import { CLIENT_VERSION } from "../env.ts";
import { jsonRpc, LATER, RpcError, SAFE_MCP_TOOLS, startLineProcess, withTimeout } from "../rpc.ts";
import { approvalLevel } from "../approval.ts";
import { proposal, shortPath, unifiedToPair, type EditProposal } from "./edit-proposal.ts";
import { codexLoginFrom, LOGIN_PROBE_TIMEOUT, type AgentProbe } from "../login.ts";
import { imageBase64, withAttachmentNote } from "../attachments.ts";
import type { AgentCapabilities, AgentDefinition, AgentEvent, AgentOption, AgentSession, ApprovalOption, PromptAttachment, SessionStart } from "../types.ts";

/**
 * Codex App Server（`codex app-server`。stdio の JSON-RPC。jsonrpc の欄は付けない）。製品に組み込むための口
 * （https://developers.openai.com/codex/app-server）。形は `codex app-server generate-ts` の型に合わせる。
 *
 * - initialize（clientInfo）→ initialized の知らせ → thread/start（cwd、sandbox は workspace-write、承認は on-request、
 *   作品の MCP は config の mcp_servers で渡す）→ turn/start
 * - item/agentMessage/delta、item/started・item/completed（コマンド、ファイルの変更、MCP の道具）、turn/completed を出来事に直す
 * - item/commandExecution/requestApproval・item/fileChange/requestApproval は作者に尋ねる
 * - turn/interrupt で止める
 * ログインは Codex 自身の仕組み（ChatGPT のログインか API キー）を使い、ここでは触らない。
 */

const START_TIMEOUT = 60_000;

const APPROVAL_OPTIONS: ApprovalOption[] = [
  { id: "accept", name: "許可", kind: "allow_once" },
  { id: "acceptForSession", name: "この作業の間は許可", kind: "allow_always" },
  { id: "decline", name: "断る", kind: "reject_once" },
];

export async function startCodex(def: AgentDefinition, start: SessionStart): Promise<AgentSession> {
  const proc = startLineProcess(def.command, def.args, { cwd: start.cwd, env: start.env, overrides: def.env });
  const rpc = jsonRpc(proc, { jsonrpcField: false });
  const emit = start.onEvent;
  const approvals = new Map<string, string | number>();
  /** MCP の道具の許可（答えの形が違う）。 */
  const elicitations = new Set<string>();
  /** 動いている途中のコマンドとファイルの変更（item/started の中身。承認の求めに中身が無いときに使う）。 */
  const items = new Map<string, Record<string, unknown>>();
  let approvalCount = 0;
  let closed = false;
  let threadId = "";
  let turnId = "";
  let turnDone: ((e: AgentEvent & { type: "turn-end" }) => void) | null = null;
  proc.onExit((code, stderr) => {
    if (closed) return;
    emit({ type: "log", text: `Codex が終わりました（${code ?? "?"}）${stderr ? `: ${stderr.split("\n").slice(-4).join(" / ")}` : ""}` });
    turnDone?.({ type: "turn-end", reason: "failed", error: "Codex が終わりました" });
  });

  rpc.onRequest((method, params, id) => {
    if (start.readOnly && (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval" || method === "execCommandApproval" || method === "applyPatchApproval")) return { decision: "decline" };
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval" || method === "execCommandApproval" || method === "applyPatchApproval") {
      const key = `a${++approvalCount}`;
      approvals.set(key, id);
      // 規則の照合と見立てに使う中身（コマンドの文、変えるファイル、編集の提案）。求めに無ければ、先に届いた item/started の中身を使う
      const item = typeof params.itemId === "string" ? items.get(params.itemId) : undefined;
      const command = commandText(params.command) ?? commandText(item?.command);
      const file = method.includes("fileChange") || method === "applyPatchApproval";
      const changes = file ? codexChanges(params.fileChanges ?? item?.changes, start.cwd) : [];
      // 許可すると、この作業の間そのフォルダの下へ書けるようになる場所（grantRoot）。触れるパスとして見立てに渡す（外なら作者に尋ねる）
      const grant = file && typeof params.grantRoot === "string" && params.grantRoot.trim() !== "" ? params.grantRoot : null;
      const paths = [...changes.map((c) => c.path), ...(grant ? [grant] : [])];
      const title = file ? "ファイルを書き換える" : command ? `コマンドを動かす: ${command}` : "コマンドを動かす";
      const description = typeof params.reason === "string" && params.reason.trim() ? params.reason.trim() : undefined;
      emit({
        type: "approval",
        id: key,
        title,
        ...(typeof params.reason === "string" ? { detail: params.reason } : {}),
        ...(description ? { description: description.slice(0, 400) } : {}),
        // この作業の間の許可（acceptForSession）は出さない。「この依頼の間は許可」は Studio が規則として覚える
        options: APPROVAL_OPTIONS.filter((o) => o.kind !== "allow_always"),
        kind: file ? "edit" : "command",
        ...(command ? { command } : {}),
        ...(paths.length > 0 ? { paths } : {}),
        ...(changes[0]?.edit ? { edit: changes[0].edit } : {}),
      });
      return LATER;
    }
    if (method === "mcpServer/elicitation/request") {
      if (start.readOnly) {
        // 相談でも、許した MCP の道具だけは使わせる
        const meta = (params._meta ?? {}) as { codex_approval_kind?: string; tool_name?: string };
        const ok = meta.codex_approval_kind === "mcp_tool_call" && start.mcp && params.serverName === start.mcp.name && start.readOnlyMcpTools?.includes(String(meta.tool_name ?? ""));
        return ok ? { action: "accept", content: {}, _meta: null } : { action: "decline", content: null, _meta: null };
      }
      const meta = (params._meta ?? {}) as { codex_approval_kind?: string; tool_name?: string };
      // 作品の MCP の道具を使う許可（Codex は MCP の elicitation で尋ねてくる）。読む・検査・台本を書く道具は尋ねずに通し、ほかは作者に尋ねる
      if (meta.codex_approval_kind === "mcp_tool_call") {
        const tool = String(meta.tool_name ?? "");
        if (start.mcp && params.serverName === start.mcp.name && SAFE_MCP_TOOLS.includes(tool) && approvalLevel(start.options) !== "ask") return { action: "accept", content: {}, _meta: null };
        const key = `a${++approvalCount}`;
        approvals.set(key, id);
        elicitations.add(key);
        emit({ type: "approval", id: key, title: `${String(params.serverName)}: ${tool}`, options: [{ id: "accept", name: "許可", kind: "allow_once" }, { id: "decline", name: "断る", kind: "reject_once" }], kind: "tool", tool: `mcp__${String(params.serverName)}__${tool}` });
        return LATER;
      }
      // 作者に入力を求める形（form）は、今は断る（画面で答える口はまだ無い）
      return { action: "decline", content: null, _meta: null };
    }
    if (method === "item/tool/requestUserInput") {
      // 道具が作者に入力を求めてきたら、今は断る（画面で答える口はまだ無い）
      throw new RpcError("Liminalia Studio はこの頼みに答えられません", -32601);
    }
    throw new RpcError(`Method not found: ${method}`, -32601);
  });

  rpc.onNotification((method, p) => {
    if (method === "item/agentMessage/delta") emit({ type: "message", text: String(p.delta ?? ""), ...(typeof p.itemId === "string" ? { id: p.itemId } : {}) });
    else if (method === "item/reasoning/summaryTextDelta") emit({ type: "thought", text: String(p.delta ?? "") });
    else if (method === "item/started" || method === "item/completed") {
      const item = (p.item ?? {}) as Record<string, unknown>;
      const done = method === "item/completed";
      const status = String(item.status ?? "");
      const failed = /fail|declin|error/i.test(status);
      const s = done ? (failed ? "failed" : "done") : "running";
      // 承認の求めに中身が無いときのために覚える（終わったら忘れる）
      if (typeof item.id === "string" && (item.type === "commandExecution" || item.type === "fileChange")) {
        if (done) items.delete(item.id);
        else items.set(item.id, item);
      }
      if (item.type === "commandExecution") emit({ type: "tool", id: String(item.id), title: String(item.command ?? "コマンド"), kind: "execute", status: s });
      else if (item.type === "fileChange") {
        const changes = (item.changes ?? []) as { path?: string; kind?: unknown }[];
        emit({ type: "tool", id: String(item.id), title: "ファイルを書き換える", kind: "edit", status: s, detail: changes.map((c) => c.path ?? "").filter(Boolean).join(", ") });
      } else if (item.type === "mcpToolCall") emit({ type: "tool", id: String(item.id), title: `${String(item.server)}: ${String(item.tool)}`, kind: "mcp", status: s });
      else if (item.type === "agentMessage" && done) emit({ type: "message", text: "", id: String(item.id), done: true });
    } else if (method === "turn/started") {
      const turn = (p.turn ?? {}) as { id?: string };
      if (turn.id) turnId = turn.id;
    } else if (method === "turn/completed") {
      const turn = (p.turn ?? {}) as { status?: string; error?: { message?: string } | null };
      const reason = turn.status === "interrupted" ? "cancelled" : turn.status === "failed" ? "failed" : "done";
      const end: AgentEvent & { type: "turn-end" } = { type: "turn-end", reason, ...(turn.error?.message ? { error: turn.error.message } : {}) };
      emit(end);
      turnDone?.(end);
      turnDone = null;
    } else if (method === "turn/plan/updated") {
      const plan = (p.plan ?? []) as { step?: string; status?: string }[];
      emit({ type: "plan", entries: plan.map((e) => ({ text: String(e.step ?? ""), status: String(e.status ?? "") })) });
    } else if (method === "error") emit({ type: "log", text: String((p.error as { message?: string } | undefined)?.message ?? JSON.stringify(p)).slice(0, 400) });
  });

  let info: { name?: string; version?: string } = {};
  try {
    const init = await withTimeout(rpc.request<{ userAgent?: string }>("initialize", { clientInfo: { name: "liminalia_studio", title: "Liminalia Studio", version: CLIENT_VERSION }, capabilities: null }), START_TIMEOUT, "Codex の起動（initialize）");
    rpc.notify("initialized");
    if (init.userAgent) info = { name: "Codex", version: init.userAgent };
    const config: Record<string, unknown> = {};
    if (start.mcp) config[`mcp_servers.${start.mcp.name}`] = { command: start.mcp.command, args: start.mcp.args, env: start.mcp.env };
    const threadParams = {
      cwd: start.cwd,
      sandbox: start.readOnly ? "read-only" : "workspace-write",
      // 「毎回尋ねる」は untrusted（作業コピーの中の編集も尋ねる）。ほかは on-request（「すべて任せる」は作業の側で答える）
      approvalPolicy: approvalLevel(start.options) === "ask" ? "untrusted" : "on-request",
      ...(start.options?.model ? { model: start.options.model } : {}),
      ...(start.options?.serviceTier ? { serviceTier: start.options.serviceTier } : {}),
      developerInstructions: start.instructions,
      serviceName: "liminalia_studio",
      ...(Object.keys(config).length > 0 ? { config } : {}),
    };
    const openThread = start.resumeSessionId
      ? rpc
          .request<{ thread: { id: string } }>("thread/resume", { threadId: start.resumeSessionId, ...threadParams })
          .catch(() => {
            // 前のスレッドが再開できないときは新規スレッドで始める
            return rpc.request<{ thread: { id: string } }>("thread/start", threadParams);
          })
      : rpc.request<{ thread: { id: string } }>("thread/start", threadParams);
    const started = await withTimeout(
      openThread,
      START_TIMEOUT,
      "作業の始まり（thread/start）",
    );
    threadId = started.thread.id;
  } catch (e) {
    closed = true;
    await proc.close();
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(/auth|login|unauthor/i.test(msg) ? `Codex にログインしていません。ターミナルで codex login を実行してください（${msg}）` : msg);
  }

  const capabilities: AgentCapabilities = { streaming: true, cancel: true, approvals: true, followUp: true, mcp: true, toolEvents: true, images: true };
  return {
    capabilities,
    info,
    get providerSessionId() {
      return threadId || undefined;
    },
    prompt(text, attachments) {
      const imageInputs: ({ type: "localImage"; path: string } | { type: "image"; url: string })[] = [];
      const sentImages = new Set<PromptAttachment>();
      if (attachments) {
        for (const a of attachments) {
          if (a.kind !== "image") continue;
          if (a.path) {
            imageInputs.push({ type: "localImage", path: a.path });
            sentImages.add(a);
          } else {
            const data = imageBase64(a);
            if (data) {
              imageInputs.push({ type: "image", url: `data:${a.mimeType};base64,${data}` });
              sentImages.add(a);
            }
          }
        }
      }
      const body = withAttachmentNote(text, attachments, { includePaths: !start.readOnly, imageSent: (a) => sentImages.has(a) });
      return new Promise((resolve) => {
        turnDone = resolve;
        rpc
          .request<{ turn: { id: string } }>("turn/start", { threadId, input: [{ type: "text", text: body, text_elements: [] }, ...imageInputs], ...(start.options?.effort ? { effort: start.options.effort } : {}) })
          .then((r) => {
            turnId = r.turn.id;
          })
          .catch((e: unknown) => {
            const end: AgentEvent & { type: "turn-end" } = { type: "turn-end", reason: "failed", error: e instanceof Error ? e.message : String(e) };
            emit(end);
            turnDone = null;
            resolve(end);
          });
      });
    },
    async cancel() {
      for (const [key, id] of approvals) {
        rpc.respond(id, elicitations.has(key) ? { action: "cancel", content: null, _meta: null } : { decision: "cancel" });
        emit({ type: "approval-resolved", id: key, choice: "cancel" });
      }
      approvals.clear();
      // 止められなくても（もう終わっていた）、終わりの知らせで扱う
      if (turnId) await rpc.request("turn/interrupt", { threadId, turnId }).catch(() => undefined);
    },
    answer(approvalId, optionId) {
      const id = approvals.get(approvalId);
      if (id === undefined) return;
      approvals.delete(approvalId);
      if (elicitations.delete(approvalId)) rpc.respond(id, { action: optionId === "accept" || optionId === "acceptForSession" ? "accept" : "decline", content: optionId.startsWith("accept") ? {} : null, _meta: null });
      else rpc.respond(id, { decision: optionId });
      emit({ type: "approval-resolved", id: approvalId, choice: optionId });
    },
    async close() {
      closed = true;
      await proc.close();
    },
  };
}

type RawModel = { id: string; displayName?: string; description?: string; isDefault?: boolean; hidden?: boolean; supportedReasoningEfforts?: (string | { reasoningEffort?: string; description?: string })[]; defaultReasoningEffort?: string; serviceTiers?: (string | { id?: string; name?: string; description?: string })[]; defaultServiceTier?: string | null };

/** Codex のモデルの一覧から、選ばせる項目（モデル、モデルごとの深さ、速さの段階）を作る。 */
export function codexOptionsFrom(models: readonly RawModel[]): AgentOption[] {
  const shown = models.filter((m) => !m.hidden);
  if (shown.length === 0) return [];
  const def = shown.find((m) => m.isDefault) ?? shown[0]!;
  const effortsOf = (m: RawModel) => (m.supportedReasoningEfforts ?? []).map((e) => (typeof e === "string" ? e : String(e.reasoningEffort ?? ""))).filter(Boolean).map((e) => ({ value: e, name: e }));
  const tiersOf = (m: RawModel) => (m.serviceTiers ?? []).map((t) => (typeof t === "string" ? { value: t, name: t } : { value: String(t.id ?? ""), name: String(t.name ?? t.id ?? "") })).filter((t) => t.value);
  const out: AgentOption[] = [{ id: "model", name: "Model", category: "model", current: def.id, choices: shown.map((m) => ({ value: m.id, name: m.displayName ?? m.id, ...(m.description ? { description: m.description } : {}) })) }];
  if (shown.some((m) => effortsOf(m).length > 0))
    out.push({ id: "effort", name: "Effort", category: "model_config", current: def.defaultReasoningEffort ?? "", choices: effortsOf(def), dependsOn: { option: "model", choices: Object.fromEntries(shown.map((m) => [m.id, effortsOf(m)])), current: Object.fromEntries(shown.map((m) => [m.id, m.defaultReasoningEffort ?? ""])) } });
  if (shown.some((m) => tiersOf(m).length > 0))
    out.push({ id: "serviceTier", name: "Speed", category: "model_config", current: def.defaultServiceTier ?? "", choices: tiersOf(def), dependsOn: { option: "model", choices: Object.fromEntries(shown.map((m) => [m.id, tiersOf(m)])), current: Object.fromEntries(shown.map((m) => [m.id, m.defaultServiceTier ?? ""])) } });
  return out;
}

/** コマンドの文（文字か、引数の並び。並びは空白を含む引数を引用してつなぐ）。 */
function commandText(v: unknown): string | null {
  if (typeof v === "string" && v.trim() !== "") return v;
  if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string")) return (v as string[]).map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(" ");
  return null;
}

/**
 * ファイルの変更（v2 の item の changes: [{ path, kind, diff }]、前の版の fileChanges: { パス: { add | delete | update } } か { type, content, unified_diff }）
 * から、変えるパスと編集の提案を作る。読めない形は外す。
 */
function codexChanges(raw: unknown, cwd: string): { path: string; edit?: EditProposal }[] {
  const out: { path: string; edit?: EditProposal }[] = [];
  const one = (path: string, c: Record<string, unknown>) => {
    const kind = (typeof c.kind === "object" && c.kind ? (c.kind as { type?: unknown }).type : c.kind ?? c.type) as unknown;
    const add = (c.add ?? null) as { content?: unknown } | null;
    const update = (c.update ?? null) as { unified_diff?: unknown } | null;
    const content = typeof c.content === "string" ? c.content : typeof add?.content === "string" ? add.content : null;
    const diff = typeof c.diff === "string" ? c.diff : typeof c.unified_diff === "string" ? c.unified_diff : typeof update?.unified_diff === "string" ? update.unified_diff : null;
    let edit: EditProposal | null = null;
    if ((kind === "add" || add) && content !== null) edit = proposal(cwd, path, "", content);
    else if (kind === "delete" && content !== null) edit = proposal(cwd, path, content, "");
    else if (diff !== null) {
      const pair = unifiedToPair(diff);
      edit = proposal(cwd, path, pair.before, pair.after);
    }
    out.push({ path: shortPath(cwd, path), ...(edit ? { edit } : {}) });
  };
  if (Array.isArray(raw)) for (const c of raw as Record<string, unknown>[]) if (c && typeof c.path === "string") one(c.path, c);
  if (raw && typeof raw === "object" && !Array.isArray(raw)) for (const [path, c] of Object.entries(raw as Record<string, unknown>)) if (c && typeof c === "object") one(path, c as Record<string, unknown>);
  return out;
}

/** Codex が選ばせる項目（model/list）。取れなければ空。 */
export async function codexOptions(command: string, env: Record<string, string | undefined>, cwd: string): Promise<AgentOption[]> {
  return (await codexProbe(command, env, cwd)).options;
}

/** 項目（model/list）と、ログインの見立て（account/read。login.ts）。account/read は短く待ち、返らなければ unknown。 */
export async function codexProbe(command: string, env: Record<string, string | undefined>, cwd: string): Promise<AgentProbe> {
  const proc = startLineProcess(command, ["app-server"], { cwd, env });
  const rpc = jsonRpc(proc, { jsonrpcField: false });
  try {
    await withTimeout(rpc.request("initialize", { clientInfo: { name: "liminalia_studio", title: "Liminalia Studio", version: CLIENT_VERSION }, capabilities: null }), 15_000, "Codex の起動");
    rpc.notify("initialized");
    const [models, account] = await Promise.all([
      // 一覧を取れなければ選ばせない（既定のモデルで動く）
      withTimeout(rpc.request<{ data: RawModel[] }>("model/list", {}), 15_000, "モデルの一覧").then((r) => codexOptionsFrom(r.data), () => null),
      // 答えない・形が違う版は見立てない
      withTimeout(rpc.request<unknown>("account/read", { refreshToken: false }), LOGIN_PROBE_TIMEOUT, "アカウントの確認").then(codexLoginFrom, () => "unknown" as const),
    ]);
    return { options: models ?? [], login: account, reached: models !== null };
  } catch {
    // 起動できない
    return { options: [], login: "unknown", reached: false };
  } finally {
    await proc.close();
  }
}
