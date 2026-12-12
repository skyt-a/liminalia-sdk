// 偽の ACP エージェント（相談のテスト用）。ファイルは書かず、頼まれた文に合わせて決まった答えを返す。
// - 校閲の頼み（「自己点検」）: 校閲するシナリオ（```lim の囲み）をそのまま返す
// - 「操作: 続きを提案」: 説明と、```lim の囲みの案
// - 「操作: 整合性チェック」: 指摘が二つの JSON
// - 「操作: 演出を提案」: 止められるまで答えない（止められたら、止めたと返す）
// - ほかの相談: 「お答えします」と、頼みの文の長さ
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const chunk = (text) => send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
let turns = 0;
/** 答えずに待っている頼みの id（止められたら、止めたと返す）。 */
let pending = null;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false }, agentInfo: { name: "fake-acp-consult", version: "0.0.1" }, authMethods: [] } });
  if (m.method === "session/new") return send({ id: m.id, result: { sessionId: "s1" } });
  if (m.method === "session/cancel") {
    if (pending !== null) send({ id: pending, result: { stopReason: "cancelled" } });
    pending = null;
    return;
  }
  if (m.method === "session/prompt") {
    turns++;
    const text = m.params.prompt[0].text;
    if (text.includes("これは AI が直前に作った案の、かならず行う自己点検です")) {
      const target = /## 校閲するシナリオ\n```lim\n([\s\S]*?)\n```/.exec(text)?.[1] ?? "";
      chunk(`修正推奨: なし\n\n\`\`\`lim\n${target}\n\`\`\``);
    } else if (text.includes("矛盾の疑いと表記ゆれを JSON で答えてください")) {
      // 定期実行の AI の読み直し: 渡したシナリオの 1 行目に表記ゆれを一つ、存在しない行への指摘を一つ（捨てられる）
      chunk(JSON.stringify({ findings: [{ kind: "variant", file: "start", line: 1, message: "呼び方の揺れ", detail: "「アカリ」と「あかり」が混ざっています" }, { kind: "contradiction", file: "start", line: 99999, message: "行の外" }] }));
    } else if (text.includes("子の仕事の一覧を JSON で答えてください")) {
      // 計画の親: 台本のシーンを四つの仕事に分ける（四つ目は、一つ目と二つ目が終わってから）
      chunk(`分けました。\n\n\`\`\`json\n${JSON.stringify({ shared: "変数 game.seen と #night を共有", jobs: [
        { title: "はじめの地の文", scope: { file: "start", scenes: ["start"] }, prompt: "置換: 古い天文台 => 古い天文台（直した）" },
        { title: "夜のシーン", scope: { file: "start", scenes: ["night"] }, prompt: "置換: 星の天井 => 星の天井（直した）" },
        { title: "外のシーン", scope: { file: "start", scenes: ["outside"] }, prompt: "置換: 夜の風が頬に冷たかった => 夜の風が頬に冷たかった（直した）" },
        { title: "結びの確認", scope: { file: "start", scenes: ["ending"] }, prompt: "置換: 約束です => 約束です（直した）", after: [0, 1] },
      ] })}\n\`\`\``);
    } else if (text.includes("操作: 演出を提案")) {
      pending = m.id;
      return;
    } else if (text.includes("操作: 整合性チェック")) {
      chunk(JSON.stringify({ summary: "二つ見つけました", issues: [{ severity: "warning", line: 23, title: "呼び方", detail: "「天文台」と「観測所」が混ざっています" }, { severity: "info", line: null, title: "時系列", detail: "夕方のはずが、夜の描写があります" }] }));
    } else if (text.includes("操作: 続きを提案")) chunk("息をつかせます。\n\n```lim\nアカリ「……ふう」\n```");
    else chunk(`お答えします。${turns} 回目、頼みの長さは ${text.length} 字です。`);
    return send({ id: m.id, result: { stopReason: "end_turn" } });
  }
});
