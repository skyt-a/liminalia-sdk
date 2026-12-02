import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Frame } from "playwright-core";
import { fakeAcp, openAiTab, startStudio, startTask, type StudioRun } from "./ai-e2e.ts";

/**
 * 案の比較の「選択肢」（docs/design/ai-mode.md 第 9 章。画面案「案の比較」）。並べた枠が実際に出した選択肢（プレイヤーが知らせる play-offered）から選ぶ形で、
 * 選んだ文の選択肢を、すべての枠で選ぶ。選択肢が出る作品で通す（偽のエージェントが同じ頼みで二つの案を作る）。
 */
describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("案の比較の選択肢（ブラウザ）", { timeout: 240_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({
      tag: "compare-choice",
      agents: [fakeAcp("alpha", "Alpha", "fake-acp.mjs")],
      // はじめから選択肢が出る作品にする
      before: (root) => writeFileSync(join(root, "scenario", "start.lim"), "どちらにしますか。\n@choice\n- また来ます -> #again\n- 帰ります -> #leave\n@end\n#again\n来ます。\n@stop\n#leave\n帰ります。\n@stop\n"),
    });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  it("枠が出した選択肢が選べる文として並び、選ぶと、すべての枠でその選択肢が選ばれる", async () => {
    // 同じ頼みを、同じエージェントの二つの設定で頼む（どちらも承認を求めない）
    await startTask(run, { prompt: "足す: AI が足した行。", agents: ["local:alpha", { id: "local:alpha", options: { approvals: "all" } }] });
    const { page, errors } = await run.open();
    // 「AI」のタブで依頼を開き、二つの案が確認待ちになるのを待って、会話の「比較」から案の比較へ
    const mid = await openAiTab(page);
    await page.locator(".agents-pane.list .agents-item", { hasText: "足す: AI が足した行。" }).click();
    await page.waitForFunction(() => document.querySelectorAll(".agents-pane.mid .agents-case.is-ready").length === 2, null, { timeout: 60_000 });
    await mid.locator(".agents-cases-head .agents-compare").click();
    await page.locator(".agents-compare-view").waitFor();
    // 並べてテストプレイにすると、今のプロジェクトと二つの案の枠が並ぶ
    await page.locator(".agents-compare-view .agents-seg", { hasText: "並べてテストプレイ" }).click();
    await page.waitForFunction(() => document.querySelectorAll("iframe.agents-cmp-stage").length === 3, null, { timeout: 30_000 });
    const frames = (): Frame[] => page.frames().filter((f) => f.url().includes("play=1"));
    await expect.poll(() => frames().length, { timeout: 30_000 }).toBe(3);
    // はじめは、選択肢が出ていない（選べる文は「手動で選択」だけ）
    expect(await page.locator(".agents-cmp-choose option").allTextContents()).toEqual(["手動で選択"]);
    // 一緒に進める: 本文の次に、選択肢が出る（本文を出し終えてから進める）
    await Promise.all(frames().map((f) => f.waitForFunction(() => (document.querySelector(".message .text")?.textContent ?? "").includes("どちらにしますか。"), null, { timeout: 60_000 })));
    await expect
      .poll(
        async () => {
          await page.locator(".agents-cmp-step").click();
          return Promise.all(frames().map((f) => f.locator(".choices button").count()));
        },
        { timeout: 30_000, interval: 1000 },
      )
      .toEqual([2, 2, 2]);
    // 枠が出した選択肢の文が、選べる文として並ぶ（三つの枠が同じ文を出しても、重ねない）
    await page.waitForFunction(() => document.querySelectorAll(".agents-cmp-choose option").length === 3);
    expect(await page.locator(".agents-cmp-choose option").allTextContents()).toEqual(["手動で選択", "すべて「また来ます」を選択", "すべて「帰ります」を選択"]);
    // 選んで進める: すべての枠で、その選択肢が選ばれる（来ます。の場面へ）
    await page.locator(".agents-cmp-choose select").selectOption("また来ます");
    await page.locator(".agents-cmp-step").click();
    for (const f of frames()) await f.waitForFunction(() => (document.querySelector(".message .text")?.textContent ?? "").includes("来ます"), null, { timeout: 30_000 });
    // 選んだ文は、次に選択肢が出るまで残る。選択肢が出なくなっても、選んだ文は並んだまま
    expect(await page.locator(".agents-cmp-choose select").inputValue()).toBe("また来ます");
    // 「依頼に戻る」で、会話へ戻る
    await page.locator(".agents-compare-back").click();
    await page.locator(".agents-compare-view").waitFor({ state: "detached" });
    expect(errors).toEqual([]);
    await page.close();
  });
});
