import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeAcp, openAiTab, request, startStudio, type StudioRun } from "./ai-e2e.ts";

/**
 * 「この案について質問」（docs/design/ai-mode.md 第 6 章の「行き来」）。依頼の案の入力欄から、その案の変更を添えて、読み取りだけで質問する。
 * 質問するエージェントは、その案のものに絞る。
 */
describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("案について質問（ブラウザ）", { timeout: 180_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({ tag: "agent-ask-e2e", agents: [fakeAcp("alpha", "Alpha", "fake-acp.mjs"), fakeAcp("consult", "Consult", "fake-acp-consult.mjs")] });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  it("依頼の案の入力欄から、その案の変更を添えて、読み取りだけで質問する", async () => {
    const { page, errors } = await run.open();
    try {
      // 「AI」のタブで、Alpha に「すべて自動許可」で頼む（承認は来ずに、変更のある案ができる）
      const mid = await openAiTab(page);
      await request(mid, { kind: "task", agents: ["local:alpha"], approval: "all", text: "足す: アカリ「あ、流れ星」" });
      await mid.locator(".agent-card.is-ready").waitFor({ timeout: 60_000 });

      // 案に追加で依頼する入力欄に「この案について質問」がある。押すと、読み取りだけの相談の入力欄になり、質問している案のタグと、案のエージェントと、対象が付く
      const wrap = mid.locator(".agents-cmp-wrap");
      expect(await wrap.locator(".agents-cmp").getAttribute("data-kind")).toBe("follow-up");
      await wrap.locator(".agents-ask").click();
      await wrap.locator(".agents-about").waitFor({ timeout: 30_000 });
      expect(await wrap.locator(".agents-about").textContent()).toContain("案 A の変更について");
      expect(await wrap.locator(".agents-cmp").getAttribute("data-kind")).toBe("consult");
      expect(await wrap.locator(".agents-kind .agents-seg.on").textContent()).toBe("相談");
      expect(await wrap.locator(".agents-agent-chip").textContent()).toContain("Alpha");
      expect(await wrap.locator('.agents-tgt[data-target="fixed"]').count()).toBe(1);
      // 質問しているあいだは、「この案について質問」のボタンを出さない
      expect(await wrap.locator(".agents-ask").count()).toBe(0);

      // 送ると、質問の文の下に案の変更が添わる（相談の答えは見ないので、送る口を差し替える）。送ったあと、タグは消える
      let sent: { mode?: string; message?: string; file?: string; agents?: { id: string }[] } | null = null;
      await page.route("**/agents/consult", async (route) => {
        sent = route.request().postDataJSON() as typeof sent;
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ tasks: [] }) });
      });
      await wrap.locator(".agents-prompt").fill("この台詞は、アカリらしいですか？");
      await wrap.locator(".agents-prompt").press("ControlOrMeta+Enter");
      await expect.poll(() => sent, { timeout: 10_000 }).not.toBeNull();
      const body = sent!;
      expect(body.mode).toBe("chat");
      expect(body.message).toMatch(/^この台詞は、アカリらしいですか？\n\n---\n以下は、案 A の変更です。この案について質問します。/);
      expect(body.message).toContain("[scenario/start.lim]");
      expect(body.message).toMatch(/\n\+ *アカリ「あ、流れ星」/);
      expect(body.agents?.map((a) => a.id)).toEqual(["local:alpha"]);
      expect(body.file).toBe("start");
      await wrap.locator(".agents-about").waitFor({ state: "detached" });

      // 質問している案のタグは、外せる（×）
      await page.unroute("**/agents/consult");
      await wrap.locator(".agents-ask").click();
      await wrap.locator(".agents-about").waitFor({ timeout: 30_000 });
      await wrap.locator(".agents-about .agents-tgt-x").click();
      await wrap.locator(".agents-about").waitFor({ state: "detached" });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
