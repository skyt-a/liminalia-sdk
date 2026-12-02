import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { findChromium } from "../../cli/src/chromium.ts";

/**
 * 公式プラグイン「AI 相談」（パッケージ liminalia-ai）を入れた作品と入れない作品で、右の欄に「AI 相談」が二つ出ないことを、lim studio の画面で確かめる
 * （互換の手当て。docs/design/ai-mode.md 第 2 章 3、model/legacy-ai-plugin.ts）。プラグインは偽物（本物のコードは持ち込まない）。
 * 偽のプラグインが読み込まれて動くことは、本体の AI を切にしたときに欄が出ることで確かめる（出なければ、読み込めていないだけの偽の合格になる）。
 * 本体の AI が右の欄に自分の「AI 相談」を足したあとも合うよう、数えるのは「見出しが AI 相談の欄が二つ以下」と、偽のプラグインの欄（data-pane）が出ているか。
 * Chrome が要るので、LIMINALIA_E2E_BROWSER=1 のときだけ動かす。
 */
const TEMPLATE = resolve(import.meta.dirname, "../../../templates/default");
const LIM = resolve(import.meta.dirname, "../../cli/bin/lim.mjs");

/** 作品の中に、公式プラグインと同じパッケージ名の偽のプラグイン（欄 ai-consult と操作を足すだけ）を置く。 */
function fakeOfficialPlugin(root: string): void {
  const folder = join(root, "plugins", "ai");
  mkdirSync(join(folder, "src"), { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "liminalia-ai", version: "0.3.0", type: "module", exports: { "./studio": "./src/studio.ts" }, liminalia: { api: 8, enables: ["studio:ai"] } }));
  writeFileSync(
    join(folder, "src/studio.ts"),
    `export default {
  name: "ai",
  panes: [{ id: "ai-consult", title: "AI 相談", mount(el) { el.dataset.fake = "mounted"; el.textContent = "偽の相談欄"; } }],
  commands: [{ id: "ai-proofread", title: "AI: 校閲", run(ctx) { ctx.notify("偽の操作"); } }],
};\n`,
  );
  const path = join(root, "liminalia.json");
  const config = JSON.parse(readFileSync(path, "utf8")) as object;
  writeFileSync(path, JSON.stringify({ ...config, plugins: ["./plugins/ai"] }));
}

describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("旧プラグイン「AI 相談」の相談欄と本体の AI（ブラウザ）", { timeout: 240_000 }, () => {
  let work: string;
  const roots = { plain: "", fake: "" };
  const servers: ChildProcess[] = [];
  const urls = { plain: "", fake: "" };
  let browser: Browser;

  async function serve(root: string): Promise<string> {
    const server = spawn(process.execPath, [LIM, "studio", root, "--port", "0"], {
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, LIMINALIA_AGENT_STORE: join(work, "store"), LIMINALIA_EXIT_WITH_PARENT: "1" },
    });
    servers.push(server);
    return new Promise<string>((done, fail) => {
      let s = "";
      server.stdout!.on("data", (c: Buffer) => {
        s += c.toString();
        const m = /Studio: (\S+)/.exec(s);
        if (m) done(m[1]!);
      });
      server.on("exit", (code) => fail(new Error(`lim studio が終わりました（${code}）`)));
    });
  }

  async function open(url: string): Promise<{ page: Page; errors: string[] }> {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "ja-JP" });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(() => localStorage.setItem("liminalia.studio.tourDone", "1"));
    await page.goto(url);
    await page.waitForSelector(".cm-content", { state: "attached" });
    // 上部のバーと、右の欄のプラグインの欄は、画面の組み立てが済むと出る（プラグインの読み込みを待つ）
    await page.waitForSelector(".topbar .topbar-more");
    await page.waitForFunction(() => !!(window as unknown as { __liminaliaStudio?: unknown }).__liminaliaStudio);
    return { page, errors };
  }

  /** 上部のバーの、本体の AI の入口（「AI」のタブと、右の欄の AI を開閉するボタン）の数。本体の AI があれば 2、無ければ 0。 */
  const aiEntries = (page: Page) => page.locator(".topbar .tab-ai, .topbar .topbar-ai").count();
  /** 右の欄の見出しが「AI 相談」の欄の数（本体の AI が自分の欄を足したあとも、二つ以下であること）。 */
  const consultHeadings = (page: Page) => page.locator("section.pane h5", { hasText: /^AI 相談$/ }).count();
  const fakePane = (page: Page) => page.locator('section.plugin-pane[data-pane="ai-consult"]');
  const openMenuTexts = async (page: Page) => {
    await page.locator(".topbar-more").click();
    const texts = await page.locator(".ctx-menu [role=menuitem], .ctx-menu [role=menuitemcheckbox]").allTextContents();
    await page.keyboard.press("Escape");
    return texts;
  };
  const showPlugins = async (page: Page) => {
    await page.evaluate(() => (window as unknown as { __liminaliaStudio: { showView(id: string): void } }).__liminaliaStudio.showView("plugins"));
    await page.locator(".plg-installed-item, .proj-empty").first().waitFor({ timeout: 15_000 });
  };

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), "liminalia-legacy-ai-e2e-"));
    roots.plain = join(work, "plain");
    roots.fake = join(work, "fake");
    cpSync(TEMPLATE, roots.plain, { recursive: true });
    cpSync(TEMPLATE, roots.fake, { recursive: true });
    fakeOfficialPlugin(roots.fake);
    urls.plain = await serve(roots.plain);
    urls.fake = await serve(roots.fake);
    browser = await chromium.launch({ executablePath: findChromium()!, args: ["--mute-audio"] });
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
    for (const s of servers) s.kill();
    rmSync(work, { recursive: true, force: true });
  });

  it("プラグインを入れていない作品: 右の欄に旧プラグインの欄は無く、「AI 相談」の欄は二つ以下", async () => {
    const { page, errors } = await open(urls.plain);
    try {
      expect(await fakePane(page).count()).toBe(0);
      expect(await consultHeadings(page)).toBeLessThanOrEqual(1);
      expect(await aiEntries(page)).toBe(2);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("liminalia-ai を入れた作品で本体の AI があるとき: 旧プラグインの欄と操作を出さず、「プラグイン」のタブに本体に入った旨を出す", async () => {
    const { page, errors } = await open(urls.fake);
    try {
      expect(await aiEntries(page)).toBe(2);
      expect(await fakePane(page).count()).toBe(0);
      expect(await consultHeadings(page)).toBeLessThanOrEqual(1);
      // 「…」のメニューにも、旧プラグインの操作は並ばない
      expect((await openMenuTexts(page)).filter((t) => t.includes("AI: 校閲"))).toEqual([]);
      // 「プラグイン」のタブ: プラグインは入っていて（外してはいない）、相談欄が本体に入った旨を一行で出す
      await showPlugins(page);
      const item = page.locator(".plg-installed-item", { hasText: "liminalia-ai" });
      expect(await item.count()).toBe(1);
      expect(await item.textContent()).toContain("相談欄は Studio に入ったため、表示していません");
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("同じ作品で「AI を使う」を切にしたとき: 重なる相手がいないので、旧プラグインの欄と操作が出る（偽のプラグインが読み込めている印でもある）", async () => {
    mkdirSync(join(roots.fake, ".liminalia"), { recursive: true });
    writeFileSync(join(roots.fake, ".liminalia", "studio.json"), `${JSON.stringify({ ai: { enabled: false } }, null, 2)}\n`);
    const { page, errors } = await open(urls.fake);
    try {
      expect(await aiEntries(page)).toBe(0);
      expect(await fakePane(page).count()).toBe(1);
      expect(await consultHeadings(page)).toBe(1);
      expect(await fakePane(page).locator('[data-fake="mounted"]').count()).toBe(0);
      // 欄は、はじめはたたんである。開くと偽のプラグインが mount される
      await fakePane(page).locator("h5").click();
      await fakePane(page).locator('[data-fake="mounted"]').waitFor({ timeout: 10_000 });
      expect((await openMenuTexts(page)).filter((t) => t.includes("AI: 校閲"))).toHaveLength(1);
      // 「プラグイン」のタブに、相談欄が本体に入った旨は出ない（欄は出している）
      await showPlugins(page);
      const item = page.locator(".plg-installed-item", { hasText: "liminalia-ai" });
      expect(await item.count()).toBe(1);
      expect(await item.textContent()).not.toContain("相談欄は Studio に入った");
      expect(errors).toEqual([]);
    } finally {
      await page.close();
      // 切にした印は残さない（ほかのテストを、順番に頼らせない）
      rmSync(join(roots.fake, ".liminalia", "studio.json"), { force: true });
    }
  });
});
