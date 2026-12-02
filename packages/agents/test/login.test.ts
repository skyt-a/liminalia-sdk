import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { RpcError } from "../src/rpc.ts";
import { acpLoginFrom, agentProbe, codexLoginFrom, type AgentDefinition } from "../src/index.ts";

/** ログインの見立て（決定的な信号があるときだけ required か ok。ほかは unknown）。 */

const FIX = resolve(import.meta.dirname, "fixtures");
const node = process.execPath;
const work = mkdtempSync(join(tmpdir(), "liminalia-login-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe("見立ての規則", () => {
  it("ACP: session/new の認証の誤り（-32000 か、認証を示すメッセージ）だけを required にする", () => {
    expect(acpLoginFrom(new RpcError("Authentication required", -32000))).toBe("required");
    expect(acpLoginFrom(new RpcError("auth_required", -32603))).toBe("required");
    expect(acpLoginFrom(new RpcError("Please login first"))).toBe("required");
    expect(acpLoginFrom(new RpcError("Internal error", -32603))).toBe("unknown");
    // 認証でない文は、author などの言葉に当たっても、required にしない
    for (const m of ["Failed to load author metadata", "co-author trailer missing", "Authorship info unavailable", "catalog of authors"]) expect(acpLoginFrom(new RpcError(m, -32603)), m).toBe("unknown");
    for (const m of ["authentication_required", "Unauthorized", "Not logged in", "Sign in to continue", "authorization required"]) expect(acpLoginFrom(new RpcError(m, -32603)), m).toBe("required");
    // 時間切れや起動の失敗は、認証かどうか分からない
    expect(acpLoginFrom(new Error("作業の始まり（session/new）が 60 秒たっても返りません"))).toBe("unknown");
    expect(acpLoginFrom(undefined)).toBe("unknown");
  });

  it("Codex: account があれば ok、account が null で認証が要れば required、ほかの形は unknown", () => {
    expect(codexLoginFrom({ account: { type: "chatgpt", email: null, planType: "plus", workspaceName: null }, userId: "u", requiresOpenaiAuth: true })).toBe("ok");
    expect(codexLoginFrom({ account: { type: "apiKey" }, userId: null, requiresOpenaiAuth: true })).toBe("ok");
    expect(codexLoginFrom({ account: null, userId: null, requiresOpenaiAuth: true })).toBe("required");
    // 認証の要らない提供元（自前のモデルなど）は、ログインが要るとは言えない
    expect(codexLoginFrom({ account: null, userId: null, requiresOpenaiAuth: false })).toBe("unknown");
    expect(codexLoginFrom({ status: "x" })).toBe("unknown");
    expect(codexLoginFrom({ account: "x" })).toBe("unknown");
    expect(codexLoginFrom(null)).toBe("unknown");
  });
});

/** codex app-server の代わり（command に app-server を付けて起動するので、偽の Codex を起こす小さなスクリプトにする）。 */
function fakeCodex(mode: string): AgentDefinition {
  const bin = join(work, `codex-${mode}`);
  writeFileSync(bin, `#!/bin/sh\nFAKE_CODEX_ACCOUNT=${mode} exec "${node}" "${join(FIX, "fake-codex-account.mjs")}" "$@"\n`);
  chmodSync(bin, 0o755);
  return { id: "codex", name: "Codex", protocol: "codex", command: bin, args: ["app-server"], source: "built-in" };
}

describe.skipIf(process.platform === "win32")("問い合わせ", { timeout: 30_000 }, () => {
  it("ACP: session/new が -32000 で断られると required、項目は承認の設定だけ、覚えない", async () => {
    const p = await agentProbe({ id: "acp:noauth", name: "noauth", protocol: "acp", command: node, args: [join(FIX, "fake-acp-noauth.mjs")], source: "local" }, process.env, work);
    expect(p.login).toBe("required");
    expect(p.reached).toBe(false);
    expect(p.options.map((o) => o.id)).toEqual(["approvals"]);
  });

  it("ACP: セッションを作れても ok とは言わない（unknown）", async () => {
    const p = await agentProbe({ id: "acp:fake", name: "fake", protocol: "acp", command: node, args: [join(FIX, "fake-acp.mjs")], source: "local" }, process.env, work);
    expect(p.login).toBe("unknown");
    expect(p.reached).toBe(true);
  });

  it("Codex: account/read の答えで ok、required、unknown を決め、項目も読む", async () => {
    const ok = await agentProbe(fakeCodex("chatgpt"), process.env, work);
    expect(ok.login).toBe("ok");
    expect(ok.reached).toBe(true);
    expect(ok.options.map((o) => o.id)).toEqual(["model", "effort", "approvals"]);
    expect((await agentProbe(fakeCodex("none"), process.env, work)).login).toBe("required");
    expect((await agentProbe(fakeCodex("odd"), process.env, work)).login).toBe("unknown");
  });

  it("Codex: account/read に答えなければ、短く待って unknown にする（項目は読める）", async () => {
    const started = Date.now();
    const p = await agentProbe(fakeCodex("silent"), process.env, work);
    expect(p.login).toBe("unknown");
    expect(p.options.map((o) => o.id)).toContain("model");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("Claude Code と CLI は起動せず unknown", async () => {
    const claude = await agentProbe({ id: "claude", name: "Claude Code", protocol: "claude", command: join(work, "no-such-claude"), args: [], source: "built-in" }, process.env, work);
    expect(claude.login).toBe("unknown");
    expect(claude.reached).toBe(true);
    const cli = await agentProbe({ id: "cli:x", name: "x", protocol: "cli", command: join(work, "no-such-cli"), args: [], source: "local" }, process.env, work);
    expect(cli).toEqual({ options: [], login: "unknown", reached: true });
  });

  it("起動できないエージェントは unknown で、覚えない", async () => {
    const p = await agentProbe({ id: "acp:none", name: "none", protocol: "acp", command: join(work, "no-such-agent"), args: [], source: "local" }, process.env, work);
    expect(p.login).toBe("unknown");
    expect(p.reached).toBe(false);
  });
});
