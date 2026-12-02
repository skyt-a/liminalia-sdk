import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeAcp, startStudio, startTask, waitStatus, type StudioRun } from "./ai-e2e.ts";

/**
 * フローチャートの、案が追加したシーンのカード（docs/design/ai-mode.md 第 4.7 章。画面案「フローチャート」の「案 A が追加」）。
 * 案の作業コピーにしか無いシーンを、破線の枠のカードで出し、案が足したジャンプを破線の線で結ぶ。案が消すシーンとジャンプには、印を付ける。
 * 追加のカードを押すと、「依頼を開く」「シナリオで表示」を出す。反映すると、ふつうのカードになる。
 */
describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("フローチャートの、案が追加したシーンのカード（ブラウザ）", { timeout: 240_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({ tag: "map-draft-e2e", agents: [fakeAcp("alpha", "Alpha", "fake-acp.mjs")] });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  it("案が足したシーンを「案 A が追加」のカードと破線の線で出し、消すシーンとジャンプに印を付ける。カードから依頼とシナリオの差分へ移れ、反映すると、ふつうのカードになる", async () => {
    const [id] = await startTask(run, { prompt: "足す: 終わりに足した一行。", agents: [{ id: "local:alpha", options: { approvals: "all" } }] });
    await waitStatus(run, id!, "ready");
    // 案の作業コピーに、新しいシーン（#letter）と、そこへのジャンプを足し、いまのシーン（#radio）を消す（エージェントが書いたものに見立てる）
    const record = ((await (await run.get("agents")).json()) as { tasks: { id: string; workcopy: { path: string } }[] }).tasks.find((t) => t.id === id)!;
    const file = join(record.workcopy.path, "scenario", "start.lim");
    const text = readFileSync(file, "utf8");
    const radio = text.indexOf("# radio\n");
    expect(radio).toBeGreaterThan(0);
    writeFileSync(file, `${text.slice(0, radio).replace("@jump epilogue", "@jump #letter")}# letter\n　机の上に、封筒がひとつ置いてあった。\n@jump epilogue\n`);
    // 再チェックで、案の変更を数え直す（記録が更新され、フローチャートが、案の地図を読み直す）
    expect((await run.post("agents/task", { id, action: "recheck" })).status).toBe(200);
    // 口: 案の地図の違い（足したシーン、消したシーン、足した、消した移り方）
    const diff = (await (await run.get(`agents/map?id=${id}`)).json()) as { added: { id: string }[]; removed: string[]; edges: { from: string; to: string }[]; cut: { from: string; to: string }[] };
    expect(diff.added.map((n) => n.id)).toEqual(["start#letter"]);
    expect(diff.removed).toEqual(["start#radio"]);
    expect(diff.edges.map((e) => `${e.from}>${e.to}`)).toEqual(expect.arrayContaining(["start#ending>start#letter", "start#letter>epilogue#dawn"]));
    expect(diff.cut.map((e) => `${e.from}>${e.to}`)).toContain("start#ending>epilogue#dawn");
    // 知らない依頼、形の合わない id は断る
    expect((await run.get("agents/map?id=nothing")).status).toBe(404);
    expect((await run.get("agents/map?id=..%2Fx")).status).toBe(400);

    const { page, errors } = await run.open({ width: 1600, height: 1040 });
    try {
      await page.locator(".topbar .tab", { hasText: "フローチャート" }).first().click();
      await page.waitForSelector(".map-card");
      // 依頼の記録は、AI の会話を出したときに読む（案の印と同じ）。右の AI を開く
      await page.locator(".topbar-ai").click();
      await page.locator(".map-layout .ai-col, .map-layout .agents-pane").first().waitFor({ timeout: 10_000 });
      // 追加のカード: 破線の枠で、シーンの名前、最初の本文、「案 A が追加」の札
      const ghost = page.locator('.map-draft-card[data-id="start#letter"]');
      await ghost.waitFor({ timeout: 30_000 });
      expect(await ghost.locator(".map-card-name").textContent()).toBe("#letter");
      expect(await ghost.locator(".map-card-text").textContent()).toBe("机の上に、封筒がひとつ置いてあった。");
      expect(await ghost.locator(".map-draft-added").textContent()).toBe("案 A が追加");
      expect(await ghost.evaluate((el) => getComputedStyle(el).borderTopStyle)).toBe("dashed");
      // 今のプロジェクトのカードとは別の種類（今のカードの操作の対象にならない）。今のシーンには、まだ無い
      expect(await page.locator('.map-card[data-id="start#letter"]').count()).toBe(0);
      // 足したジャンプは、破線の線
      const line = page.locator('.map-draft-edge[data-from="start#ending"][data-to="start#letter"]');
      expect(await line.count()).toBe(1);
      expect(await line.evaluate((el) => getComputedStyle(el).strokeDasharray)).not.toBe("none");
      // 追加のカードは、ほかのカードに重ならない
      const boxes = await page.locator(".map-card, .map-draft-card").evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => ({ x: r.left, y: r.top, w: r.width, h: r.height })));
      const g = await ghost.evaluate((e) => e.getBoundingClientRect()).then((r: DOMRect) => ({ x: r.left, y: r.top, w: r.width, h: r.height }));
      expect(boxes.filter((b) => !(b.x === g.x && b.y === g.y)).every((b) => b.x + b.w <= g.x || g.x + g.w <= b.x || b.y + b.h <= g.y || g.y + g.h <= b.y)).toBe(true);
      // 案が消すシーンのカードには「案 A が削除」の札、消すジャンプの線には印（線は、見えている範囲のものだけを描くので、全体を表示してから見る）
      expect(await page.locator('.map-card[data-id="start#radio"] .map-card-gone').textContent()).toBe("案 A が削除");
      await page.locator(".map-fit").click();
      await page.locator('.map-edge.is-draft-cut[data-from="start#ending"][data-to="epilogue#dawn"]').waitFor({ state: "attached", timeout: 10_000 });
      // 全体を表示しても、追加のカードと破線の線は出ている
      expect(await page.locator('.map-draft-card[data-id="start#letter"]').count()).toBe(1);
      expect(await line.count()).toBe(1);

      // 追加のカードを押すと、「依頼を開く」「シナリオで表示」。「依頼を開く」は、右の AI で、その依頼を開く
      await ghost.click();
      const bar = page.locator(".map-draft-bar");
      await bar.waitFor();
      expect(await bar.locator("button").allTextContents()).toEqual(["依頼を開く", "シナリオで表示"]);
      await bar.locator(".map-draft-open").click();
      await page.locator(".map-layout .agents-title", { hasText: "足す: 終わりに足した一行。" }).waitFor({ timeout: 10_000 });
      // 「シナリオで表示」は、シナリオの画面で、その案の変更を、シナリオの中の差分として出す
      await bar.locator(".map-draft-show").click();
      await page.locator(".desk .review-bar").first().waitFor({ timeout: 30_000 });

      // 反映すると、追加のカードは無くなり、今のプロジェクトのカードになる
      expect((await run.post("agents/task", { id, action: "adopt" })).status).toBe(200);
      await page.locator(".topbar .tab", { hasText: "フローチャート" }).first().click();
      await page.locator('.map-card[data-id="start#letter"]').waitFor({ timeout: 30_000 });
      await expect.poll(() => page.locator(".map-draft-card").count(), { timeout: 15_000 }).toBe(0);
      expect(await page.locator(".map-draft-edge").count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
