import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Page } from "playwright-core";
import { startStudio, type StudioRun } from "./ai-e2e.ts";

/**
 * プロジェクト設定（project-view.tsx）は、自分で保存した liminalia.json の変更では欄を作り直さない。
 * 保存すると開発サーバーの見張りが config-changed を送り、作品を読み直して「作品が変わった」が届く。前は、それを外の変更として
 * 欄を全部作り直していた（チェックを入れるたびに画面が読み直されたように見え、畳みとスクロールの位置も戻った）。
 * ほかのアプリやほかの画面が書いた変更は、これまでどおり読み直して出す。
 * Chrome が要るので、LIMINALIA_E2E_BROWSER=1 のときだけ動かす。
 */
describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("プロジェクト設定と、自分の保存の知らせ（ブラウザ）", { timeout: 240_000 }, () => {
  let run: StudioRun;
  const config = () => JSON.parse(readFileSync(join(run.root, "liminalia.json"), "utf8")) as Record<string, unknown>;

  beforeAll(async () => {
    run = await startStudio({ tag: "project-settings-follow-e2e", env: { LIMINALIA_EXIT_WITH_PARENT: "1" } });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  const showView = (page: Page, id: string) => page.evaluate((v) => (window as unknown as { __liminaliaStudio: { showView(id: string): void } }).__liminaliaStudio.showView(v), id);
  /** 欄に印を付ける（作り直されると印の無い新しい欄になる）。 */
  const mark = (page: Page, path: string) => page.locator(`[data-path="${path}"]`).evaluate((el) => (el.dataset.probe = "kept"));
  const kept = (page: Page, path: string) => page.locator(`[data-path="${path}"]`).evaluate((el) => el.dataset.probe === "kept");

  it("自分で保存した変更では欄を作り直さず、外で書いた変更は読み直して出す", async () => {
    const { page, errors } = await run.open({ width: 1400, height: 900 });
    await showView(page, "project");
    const author = page.locator('[data-path="author"] input');
    await author.waitFor();
    await mark(page, "author");

    // 文字の欄を直して欄を離れる（保存して、見張りの知らせが届くまで待つ）
    await author.fill("書いた人");
    await author.blur();
    await expect.poll(() => config().author, { timeout: 10_000 }).toBe("書いた人");
    await page.waitForTimeout(2_000);
    expect(await kept(page, "author")).toBe(true);

    // 検査の設定（作品の読み直しと検査も走らせる）でも作り直さない
    // 詳細設定に畳んである欄なので、開かずに値を替える
    await page.locator('[data-path="fmt.indent"] select').evaluate((s: HTMLSelectElement) => {
      s.selectedIndex = 1;
      s.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await expect.poll(() => (config().fmt as { indent?: unknown } | undefined)?.indent !== undefined, { timeout: 10_000 }).toBe(true);
    await page.waitForTimeout(2_000);
    expect(await kept(page, "author")).toBe(true);

    // 演出チェックのルールは、入れると重さの欄が出るので欄を作り直す。そのときも詳細設定は開いたまま、焦点はそのチェックに残す
    const advanced = page.locator(".proj-body details.proj-advanced");
    if (!(await advanced.evaluate((d) => (d as HTMLDetailsElement).open))) await advanced.locator("summary").click();
    const rule = page.locator('[data-path="check.rules"] input[type=checkbox]').nth(1);
    await rule.scrollIntoViewIfNeeded();
    await rule.click();
    await expect.poll(() => (config().check as { rules?: unknown[] } | undefined)?.rules?.length ?? 0, { timeout: 10_000 }).toBeGreaterThan(0);
    await page.waitForTimeout(1_000);
    expect(await advanced.evaluate((d) => (d as HTMLDetailsElement).open)).toBe(true);
    expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.closest("[data-path]")?.getAttribute("data-path"))).toBe("check.rules");

    // ほかのアプリが書いた変更は出す
    writeFileSync(join(run.root, "liminalia.json"), `${JSON.stringify({ ...config(), author: "外で書いた" }, null, 2)}\n`);
    await expect.poll(() => author.inputValue(), { timeout: 15_000 }).toBe("外で書いた");
    expect(errors).toEqual([]);
    await page.close();
  });
});
