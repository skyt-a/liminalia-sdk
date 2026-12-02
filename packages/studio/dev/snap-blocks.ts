/**
 * ブロック表示の DOM の写しと、長いファイルの作り終わりまでの時間を取る（blocks.tsx を Solid に移す前後で比べる）。
 *   npx tsx snap.ts <リポジトリの根> <出力ファイル> <ポート>
 */
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// 引数: <写しを書く置き場所> [ポート]。リポジトリはこのファイルの場所から決める（移す前と後の写しを比べるときは、それぞれの作業ツリーの中のこのファイルを流す）
const root = resolve(import.meta.dirname, "../../..");
const out = resolve(process.argv[2]!);
const port = Number(process.argv[3] ?? 5655);
const { chromium } = await import(join(root, "node_modules/playwright-core/index.mjs"));
const { findChromium } = await import(join(root, "packages/cli/src/chromium.ts"));
const { makeShape } = await import(join(root, "packages/studio/dev/shapes.ts"));
const STUDIO_PAGE = "/__liminalia/studio";

const EXTRA = `
# extra
// 一行の注釈
@if game.looked
　見た。{b 太字}と{i 斜体}、{r 星|ほし}と{br}改行{click}待ち{noclick}。
@elif game.wished
アカリ「願った。{@se chime.wav}」
@else
ソウ「どちらでもない」
@end
@define greet who
　こんにちは。
@end
@jump #dawn
@call #radio
@return
- 外れた行
`;

async function start(project: string, p: number) {
  const server = spawn(process.execPath, [join(root, "packages/cli/bin/lim.mjs"), "studio", project, "--port", String(p)], { stdio: "ignore", env: { ...process.env, LIMINALIA_EXIT_WITH_PARENT: "1" } });
  const url = `http://localhost:${p}${STUDIO_PAGE}`;
  for (let i = 0; ; i++) {
    if (await fetch(url).then((r) => r.ok).catch(() => false)) break;
    if (i > 120) throw new Error("起動しません");
    await new Promise((r) => setTimeout(r, 500));
  }
  return { server, url };
}

const serialize = readFileSync(new URL("./serialize.js", import.meta.url), "utf8");

const sections: string[] = [];
const errors: string[] = [];
const browser = await chromium.launch({ executablePath: findChromium(), args: ["--mute-audio"] });
// 1. ひな形の作品と、足した場面
if (!process.env.LONG_ONLY) {
  const dir = mkdtempSync(join(tmpdir(), "blk-snap-"));
  cpSync(join(root, "templates/default"), dir, { recursive: true });
  writeFileSync(join(dir, "scenario/start.lim"), readFileSync(join(dir, "scenario/start.lim"), "utf8") + EXTRA);
  const { server, url } = await start(dir, port);
  try {
    const page = await browser.newPage({ locale: "ja-JP", viewport: { width: 1440, height: 900 } });
    await page.addInitScript(() => {
      localStorage.setItem("liminalia.studio.tourDone", "1");
      localStorage.setItem("liminalia.studio.blocks", "1");
      localStorage.setItem("liminalia.studio.closedPanels", '["flow"]');
    });
    page.on("pageerror", (e: Error) => errors.push(e.message));
    page.on("console", (m: { type(): string; text(): string }) => m.type() === "error" && !/favicon|404|409|autoplay/i.test(m.text()) && errors.push(m.text()));
    await page.goto(url);
    await page.locator(".blk-line-row").first().waitFor();
    await page.waitForTimeout(2500);
    for (let i = 0; i < 100 && (await page.locator(".blk-pending").count()) > 0; i++) await page.waitForTimeout(100);
    sections.push("== 開いたところ", await page.evaluate(serialize));
    // 選ぶ（2 行目の札、Shift で広げる）
    await page.locator(".blk-line-row[data-from='20']").first().click();
    await page.waitForTimeout(200);
    sections.push("== 20 行を選んだ", await page.evaluate(serialize));
    // 注釈のまとまりを広げる
    await page.locator(".blk-comment-more").first().click();
    await page.waitForTimeout(400);
    sections.push("== 注釈を広げた", await page.evaluate(serialize));
    // 部品を探す
    await page.locator(".blk-search").fill("bg");
    await page.waitForTimeout(300);
    sections.push("== 部品を探した", await page.evaluate(`document.querySelector(".blk-palette").outerHTML`));
    await page.locator(".blk-search").fill("zzzzqqq");
    await page.waitForTimeout(300);
    sections.push("== 当たらない", await page.evaluate(`document.querySelector(".blk-palette-list").outerHTML`));
    await page.locator(".blk-search").fill("");
    // 区切りを開く・詳しい命令
    await page.locator(".blk-sec-sprite .blk-sec-head").click();
    await page.waitForTimeout(200);
    await page.locator(".blk-sec-sprite .blk-advanced").click();
    await page.waitForTimeout(200);
    sections.push("== 区切りを開いた", await page.evaluate(`document.querySelector(".blk-palette-list").outerHTML`));
    // 本文を押して直す（二度押し）
    const text = page.locator(".blk-text-row").first();
    await text.click();
    await page.waitForTimeout(150);
    await text.locator(".blk-text").click();
    await page.waitForTimeout(300);
    sections.push("== 本文を直している", await page.evaluate(`document.querySelector(".blk-list").getAttribute("contenteditable") + "\\n" + document.querySelector(".blk-text-row.is-editing")?.outerHTML`));
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    // @set の札を直す
    const set = page.locator(".blk-cue-row").first();
    await set.click();
    await page.waitForTimeout(150);
    await set.locator(".blk-cue").click();
    await page.waitForTimeout(300);
    sections.push("== 札を直している", await page.evaluate(`document.querySelector(".blk-edit")?.outerHTML ?? "なし"`));
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    // 引いている途中（つまみを押して動かす）
    const grip = (await page.locator(".blk-cue-row[data-from='21'] > .blk-grip").boundingBox())!;
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + 30, grip.y + 80, { steps: 6 });
    await page.waitForTimeout(400);
    sections.push("== 引いている", await page.evaluate(`[document.querySelector(".blk-slot")?.outerHTML, document.querySelector(".blk-ghost")?.className, document.querySelector(".blk-drag-cover")?.outerHTML].join("\\n")`));
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await page.waitForTimeout(300);
    sections.push("== 終わり", await page.evaluate(serialize));
    // 印（ブレークポイント・ブックマーク）と問題の札
    await page.evaluate(`(() => { const ed = window.__liminaliaStudioApp.debug.editor; ed.toggleBreakpoint(23); ed.toggleBookmark(23); ed.toggleBreakpoint(20); ed.toggleBookmark(167); })()`);
    await page.waitForTimeout(600);
    sections.push("== 印", await page.evaluate(`[...document.querySelectorAll(".blk-marks")].map((m) => m.parentElement.getAttribute("data-from") + " " + m.outerHTML).join("\\n")`));
    await page.locator(".blk-mark-problem").first().click();
    await page.waitForTimeout(400);
    sections.push("== 問題の札", await page.evaluate(`document.querySelector(".blk-problem-card")?.outerHTML.replace(/style="[^"]*"/, "") ?? "なし"`));
    await page.locator(".blk-mark-problem").first().click();
    await page.waitForTimeout(300);
    sections.push("== 問題の札を閉じた", await page.evaluate(`String(document.querySelectorAll(".blk-problem-card").length)`));
  } finally {
    server.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}
// 2. 長いファイル: 切り替えの時間と、作り終わるまでの時間
{
  const dir = mkdtempSync(join(tmpdir(), "blk-snap-long-"));
  const info = makeShape("long", dir);
  const { server, url } = await start(dir, port + 1);
  try {
    const page = await browser.newPage({ locale: "ja-JP", viewport: { width: 1440, height: 900 } });
    await page.addInitScript(() => {
      localStorage.setItem("liminalia.studio.tourDone", "1");
      localStorage.setItem("liminalia.studio.blocks", "0");
    });
    page.on("pageerror", (e: Error) => errors.push(e.message));
    page.on("console", (m: { type(): string; text(): string }) => m.type() === "error" && !/favicon|404|409|autoplay/i.test(m.text()) && errors.push(m.text()));
    await page.goto(url);
    await page.waitForSelector(".cm-content");
    const app = <T>(code: string) => page.evaluate(`(async () => { const s = window.__liminaliaStudioApp; const ed = s.debug.editor; ${code} })()`) as Promise<T>;
    await app(`await s.open(${JSON.stringify(info.file)}, 1)`);
    await page.waitForTimeout(2500);
    const times: string[] = [];
    for (let k = 0; k < 3; k++) {
      const r = await app<{ ms: number; fill: number; pending: number; rows: number }>(`
        const t = performance.now(); s.debug.setBlockMode(true); const ms = performance.now() - t;
        const pending = document.querySelectorAll(".blk-pending").length;
        while (document.querySelector(".blk-pending")) await new Promise((r) => setTimeout(r, 20));
        const fill = performance.now() - t;
        const rows = document.querySelectorAll(".blk-line-row").length;
        s.debug.setBlockMode(false);
        await new Promise((r) => setTimeout(r, 300));
        return { ms: Math.round(ms), fill: Math.round(fill), pending, rows };`);
      times.push(JSON.stringify(r));
      if (k === 0) await page.reload(), await page.waitForSelector(".cm-content"), await app(`await s.open(${JSON.stringify(info.file)}, 1)`), await page.waitForTimeout(2000);
    }
    // 一行を書き換えて描き直す時間（ブロック表示のまま）
    const edit = await app<number>(`
      s.debug.setBlockMode(true);
      while (document.querySelector(".blk-pending")) await new Promise((r) => setTimeout(r, 20));
      const v = ed.view; const line = v.state.doc.line(4000);
      const t = performance.now();
      v.dispatch({ changes: { from: line.to, insert: "（足した）" } });
      await new Promise((r) => requestAnimationFrame(() => r(0)));
      return Math.round(performance.now() - t);`);
    times.push(`edit ${edit}`);
    sections.push("== 長いファイル", times.join("\n"));
  } finally {
    server.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}
await browser.close();
sections.push("== 画面のエラー", errors.join("\n"));
writeFileSync(out, sections.join("\n\n"));
console.log("done", out);
