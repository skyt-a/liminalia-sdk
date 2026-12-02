import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeAcp, openAiTab, openScenarioTab, request, startStudio, type StudioRun } from "./ai-e2e.ts";

/**
 * 作者が別のアプリを見ているあいだに、AI の作業が終わったとき。画面の下のお知らせは十数秒で消え、上部のバーの「AI」のタブのバッジだけが残る。
 * 戻ってきたとき、消えていて、まだ要るお知らせを出し直す（バッジだけで、何が起きたか分からないままにしない。model/agent-missed.ts）。
 */
describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("離れているあいだに届いた AI のお知らせ（ブラウザ）", { timeout: 180_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({ tag: "agent-notice-e2e", agents: [fakeAcp("alpha", "Alpha", "fake-acp.mjs")] });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  it("離れているあいだに出して消えたお知らせは、戻ってきたとき出し直す（バッジだけを残さない）", async () => {
    const { page, errors } = await run.open({
      init: () => {
        // 窓に焦点が無い（作者が別のアプリを見ている）状態から始める。焦点は、テストが戻す
        const w = window as unknown as { __focus: boolean };
        w.__focus = false;
        document.hasFocus = () => w.__focus;
      },
    });
    try {
      const mid = await openAiTab(page);
      await request(mid, { kind: "task", agents: ["local:alpha"], approval: "all", text: "足す: 戻ったときに知らせる台詞。" });
      // 「シナリオ」のタブへ戻って（右の欄の AI は閉じたまま。会話は見えていない）、作業が終わるのを待つ。バッジが付き、お知らせが出る
      await openScenarioTab(page);
      expect(await page.locator(".right-tab-ai").getAttribute("aria-pressed")).toBe("false");
      const notice = page.locator(".notice:not([hidden])");
      await notice.waitFor({ timeout: 30_000 });
      expect(await notice.textContent()).toContain("の作業が完了しました");
      expect(await notice.locator(".notice-action").textContent()).toBe("開く");
      expect((await page.locator(".topbar .tab-ai .badge:not([hidden])").textContent())?.trim()).toBe("1");
      // お知らせは十数秒で消える。バッジだけが残る
      await page.waitForFunction(() => document.querySelector(".notice")?.hasAttribute("hidden") === true, undefined, { timeout: 30_000 });
      expect(await page.locator(".notice:not([hidden])").count()).toBe(0);
      expect(await page.locator(".topbar .tab-ai .badge:not([hidden])").count()).toBe(1);
      // 戻ってきた（焦点が戻った）ら、同じお知らせをもう一度出す
      await page.evaluate(() => {
        (window as unknown as { __focus: boolean }).__focus = true;
        window.dispatchEvent(new Event("focus"));
      });
      await notice.waitFor({ timeout: 3000 });
      expect(await notice.textContent()).toContain("の作業が完了しました");
      // お知らせの「開く」で、「AI」のタブに、その依頼の会話が開き、バッジは消える
      await notice.locator(".notice-action").click();
      await page.locator(".desk.ai-wide .agents-pane.mid .agent-card.is-ready").waitFor({ timeout: 10_000 });
      await page.locator(".topbar .tab-ai .badge[hidden]").waitFor({ state: "attached" });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
