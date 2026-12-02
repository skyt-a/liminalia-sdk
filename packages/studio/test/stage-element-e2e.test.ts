import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Frame, Page } from "playwright-core";
import { fakeAcp, startStudio, type StudioRun } from "./ai-e2e.ts";

/**
 * プレビューで復元した背景と立ち絵を、要素として記録する（docs/design/ai-mode.md 第 10 章 4）。
 * シナリオの行へ飛ぶと、プレビューは舞台を状態から組み立て直すので、背景と立ち絵に、出した行の印（data-lim-source）が付かない。
 * その要素は、プレイヤーが種類と名前だけを答え、名前と、それを出した行は、制作画面が自分の状態（持続の帯）から引く。
 * - プレビューで立ち絵や背景を押してコメントを付けると、コメントに要素（種類と名前）が記録される
 * - 「要素を選択」で立ち絵や背景を押すと、それを出した行（@chara、@bg の行）が対象になる
 */
describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("プレビューで復元した背景と立ち絵の要素（ブラウザ）", { timeout: 240_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({ tag: "stage-element-e2e", agents: [fakeAcp("consult", "Consult", "fake-acp-consult.mjs")] });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  type Thread = { id: string; file: string; line: number; stage?: { x: number; y: number; element?: { kind: string; name?: string } }; comments: { body: string }[] };
  const threads = async () => ((await (await run.get("reviews")).json()) as { threads: Thread[] }).threads;
  async function stageFrame(page: Page): Promise<Frame> {
    await expect.poll(() => page.frames().some((x) => x.url().includes("studio=1")), { timeout: 30_000 }).toBe(true);
    return page.frames().find((x) => x.url().includes("studio=1"))!;
  }
  /** 枠の中の要素の中の場所（fx、fy は要素の中の割合）を、制作画面のページの座標にする。 */
  async function pointOf(frame: Frame, selector: string, fx: number, fy: number): Promise<{ x: number; y: number }> {
    const inner = await frame.evaluate(
      ({ selector, fx, fy }) => {
        const r = document.querySelector(selector)!.getBoundingClientRect();
        return { x: r.left + r.width * fx, y: r.top + r.height * fy, width: innerWidth };
      },
      { selector, fx, fy },
    );
    const box = (await (await frame.frameElement()).boundingBox())!;
    const scale = box.width / inner.width;
    return { x: box.x + inner.x * scale, y: box.y + inner.y * scale };
  }
  /** シナリオの行へ飛び、プレビューがその行を、状態から組み立て直して出すまで待つ。 */
  async function jump(page: Page, frame: Frame, line: number, text: string): Promise<void> {
    await page.locator(`.blk-line-row[data-from="${line}"]`).first().click({ position: { x: 300, y: 12 } });
    await frame.waitForFunction((t) => document.querySelector(".message .text")?.textContent?.includes(t), text, { timeout: 30_000 });
    // 立ち絵が出そろうまで（組み立て直した立ち絵には、出した行の印が無い）
    await frame.waitForFunction(() => {
      const s = document.querySelector<HTMLElement>('.sprite[data-who="アカリ"]');
      return !!s && !s.dataset.limSource && Number(getComputedStyle(s).opacity) > 0.9;
    }, undefined, { timeout: 30_000 });
  }
  /** プレビューの「コメント」で、その場所を押して、コメントを付ける。付いたスレッドと、カードの二行目（要素の名前）を返す。 */
  async function comment(page: Page, at: { x: number; y: number }, body: string): Promise<Thread & { sub: string }> {
    const before = new Set((await threads()).map((t) => t.id));
    await page.locator(".stage-mark").click();
    await page.locator(".stage-mark-layer").waitFor();
    await page.waitForTimeout(400);
    await page.mouse.move(at.x, at.y);
    await page.waitForTimeout(300);
    await page.mouse.click(at.x, at.y);
    const card = page.locator(".stage-mark-card");
    await card.waitFor();
    const sub = (await card.locator(".stage-mark-sub").textContent()) ?? "";
    const shot = card.locator(".stage-mark-shot .agents-cb");
    if ((await shot.count()) > 0 && (await shot.getAttribute("aria-checked")) === "true") await shot.click();
    await card.locator(".stage-mark-input").fill(body);
    await card.locator(".stage-mark-post").click();
    await card.waitFor({ state: "detached" });
    await expect.poll(async () => (await threads()).some((t) => !before.has(t.id)), { timeout: 10_000 }).toBe(true);
    return { ...(await threads()).find((t) => !before.has(t.id))!, sub };
  }

  it("行へ飛んだあとの立ち絵と背景を押してコメントを付けると、要素の種類と名前が記録される", async () => {
    const { page, errors } = await run.open();
    try {
      const frame = await stageFrame(page);
      await frame.waitForSelector(".message[data-lim-source]", { timeout: 60_000 });
      // 30 行目（アカリが出ている。出したのは 26 行目の @chara）へ飛ぶ
      await jump(page, frame, 30, "ちりんと鳴った");
      // 組み立て直した背景にも、出した行の印が無い
      expect(await frame.evaluate(() => [...document.querySelectorAll<HTMLElement>(".background > [data-bg]")].map((b) => [b.dataset.bg, b.dataset.limSource ?? null]))).toEqual([["hill_dusk.webp", null]]);

      // 立ち絵の上（顔のあたり。メッセージウィンドウに重ならない所）
      const sprite = await comment(page, await pointOf(frame, '.sprite[data-who="アカリ"]', 0.5, 0.2), "立ち絵が大きい");
      expect(sprite).toMatchObject({ file: "start", line: 30 });
      expect(sprite.stage?.element).toEqual({ kind: "sprite", name: "アカリ" });
      expect(sprite.sub).toContain("立ち絵 アカリ");
      // 背景（左上のすみ。立ち絵にもメッセージウィンドウにも重ならない所）
      const bg = await comment(page, await pointOf(frame, ".background", 0.06, 0.08), "空の色を暗くしたい");
      expect(bg).toMatchObject({ file: "start", line: 30 });
      expect(bg.stage?.element).toEqual({ kind: "background", name: "hill_dusk.webp" });
      expect(bg.sub).toContain("背景 hill_dusk.webp");
      // メッセージウィンドウは、今までどおり
      const message = await comment(page, await pointOf(frame, ".message", 0.5, 0.5), "言い回しがかたい");
      expect(message.stage?.element).toEqual({ kind: "message" });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("「要素を選択」で、行へ飛んだあとの立ち絵と背景を押すと、それを出した行が対象になる", async () => {
    const { page, errors } = await run.open();
    try {
      const frame = await stageFrame(page);
      await frame.waitForSelector(".message[data-lim-source]", { timeout: 60_000 });
      await jump(page, frame, 30, "ちりんと鳴った");
      const pick = async (at: { x: number; y: number }, label: RegExp) => {
        await page.locator(".stage-pick").click();
        await page.locator(".pick-layer.is-fixed").waitFor();
        await frame.waitForFunction(() => !!document.getElementById("lm-pick"));
        await page.mouse.move(at.x, at.y);
        // プレイヤーは、指している要素を囲み、種類と名前を出す
        await frame.waitForFunction((re) => [...document.querySelectorAll("#lm-pick div div")].some((d) => new RegExp(re).test(d.textContent ?? "")), label.source);
        await page.mouse.click(at.x, at.y);
        await page.locator(".pick-ask").waitFor();
        const chip = (await page.locator(".pick-ask-head .agents-chip").textContent()) ?? "";
        await page.locator(".pick-ask-close").click();
        await page.locator(".pick-ask").waitFor({ state: "detached" });
        return chip;
      };
      // 立ち絵: 26 行目の @chara アカリ
      expect(await pick(await pointOf(frame, '.sprite[data-who="アカリ"]', 0.5, 0.2), /立ち絵\s+アカリ/)).toBe("start.lim 26 行　立ち絵");
      // 背景: 19 行目の @bg hill_dusk.webp
      expect(await pick(await pointOf(frame, ".background", 0.06, 0.08), /背景\s+hill_dusk\.webp/)).toBe("start.lim 19 行　背景");
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
