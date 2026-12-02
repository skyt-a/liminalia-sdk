import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
// スマホは LAN 共有の中継（studio-desktop の lan.ts）を通る。中継が付ける印をまねる（制作画面とゲームのオリジンを分けない）
import { expect, it } from "vitest";
import { browsers, e2e, startProject } from "../../web/test/e2e/harness.ts";

it.skipIf(!e2e)("スマホは切断中の変更を受け直し、タブが破棄されても編集中のブロックへ戻る", async () => {
  const project = await startProject({ scenario: { start: "最初の本文。\n@stop", chapter: "編集中の本文。\n別の行。\n最後の行。\n@stop" } });
  const opened = await browsers();
  try {
    for (const { browser, name } of opened) {
      const context = await browser.newContext({ extraHTTPHeaders: { "x-liminalia-lan-proxy": "1" }, isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });
      const page = await context.newPage();
      await page.addInitScript(() => {
        localStorage.setItem("liminalia.studio.blocks", "1");
        localStorage.setItem("liminalia.studio.tourDone", "1");
      });
      let scripts = 0;
      let connections = 0;
      page.on("request", req => {
        if (req.resourceType() === "script" && req.frame() === page.mainFrame()) scripts++;
        if (req.url().includes("/api/events?")) connections++;
      });
      await page.goto(project.studioUrl + "__liminalia/studio?lan=1", { waitUntil: "commit" });
      await page.waitForFunction(() => !!(window as any).__liminaliaStudioApp?.debug.editor);
      await expect.poll(() => connections).toBe(1);
      expect(scripts).toBeLessThan(12);
      await page.evaluate(() => (window as any).__liminaliaStudioApp.open("chapter", 1));
      await page.locator('.blk-text[data-edit-line="1"]').tap();
      const field = page.locator(".blk-touch-edit");
      await field.fill("復帰後にも残す本文。");
      await field.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(2, 5));
      const origin = await page.evaluate(() => performance.timeOrigin);
      const file = readFileSync(join(project.dir, "scenario/chapter.lim"), "utf8");
      const oldHash = await page.evaluate(() => (window as any).__liminaliaStudioApp.project.files.find((f: {file: string}) => f.file === "start").hash);
      const visibility = (hidden: boolean) => page.evaluate(hidden => {
        Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
        Object.defineProperty(document, "visibilityState", { configurable: true, value: hidden ? "hidden" : "visible" });
        document.dispatchEvent(new Event("visibilitychange"));
      }, hidden);
      await visibility(true);
      await context.setOffline(true);
      writeFileSync(join(project.dir, "scenario/start.lim"), `Mac での変更 ${name}\n@stop`);
      await context.setOffline(false);
      await visibility(false);
      await expect.poll(() => connections).toBeGreaterThan(1);
      await page.waitForFunction(hash => (window as any).__liminaliaStudioApp.project.files.find((f: {file: string}) => f.file === "start").hash !== hash, oldHash);
      expect(await page.evaluate(() => performance.timeOrigin)).toBe(origin);
      expect(await field.inputValue()).toBe("復帰後にも残す本文。");
      // OS がページを破棄し、新しい Document から起動する場合。
      await visibility(true);
      await page.reload({ waitUntil: "commit" });
      await field.waitFor();
      expect(await page.evaluate(() => (window as any).__liminaliaStudioApp.debug.file)).toBe("chapter");
      expect(await field.inputValue()).toBe("復帰後にも残す本文。");
      expect(await field.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([2, 5]);
      expect(readFileSync(join(project.dir, "scenario/chapter.lim"), "utf8")).toBe(file);
      // 同じファイルの別の行がスリープ中に直された場合、書きかけと Mac 側の変更を両方残す。
      await visibility(true);
      const chapter = join(project.dir, "scenario/chapter.lim");
      writeFileSync(chapter, file.replace("最後の行。", "Mac 側で直した。"));
      await visibility(false);
      await expect.poll(() => readFileSync(chapter, "utf8"), { timeout: 12000 }).toContain("復帰後にも残す本文。");
      expect(readFileSync(chapter, "utf8")).toContain("Mac 側で直した。");
      await context.close();
      writeFileSync(chapter, file);
    }
  } finally {
    for (const {browser} of opened) await browser.close();
    await project.close();
  }
}, 120_000);

it.skipIf(!e2e)("保存済みのスマホの入口はオフラインで開き、Wi-Fi が戻ると同じタブで作品を開く", async () => {
  const project = await startProject({ scenario: { start: "復帰テスト。\n@stop" } });
  const opened = await browsers();
  const url = project.studioUrl + "__liminalia/studio?lan=1";
  try {
    for (const { browser, name } of opened) {
      const context = await browser.newContext({ extraHTTPHeaders: { "x-liminalia-lan-proxy": "1" }, isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 }, locale: "ja-JP" });
      const page = await context.newPage();
      await page.addInitScript(() => localStorage.setItem("liminalia.studio.tourDone", "1"));
      await page.goto(url, { waitUntil: "commit" });
      await page.waitForFunction(() => !!(window as any).__liminaliaStudioApp?.debug.editor);
      await page.goto("about:blank");
      await context.setOffline(true);
      await page.goto(url, { waitUntil: "commit" });
      await page.getByText("Mac の応答を待っています。", { exact: false }).waitFor({ timeout: 12000 });
      const origin = await page.evaluate(() => performance.timeOrigin);
      await context.setOffline(false);
      await page.waitForFunction(() => !!(window as any).__liminaliaStudioApp?.debug.editor, null, { timeout: 15000 });
      expect(await page.evaluate(() => performance.timeOrigin), name).toBe(origin);
      await context.close();
    }
  } finally {
    for (const { browser } of opened) await browser.close();
    await project.close();
  }
}, 90_000);

it.skipIf(!e2e)("Mac の起動中の応答と無応答の通知接続から、自動で同じ編集画面に復帰する", async () => {
  const project = await startProject({ scenario: { start: "復帰する台本。\n@stop" } });
  const opened = await browsers();
  try {
    for (const {browser} of opened) {
      const page = await browser.newPage({ extraHTTPHeaders: { "x-liminalia-lan-proxy": "1" }, isMobile: true, hasTouch: true, locale: "ja-JP" });
      await page.addInitScript(() => localStorage.setItem("liminalia.studio.tourDone", "1"));
      let projects = 0, files = 0, connections = 0;
      await page.route("**/api/project", route => ++projects === 1 ? route.fulfill({ status: 502 }) : route.continue());
      await page.route("**/api/file?file=start", route => ++files === 1 ? route.fulfill({ status: 503 }) : route.continue());
      let release!: () => void;
      const stalled = new Promise<void>(r => { release = r; });
      await page.route("**/api/events?*", async route => {
        if (++connections === 1) { await stalled; await route.abort().catch(() => {}); }
        else await route.continue();
      });
      try {
        await page.goto(project.studioUrl + "__liminalia/studio?lan=1", { waitUntil: "commit" });
        const origin = await page.evaluate(() => performance.timeOrigin);
        await page.getByText("Mac に再接続中…", { exact: true }).first().waitFor();
        await page.waitForFunction(() => !!(window as any).__liminaliaStudioApp?.debug.editor);
        await expect.poll(() => connections, { timeout: 20000 }).toBeGreaterThan(1);
        await page.getByText("Mac に接続中", { exact: true }).waitFor();
        expect(await page.evaluate(() => performance.timeOrigin)).toBe(origin);
        expect(await page.evaluate(() => (window as any).__liminaliaStudioApp.debug.editor.text())).toContain("復帰する台本");
      } finally { release(); await page.close(); }
    }
  } finally {
    for (const {browser} of opened) await browser.close();
    await project.close();
  }
}, 100_000);
