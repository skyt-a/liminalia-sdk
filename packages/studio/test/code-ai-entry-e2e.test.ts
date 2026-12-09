import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Page } from "playwright-core";
import { fakeCli, startStudio, type StudioRun } from "./ai-e2e.ts";

/**
 * コード表示の行から開く AI の入口（docs/design/ai-mode.md）。行番号の右クリックの「AI に相談」「（名前）に聞く」「クイック操作…」と、⌘⌥A。
 * 相談の入力とキャラクターの返事は、選んだ行の下の箱（editor/draft-diff.tsx の .cm-draft-hunk.accent）に開く。右クリックの「お気に入りに追加」、行が使うものを開く、話者を変更、表情も見る。
 */
const LINE = 27;
const SAY = "アカリ「着いた……っ。この坂、こんなに長かったっけ」";

describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("コード表示の行から開く AI の入口（ブラウザ）", { timeout: 240_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({ tag: "code-ai-entry", agents: [fakeCli("alpha", "Alpha", "")] });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  /** 行番号の欄のその行を右クリックし、出たメニューの項目の名前を返す。 */
  const lineMenu = async (page: Page, line: number): Promise<string[]> => {
    await page.locator(".cm-lineNumbers .cm-gutterElement", { hasText: new RegExp(`^${line}$`) }).click({ button: "right" });
    const menu = page.locator(".ctx-menu").last();
    await menu.waitFor();
    return (await menu.locator("[role=menuitem]").allTextContents()).map((t) => t.trim());
  };
  const pick = (page: Page, name: string) => page.locator(".ctx-menu").last().locator("[role=menuitem]", { hasText: name }).first().click();
  const lineAt = (page: Page, line: number) => page.locator(".cm-line").nth(line - 1);

  it("右クリックから相談の入力を開き、打っても入力に留まり、Esc で閉じる。⌘⌥A でも開く", async () => {
    const { page, errors } = await run.open();
    try {
      await lineAt(page, LINE).waitFor();
      expect(await lineAt(page, LINE).textContent()).toBe(SAY);
      const items = await lineMenu(page, LINE);
      expect(items.some((t) => t.startsWith("AI に相談"))).toBe(true);
      expect(items.some((t) => t.startsWith("アカリに聞く"))).toBe(true);
      expect(items.some((t) => t.startsWith("クイック操作"))).toBe(true);
      expect(items.some((t) => t.startsWith("お気に入りに追加"))).toBe(true);
      await pick(page, "AI に相談");
      const box = page.locator(".cm-draft-hunk.accent");
      const prompt = box.locator("textarea.blk-ask-prompt");
      await prompt.waitFor();
      await expect.poll(() => prompt.evaluate((el) => el === document.activeElement)).toBe(true);
      // 一字ずつ打っても、箱が作り直されて入力が外れない
      await page.keyboard.type("短くして", { delay: 30 });
      expect(await prompt.inputValue()).toBe("短くして");
      expect(await prompt.evaluate((el) => el === document.activeElement)).toBe(true);
      // 箱の下の行を押すと、その行にカーソルが入る（箱の高さで行の位置がずれない）
      await lineAt(page, LINE + 1).click();
      expect(await page.locator(".cm-activeLine").first().textContent()).toBe(await lineAt(page, LINE + 1).textContent());
      // Esc で閉じる
      await prompt.click();
      await page.keyboard.press("Escape");
      await box.waitFor({ state: "detached" });
      // ⌘⌥A: カーソルの行の下に開く
      await lineAt(page, LINE).click();
      await page.keyboard.press("ControlOrMeta+Alt+KeyA");
      await prompt.waitFor();
      await expect.poll(() => prompt.evaluate((el) => el === document.activeElement)).toBe(true);
      await page.keyboard.press("Escape");
      await box.waitFor({ state: "detached" });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("クイック操作は二段目のメニューを開き、お気に入りに追加はパーツの欄に足す。キャラクターに聞くは行の下に開く", async () => {
    const { page, errors } = await run.open();
    try {
      await lineAt(page, LINE).waitFor();
      await lineMenu(page, LINE);
      await pick(page, "クイック操作");
      const second = page.locator(".ctx-menu").last();
      await second.locator("[role=menuitem]", { hasText: "表現を磨く" }).waitFor();
      expect(await second.locator("[role=menuitem]", { hasText: "AI に相談" }).count()).toBe(0);
      await page.keyboard.press("Escape");

      await lineMenu(page, LINE);
      await pick(page, "お気に入りに追加");
      await page.locator(".notice", { hasText: "お気に入りに追加しました" }).waitFor();

      await lineMenu(page, LINE);
      await pick(page, "アカリに聞く");
      await page.locator(".cm-draft-hunk.accent .ca-inl").waitFor();
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("行の右クリックに、行が使うものを開く、話者を変更、表情を出し、話者を地の文に変えられる", async () => {
    const { page, errors } = await run.open();
    try {
      await lineAt(page, LINE).waitFor();
      const items = await lineMenu(page, LINE);
      expect(items).toContain("キャラクター「アカリ」を開く");
      expect(items).toContain("話者を変更");
      expect(items.some((t) => t.startsWith("アカリの表情"))).toBe(true);
      await pick(page, "アカリの表情");
      await page.locator(".face-pop").waitFor();
      await page.keyboard.press("Escape");
      await lineMenu(page, LINE);
      await pick(page, "話者を変更");
      await page.locator(".speaker-choice", { hasText: "地の文" }).click();
      await expect.poll(() => lineAt(page, LINE).textContent()).toBe("　着いた……っ。この坂、こんなに長かったっけ");
      await lineMenu(page, LINE);
      await pick(page, "話者を変更");
      await page.locator(".speaker-choice", { hasText: /^アカリ$/ }).click();
      await expect.poll(() => lineAt(page, LINE).textContent()).toBe(SAY);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
