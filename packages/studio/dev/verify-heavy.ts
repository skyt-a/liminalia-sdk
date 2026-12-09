/**
 * 長い一覧を見える所まで作ること（シーン一覧・変数・チェックの結果・素材）と、フローチャートの描き方を、
 * lim studio の画面で操作して確かめる。
 *   npx tsx packages/studio/dev/verify-heavy.ts <スクリーンショットの置き場所> [ポート（既定 5318）]
 * dev/shapes.ts の many（ファイル 300・変数 3,000・警告 1,500・背景 2,000）を一時フォルダに作って開く。
 * 結果は一行ずつ「ok」か「FAIL」で出す。終わったらサーバーを止める。
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright-core";
import { findChromium } from "../../cli/src/chromium.ts";
import { STUDIO_PAGE } from "../src/protocol.ts";
import { makeShape } from "./shapes.ts";

const shots = resolve(process.argv[2] ?? join(tmpdir(), "liminalia-verify-heavy"));
mkdirSync(shots, { recursive: true });
const port = Number(process.argv[3] ?? 5318);
const url = `http://localhost:${port}${STUDIO_PAGE}`;
const project = mkdtempSync(join(tmpdir(), "liminalia-verify-heavy-"));
const info = makeShape("many", project);

const server = spawn(process.execPath, [resolve(import.meta.dirname, "../../cli/bin/lim.mjs"), "studio", project, "--port", String(port)], { stdio: "ignore", env: { ...process.env, LIMINALIA_EXIT_WITH_PARENT: "1" } });
const failures: string[] = [];
const errors: string[] = [];
const expect = (label: string, ok: boolean, detail: unknown = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok ? "" : ` ${JSON.stringify(detail)}`}`);
  if (!ok) failures.push(label);
};
try {
  for (let i = 0; ; i++) {
    if (await fetch(url).then((r) => r.ok).catch(() => false)) break;
    if (i > 120) throw new Error("lim studio が起動しません");
    await new Promise((r) => setTimeout(r, 500));
  }
  const browser = await chromium.launch({ executablePath: findChromium(), args: ["--mute-audio"] });
  const page = await browser.newPage({ locale: "ja-JP", viewport: { width: 1440, height: 900 } });
  const files = ((await (await fetch(`${url}/api/project`)).json()) as { files: { file: string }[] }).files.map((f) => f.file);
  await page.addInitScript((open: string) => {
    localStorage.setItem("liminalia.studio.tourDone", "1");
    localStorage.setItem("liminalia.studio.tocOpen", open);
  }, JSON.stringify(files));
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && !/favicon|404|409|autoplay/i.test(m.text()) && errors.push(m.text()));
  await page.goto(url);
  await page.waitForSelector(".cm-content");
  const app = <T>(code: string) => page.evaluate(`(async () => { const s = window.__liminaliaStudioApp; const ed = s.debug.editor; ${code} })()`) as Promise<T>;
  await app(`await s.open(${JSON.stringify(info.file)}, 1)`);
  await page.waitForTimeout(2000);

  /** その一覧をいちばん下までスクロールし続け、行の数が増えなくなるまで待つ。 */
  const scrollAll = async (scroller: string, rows: string) => {
    let last = -1;
    for (let i = 0; i < 80; i++) {
      const n = await page.locator(rows).count();
      if (n === last) break;
      last = n;
      await page.locator(scroller).first().evaluate((el) => el.scrollTo(0, el.scrollHeight));
      await page.waitForTimeout(150);
    }
    return page.locator(rows).count();
  };

  // 1. シーン一覧（300 ファイルを開いた状態）
  const tocFirst = await page.locator(".toc-group").count();
  expect("シーン一覧は、はじめは一部だけ作る", tocFirst > 0 && tocFirst < files.length, tocFirst);
  expect("今のファイルのシーンは作ってある", (await page.locator(".scene-row.on").count()) === 1);
  const tocAll = await scrollAll(await scrollContainer(page, ".toc-group"), ".toc-group");
  expect("スクロールすると全部のファイルが出る", tocAll === files.length, { tocAll, files: files.length });
  await page.screenshot({ path: join(shots, "01-toc.png") });

  // 2. 変数・チェック・素材
  for (const [id, , rows, total] of [
    ["variables", ".vars-body, .vars-table", ".vars-row:not(.vars-head)", 3003],
    ["check", ".check-problems", ".check-problems > li:not(.lazy-more)", 1500],
    ["assets", ".assets-grid", ".asset-tile", 2003],
  ] as const) {
    await app(`s.setSurface(${JSON.stringify(id)})`);
    await page.waitForSelector(rows, { timeout: 20000 });
    await page.waitForTimeout(500);
    const first = await page.locator(rows).count();
    expect(`${id}: はじめは一部だけ作る`, first > 0 && first < total, first);
    const scrollerOf = await scrollContainer(page, rows);
    const all = await scrollAll(scrollerOf, rows);
    expect(`${id}: スクロールすると全部出る`, all >= total, { all, total });
    await page.screenshot({ path: join(shots, `02-${id}.png`) });
  }
  // 3. フローチャート: ファイルが 300 あっても上から下に進み、見える範囲だけ描く
  await app(`s.setSurface("map")`);
  await page.waitForSelector(".map-card", { timeout: 60000 });
  await page.waitForTimeout(800);
  const zoomOf = async () => Number(((await page.locator(".map-zoom-value").textContent()) ?? "").replace("%", ""));
  await page.locator(".map-fit").click();
  await page.waitForTimeout(800);
  const fit = await page.locator(".map-scroll").evaluate((scroll) => {
    const frames = [...scroll.querySelectorAll<HTMLElement>(".map-file")];
    return { files: frames.length, sameX: new Set(frames.map((f) => f.style.left)).size === 1, tall: scroll.scrollHeight > scroll.clientHeight };
  });
  expect("フローチャート: 長い作品も同じ列で下に続く", fit.files > 1 && fit.sameX && fit.tall, fit);
  expect("フローチャート: 収まらないときは全体図で場所を示す", await page.locator(".map-mini").isVisible());
  expect("フローチャート: 表示範囲付近のカードだけを作る", (await page.locator(".map-card").count()) < 3000);
  await page.screenshot({ path: join(shots, "04-map.png") });
  // カードを移動して保存し、開き直したときの位置を比べる。
  for (let i = 0; i < 20 && (await zoomOf()) < 100; i++) {
    await page.locator(".map-zoom button").last().click();
    await page.waitForTimeout(150);
  }
  await page.waitForTimeout(500);
  // 欄の中に見えているカードを一枚選ぶ
  const id = await page.evaluate(() => {
    const r = document.querySelector(".map-scroll")!.getBoundingClientRect();
    const inside = [...document.querySelectorAll<HTMLElement>(".map-card")].find((c) => {
      const b = c.getBoundingClientRect();
      return b.left > r.left + 20 && b.top > r.top + 20 && b.right < r.right - 200 && b.bottom < r.bottom - 120;
    });
    return inside?.dataset.id ?? "";
  });
  const card = page.locator(`.map-card[data-id="${id}"]`);
  const box = (await card.boundingBox())!;
  const before = await card.evaluate((el) => ({ x: parseFloat(el.style.left), y: parseFloat(el.style.top) }));
  await page.mouse.move(box.x + 60, box.y + 60);
  await page.mouse.down();
  await page.mouse.move(box.x + 140, box.y + 100, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(800);
  const shown = await card.evaluate((el) => ({ x: parseFloat(el.style.left), y: parseFloat(el.style.top) }));
  const saved = ((await (await fetch(`${url}/api/studio-state`)).json()) as { mapPositions?: Record<string, { x: number; y: number }> }).mapPositions?.[id];
  expect("フローチャート: 動かしたカードは動かした所に出る", Math.abs(shown.x - before.x - 80) <= 2 && Math.abs(shown.y - before.y - 40) <= 2, { before, shown });
  const previousCard = await card.elementHandle();
  await app(`s.setSurface("desk")`);
  await page.locator(".map-scroll").waitFor({ state: "hidden" });
  await app(`s.setSurface("map")`);
  await page.waitForFunction((el) => !el.isConnected, previousCard, { timeout: 60000 });
  const restored = await page.evaluate(
    async ([id, at]) => {
      const scroll = document.querySelector<HTMLElement>(".map-scroll")!;
      const z = Number(document.querySelector(".map-zoom-value")!.textContent!.replace("%", "")) / 100;
      scroll.scrollLeft = at.x * z - scroll.clientWidth / 2;
      scroll.scrollTop = at.y * z - scroll.clientHeight / 2;
      await new Promise((r) => setTimeout(r, 300));
      const el = document.querySelector<HTMLElement>(`.map-card.is-moved[data-id="${CSS.escape(id)}"]`);
      return el ? { x: parseFloat(el.style.left), y: parseFloat(el.style.top) } : null;
    },
    [id, shown] as const,
  );
  expect("フローチャート: 開き直しても保存した位置に出る", !!saved && !!restored && restored.x === shown.x && restored.y === shown.y, { saved, restored, shown });
  expect("画面の誤りが無い", errors.length === 0, errors);
  await browser.close();
} finally {
  server.kill();
  rmSync(project, { recursive: true, force: true });
}
console.log(failures.length === 0 ? "\nすべて ok" : `\n失敗 ${failures.length} 件: ${failures.join(" / ")}`);
process.exit(failures.length === 0 ? 0 : 1);

/** その行を含むスクロールの欄に、目印の属性を付けて、その選び方を返す。 */
async function scrollContainer(page: Page, rows: string): Promise<string> {
  await page.locator(rows).first().evaluate((el) => {
    for (let p = el.parentElement; p; p = p.parentElement) {
      const o = getComputedStyle(p).overflowY;
      if (o === "auto" || o === "scroll") {
        document.querySelectorAll("[data-heavy-scroller]").forEach((x) => x.removeAttribute("data-heavy-scroller"));
        p.setAttribute("data-heavy-scroller", "");
        return;
      }
    }
  });
  return "[data-heavy-scroller]";
}
