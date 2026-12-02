import type { Page } from "playwright-core";

/**
 * 撮る手順（シナリオの中の差分）。偽のエージェント（Alpha）に、行の置き換えと追加を頼み、確認待ちになった案の変更が、
 * シナリオの行の位置に出る所を撮る（画面案「確認と反映」「AI のタブ」）。続けて、行を選ぶと出るツールバーとその場の入力、
 * 相談の回答をシナリオの行の位置で受け取る所を撮る（画面案「行を選ぶ」「相談の回答をシナリオで受け取る」）。
 */
export async function run(page: Page, shot: (n: string) => Promise<void>): Promise<void> {
  await page.locator(".topbar .tab-ai").click();
  await page.waitForTimeout(800);
  await page.locator(".agents-kind button", { hasText: "依頼" }).click();
  await page.locator(".agents-agent-chip").click();
  await page.locator('.agent-row[data-agent="local:alpha"] .agents-cb').first().click();
  await page.keyboard.press("Escape");
  await page.fill(".agents-prompt", "置換: 町のだれも使わなくなった古い天文台だ => もうだれも使わない古い天文台だ\n置換: ソウ「入っていいよ。ここはもう、だれの物でもないから」 => ソウ「入っていい。ここはもう、だれの物でもない」\n置換: @chara アカリ normal at=left => @chara アカリ smile at=left\n足す: アカリ「また来ます」");
  await page.locator(".agents-send").click();
  await page.waitForTimeout(2000);
  if (await page.locator(".agent-approval button.primary").count()) await page.locator(".agent-approval button.primary").first().click();
  // 確認待ちになると、右のシナリオに変更が出て、確認のバーが出る
  await page.waitForSelector(".review-bar", { timeout: 30_000 });
  await page.waitForTimeout(1500);
  await shot("28-ai-tab");
  console.log("bar:", await page.locator(".review-bar").innerText().catch(() => "none"));
  console.log("hunks:", await page.locator(".blk-hunk").count(), "del rows:", await page.locator(".blk-draft-del").count());
  await page.locator(".tabs-main .tab", { hasText: "シナリオ" }).click();
  await page.waitForTimeout(800);
  await shot("08-review");
  await page.locator(".review-bar-next").click();
  await page.waitForTimeout(500);
  await shot("08-review-next");
  // 採否を外す
  await page.locator(".blk-hunk-pick").first().click();
  await page.waitForTimeout(300);
  await shot("08-review-off");
  console.log("bar:", await page.locator(".review-bar").innerText().catch(() => "none"));
  // コード表示
  await page.locator(".script-tools .seg", { hasText: "コード" }).click();
  await page.waitForTimeout(600);
  await page.locator(".review-bar-prev").click();
  await page.waitForTimeout(600);
  await shot("08-review-code");
  console.log("code hunks:", await page.locator(".cm-draft-hunk").count(), "del lines:", await page.locator(".cm-draft-del").count());
  // ダークでも見えること
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "dark";
    document.documentElement.classList.add("dark-theme");
    document.documentElement.classList.remove("light-theme");
  });
  await page.waitForTimeout(300);
  await shot("08-review-code-dark");
  await page.locator(".script-tools .seg", { hasText: "ブロック" }).click();
  await page.waitForTimeout(600);
  await shot("08-review-dark");
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "light";
    document.documentElement.classList.remove("dark-theme");
    document.documentElement.classList.add("light-theme");
  });

  // 行を選ぶと出るツールバーと、その場の入力（画面案「行を選ぶ」）
  await page.locator(".review-bar-close").click();
  await page.locator('.blk-line-row[data-from="27"]').click({ position: { x: 300, y: 30 } });
  await page.locator('.blk-line-row[data-from="28"]').click({ position: { x: 300, y: 10 }, modifiers: ["Shift"] });
  await page.waitForTimeout(400);
  console.log("selbar:", (await page.locator(".blk-selbar").innerText()).replace(/\n/g, " | "));
  await page.locator(".blk-selbar button.primary").click();
  await page.waitForTimeout(600);
  // 相談に使うエージェントを、偽の相談エージェントにする
  await page.locator(".blk-ask .agents-agent-chip").click();
  await page.locator('.agent-row[data-agent="local:alpha"] .agents-cb').first().click();
  await page.locator('.agent-row[data-agent="local:consult"] .agents-cb').first().click();
  await page.keyboard.press("Escape");
  await page.locator(".blk-ask-prompt").fill("二人のやりとりの続きを、一言だけ。");
  await page.waitForTimeout(300);
  await shot("05-select");
  // 相談の回答を、シナリオの行の位置で受け取る（画面案「相談の回答をシナリオで受け取る」。偽のエージェントは「続きを提案」に、後ろに追加する案を返す）
  await page.locator(".blk-ask .agents-op", { hasText: "続きを提案" }).click();
  await page.waitForSelector('.blk-hunk[data-hunk^="consult:"]', { timeout: 30_000 });
  await page.waitForTimeout(800);
  console.log("proposal:", (await page.locator(".blk-hunk-head").innerText()).replace(/\n/g, " | "), "/", (await page.locator(".blk-hunk-foot").innerText()).replace(/\n/g, " | "));
  await shot("06-inline");
  await page.locator(".blk-hunk-foot button", { hasText: "案でプレビュー" }).click();
  await page.waitForTimeout(2000);
  await shot("06-inline-preview");
}
