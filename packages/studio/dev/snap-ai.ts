// AI の画面を偽のエージェントで動かして撮り、板と見比べるための道具（目で確かめる用）。音は消し、窓は出さない（headless）。
// 前にあった snap-agents.ts（エージェントモードの頃の画面を撮る道具）は、ここへまとめた。配色を替えて撮るときは、手順の中で data-theme を替える（snap-ai-steps.ts）
// 使い方: npx tsx packages/studio/dev/snap-ai.ts <出力フォルダ> [幅] [高さ]（撮る手順は SNAP_STEPS のファイル。既定は snap-ai-steps.ts）
// SNAP_NO_AGENTS=1 でエージェントを一つも置かない。SNAP_AI_OFF=1 で「AI を使う」を切にして開く
// 手順のファイルが setup(root) を持てば、開発サーバーを起こす前に、写したプロジェクトのフォルダを渡して呼ぶ（問題のあるシナリオを置く、定期実行を保存しておく、など）
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";

import { resolve } from "node:path";

const W = resolve(import.meta.dirname, "../../..");
const { findChromium } = await import(`${W}/packages/cli/src/chromium.ts`);
const out = process.argv[2] ?? join(tmpdir(), "snap-ai");
const width = Number(process.argv[3] ?? 1440);
const height = Number(process.argv[4] ?? 900);
mkdirSync(out, { recursive: true });

const work = mkdtempSync(join(tmpdir(), "liminalia-snap-ai-"));
const root = join(work, "game");
cpSync(`${W}/templates/default`, root, { recursive: true });
const FAKE = `${W}/packages/agents/test/fixtures`;
// この機械に入っている本物のエージェントは探さない（偽のエージェントだけを出す。空のフォルダを PATH にする）
const emptyBin = join(work, "bin");
mkdirSync(emptyBin);
if (process.env.SNAP_AI_OFF === "1") {
  mkdirSync(join(root, ".liminalia"), { recursive: true });
  writeFileSync(join(root, ".liminalia", "studio.json"), JSON.stringify({ ai: { enabled: false } }));
}
writeFileSync(join(work, "plan.json"), JSON.stringify([[1, 2, 3].map((n) => ({ name: `r${n}`, kind: "read", title: `素材を読む ${n}` }))]));
writeFileSync(
  join(work, "agents.json"),
  JSON.stringify({
    agents: process.env.SNAP_NO_AGENTS === "1" ? [] : [
      { id: "local:alpha", name: "Alpha", protocol: "acp", command: process.execPath, args: [join(FAKE, "fake-acp.mjs")] },
      { id: "local:consult", name: "Consult", protocol: "acp", command: process.execPath, args: [join(FAKE, "fake-acp-consult.mjs")] },
      // 承認の求めを台本どおりに出す（素材の読み取りを 3 件、同時に求める）、ログインしていない、ローカルコマンド（相談に使えない）
      { id: "local:approve", name: "Approve", protocol: "acp", command: process.execPath, args: [join(FAKE, "fake-acp-approvals.mjs"), join(work, "plan.json")] },
      { id: "local:noauth", name: "NoAuth", protocol: "acp", command: process.execPath, args: [join(FAKE, "fake-acp-noauth.mjs")] },
      { id: "local:cmd", name: "Command", protocol: "cli", command: process.execPath, args: [join(FAKE, "fake-cli.mjs")] },
    ],
  }),
);
const steps = (await import(process.env.SNAP_STEPS ?? "./snap-ai-steps.ts")) as { run(page: Page, shot: (n: string) => Promise<void>): Promise<void>; setup?(root: string): void | Promise<void> };
await steps.setup?.(root);
const server = spawn(process.execPath, [`${W}/packages/cli/bin/lim.mjs`, "studio", root, "--port", "0"], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, LIMINALIA_AGENT_STORE: join(work, "store"), LIMINALIA_AGENT_PATH: emptyBin } });
const url = await new Promise<string>((done, fail) => {
  let s = "";
  server.stdout!.on("data", (c: Buffer) => {
    s += c.toString();
    const m = /Studio: (\S+)/.exec(s);
    if (m) done(m[1]!);
  });
  server.on("exit", (code) => fail(new Error(`lim studio が終わりました（${code}）`)));
});
const browser = await chromium.launch({ executablePath: findChromium()!, args: ["--mute-audio"] });
try {
  const page = await browser.newPage({ viewport: { width, height }, locale: "ja-JP" });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console: ${m.text()}`);
  });
  await page.addInitScript(() => {
    localStorage.setItem("liminalia.studio.tourDone", "1");
  });
  await page.goto(url);
  await page.waitForSelector(".cm-content", { state: "attached" });
  await page.waitForTimeout(1500);
  const shot = async (name: string) => {
    await page.screenshot({ path: join(out, `${name}.png`) });
    console.log(`shot ${name}`);
  };
  await steps.run(page, shot);
  if (errors.length > 0) console.log(`ERRORS:\n${errors.slice(0, 20).join("\n")}`);
} finally {
  await browser.close();
  server.kill();
  rmSync(work, { recursive: true, force: true });
}
