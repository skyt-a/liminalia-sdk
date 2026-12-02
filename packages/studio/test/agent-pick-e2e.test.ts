import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Frame, Page } from "playwright-core";
import { fakeAcp, openScenarioTab, startStudio, type StudioRun } from "./ai-e2e.ts";

/**
 * プレビューの「要素を選択」（docs/design/ai-mode.md 第 10 章 4）を、制作画面の本物のページで通す。
 * プレビューの操作の並びの「要素を選択」を押し、プレビューの要素を押すと、その行を対象にした小さな入力欄が開く。
 * そこから、その場で送信するか、「エージェントで開く」で、対象と指示を持って「AI」のタブの入力欄へ移る。
 * 入力は制作画面の層が受けるので、選んでもゲームの本文は進まない。
 */
describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("プレビューの要素を選択（制作画面。ブラウザ）", { timeout: 240_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({ tag: "pick-e2e", agents: [fakeAcp("consult", "Consult", "fake-acp-consult.mjs")] });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  /** プレイヤーの枠（URL に含む印で探す）。 */
  async function playerFrame(page: Page, mark: string): Promise<Frame> {
    await expect.poll(() => page.frames().some((x) => x.url().includes(mark)), { timeout: 30_000 }).toBe(true);
    return page.frames().find((x) => x.url().includes(mark))!;
  }
  /** 枠の中の要素の位置を、制作画面のページの座標にする（枠は縮めて置いてあることがある）。 */
  async function pointOf(frame: Frame, selector: string, fy = 0.5): Promise<{ x: number; y: number }> {
    const inner = await frame.evaluate(
      ({ selector, fy }) => {
        const r = document.querySelector(selector)!.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height * fy, width: innerWidth };
      },
      { selector, fy },
    );
    const box = (await (await frame.frameElement()).boundingBox())!;
    const scale = box.width / inner.width;
    return { x: box.x + inner.x * scale, y: box.y + inner.y * scale };
  }
  // 行の終わりのクリック待ちの印（▼）は、本文が出し終えてから付く。出し終える時刻に左右されないよう、印は除いて比べる
  const messageText = (frame: Frame) => frame.evaluate(() => (document.querySelector(".message .text")?.textContent ?? "").replace(/▼$/, ""));
  /** 文字送りが終わるまで待って、本文を返す（文字送りの途中の本文と比べない。続けて二回、同じ本文なら、出し終えた）。 */
  async function settledText(frame: Frame): Promise<string> {
    let last = "";
    await expect
      .poll(
        async () => {
          const now = await messageText(frame);
          const same = now === last && now !== "";
          last = now;
          return same;
        },
        { timeout: 30_000, interval: 400 },
      )
      .toBe(true);
    return last;
  }
  /** 「要素を選択」を押して待ちにし、プレビューのメッセージウィンドウを押す。小さな入力欄が開く。 */
  async function pickMessage(page: Page, frame: Frame): Promise<void> {
    await page.locator(".stage-pick").click();
    expect(await page.locator(".stage-pick").getAttribute("aria-pressed")).toBe("true");
    await page.locator(".pick-layer.is-fixed").waitFor();
    await frame.waitForFunction(() => !!document.getElementById("lm-pick"));
    const spot = await pointOf(frame, ".message", 0.5);
    await page.mouse.move(spot.x, spot.y);
    // プレイヤーは、指している要素を囲み、種類の名前を出す
    await frame.waitForFunction(() => [...document.querySelectorAll("#lm-pick div div")].some((d) => /メッセージウィンドウ/.test(d.textContent ?? "")));
    await page.mouse.click(spot.x, spot.y);
    await page.locator(".pick-ask").waitFor();
  }

  it("「要素を選択」で要素を押すと、小さな入力欄が開く。「エージェントで開く」で、対象と指示を持って「AI」のタブへ移り、その場の送信では相談が始まる", async () => {
    const { page, errors } = await run.open();
    const frame = await playerFrame(page, "studio=1");
    await frame.waitForSelector(".message[data-lim-source]", { timeout: 60_000 });
    const before = await settledText(frame);
    await pickMessage(page, frame);
    // 選んでも本文は進まず、待ちは終わる（層が外れる）
    expect(await messageText(frame)).toBe(before);
    expect(await page.locator(".stage-pick").getAttribute("aria-pressed")).toBe("false");
    expect(await page.locator(".pick-layer.is-fixed").isVisible()).toBe(false);
    expect(await page.locator(".pick-ask-head .agents-chip").textContent()).toMatch(/start\.lim \d+ 行　メッセージウィンドウ/);
    // 種類は相談が既定。指示を書くまでは、送信できない
    expect(await page.locator(".pick-ask-bar .agents-seg.on").textContent()).toBe("相談");
    expect(await page.locator(".pick-ask-send").isDisabled()).toBe(true);
    // エージェントで開く: 「AI」のタブが開き、対象のタグと指示が入力欄に入る（送信しない）。選んだ行がカーソルの行なら、タグは「いまの選択」のまま
    await page.locator(".pick-ask-text").fill("この台詞を短くしてください");
    await page.locator(".pick-ask-open").click();
    const mid = page.locator(".desk.ai-wide .agents-pane.mid");
    await mid.locator(".agents-tgt").waitFor({ timeout: 10_000 });
    expect(await page.locator(".pick-ask").count()).toBe(0);
    expect(await mid.locator(".agents-tgt").count()).toBe(1);
    expect(await mid.locator(".agents-tgt .agents-tgt-text").textContent()).toMatch(/^start\.lim \d+ 行$/);
    expect(await mid.locator(".agents-prompt").inputValue()).toBe("この台詞を短くしてください");
    expect(await mid.locator(".agents-cmp").getAttribute("data-kind")).toBe("consult");
    expect(await page.locator(".agents-pane.list .agents-item").count()).toBe(0);
    // 「シナリオ」のタブへ戻り、もう一度選んで、その場で相談を送信する（直前に使ったエージェントがなければ、見つかった最初のもの）
    await openScenarioTab(page);
    await pickMessage(page, frame);
    await page.locator(".pick-ask-text").fill("この台詞の言い回しを相談したい");
    const count = async () => ((await (await run.get("agents")).json()) as { tasks: unknown[] }).tasks.length;
    const tasksBefore = await count();
    await page.locator(".pick-ask-send").click();
    await page.locator(".pick-ask").waitFor({ state: "detached" });
    expect(await count()).toBe(tasksBefore + 1);
    // 送信したことを、お知らせで知らせる（「依頼を見る」で「AI」のタブへ）
    const notice = page.locator(".notice", { hasText: "送信しました。依頼一覧で確認できます" });
    await notice.waitFor();
    expect(await notice.locator(".notice-action").textContent()).toBe("依頼を見る");
    // Esc で、待ちをやめられる
    await page.locator(".stage-pick").click();
    // Esc を受けるのは、入力を受ける層（出てから、層へ入力が移る）
    await page.waitForFunction(() => document.activeElement?.classList.contains("pick-layer") === true);
    await page.keyboard.press("Escape");
    await expect.poll(() => page.locator(".stage-pick").getAttribute("aria-pressed")).toBe("false");
    expect(errors).toEqual([]);
    await page.close();
  });
});
