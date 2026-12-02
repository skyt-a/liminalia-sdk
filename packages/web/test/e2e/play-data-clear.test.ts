import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browsers, e2e, startProject, type TestProject } from "./harness.ts";

/**
 * 制作画面の「テストプレイのセーブデータを削除…」（ブラウザ版）。テストプレイのセーブはゲームのオリジンにあるので、制作画面は
 * そのオリジンのページ（play-data.html）を見えない枠で開いて消してもらう。制作画面の設定と、ほかの作品のセーブは残す。
 */
describe.skipIf(!e2e)("テストプレイのセーブデータの削除（ブラウザ）", () => {
  let project: TestProject;
  let list: Awaited<ReturnType<typeof browsers>>;
  beforeAll(async () => {
    project = await startProject({ scenario: { start: "一。\n@stop" }, config: { entry: "start" } });
    list = await browsers();
  }, 120_000);
  afterAll(async () => {
    for (const { browser } of list ?? []) await browser.close();
    await project?.close();
  });

  it("ゲームのオリジンの置き場所から、この作品の鍵だけを消す", async () => {
    const id = (JSON.parse(readFileSync(join(project.dir, "liminalia.json"), "utf8")) as { id: string }).id;
    for (const { name, browser } of list) {
      const context = await browser.newContext({ locale: "ja-JP" });
      await context.addInitScript(() => localStorage.setItem("liminalia.studio.tourDone", "1"));
      // ゲームのオリジンに、この作品とほかの作品のセーブを置く
      const game = await context.newPage();
      await game.goto(`${project.url}manifest.webmanifest`);
      await game.evaluate((prefix) => {
        localStorage.setItem(`${prefix}slot:0`, "{}");
        localStorage.setItem("liminalia:other_game:slot:0", "{}");
      }, `liminalia:${id}:`);
      const studio = await context.newPage();
      await studio.goto(`${project.studioUrl}__liminalia/studio`);
      await studio.waitForSelector(".topbar-more", { timeout: 60_000 });
      await studio.waitForTimeout(1000);
      const studioKeys = await studio.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("liminalia.studio")).length);
      await studio.locator(".topbar-more").click();
      await studio.locator(".ctx-menu").getByText("テストプレイのセーブデータを削除…").click();
      await studio.locator("dialog[open]").getByRole("button", { name: "削除", exact: true }).click();
      await expect.poll(() => game.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("liminalia:")).sort()), { timeout: 15_000 }).toEqual(["liminalia:other_game:slot:0"]);
      expect(await studio.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("liminalia.studio")).length), name).toBe(studioKeys);
      await context.close();
    }
  }, 120_000);
});
