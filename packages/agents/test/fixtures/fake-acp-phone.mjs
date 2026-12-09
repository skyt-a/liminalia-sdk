// 偽の ACP エージェント（テスト用。求める許可の種類を、頼みの文で決める）。頼まれたら、その種類の許可を求め、許されたときだけ作業コピーを書く。
// 頼みの文の指定:
//   「種類: edit」「種類: read」「種類: execute」「種類: fetch」「種類: other」など 求める許可の種類（ACP の道具の種類。既定は edit）
//   「選択肢: always」 以後は尋ねない許可（allow_always）の選択肢も出す
//   「足す: 一行」 シナリオの終わりに足す行（既定の書き先は scenario/start.lim）
//   「ファイル: 名前」 足す先のシナリオ（scenario/名前.lim）。同じ元から作った案が、同じ所に足してぶつかるのを避けるために使う
//   「設定も」 liminalia.json の題名も書き換える（シナリオのほかのファイルの変更）
//   「パス: 場所」 触るファイル（locations）。何度でも書ける。相対は作業コピーからの相対、「/」から始まれば、その絶対パス。
//     省くと、edit は scenario/start.lim、read と search は assets/backgrounds/morning.png、そのほかは無し
//   「場所なし」 触るファイルを伝えない（locations を付けない）
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
let cwd = "";
let nextId = 100;
const waiting = new Map();
const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false }, agentInfo: { name: "fake-acp-approvals", version: "0.0.1" }, authMethods: [] } });
  if (m.method === "session/new") {
    cwd = m.params.cwd;
    return send({ id: m.id, result: { sessionId: "s1" } });
  }
  if (m.method === "session/cancel") return;
  if (m.method === "session/prompt") {
    const text = m.params.prompt[0].text;
    const kind = /種類: (\w+)/.exec(text)?.[1] ?? "edit";
    const title = kind === "execute" ? "node -v" : kind === "read" ? "assets/backgrounds/morning.png を読む" : "scenario/start.lim に書く";
    // 触るファイル（locations）。指定が無ければ、種類に合う既定の場所
    const given = [...text.matchAll(/パス: (\S+)/g)].map((m) => m[1]);
    const fallback = kind === "edit" || kind === "delete" || kind === "move" ? ["scenario/start.lim"] : kind === "read" || kind === "search" ? ["assets/backgrounds/morning.png"] : [];
    const places = /場所なし/.test(text) ? [] : (given.length > 0 ? given : fallback).map((p) => (p.startsWith("/") ? p : join(cwd, p)));
    const locations = places.length > 0 ? { locations: places.map((path) => ({ path })) } : {};
    const options = [
      { optionId: "ok", name: "Allow", kind: "allow_once" },
      ...(/選択肢: always/.test(text) ? [{ optionId: "always", name: "Allow always", kind: "allow_always" }] : []),
      { optionId: "no", name: "Reject", kind: "reject_once" },
    ];
    send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "t1", title, kind, status: "pending", ...locations } } });
    const id = nextId++;
    // 触るファイルは、許可の求めには付けず、前の tool_call で伝える（アダプターが覚えておく）
    send({ id, method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "t1", title }, options } });
    const answer = await new Promise((r) => waiting.set(id, r));
    if (answer.outcome?.outcome === "cancelled") return send({ id: m.id, result: { stopReason: "cancelled" } });
    if (answer.outcome?.optionId === "ok" || answer.outcome?.optionId === "always") {
      const add = /足す: (.+)$/m.exec(text)?.[1];
      const file = /ファイル: (\w+)/.exec(text)?.[1] ?? "start";
      if (add) appendFileSync(join(cwd, `scenario/${file}.lim`), `\n${add}\n`);
      if (/設定も/.test(text)) {
        const path = join(cwd, "liminalia.json");
        writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), title: "スマホで反映してはいけない題名" }, null, 2));
      }
    }
    send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } } });
    send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "終わりました" } } } });
    return send({ id: m.id, result: { stopReason: "end_turn" } });
  }
  if (m.id !== undefined && waiting.has(m.id)) {
    waiting.get(m.id)(m.result);
    waiting.delete(m.id);
  }
});
