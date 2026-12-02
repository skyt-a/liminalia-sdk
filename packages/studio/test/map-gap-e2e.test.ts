import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startStudio, type StudioRun } from "./ai-e2e.ts";

/**
 * フローチャートの段の間（画面案「フローチャート」の 46px）と、動かした位置の換算（docs/design/ai-mode.md 第 4.7 章）。
 * 動かした位置（.liminalia/shared.json の mapPositions）は、カードが 184×150 だった頃の並べ方の px のまま保存し、画面とのあいだを比で換算する。
 * 前の版の Studio が保存した値が、いまの並びの同じ所（一列右、一段下）に出ること、開いただけでは書き換えないこと、動かして保存する値が前の版と同じ単位であることを見る。
 */

// 前の版（カード 184×150、列の間隔 220、段の間隔 210）が、ひな形のシナリオを自動で並べた位置（保存する座標）
const BEFORE = { "start#wish": { x: 488, y: 1124 }, "start#watch": { x: 708, y: 1124 }, "start#radio": { x: 268, y: 1124 }, "epilogue#dawn": { x: 488, y: 1556 } };
// 前の版で動かしたことにする位置
const MOVED = {
  // 一列右
  "start#watch": { x: BEFORE["start#watch"].x + 220, y: BEFORE["start#watch"].y },
  // 一段下
  "start#radio": { x: BEFORE["start#radio"].x, y: BEFORE["start#radio"].y + 210 },
  // 二つ目のファイルのカードを、一列左
  "epilogue#dawn": { x: BEFORE["epilogue#dawn"].x - 220, y: BEFORE["epilogue#dawn"].y },
};

describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("フローチャートの段の間と、動かした位置の換算（ブラウザ）", { timeout: 240_000 }, () => {
  let run: StudioRun;
  const shared = () => JSON.parse(readFileSync(join(run.root, ".liminalia", "shared.json"), "utf8")) as { mapPositions?: Record<string, { x: number; y: number }> };
  beforeAll(async () => {
    run = await startStudio({
      tag: "map-gap-e2e",
      before: (root) => {
        mkdirSync(join(root, ".liminalia"), { recursive: true });
        writeFileSync(join(root, ".liminalia", "shared.json"), JSON.stringify({ mapPositions: MOVED }, null, 2));
      },
    });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  it("前の版が保存した位置を、いまの並びの同じ所に出す。開いただけでは書き換えず、動かして保存する値は前の版と同じ単位", async () => {
    const { page, errors } = await run.open({ width: 1600, height: 1040 });
    try {
      await page.locator(".topbar .tab", { hasText: "フローチャート" }).first().click();
      await page.waitForSelector(".map-card");
      await page.locator(".map-fit").click();
      await page.locator('.map-card[data-id="epilogue#dawn"]').waitFor();
      const cards = () =>
        page.evaluate(() => Object.fromEntries([...document.querySelectorAll<HTMLElement>(".map-card")].map((c) => [c.dataset.id!, { x: parseFloat(c.style.left), y: parseFloat(c.style.top), w: c.offsetWidth, h: c.offsetHeight, moved: c.classList.contains("is-moved") }])));
      const at = await cards();
      // カードは 168×88、段の間は 46、列の間は 28
      expect(at["start#start"]).toMatchObject({ w: 168, h: 88 });
      expect(at["start#night"]!.y - at["start#start"]!.y).toBe(88 + 46);
      expect(at["start#outside"]!.x - at["start#radio_on"]!.x).toBe(168 + 28);
      // 前の版で一列右、一段下、一列左へ動かしたカードは、いまの並びでも一列右、一段下、一列左
      expect(at["start#watch"]).toMatchObject({ x: at["start#wish"]!.x + 196 * 2, y: at["start#wish"]!.y, moved: true });
      expect(at["start#radio"]).toMatchObject({ x: at["start#radio_on"]!.x, y: at["start#ending"]!.y, moved: true });
      expect(at["epilogue#dawn"]!.x).toBe(at["start#ending"]!.x - 196);
      // 二つ目のファイルの最初の段: ファイルの枠の見出しの下（自動の位置と同じ高さ）
      const frame = await page.locator(".map-file", { hasText: "epilogue.lim" }).evaluate((el: HTMLElement) => ({ top: parseFloat(el.style.top), header: parseFloat(el.style.getPropertyValue("--map-header")) }));
      expect(at["epilogue#dawn"]!.y).toBe(frame.top + frame.header);
      // 開いただけでは、共有のファイルを書き換えない
      expect(shared().mapPositions).toEqual(MOVED);

      // 画面で一列右、一段下（+196、+134）へ動かすと、保存する値は +220、+210（前の版の一列、一段）
      for (let i = 0; i < 8 && (await page.locator(".map-zoom-value").textContent()) !== "100%"; i++) await page.locator(".map-zoom button").last().click();
      const card = page.locator('.map-card[data-id="start#wish"]');
      await card.scrollIntoViewIfNeeded();
      await page.locator(".map-scroll").evaluate((el, y) => (el.scrollTop = y), at["start#wish"]!.y - 300);
      const box = (await card.boundingBox())!;
      await page.mouse.move(box.x + 60, box.y + 40);
      await page.mouse.down();
      await page.mouse.move(box.x + 60 + 196, box.y + 40 + 134, { steps: 8 });
      await page.mouse.up();
      await expect.poll(() => shared().mapPositions?.["start#wish"]).toEqual({ x: BEFORE["start#wish"].x + 220, y: BEFORE["start#wish"].y + 210 });
      // ほかのカードの値は、そのまま
      expect(shared().mapPositions).toMatchObject(MOVED);
      const dropped = (await cards())["start#wish"]!;
      expect(dropped).toMatchObject({ x: at["start#wish"]!.x + 196, y: at["start#wish"]!.y + 134, moved: true });
      // 開き直しても、同じ所に出る
      await page.locator(".topbar .tab", { hasText: "シナリオ" }).first().click();
      await page.locator(".topbar .tab", { hasText: "フローチャート" }).first().click();
      await card.waitFor();
      expect((await cards())["start#wish"]).toEqual(dropped);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("カードの上の操作の下になる線の札は隠し、選択を外すと戻す", async () => {
    const { page, errors } = await run.open({ width: 1600, height: 1040 });
    try {
      await page.locator(".topbar .tab", { hasText: "フローチャート" }).first().click();
      await page.waitForSelector(".map-card");
      await page.locator(".map-scroll").evaluate((el) => (el.scrollTop = 0));
      const chip = (text: string) => page.locator(".map-choice", { hasText: text });
      await chip("望遠鏡をのぞく").waitFor();
      // 線の札は、上の段のカードに重ならない
      const clear = await page.evaluate(() => {
        const up = document.querySelector<HTMLElement>('.map-card[data-id="start#menu"]')!.getBoundingClientRect();
        return [...document.querySelectorAll<HTMLElement>(".map-choice")].map((c) => c.getBoundingClientRect()).filter((r) => r.top < up.bottom && r.bottom > up.top && r.left < up.right && r.right > up.left).length;
      });
      expect(clear).toBe(0);
      // 選択肢の行き先のシーンを選ぶと、操作が、入ってくる線の札の上に出る。下になる札は隠す
      await page.locator('.map-card[data-id="start#telescope"]').click();
      await page.locator(".map-selbar").waitFor();
      await expect.poll(() => chip("望遠鏡をのぞく").evaluate((el) => getComputedStyle(el).visibility)).toBe("hidden");
      // 操作の下にならない札は、そのまま。半分だけ隠れる札は無い
      const state = await page.evaluate(() => {
        const bar = document.querySelector(".map-selbar")!.getBoundingClientRect();
        return [...document.querySelectorAll<HTMLElement>(".map-choice")].map((c) => {
          const r = c.getBoundingClientRect();
          return { under: r.left < bar.right && bar.left < r.right && r.top < bar.bottom && bar.top < r.bottom, hidden: getComputedStyle(c).visibility === "hidden" };
        });
      });
      expect(state.length).toBeGreaterThan(1);
      expect(state.every((s) => s.under === s.hidden)).toBe(true);
      expect(state.some((s) => !s.hidden)).toBe(true);
      // 選択を外すと、札を戻す
      await page.keyboard.press("Escape");
      await page.locator(".map-selbar").waitFor({ state: "detached" });
      await expect.poll(() => chip("望遠鏡をのぞく").evaluate((el) => getComputedStyle(el).visibility)).toBe("visible");
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
