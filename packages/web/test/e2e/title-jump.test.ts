import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { browsers, e2e, startProject, type TestProject } from "./harness.ts";

/**
 * タイトルの「つづきから」（resume。ロード画面を開かずいちばん新しいセーブから再開）と、
 * 章ボタン（data-role="jump:<ファイル>" で新しいプレイをその位置から始める。data-if="system.<名前>" で開放）を、実際のブラウザで確かめる。
 */

const entry = `@window show
一章へ進む前のページ。
@set system.endchap1 = 1
@title-screen
`;

const chapter = `@window show
章のはじめのページ。
@title-screen
`;

const titleTemplate = `<template data-part="screen" data-version="1">
<div class="lm-title">
  <h1 class="lm-title-name" data-if="heading" data-field="name"></h1>
  <div class="lm-title-menu">
    <button class="lm-title-button" data-role="start">はじめから</button>
    <button class="lm-title-button" data-role="resume">つづきから</button>
    <button class="lm-title-button" data-role="load">ロード</button>
    <button class="lm-title-button" data-role="jump:ch" data-if="system.endchap1">一章</button>
  </div>
</div>
</template>
`;

describe.skipIf(!e2e)("タイトルのつづきからと章ボタン（ブラウザ）", { timeout: 180_000 }, () => {
  let project: TestProject;
  let list: { name: string; browser: Browser }[];
  beforeAll(async () => {
    list = await browsers();
    project = await startProject({
      scenario: { a: entry, ch: chapter },
      config: { entry: "a", ui: { templates: { title: "ui/screens/title/title.html" }, autosave: { on: { pages: 1 } } } },
      before(dir) {
        mkdirSync(join(dir, "ui", "screens", "title"), { recursive: true });
        writeFileSync(join(dir, "ui", "screens", "title", "title.html"), titleTemplate);
      },
    });
  });
  afterAll(async () => {
    for (const b of list ?? []) await b.browser.close();
    await project?.close();
  });

  const roles = (p: Page) => p.evaluate(`[...document.querySelectorAll(".lm-title-button")].map((b) => b.dataset.role)`) as Promise<string[]>;

  it("セーブと章の開放でボタンが変わり、jump と resume が動く", async () => {
    for (const { name, browser } of list) {
      const p = await browser.newPage({ viewport: { width: 1280, height: 720 } });
      await p.goto(`${project.url}?autostart=1`);
      await p.waitForSelector(".lm-title");
      // はじめはセーブも章の開放も無い: start と load だけ
      expect(await roles(p), name).toEqual(["start", "load"]);
      // ゲームを始めて終わりまで進む（system.endchap1 が立ち、オートセーブができる）
      await p.locator('.lm-title-button[data-role="start"]').click();
      await p.waitForFunction(`document.querySelector(".message .text")?.textContent.includes("一章へ進む前")`);
      await p.waitForTimeout(300);
      await p.mouse.click(1200, 100);
      await p.waitForTimeout(300);
      await p.mouse.click(1200, 100);
      await p.waitForSelector(".lm-title");
      // 章ボタンが出て、つづきからも出る
      expect(await roles(p), name).toEqual(["start", "resume", "load", "jump:ch"]);
      // 章ボタンで章のはじめから新しいプレイが始まる
      await p.locator('.lm-title-button[data-role="jump:ch"]').click();
      await p.waitForFunction(`document.querySelector(".message .text")?.textContent.includes("章のはじめ")`);
      await p.waitForTimeout(300);
      await p.mouse.click(1200, 100);
      await p.waitForTimeout(300);
      await p.mouse.click(1200, 100);
      await p.waitForSelector(".lm-title");
      // つづきからはロード画面を開かずにいちばん新しいセーブ（章のプレイ）から再開する
      await p.locator('.lm-title-button[data-role="resume"]').click();
      await p.waitForFunction(`document.querySelector(".message .text")?.textContent.includes("章のはじめ")`);
      expect(await p.locator(".lm-screen").count(), name).toBe(0);
      await p.close();
    }
  });
});
