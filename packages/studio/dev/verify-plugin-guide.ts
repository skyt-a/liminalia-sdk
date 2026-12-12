/**
 * プラグインのはじめにと公式のプラグインの詳細ページを、lim studio の画面で操作して確かめ、画面を撮る（画面案「プラグインのはじめにと詳細ページ」）。
 *   npx tsx packages/studio/dev/verify-plugin-guide.ts <スクリーンショットの置き場所> [ポート（既定 5371）]
 * 公式のプラグインの一覧は LIMINALIA_PLUGIN_CATALOG（liminalia-plugin のリポジトリのフォルダ）から読む。無ければ隣の ../liminalia-plugin。
 * 見本（examples/lighthouse）を一時フォルダに写し、任意の機能を切った作品（featureProfile: minimal）にして開く（LIMINALIA_VERIFY_PROFILE=full なら既定の作品のまま）。
 * リポジトリの見本は書き換えない。
 * ブラウザは音を切って、画面の外で動かす。結果は一行ずつ「OK」か「NG」で出す（NG でも終了コードは 0）。終わったらサーバーを止める。
 * lim studio はプラグインを変えると自分では開き直せないので、「再起動」を押したあとは道具がサーバーを起こし直して、画面を読み直す。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright-core";
import { findChromium } from "../../cli/src/chromium.ts";
import { STUDIO_PAGE } from "../src/protocol.ts";
import { autoConfirm } from "./confirm-auto.ts";

const shots = resolve(process.argv[2] ?? join(tmpdir(), "liminalia-verify-plugin-guide"));
mkdirSync(shots, { recursive: true });
const port = Number(process.argv[3] ?? 5371);
const EXAMPLE = resolve(import.meta.dirname, "../../../examples/lighthouse");
const LIM = resolve(import.meta.dirname, "../../cli/bin/lim.mjs");
const CATALOG = resolve(process.env.LIMINALIA_PLUGIN_CATALOG ?? join(import.meta.dirname, "../../../../liminalia-plugin"));
if (!existsSync(join(CATALOG, "catalog.json"))) throw new Error(`公式のプラグインの一覧が見つかりません: ${CATALOG}（LIMINALIA_PLUGIN_CATALOG で指定します）`);

const results: string[] = [];
const ok = (name: string, cond: boolean, detail: unknown = "") => {
  const line = `${cond ? "OK  " : "NG  "} ${name}${!cond && detail !== "" ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`;
  results.push(line);
  console.log(line);
};
const errors: string[] = [];

const dir = mkdtempSync(join(tmpdir(), "liminalia-verify-plugin-guide-"));
cpSync(EXAMPLE, dir, { recursive: true, filter: (src) => !/[\\/](dist|\.liminalia)$/.test(src) });
const url = `http://localhost:${port}${STUDIO_PAGE}`;
let server: ChildProcess | null = null;
process.on("exit", () => {
  server?.kill();
  rmSync(dir, { recursive: true, force: true });
});

/** lim studio を起こす（起きていれば止めてから）。 */
async function serve(): Promise<void> {
  if (server) {
    const old = server;
    const gone = new Promise((r) => old.once("exit", r));
    old.kill();
    await gone;
    for (let i = 0; i < 60 && (await fetch(url).then((r) => r.ok).catch(() => false)); i++) await new Promise((r) => setTimeout(r, 250));
  } else if (await fetch(url).then((r) => r.ok).catch(() => false)) throw new Error(`ポート ${port} はほかで使われています。止めてから流してください`);
  server = spawn(process.execPath, [LIM, "studio", dir, "--port", String(port)], {
    stdio: "ignore",
    env: { ...process.env, LIMINALIA_EXIT_WITH_PARENT: "1", LIMINALIA_PLUGIN_CATALOG: CATALOG, LIMINALIA_PLAYER_MUTE: "1", LIMINALIA_BACKGROUND: "1" },
  });
  for (let i = 0; ; i++) {
    if (await fetch(url).then((r) => r.ok).catch(() => false)) break;
    if (i > 120) throw new Error("lim studio が起動しません");
    await new Promise((r) => setTimeout(r, 500));
  }
}

const app = <T>(page: Page, code: string) => page.evaluate(`(async () => { const s = window.__liminaliaStudioApp; ${code} })()`) as Promise<T>;
const shot = (page: Page, name: string) => page.screenshot({ path: join(shots, `${name}.png`) });

await serve();
const browser = await chromium.launch({ executablePath: findChromium(), args: ["--mute-audio", "--autoplay-policy=no-user-gesture-required"] });
const context = await browser.newContext({ locale: "ja-JP", viewport: { width: 1440, height: 900 } });
await context.addInitScript(`localStorage.setItem("liminalia.studio.tourDone", "1");`);
await autoConfirm(context, () => true);
const page = await context.newPage();
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => m.type() === "error" && !/favicon|404|409|autoplay|ERR_FAILED|ERR_CONNECTION_REFUSED|Failed to fetch/i.test(m.text()) && errors.push(m.text()));

/** 画面を開き（読み直し）、組み立て終わるまで待つ。 */
async function load(): Promise<void> {
  // サーバーが戻ると、開いていた画面が自分で読み直すことがある（そのときは、その読み直しを待つ）
  await page.goto(url).catch(async (e: unknown) => {
    if (!String(e).includes("interrupted")) throw e;
    await page.waitForLoadState("load");
  });
  await page.waitForSelector(".cm-content", { state: "attached", timeout: 60000 });
  await page.waitForTimeout(1500);
}

/** プラグインのタブの、公式のプラグインのカード。 */
const card = (name: string) => page.locator(".plg-catalog-card", { has: page.locator("h4", { hasText: name }) }).first();
/** はじめにの段。 */
const step = (title: string) => page.locator(".plg-step", { has: page.locator(".plg-step-title", { hasText: title }) }).first();

/** インストールして、開いたはじめにを確かめ、再起動（サーバーを起こし直して読み直す）して、同じページに戻るかを見る。 */
async function installAndRestart(name: string, id: string, shotName: string): Promise<void> {
  await app(page, 's.setSurface("plugins")');
  await page.locator(".plg-manage").click();
  await card(name).waitFor({ timeout: 20000 });
  await card(name).locator("button.primary").click();
  await page.locator(".plg-guide").waitFor({ timeout: 20000 }).catch(() => undefined);
  ok(`${name}: インストールするとはじめにを開く`, await page.locator(".plg-guide").isVisible());
  ok(`${name}: 1 段目は「再起動して読み込む」で未読み込み`, (await page.locator(".plg-step.now .plg-step-title").textContent()) === "再起動して読み込む" && (await page.locator(".plg-step.now .plg-status.warn").count()) === 1);
  ok(`${name}: 左の欄に「はじめに」と進み具合`, (await page.locator(".plg-side .plg-group", { hasText: name }).locator(".plg-pill").textContent().catch(() => null))?.startsWith("0 /") ?? false);
  await page.waitForTimeout(300);
  await shot(page, shotName);
  // 「再起動」: lim studio は開き直せないので、押したしるしが残ったまま、道具がサーバーを起こし直して読み直す
  await page.locator(".plg-step.now button.primary").click();
  await page.waitForTimeout(800);
  await serve();
  await load();
  ok(`${name}: 再起動のあと、プラグインのタブのはじめにに戻る`, await page.locator(".plg-guide").isVisible().catch(() => false), await app(page, "return document.querySelector('.topbar .tab.on, .topbar-screens.on')?.textContent"));
  ok(`${name}: 再起動のあと、1 段目は読み込み済み`, (await page.locator(".plg-step.done", { hasText: "再起動して読み込む" }).count()) === 1);
  void id;
}

try {
  await load();
  // ---- 一覧と詳細ページ ----
  await app(page, 's.setSurface("plugins")');
  await page.locator(".plg-catalog-card").first().waitFor({ timeout: 20000 });
  ok("公式のプラグインのカードに「詳細」のボタン", (await page.locator(".plg-catalog-card .plg-card-detail-btn").count()) >= 3);
  await card("Live2D").locator(".plg-card-detail-btn").click();
  await page.locator(".plg-detail").waitFor({ timeout: 20000 });
  await page.waitForTimeout(600);
  ok("詳細ページ: 名前と説明とインストール", (await page.locator(".plg-detail-name h2").textContent()) === "Live2D" && (await page.locator(".plg-detail-side button.primary").textContent()) === "インストール");
  ok("詳細ページ: インストールしたあとの手順", (await page.locator(".plg-detail .plg-steps .plg-step").count()) >= 3);
  await shot(page, "detail-live2d");
  await page.locator(".plg-detail").getByRole("button", { name: "公式のプラグイン" }).click();
  ok("詳細ページの「公式のプラグイン」で一覧に戻る", await page.locator(".plg-catalog-card").first().isVisible());

  // ---- Live2D: ファイルを置く型と手で終える段 ----
  await installAndRestart("Live2D", "live2d", "live2d-just-installed");
  await step("Cubism Core を入手する").locator(".plg-done-check input").check();
  await page.waitForTimeout(600);
  ok("Live2D: 「完了にする」で段を終える", (await page.locator(".plg-step.done", { hasText: "Cubism Core を入手する" }).count()) === 1);
  ok("Live2D: 完了の印は .liminalia/plugin-guides.json に書く", existsSync(join(dir, ".liminalia/plugin-guides.json")));
  ok("Live2D: Cubism Core が見つかりません", (await step("Cubism Core を置く").locator(".plg-status").textContent()) === "見つかりません");
  await shot(page, "live2d-guide");
  mkdirSync(join(dir, "assets/others/live2d"), { recursive: true });
  writeFileSync(join(dir, "assets/others/live2d/live2dcubismcore.min.js"), "// 確かめ用\n");
  await step("Cubism Core を置く").getByRole("button", { name: "もう一度確認" }).click();
  await page.waitForTimeout(800);
  ok("Live2D: 置いて「もう一度確認」で完了", (await page.locator(".plg-step.done", { hasText: "Cubism Core を置く" }).count()) === 1);
  await page.locator(".plg-manage").click();
  await page.waitForTimeout(800);
  ok("一覧: インストールしたプラグインに「はじめに」のボタン", (await page.locator(".plg-installed-item", { hasText: "Live2D" }).getByRole("button", { name: /はじめに/ }).count()) === 1);
  await shot(page, "installed-list");
} catch (e) {
  ok("途中で止まった", false, e instanceof Error ? e.stack : String(e));
  await shot(page, "error").catch(() => undefined);
} finally {
  ok("画面にエラーが出ない", errors.length === 0, errors.slice(0, 5));
  await browser.close();
  console.log(`\n${results.filter((r) => r.startsWith("NG")).length} 件の NG。画面は ${shots}`);
  process.exit(0);
}
