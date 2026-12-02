import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { browsers, e2e, startProject, type TestProject } from "../../web/test/e2e/harness.ts";

describe.skipIf(!e2e)("スマホの台本編集", { timeout: 180_000 }, () => {
  let project: TestProject;
  let browser: Browser;
  let page: Page;
  beforeAll(async () => {
    project = await startProject({ scenario: { start: `# scene\n最初の本文。\n二行目の本文。\n@wait 1s\n${Array.from({ length: 250 }, (_, i) => `# scene_${i}\n本文 ${i}。`).join("\n")}\n@stop` } });
    browser = (await browsers())[0]!.browser;
    const context = await browser.newContext({ extraHTTPHeaders: { "x-liminalia-lan-proxy": "1" }, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "ja-JP" });
    await context.addInitScript(() => { localStorage.setItem("liminalia.studio.tourDone", "1"); localStorage.setItem("liminalia.studio.blocks", "1"); });
    page = await context.newPage();
    await page.goto(`${project.studioUrl}__liminalia/studio?lan=1`);
    await page.waitForSelector('.blk-text[data-edit-line="2"]');
  });
  afterAll(async () => { await browser?.close(); await project?.close(); });
  it("ブロックで入力・行分割・確定でき、コードに切り替えても続けて入力できる", async () => {
    const line = page.locator('.blk-text[data-edit-line="2"]');
    await line.tap();
    const input = line.locator("textarea");
    await expect.poll(() => input.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await input.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
    expect(await page.evaluate(() => visualViewport?.scale)).toBe(1);
    expect(await page.locator(".blk-line-row").count()).toBeLessThan(100);
    let draftRequests = 0;
    page.on("request", req => { if (req.url().includes("/sweep/draft")) draftRequests++; });
    await page.waitForSelector(".studio.kb-open");
    await page.keyboard.press("End");
    await page.keyboard.insertText("追記");
    await page.keyboard.press("Enter");
    await page.keyboard.insertText("新しい行");
    expect(await input.inputValue()).toContain("追記\n新しい行");
    expect(draftRequests).toBe(0);
    await page.keyboard.press("Meta+Enter");
    await expect.poll(() => page.evaluate(() => (window as any).__liminaliaStudioApp.debug.editor.text()), { timeout: 10000 }).toContain("追記\n新しい行");
    // 別のブロックに移って、そこで再び入力できる。
    const other = page.locator('.blk-text[data-edit-line="7"]');
    await other.scrollIntoViewIfNeeded();
    await other.tap();
    await expect.poll(() => other.locator("textarea").evaluate(el => el === document.activeElement)).toBe(true);
    await page.keyboard.press("End");
    await page.keyboard.insertText("次の場所");
    await page.keyboard.press("Meta+Enter");
    await expect.poll(() => page.evaluate(() => (window as any).__liminaliaStudioApp.debug.editor.text()), { timeout: 10000 }).toContain("次の場所");
    // 下まで一気に移動しても、スクロール位置の周囲にある未描画の本文を編集できる。
    await page.locator(".blk-scroll").evaluate(el => { el.scrollTop = el.scrollHeight; });
    const last = page.locator(".blk-text").filter({ hasText: "本文 249。" });
    await last.waitFor();
    await last.tap();
    await expect.poll(() => page.locator("textarea.blk-touch-edit").evaluate(el => el === document.activeElement)).toBe(true);
    await page.keyboard.press("End");
    await page.keyboard.insertText("末尾");
    await page.keyboard.press("Meta+Enter");
    await expect.poll(() => page.evaluate(() => (window as any).__liminaliaStudioApp.debug.editor.text())).toContain("本文 249。末尾");
    await page.evaluate(() => (window as any).__liminaliaStudioApp.open("start", 3));
    await page.locator('.blk-text[data-edit-line="3"]').tap();
    await page.locator("textarea.blk-touch-edit").evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 0));
    await page.keyboard.press("Backspace");
    await expect.poll(() => page.locator("textarea.blk-touch-edit").inputValue()).toContain("追記新しい行");
    await page.keyboard.insertText("破棄");
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => (window as any).__liminaliaStudioApp.debug.editor.text())).not.toContain("破棄");
    await page.evaluate(() => (window as any).__liminaliaStudioApp.debug.setBlockMode(false));
    await page.waitForSelector('.cm-content[contenteditable="true"]');
    await page.evaluate(() => {
      const ed = (window as any).__liminaliaStudioApp.debug.editor;
      const at = ed.view.state.doc.line(2).to;
      ed.view.dispatch({ changes: { from: at, insert: "コード" }, userEvent: "input.type" });
    });
    await expect.poll(() => page.evaluate(() => (window as any).__liminaliaStudioApp.debug.editor.text())).toContain("コード");
    await expect.poll(async () => (await (await page.request.get(`${project.studioUrl}__liminalia/studio/api/file?file=start`)).json()).text, { timeout: 15000 }).toContain("コード");
  });

  it("日本語の変換確定で入力欄にフォーカスが戻っても、閉じるを一度押せば入力を終えられる", async () => {
    await page.evaluate(() => (window as any).__liminaliaStudioApp.debug.setBlockMode(false));
    const content = page.locator('.cm-content[contenteditable="true"]');
    await content.focus();
    await page.waitForSelector(".studio.kb-open");
    await content.evaluate((el) => {
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      // iOS Safari が変換を確定するときのフォーカス復帰を再現する。
      el.addEventListener("blur", () => {
        setTimeout(() => {
          el.focus();
          el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
          el.dataset.compositionEnded = "true";
        }, 0);
      }, { once: true });
    });
    await page.locator(".mb-key-done").tap();
    await expect.poll(() => content.getAttribute("data-composition-ended")).toBe("true");
    await expect.poll(() => content.evaluate(el => el === document.activeElement)).toBe(false);
    await page.waitForSelector(".studio.kb-open", { state: "hidden" });
  });

  it("補助バーの中括弧キーで本文にタグ候補を出せる", async () => {
    await page.evaluate(() => {
      const app = (window as any).__liminaliaStudioApp;
      app.debug.setBlockMode(false);
      const { view } = app.debug.editor;
      view.dispatch({ selection: { anchor: view.state.doc.line(2).to } });
    });
    const content = page.locator('.cm-content[contenteditable="true"]');
    await content.focus();
    await page.locator(".mb-key-tag").tap();
    await expect.poll(() => content.evaluate(el => el === document.activeElement)).toBe(true);
    await page.locator(".cm-tooltip-autocomplete .cm-completionLabel").getByText("{size", { exact: true }).waitFor();
  });
});
