/**
 * キャラクターに聞くの試し（画面なし）。本物のエージェントに登場人物として答えさせ、問いと答えを並べて出す。
 * 開発の確かめ用で、制作画面からは使わない。エージェントは作者のログインのまま動くので、その利用枠を使う。
 *
 *   npx tsx packages/studio/dev/try-character-chat.ts <作品のフォルダ> --who ハル [--at start:58] [--memo メモ] --ask 問い [--ask 問い …] [--agent claude] [--show-prompt]
 */
import { parseArgs } from "node:util";
import { BUILT_IN_AGENTS, startConsult } from "@liminalia/agents";
import { loadProject } from "@liminalia/project";
import { characterBrief, characterInstructions, workspaceCharacterSource } from "../src/server/character/ask.ts";
import { answerLines } from "../src/server/character/prompt.ts";
import { StudioWorkspace } from "../src/server/workspace.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    agent: { type: "string", default: "claude" },
    who: { type: "string" },
    at: { type: "string" },
    memo: { type: "string", default: "" },
    ask: { type: "string", multiple: true, default: [] },
    "show-prompt": { type: "boolean", default: false },
  },
});
const dir = positionals[0];
const who = values.who;
if (!dir || !who) throw new Error("作品のフォルダと --who を渡します");
const def = BUILT_IN_AGENTS.find((a) => a.id === values.agent);
if (!def) throw new Error(`エージェント ${values.agent} がありません`);

const project = loadProject(dir);
const ws = await StudioWorkspace.open(project);
const src = workspaceCharacterSource(ws, () => ({ [who]: values.memo ?? "" }));
const [file, line] = values.at ? values.at.split(":") : [];
const brief = await characterBrief(src, { id: who, speakers: [who], ...(file ? { until: { file, line: Number(line) } } : {}) }, undefined);
if (!brief) throw new Error(`${values.at} に届く道筋が見つかりません`);
const instructions = characterInstructions(brief);
if (values["show-prompt"]) console.log(`${instructions}\n\n======`);
const session = await startConsult(def, { instructions, env: { ...process.env } });
for (const q of values.ask ?? []) {
  const began = Date.now();
  const r = await session.ask(q);
  console.log(`\n作者: ${q}\n（${Math.round((Date.now() - began) / 1000)} 秒、${r.reason}）`);
  for (const l of answerLines(r.text, [who])) console.log(`${who}「${l}」`);
}
await session.close();
process.exit(0);
