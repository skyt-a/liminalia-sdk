import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Browser } from "playwright-core";
import { browsers, e2e, startProject, type TestProject } from "./harness.ts";

/**
 * 画面の JS の api.perform（画面の中からシステムの操作を起こす）を、実際のブラウザで確かめる。
 * セーブ画面に置いた「タイトルへ」ボタン（原作のセーブ画面のような、画面の中の案内ボタン）で試す。
 */

const entry = `@window show
本文のページ。
`;

const saveloadScript = `export default function (el, api) {
  const b = document.createElement("button");
  b.id = "to-title";
  b.textContent = "タイトルへ";
  b.addEventListener("click", () => api.perform("title"));
  el.append(b);
}
`;

describe.skipIf(!e2e)("画面の JS の api.perform（ブラウザ）", { timeout: 180_000 }, () => {
  let project: TestProject;
  let list: { name: string; browser: Browser }[];
  beforeAll(async () => {
    list = await browsers();
    project = await startProject({
      scenario: { a: entry },
      config: { entry: "a" },
      before(dir) {
        mkdirSync(join(dir, "ui", "screens", "saveload"), { recursive: true });
        writeFileSync(join(dir, "ui", "screens", "saveload", "saveload.js"), saveloadScript);
      },
    });
  });
  afterAll(async () => {
    for (const b of list ?? []) await b.browser.close();
    await project?.close();
  });

  it("セーブ画面の中のボタンからタイトルへ戻れる", async () => {
    for (const { name, browser } of list) {
      const p = await browser.newPage({ viewport: { width: 1280, height: 720 } });
      await p.goto(`${project.url}?autostart=1`);
      await p.waitForSelector(".lm-title");
      await p.locator('.lm-title-button[data-role="start"]').click();
      await p.waitForFunction(`document.querySelector(".message .text")?.textContent.includes("本文")`);
      // 帯のセーブボタンからセーブ画面を開く
      await p.locator('.lm-menubar-button[data-action="save"]').click();
      await p.waitForSelector("#to-title");
      await p.locator("#to-title").click();
      // 確認（タイトルへ戻りますか）に「はい」で進む
      await p.locator('.lm-dialog [data-role="ok"]').click();
      await p.waitForSelector(".lm-title");
      // 画面は畳まれてタイトルに戻っている
      expect(await p.locator(".lm-screen").count(), name).toBe(0);
      await p.close();
    }
  });
});
