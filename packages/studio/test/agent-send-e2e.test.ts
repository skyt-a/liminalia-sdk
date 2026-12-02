import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Locator } from "playwright-core";
import { fakeAcp, openAiTab, pickAgents, send, setKind, startStudio, type StudioRun } from "./ai-e2e.ts";

/**
 * 依頼を送信してから、その依頼の会話へ移るまで。大きい作品では、依頼の一覧の読み直しにも時間がかかる。読み直しを待つと、入力欄が
 * 押せないまま、画面が変わらない時間が長く続く。送信したら、作ったばかりの記録を先に一覧へ入れて、すぐ移る（読み直しはそのあとで）。
 * 依頼に添える、選んだ行の本文（docs/design/ai-mode.md 第 6 章の「依頼の決まり」）も、ここで見る。
 */
describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("依頼を送信したあとの画面の切り替え（ブラウザ）", { timeout: 180_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({ tag: "agent-send-e2e", agents: [fakeAcp("alpha", "Alpha", "fake-acp.mjs")] });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  it("依頼の一覧の読み直しが遅くても、送信したらすぐ、その依頼の会話へ移る", async () => {
    const { page, errors } = await run.open();
    try {
      const mid = await openAiTab(page);
      // 一つ目の依頼（依頼の一覧に、別の依頼がある状態にする）
      await setKind(mid, "task");
      await pickAgents(mid, ["local:alpha"]);
      await send(mid, "足す: 一つ目の依頼の台詞。");
      await mid.locator(".agent-card").first().waitFor();
      // 新しい依頼（作者が「新しい依頼」を押して、入力欄へ戻る）
      await page.locator(".agents-pane.list .agents-new").click();
      await mid.locator(".agents-new-request .agents-prompt").waitFor();
      await setKind(mid, "task");
      const prompt = "足す: 画面がすぐ変わることを確かめる台詞。";
      await mid.locator(".agents-prompt").fill(prompt);
      // 依頼の一覧の読み直し（GET /agents）を、いまから 8 秒遅らせる（大きい作品や、エージェントの一覧を作るのが遅いとき）
      const slow = /\/__liminalia\/studio\/api\/agents(\?.*)?$/;
      await page.route(slow, async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        await new Promise((resolve) => setTimeout(resolve, 8000));
        // ページを閉じたあとに届いた分は、続けられなくてよい
        await route.continue().catch((e: unknown) => void e);
      });
      const started = Date.now();
      await mid.locator(".agents-send").click();
      // 読み直しを待たずに、その依頼の会話（頼んだ文が題）へ移る
      await mid.locator(".agents-title", { hasText: prompt }).waitFor({ timeout: 4000 });
      expect(Date.now() - started).toBeLessThan(4000);
      expect(await mid.locator(".agent-card").count()).toBeGreaterThan(0);
      // 一覧にも、すぐ入っている
      expect(await page.locator(".agents-pane.list .agents-item.on .agents-item-title").textContent()).toBe(prompt);
      await page.unroute(slow);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("依頼に、選んだ行の本文を添えられる。読み取りの欄で添えるかを切り替え、送信すると、会話の頼みの下に、添えた本文を開いて見られる", async () => {
    const { page, errors } = await run.open();
    type Target = { file: string; line?: number; to?: number; label?: string; text?: string };
    const records = async () => ((await (await run.get("agents")).json()) as { tasks: { prompt: string; target?: Target }[] }).tasks;
    /** 読み取りのタグから開く欄の、「選んだ行 N 行の本文を添付」の行。 */
    const attachRow = async (mid: Locator): Promise<Locator> => {
      if ((await mid.locator(".agents-scope-chip").getAttribute("aria-expanded")) !== "true") await mid.locator(".agents-scope-chip").click();
      await mid.locator(".agents-scope-pop").waitFor();
      return mid.locator('.agents-scope-pop [data-scope="attach"]');
    };
    /** 「@ 対象を追加」から、シーン #night を対象に固定する。 */
    const pinNight = async (mid: Locator) => {
      await mid.locator(".agents-mention-chip").click();
      await mid.locator('.agents-mention-pop .agents-pop-item[data-mention="#night"]').click();
      await mid.locator('.agents-tgt[data-target="fixed"]', { hasText: "#night" }).waitFor();
    };
    try {
      const mid = await openAiTab(page);
      // 前のテストの依頼は開いていない（開いたとき、依頼は自動で選ばない）。新しい依頼の入力欄で、依頼にする
      await mid.locator(".agents-new-request .agents-prompt").waitFor();
      await setKind(mid, "task");
      await pickAgents(mid, ["local:alpha"]);
      // いまの選択（カーソルの行）のタグを外すと、対象が無い（プロジェクト全体）。添えるものが無いので、添える行は出ない
      await mid.locator('.agents-tgt[data-target="live"] .agents-tgt-x').click();
      await mid.locator(".agents-tgt").waitFor({ state: "detached" });
      expect(await (await attachRow(mid)).count()).toBe(0);
      await page.keyboard.press("Escape");
      // シーンを対象にする（添える行が出る。行の数は、そのシーンの行。既定は添える）
      await pinNight(mid);
      await mid.locator('.agents-tgt[data-target="live"] .agents-tgt-x').click();
      let row = await attachRow(mid);
      await row.waitFor();
      expect(await row.textContent()).toMatch(/^選んだ行 \d+ 行の本文を添付$/);
      expect(await row.locator(".agents-cb").getAttribute("aria-checked")).toBe("true");
      // 切ると添えない。もう一度押すと戻る
      await row.locator(".agents-cb").click();
      expect(await row.locator(".agents-cb").getAttribute("aria-checked")).toBe("false");
      await row.locator(".agents-cb").click();
      expect(await row.locator(".agents-cb").getAttribute("aria-checked")).toBe("true");
      await page.keyboard.press("Escape");
      // 送信する（添える）
      await send(mid, "足す: 選んだ行を見て足す一つ目の台詞。");
      const attached = mid.locator(".agents-attached:not([data-attached])");
      await attached.waitFor();
      expect(await attached.locator("summary").textContent()).toMatch(/^選択範囲 \d+ 行を添付済み$/);
      await attached.locator("summary").click();
      const shown = (await attached.locator(".agents-attached-text").textContent()) ?? "";
      expect(shown.trim().length).toBeGreaterThan(0);
      const first = (await records()).find((t) => t.prompt.includes("一つ目の台詞"));
      expect(first?.target).toMatchObject({ file: "start", label: "night" });
      expect(first?.target?.text).toBe(shown);
      // 添えない（切って送信する）と、本文は記録に残らず、会話にも出ない
      await page.locator(".agents-pane.list .agents-new").click();
      await mid.locator(".agents-new-request .agents-prompt").waitFor();
      await setKind(mid, "task");
      await pinNight(mid);
      await mid.locator('.agents-tgt[data-target="live"] .agents-tgt-x').click();
      row = await attachRow(mid);
      await row.locator(".agents-cb").click();
      expect(await row.locator(".agents-cb").getAttribute("aria-checked")).toBe("false");
      await page.keyboard.press("Escape");
      await send(mid, "足す: 選んだ行を添えない二つ目の台詞。");
      await mid.locator(".agents-me-text", { hasText: "二つ目の台詞" }).waitFor();
      expect(await mid.locator(".agents-attached").count()).toBe(0);
      const second = (await records()).find((t) => t.prompt.includes("二つ目の台詞"));
      expect(second?.target).toMatchObject({ file: "start", label: "night" });
      expect(second?.target?.text).toBeUndefined();
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
