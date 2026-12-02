import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Page } from "playwright-core";
import { fakeAcp, startStudio, type StudioRun } from "./ai-e2e.ts";

/**
 * はじめての案内（docs/design/ai-mode.md 第 19 章。tour.tsx）。はじめて開いたときに出て、九段（AI を使わないときは、AI の二段を省いて七段）。
 * エージェントモードの案内は無くなり（そのテスト agent-tour-e2e は消してある）、AI の案内は、この案内の中の二段になった。
 */
describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("はじめての案内（ブラウザ）", { timeout: 180_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({ tag: "tour-e2e", agents: [fakeAcp("alpha", "Alpha", "fake-acp.mjs")] });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  /** はじめて開いた状態（案内を見た記録が無い）で、制作画面を開く。 */
  async function first(): Promise<{ page: Page; errors: string[] }> {
    const page = await run.browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "ja-JP" });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(run.url);
    await page.waitForSelector(".cm-content", { state: "attached" });
    await page.locator(".tour .tour-bubble .tour-count").waitFor({ timeout: 30_000 });
    return { page, errors };
  }
  /** 案内を最後まで進め、段の題を順に返す。 */
  async function walk(page: Page): Promise<string[]> {
    const titles: string[] = [];
    const total = Number(((await page.locator(".tour-count").textContent()) ?? "").split("/")[1]);
    for (let i = 0; i < total; i++) {
      await page.locator(".tour-count", { hasText: `${i + 1} / ${total}` }).waitFor();
      titles.push((await page.locator(".tour-bubble h3").textContent()) ?? "");
      // 一段目に「戻る」は無い。最後の段の送るボタンは「はじめる」
      expect([i, await page.locator(".tour-back").count()]).toEqual([i, i === 0 ? 0 : 1]);
      expect([i, await page.locator(".tour-next").textContent()]).toEqual([i, i === total - 1 ? "はじめる" : "次へ"]);
      await page.locator(".tour-next").click();
    }
    await page.locator(".tour").waitFor({ state: "detached" });
    return titles;
  }

  it("はじめて開くと九段の案内が出て、AI の二段（相談と依頼、案の確認と反映）を含む。戻る、終了ができ、見たあとは出ない", async () => {
    const { page, errors } = await first();
    try {
      expect(await page.locator(".tour-count").textContent()).toBe("1 / 9");
      expect(await page.locator(".tour-dots i").count()).toBe(9);
      // 次へ、戻る
      await page.locator(".tour-next").click();
      await page.locator(".tour-count", { hasText: "2 / 9" }).waitFor();
      await page.locator(".tour-back").click();
      await page.locator(".tour-count", { hasText: "1 / 9" }).waitFor();
      const titles = await walk(page);
      expect(titles).toEqual(["ブロックとコード", "やりたいことで検索", "シナリオ", "プレビュー", "プレビューのコメント", "AI に相談、依頼", expect.stringContaining("確認"), expect.stringContaining("テストプレイ"), expect.any(String)]);
      expect(errors).toEqual([]);
      // 出した時点で、見たことを覚える。開き直しても、自動では出ない
      await page.reload();
      await page.waitForSelector(".cm-content", { state: "attached" });
      await page.locator(".topbar .tab-ai").waitFor();
      expect(await page.locator(".tour").count()).toBe(0);
      // 「…」のメニューの「はじめての案内」で、もう一度見られる。「終了」で、途中でやめられる
      await page.locator(".topbar-more").click();
      await page.locator(".ctx-menu [role=menuitem]", { hasText: "はじめての案内" }).click();
      await page.locator(".tour-count", { hasText: "1 / 9" }).waitFor();
      await page.locator(".tour-skip").click();
      await page.locator(".tour").waitFor({ state: "detached" });
    } finally {
      await page.close();
    }
  });

  it("「AI を使う」が切のときは、AI の二段を省いて七段になる", async () => {
    mkdirSync(join(run.root, ".liminalia"), { recursive: true });
    const file = join(run.root, ".liminalia", "studio.json");
    writeFileSync(file, JSON.stringify({ ai: { enabled: false } }));
    try {
      const { page, errors } = await first();
      expect(await page.locator(".tour-count").textContent()).toBe("1 / 7");
      const titles = await walk(page);
      expect(titles).toHaveLength(7);
      expect(titles).not.toContain("AI に相談、依頼");
      expect(titles.slice(0, 5)).toEqual(["ブロックとコード", "やりたいことで検索", "シナリオ", "プレビュー", "プレビューのコメント"]);
      expect(errors).toEqual([]);
      await page.close();
    } finally {
      rmSync(file, { force: true });
    }
  });
});
