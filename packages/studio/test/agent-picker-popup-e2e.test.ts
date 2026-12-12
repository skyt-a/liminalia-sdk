import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeAcp, startStudio, type StudioRun } from "./ai-e2e.ts";

/**
 * 長文プロンプト入力時のエージェント選択ポップアップ（.ai-dock 内）の位置とスクロール:
 * 入力欄（.agents-cmp）が縦に伸びていても、ポップアップが .agents-cmp 上端ではなくトリガーボタン（.agents-agent-chip）の直上に出ること、
 * ドック上端で見切れず .agents-pick 内でスクロールでき、フッター操作も見えていることを確かめる。
 */
describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("エージェント選択ポップアップの位置とスクロール（ブラウザ）", { timeout: 120_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({
      tag: "agent-picker-popup-e2e",
      agents: Array.from({ length: 12 }, (_, i) => fakeAcp(`agent-${i + 1}`, `Agent ${i + 1}`, "fake-acp.mjs")),
    });
  }, 120_000);

  afterAll(async () => {
    await run?.close();
  });

  it("長文プロンプト時もボタン直上に収まり、見切れず一覧をスクロールできる", async () => {
    const { page, errors } = await run.open({ width: 1280, height: 640 });
    try {
      const aiBtn = page.locator('.script-tools button[aria-label="AI"]');
      if ((await aiBtn.getAttribute("aria-pressed")) !== "true") await aiBtn.click();

      const col = page.locator(".ai-dock .ai-col");
      const prompt = col.locator(".agents-prompt");
      await prompt.waitFor();

      // 入力欄が 40vh まで伸びる複数行プロンプトを入れる
      const longText = Array.from({ length: 24 }, (_, i) => `- Room-Date.yarn:${i * 10 + 5} [yarn-duplicate-node] ノード Primary が二つあります`).join("\n");
      await prompt.fill(longText);

      const chip = col.locator(".agents-agent-chip");
      await chip.click();

      const pop = col.locator(".agents-agent-pop");
      await pop.waitFor();

      const metrics = await page.evaluate(() => {
        const dock = document.querySelector(".ai-dock")!.getBoundingClientRect();
        const aiCol = document.querySelector(".ai-dock .ai-col")!.getBoundingClientRect();
        const cmp = document.querySelector(".ai-dock .agents-cmp")!.getBoundingClientRect();
        const btn = document.querySelector(".ai-dock .agents-agent-chip")!.getBoundingClientRect();
        const popup = document.querySelector(".ai-dock .agents-agent-pop")!.getBoundingClientRect();
        const pick = document.querySelector<HTMLElement>(".ai-dock .agents-agent-pop > .agents-pick")!;
        const foot = document.querySelector(".ai-dock .agents-agent-pop .agents-pop-foot")!.getBoundingClientRect();
        pick.scrollTop = 120;
        return {
          dockTop: dock.top,
          aiColTop: aiCol.top,
          cmpHeight: cmp.height,
          gapToButton: btn.top - popup.bottom,
          popTop: popup.top,
          popBottom: popup.bottom,
          footBottom: foot.bottom,
          scrollHeight: pick.scrollHeight,
          clientHeight: pick.clientHeight,
          scrolledTop: pick.scrollTop,
        };
      });

      // 入力欄が大きく伸びていても、ポップアップ下端はボタン上端のすぐ上（約 6px）に付く
      expect(metrics.cmpHeight).toBeGreaterThan(220);
      expect(metrics.gapToButton).toBeGreaterThanOrEqual(2);
      expect(metrics.gapToButton).toBeLessThanOrEqual(14);
      // ドックおよびヘッダーの下端より上にはみ出さない
      expect(metrics.popTop).toBeGreaterThanOrEqual(metrics.aiColTop);
      expect(metrics.popTop).toBeGreaterThanOrEqual(metrics.dockTop);
      // フッターがポップアップ内に収まり、エージェント一覧がスクロールできる
      expect(metrics.footBottom).toBeLessThanOrEqual(metrics.popBottom + 1);
      expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
      expect(metrics.scrolledTop).toBeGreaterThan(0);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
