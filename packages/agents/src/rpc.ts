import type { ChildProcess } from "node:child_process";
import spawn from "cross-spawn";

/**
 * 子プロセスの標準入出力で JSON を一行ずつやり取りする（ACP、Codex App Server、Claude Code の stream-json）。
 * JSON-RPC 2.0 の要求と返事の組み合わせと、相手からの要求（承認など）を受ける口を持つ。
 */

/** 起動したエージェント。開発サーバーが終わるとき（Ctrl+C の process.exit も）に止める（残ると作業コピーを書き続ける）。 */
const children = new Set<ChildProcess>();
let exitHooked = false;
export function trackChild(child: ChildProcess): void {
  children.add(child);
  child.once("close", () => children.delete(child));
  if (exitHooked) return;
  exitHooked = true;
  process.once("exit", () => {
    for (const c of children) c.kill("SIGTERM");
  });
}

export interface LineProcess {
  readonly child: ChildProcess;
  send(message: unknown): void;
  onMessage(listener: (message: Record<string, unknown>) => void): void;
  onExit(listener: (code: number | null, stderr: string) => void): void;
  close(): Promise<void>;
}

/** 出力の終わりの何行かを覚えておく（落ちたときの説明に添える）。 */
const STDERR_KEEP = 40;

export function startLineProcess(command: string, args: readonly string[], o: { cwd: string; env: Record<string, string | undefined> }): LineProcess {
  const child = spawn(command, args, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const listeners: ((m: Record<string, unknown>) => void)[] = [];
  const exits: ((code: number | null, stderr: string) => void)[] = [];
  const stderr: string[] = [];
  let buffer = "";
  let exited = false;
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    buffer += chunk;
    let at: number;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        // JSON でない行（起動の知らせなど）は記録に回す
        stderr.push(line);
        if (stderr.length > STDERR_KEEP) stderr.shift();
        continue;
      }
      if (parsed && typeof parsed === "object") for (const l of listeners) l(parsed as Record<string, unknown>);
    }
  });
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => {
    for (const line of chunk.split(/\r?\n/)) if (line.trim()) stderr.push(line);
    while (stderr.length > STDERR_KEEP) stderr.shift();
  });
  const finish = (code: number | null) => {
    if (exited) return;
    exited = true;
    for (const l of exits) l(code, stderr.join("\n"));
  };
  child.on("close", (code) => finish(code));
  child.on("error", (e) => {
    stderr.push(e.message);
    finish(null);
  });
  // 相手が先に閉じた入力へ書いたときの失敗は、終わりの知らせで扱う
  child.stdin!.on("error", () => undefined);
  trackChild(child);
  return {
    child,
    send(message) {
      if (!exited && child.stdin!.writable) child.stdin!.write(`${JSON.stringify(message)}\n`);
    },
    onMessage(l) {
      listeners.push(l);
    },
    onExit(l) {
      exits.push(l);
    },
    async close() {
      if (exited) return;
      child.stdin!.end();
      const done = new Promise<void>((r) => child.once("close", () => r()));
      const timer = setTimeout(() => child.kill("SIGTERM"), 1500);
      const hard = setTimeout(() => child.kill("SIGKILL"), 5000);
      await done;
      clearTimeout(timer);
      clearTimeout(hard);
    },
  };
}

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

/** JSON-RPC 2.0（要求に id、知らせに id なし）。相手からの要求は onRequest が答える。 */
export interface JsonRpc {
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
  notify(method: string, params?: unknown): void;
  onNotification(listener: (method: string, params: Record<string, unknown>) => void): void;
  /** 相手からの要求に答える。返した値を result、投げたら error にする。 */
  onRequest(handler: (method: string, params: Record<string, unknown>, id: string | number) => Promise<unknown> | unknown): void;
  /** 相手からの要求に、あとで答える（承認のように作者を待つもの）。 */
  respond(id: string | number, result: unknown): void;
  respondError(id: string | number, code: number, message: string): void;
  readonly process: LineProcess;
}

/** 返事を待たない印（onRequest がこれを返したら、あとで respond で答える）。 */
export const LATER = Symbol("later");

export function jsonRpc(proc: LineProcess, o: { jsonrpcField?: boolean } = {}): JsonRpc {
  const withVersion = o.jsonrpcField !== false;
  let next = 1;
  const waiting = new Map<string | number, { resolve(v: unknown): void; reject(e: Error): void; method: string }>();
  const notes: ((method: string, params: Record<string, unknown>) => void)[] = [];
  let handler: ((method: string, params: Record<string, unknown>, id: string | number) => Promise<unknown> | unknown) | null = null;
  const base = () => (withVersion ? { jsonrpc: "2.0" } : {});
  const respond = (id: string | number, result: unknown) => proc.send({ ...base(), id, result });
  const respondError = (id: string | number, code: number, message: string) => proc.send({ ...base(), id, error: { code, message } });
  proc.onMessage((m) => {
    const id = m.id as string | number | undefined;
    const method = typeof m.method === "string" ? m.method : null;
    if (method && id !== undefined && id !== null) {
      const params = (m.params ?? {}) as Record<string, unknown>;
      if (!handler) return respondError(id, -32601, `Method not found: ${method}`);
      Promise.resolve()
        .then(() => handler!(method, params, id))
        .then((result) => {
          if (result !== LATER) respond(id, result ?? null);
        })
        .catch((e: unknown) => respondError(id, e instanceof RpcError && e.code ? e.code : -32603, e instanceof Error ? e.message : String(e)));
      return;
    }
    if (method) {
      for (const l of notes) l(method, (m.params ?? {}) as Record<string, unknown>);
      return;
    }
    if (id !== undefined && id !== null && waiting.has(id)) {
      const w = waiting.get(id)!;
      waiting.delete(id);
      const err = m.error as { message?: string; code?: number; data?: unknown } | undefined;
      if (err) w.reject(new RpcError(err.message ?? `${w.method} failed`, err.code, err.data));
      else w.resolve(m.result);
    }
  });
  let exitError: RpcError | null = null;
  proc.onExit((code, stderr) => {
    const why = new RpcError(`エージェントが終わりました（${code ?? "?"}）${stderr ? `\n${stderr.split("\n").slice(-8).join("\n")}` : ""}`);
    exitError = why;
    for (const w of waiting.values()) w.reject(why);
    waiting.clear();
  });
  return {
    request<T>(method: string, params?: unknown): Promise<T> {
      if (exitError) return Promise.reject(exitError);
      const id = next++;
      return new Promise<T>((resolve, reject) => {
        waiting.set(id, { resolve: resolve as (v: unknown) => void, reject, method });
        proc.send({ ...base(), id, method, ...(params === undefined ? {} : { params }) });
      });
    },
    notify(method, params) {
      proc.send({ ...base(), method, ...(params === undefined ? {} : { params }) });
    },
    onNotification(l) {
      notes.push(l);
    },
    onRequest(h) {
      handler = h;
    },
    respond,
    respondError,
    process: proc,
  };
}

/** 待つ（time ミリ秒たったら止める）。 */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what}が ${Math.round(ms / 1000)} 秒たっても返りません`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/** 作品の MCP のうち、尋ねずに使わせる道具（作業コピーの中を読む・検査する・台本を書く）。 */
export const SAFE_MCP_TOOLS = ["scenario_guide", "command_reference", "list_files", "read_scenario", "write_scenario", "edit_scenario", "check", "check_text", "trace", "reach", "story_map", "line_state", "scene_context", "search", "query", "read_cast", "read_settings", "list_variables", "list_macros", "text_stats", "run_tests", "coverage"];
