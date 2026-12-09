import { existsSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { AgentDefinition } from "./types.ts";

/**
 * 使えるエージェントの一覧。三つから集める。
 * - 組み込み: 専用のつなぎ方を持つもの（Codex App Server、Claude Code）と、手元のコマンドで ACP を話すもの（ACP Registry の起動の仕方と同じ）
 * - ACP Registry（https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json）: npx・uvx で起動するもの（ダウンロードは npx に任せる）
 * - 作者が足したもの（ローカルの ACP コマンド、CLI）
 * 入っているかは PATH から探して決める（起動して確かめはしない。ログインを求める画面を勝手に出さないため）。
 */

export const ACP_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

/** 組み込み（専用のつなぎ方と、よく使われる ACP のコマンド）。 */
export const BUILT_IN_AGENTS: readonly AgentDefinition[] = [
  { id: "claude", name: "Claude Code", protocol: "claude", command: "claude", args: [], source: "built-in", description: "Claude Code（作者のログインのまま。stream-json）" },
  { id: "codex", name: "Codex", protocol: "codex", command: "codex", args: ["app-server"], source: "built-in", description: "Codex App Server（作者のログインのまま）" },
  { id: "acp:antigravity", name: "Antigravity", protocol: "acp", command: "agy", args: ["acp"], source: "built-in", description: "Google Antigravity（agy acp。作者のログインのまま）" },
  { id: "acp:devin", name: "Devin", protocol: "acp", command: "devin", args: ["acp"], source: "built-in", description: "Devin CLI（devin acp。作者のログインのまま）" },
  { id: "acp:gemini", name: "Gemini CLI", protocol: "acp", command: "gemini", args: ["--acp"], source: "built-in" },
  { id: "acp:qwen-code", name: "Qwen Code", protocol: "acp", command: "qwen", args: ["--acp"], source: "built-in" },
  { id: "acp:opencode", name: "OpenCode", protocol: "acp", command: "opencode", args: ["acp"], source: "built-in" },
  { id: "acp:github-copilot-cli", name: "GitHub Copilot", protocol: "acp", command: "copilot", args: ["--acp"], source: "built-in" },
  { id: "acp:goose", name: "goose", protocol: "acp", command: "goose", args: ["acp"], source: "built-in" },
  { id: "acp:kiro", name: "Kiro CLI", protocol: "acp", command: "kiro-cli", args: ["acp"], source: "built-in" },
  { id: "acp:kilo", name: "Kilo", protocol: "acp", command: "kilo", args: ["acp"], source: "built-in" },
  { id: "acp:cursor", name: "Cursor", protocol: "acp", command: "cursor-agent", args: ["acp"], source: "built-in" },
  { id: "acp:auggie", name: "Auggie CLI", protocol: "acp", command: "auggie", args: ["--acp"], source: "built-in" },
  { id: "acp:claude-agent-acp", name: "Claude Agent（ACP）", protocol: "acp", command: "claude-agent-acp", args: [], source: "built-in" },
  { id: "acp:codex-acp", name: "Codex（ACP）", protocol: "acp", command: "codex-acp", args: [], source: "built-in" },
  { id: "cli:aider", name: "Aider", protocol: "cli", command: "aider", args: ["--yes-always", "--message"], prompt: "argv", source: "built-in" },
];

/** ACP Registry の一件（使う欄だけ）。 */
interface RegistryAgent {
  id: string;
  name: string;
  version?: string;
  description?: string;
  website?: string;
  repository?: string;
  distribution?: { npx?: { package: string; args?: string[]; env?: Record<string, string> }; uvx?: { package: string; args?: string[]; env?: Record<string, string> }; binary?: unknown };
}

/**
 * ACP Registry の中身から、npx・uvx で起動できるものを定義にする（バイナリを落として展開するものは扱わない。
 * 手元に入っていれば組み込みか、作者が足したローカルのコマンドとして使う）。
 */
export function registryAgents(json: unknown): AgentDefinition[] {
  const list = (json && typeof json === "object" && Array.isArray((json as { agents?: unknown }).agents) ? (json as { agents: RegistryAgent[] }).agents : []) as RegistryAgent[];
  const out: AgentDefinition[] = [];
  for (const a of list) {
    if (!a || typeof a.id !== "string" || !/^[\w.-]+$/.test(a.id)) continue;
    const npx = a.distribution?.npx;
    const uvx = a.distribution?.uvx;
    const run = npx ? { command: "npx", args: ["-y", npx.package, ...(npx.args ?? [])], env: npx.env } : uvx ? { command: "uvx", args: [uvx.package, ...(uvx.args ?? [])], env: uvx.env } : null;
    if (!run || !/^[@\w./=:-]+$/.test((npx ?? uvx)!.package)) continue;
    out.push({
      id: `registry:${a.id}`,
      name: a.name,
      protocol: "acp",
      command: run.command,
      args: run.args,
      ...(run.env ? { env: run.env } : {}),
      source: "registry",
      ...(a.description ? { description: a.description } : {}),
      ...(a.website || a.repository ? { homepage: a.website ?? a.repository } : {}),
    });
  }
  return out;
}

/** PATH からコマンドを探す（Windows は .exe、.cmd、.bat も）。 */
export function findOnPath(command: string, path: string, platform: NodeJS.Platform = process.platform, exists: (f: string) => boolean = existsSync): string | null {
  if (isAbsolute(command)) return exists(command) ? command : null;
  const names = platform === "win32" ? [`${command}.exe`, `${command}.cmd`, `${command}.bat`, command] : [command];
  for (const dir of path.split(platform === "win32" ? ";" : delimiter)) {
    if (!dir) continue;
    for (const n of names) {
      const file = join(dir, n);
      if (exists(file)) return file;
    }
  }
  return null;
}

export interface CatalogEntry extends AgentDefinition {
  /** 手元で見つかったコマンドのパス（見つからなければ null）。 */
  found: string | null;
}

/** 一覧を作る（組み込み、作者が足したもの、Registry の順。同じ id は先のものを使う）。 */
export function buildCatalog(o: { path: string; local?: readonly AgentDefinition[]; registry?: readonly AgentDefinition[]; platform?: NodeJS.Platform; exists?: (f: string) => boolean }): CatalogEntry[] {
  const seen = new Set<string>();
  const out: CatalogEntry[] = [];
  // Registry のものは、同じ名前の組み込み・手元のものがあれば出さない（Codex と Codex（npx）が並ばないように）
  const names = new Set([...BUILT_IN_AGENTS, ...(o.local ?? [])].map((d) => normalName(d.name)));
  for (const def of [...BUILT_IN_AGENTS, ...(o.local ?? []), ...(o.registry ?? []).filter((d) => !names.has(normalName(d.name)))]) {
    if (seen.has(def.id)) continue;
    seen.add(def.id);
    // Registry のものは npx・uvx で落として動かすので、手元に入っているとは言わない（npx があっても found は null）
    out.push({ ...def, found: def.source === "registry" ? null : findOnPath(def.command, o.path, o.platform, o.exists) });
  }
  return out;
}

/** 名前を比べる形（大文字と小文字、（ACP）などの添え書き、空白を除く）。 */
function normalName(name: string): string {
  return name.toLowerCase().replace(/[（(][^）)]*[）)]/g, "").replace(/\s+/g, "").replace(/(agent|cli|code)$/, "");
}


/** 作者が足す定義を確かめる（設定のファイルから読むもの）。 */
export function localAgent(raw: unknown): AgentDefinition | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const protocol = r.protocol === "cli" ? "cli" : r.protocol === "acp" ? "acp" : null;
  if (!protocol || typeof r.name !== "string" || typeof r.command !== "string" || r.command.trim() === "") return null;
  const args = Array.isArray(r.args) ? r.args.filter((a): a is string => typeof a === "string") : [];
  const id = typeof r.id === "string" && /^[\w.:-]+$/.test(r.id) ? r.id : `local:${r.name.replace(/[^\w-]+/g, "-").toLowerCase()}`;
  return { id, name: r.name, protocol, command: r.command.trim(), args, ...(protocol === "cli" ? { prompt: r.prompt === "stdin" ? "stdin" : "argv" } : {}), source: "local" };
}
