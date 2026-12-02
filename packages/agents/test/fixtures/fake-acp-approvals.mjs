// 偽の ACP エージェント（承認の規則のテスト用）。頼まれたら、台本（引数の JSON ファイル、無ければ頼みの文の「承認: <JSON>」）の
// 組ごとに、許可の求めを同時に出し、組のすべての答えを待ってから次の組へ進む。編集の求めを許可されたら、提案の newText を書く。
// 最後に、答えを「answers=名前:選んだもの,…」の返事にして終える。
// 台本の文字列の {{cwd}} は、エージェントの作業フォルダの絶対パスに替わる。
// 台本: [[{ "name": "a", "kind": "read", "title": "…", "locations": ["assets/x.png"], "rawInput": {…}, "content": [...] }, …], …]
import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
let cwd = "";
let nextId = 100;
let callId = 0;
const waiting = new Map();
const rl = createInterface({ input: process.stdin });
const update = (u) => send({ method: "session/update", params: { sessionId: "s1", update: u } });
const abs = (p) => (isAbsolute(p) ? p : join(cwd, p));
rl.on("line", async (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false }, agentInfo: { name: "fake-acp-approvals", version: "0.0.1" }, authMethods: [] } });
  if (m.method === "session/new") {
    cwd = m.params.cwd;
    return send({ id: m.id, result: { sessionId: "s1" } });
  }
  if (m.method === "session/cancel") {
    for (const [, r] of waiting) r({ outcome: { outcome: "cancelled" } });
    return;
  }
  if (m.method === "session/prompt") {
    const text = m.params.prompt[0].text;
    const file = process.argv[2];
    // 台本の中の {{cwd}} は、エージェントの作業フォルダ（作業コピー）の絶対パスに替える（エージェントは cd "<作業フォルダ>" && … のように言うことがある）
    const raw = file ? readFileSync(file, "utf8") : /承認: (.+)$/m.exec(text)?.[1] ?? "[]";
    const plan = JSON.parse(raw.replaceAll("{{cwd}}", JSON.stringify(cwd).slice(1, -1)));
    const answers = [];
    for (const batch of plan) {
      const asks = batch.map((a) => {
        const toolCallId = `t${++callId}`;
        const locations = (a.locations ?? []).map((p) => ({ path: abs(p) }));
        const content = (a.content ?? []).map((c) => (c.type === "diff" ? { ...c, path: abs(c.path) } : c));
        update({ sessionUpdate: "tool_call", toolCallId, title: a.title, kind: a.kind ?? "other", status: "pending", locations, ...(a.rawInput ? { rawInput: a.rawInput } : {}), ...(content.length ? { content } : {}) });
        const id = nextId++;
        send({ id, method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId, title: a.title }, options: a.options ?? [{ optionId: "ok", name: "Allow", kind: "allow_once" }, { optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "no", name: "Reject", kind: "reject_once" }] } });
        return new Promise((r) => waiting.set(id, r)).then((answer) => {
          const picked = answer.outcome?.optionId ?? answer.outcome?.outcome ?? "?";
          answers.push(`${a.name}:${picked}`);
          if (picked !== "no" && picked !== "cancelled") for (const c of content) if (c.type === "diff") writeFileSync(c.path, c.newText);
          update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
          return picked;
        });
      });
      const got = await Promise.all(asks);
      if (got.includes("cancelled")) return send({ id: m.id, result: { stopReason: "cancelled" } });
    }
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `answers=${answers.join(",")}` } });
    return send({ id: m.id, result: { stopReason: "end_turn" } });
  }
  if (m.id !== undefined && waiting.has(m.id)) {
    waiting.get(m.id)(m.result);
    waiting.delete(m.id);
  }
});
