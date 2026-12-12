import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeAcp, openAiTab, request, startStudio, type StudioRun } from "./ai-e2e.ts";

/**
 * 英語の表示のとき、記録（失敗の理由、作業の経過）に日本語のまま残る文が、英語で出る（model/record-text.ts の表を、client/record-text.ts が通す）。
 * すぐ終わってしまうエージェントに頼み、失敗の理由と、失敗のカードの操作を見る。承認の段階の名前も英語で出る。
 */
/** 日本語の字（かな、漢字）。英語の表示に残っていないことを見る。 */
const JAPANESE = /[぀-ヿ㐀-鿿]/;

describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("英語の表示で、記録の文（ブラウザ）", { timeout: 240_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({
      tag: "english-e2e",
      agents: [
        // 起動するとすぐ終わる（終了コード 3）エージェント
        { id: "local:broken", name: "Broken", protocol: "acp", command: process.execPath, args: ["-e", "process.exit(3)"] },
        fakeAcp("alpha", "Alpha", "fake-acp.mjs"),
      ],
    });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  it("失敗の理由が英語で出る（日本語の表示では、記録のままの日本語）", async () => {
    const reasons: Record<string, string> = {};
    const retry: Record<string, string> = {};
    for (const lang of ["en", "ja"]) {
      const { page, errors } = await run.open({ locale: lang === "en" ? "en-US" : "ja-JP", query: `?lang=${lang}` });
      try {
        // 「AI」のタブで、依頼にして、Broken を選んで頼む
        const mid = await openAiTab(page);
        await request(mid, { kind: "task", agents: ["local:broken"], text: lang === "en" ? "Add a line" : "一行足す" });
        const card = mid.locator(".agent-card.is-failed");
        await card.locator(".agent-error").first().waitFor({ timeout: 60_000 });
        reasons[lang] = (await card.locator(".agent-error").first().textContent()) ?? "";
        retry[lang] = (await card.locator(".agent-retry").textContent()) ?? "";
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    }
    expect(reasons.en).toBe("The agent exited (3)");
    expect(reasons.ja).toBe("エージェントが終わりました（3）");
    // 失敗のカードの「再実行」も、表示の言語で出る
    expect(retry.ja).toBe("再実行");
    expect(retry.en).not.toMatch(JAPANESE);
  });

  it("案の名前に添える、選んだ設定の名前（承認の段階）が、英語で出る", async () => {
    const { page, errors } = await run.open({ locale: "en-US", query: "?lang=en" });
    try {
      // 承認の段階を「毎回確認」にして頼む
      const mid = await openAiTab(page);
      await request(mid, { kind: "task", agents: ["local:alpha"], approval: "ask", text: "Add a line" });
      // 承認を待つ案: 会話の見出しのタグの、エージェントの名前に、選んだ段階の名前が添う。日本語は残らない
      await mid.locator(".agent-approval button.primary").waitFor({ timeout: 30_000 });
      const chips = await mid.locator(".agents-thread-head .agents-chip").allTextContents();
      expect(chips.join(" | ")).toContain("Alpha Ask every time");
      expect(chips.join(" ")).not.toMatch(JAPANESE);
      // 承認のブロックと、入力欄も英語で出る
      const approval = (await mid.locator(".agent-approval").textContent()) ?? "";
      expect(approval).not.toMatch(JAPANESE);
      expect(await mid.locator(".agents-cmp-wrap .agents-send").textContent()).not.toMatch(JAPANESE);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
