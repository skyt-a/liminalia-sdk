// 偽の Codex App Server（テスト用。jsonrpc の欄なし）。model/list と account/read だけに答える。
// FAKE_CODEX_ACCOUNT: chatgpt（ログイン済み）、none（ログインしていない）、odd（知らない形）、silent（答えない）
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const mode = process.env.FAKE_CODEX_ACCOUNT ?? "chatgpt";
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ id: m.id, result: { userAgent: "fake-codex/0.1" } });
  if (m.method === "initialized") return;
  if (m.method === "model/list") return send({ id: m.id, result: { data: [{ id: "m1", displayName: "M1", isDefault: true, supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "low" }] } });
  if (m.method === "account/read") {
    if (mode === "silent") return;
    if (mode === "none") return send({ id: m.id, result: { account: null, userId: null, requiresOpenaiAuth: true } });
    if (mode === "odd") return send({ id: m.id, result: { status: "unknown" } });
    return send({ id: m.id, result: { account: { type: "chatgpt", email: null, planType: "plus", workspaceName: null }, userId: "u1", requiresOpenaiAuth: true } });
  }
  if (m.id !== undefined) return send({ id: m.id, error: { code: -32601, message: "Method not found" } });
});
