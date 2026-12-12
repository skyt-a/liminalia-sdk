import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeCli, openAiSide, startStudio, startTask, type StudioRun } from "./ai-e2e.ts";

/**
 * シナリオの中の差分で、変更ごとに採否を選んで反映する（docs/design/ai-mode.md 第 9 章。画面案「確認と反映」）。
 * チェックを外した変更は残り、同じ画面で残りを見て、「残りを反映」で反映できる。コード表示で、削除される行の装飾と追加される行の箱で見る。
 */
const FIRST = "アカリ「着いた……っ。この坂、こんなに長かったっけ」";
const SECOND = "アカリ「えっと……『また、ここに来られますように』！」";
// 離れた二か所を書き換える CLI のエージェント
const REWRITE = `const f=require('fs');const p='scenario/start.lim';f.writeFileSync(p,f.readFileSync(p,'utf8').replace(${JSON.stringify(FIRST)},'アカリ「一つ目の直し」').replace(${JSON.stringify(SECOND)},'アカリ「二つ目の直し」'))`;

describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("シナリオの中の差分で、変更を選んで反映（ブラウザ）", { timeout: 240_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({ tag: "hunk-e2e", agents: [fakeCli("two", "Two", REWRITE)] });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });
  const scenario = () => readFileSync(join(run.root, "scenario", "start.lim"), "utf8");

  it("チェックを外した変更を残して反映し、残りをあとで反映する", async () => {
    await startTask(run, { prompt: "二か所を直す", agents: ["local:two"] });
    const { page, errors } = await run.open();
    // 右の欄の AI で依頼を開くと、確認の要る案の変更が、開いているシナリオの行の位置に出る（確認のバーと、変更ごとの採否のチェック）
    const col = await openAiSide(page);
    await col.locator(".agents-item", { hasText: "二か所を直す" }).click();
    const bar = page.locator(".review-bar");
    await bar.locator(".review-bar-count", { hasText: "変更 2 か所" }).waitFor({ timeout: 60_000 });
    expect(await bar.locator(".review-bar-adopt").textContent()).toBe("選んだ 2 か所を反映");
    // 確認カードは、シナリオに出していることと、ファイルの行数を出す
    expect(await col.locator(".agent-card.is-ready .agent-inline-show").getAttribute("aria-pressed")).toBe("true");
    expect(await col.locator(".agent-card.is-ready .agent-file-delta").textContent()).toBe("+2 −2");
    // 一つ目の変更: 削除される行（いまの行）に印が付き、追加される行は、押せない行として、その後ろに差し込まれる。採否のチェックは入
    const first = page.locator(".cm-draft-hunk.cur");
    await first.waitFor();
    expect(await first.locator(".cm-draft-add").textContent()).toBe("アカリ「一つ目の直し」");
    expect(await first.locator(".cm-draft-pick").getAttribute("aria-checked")).toBe("true");
    expect(await page.locator(".cm-line.cm-draft-del.is-cur").textContent()).toBe(FIRST);
    await first.getByText("この変更をプレビュー", { exact: true }).click();
    await first.getByText("元の画面に戻す", { exact: true }).click();
    expect(await first.locator(".cm-draft-pick").getAttribute("aria-checked")).toBe("true");
    // 次の変更へ移ると、離れた二つ目の変更が見える所へ来る。そのチェックを外す
    await bar.locator(".review-bar-next").click();
    const second = page.locator(".cm-draft-hunk.cur", { hasText: "二つ目の直し" });
    await second.waitFor();
    expect(await bar.locator(".review-bar-at").textContent()).toBe("2 / 2");
    await second.locator(".cm-draft-pick").click();
    await page.locator(".cm-draft-hunk.cur.off").waitFor();
    expect(await second.locator(".cm-draft-pick").getAttribute("aria-checked")).toBe("false");
    expect(await bar.locator(".review-bar-adopt").textContent()).toBe("選んだ 1 か所を反映");
    await bar.locator(".review-bar-adopt").click();
    // 一つ目だけ入り、残りの変更が同じ画面に残る（確認のバーは「残り 1 か所」。カードのファイルの行に「一部反映済み」）
    await bar.locator(".review-bar-count", { hasText: "残り 1 か所" }).waitFor({ timeout: 30_000 });
    let now = scenario();
    expect(now).toContain("アカリ「一つ目の直し」");
    expect(now).toContain(SECOND);
    expect(await bar.locator(".agents-note", { hasText: "1 か所は反映済み" }).count()).toBe(1);
    expect(await bar.locator(".review-bar-adopt").textContent()).toBe("残りを反映");
    await col.locator(".agent-card.is-ready .agent-file .agents-pill", { hasText: "一部反映済み" }).waitFor({ timeout: 10_000 });
    await page.locator(".notice", { hasText: "1 か所を反映しました" }).waitFor();
    // 残りの変更が、削除される行の装飾と、追加される行の箱で出る
    await page.locator(".cm-draft-hunk").waitFor();
    expect(await page.locator(".cm-draft-hunk .cm-draft-add").textContent()).toContain("二つ目の直し");
    expect(await page.locator(".cm-draft-del").count()).toBe(1);
    // 残りを反映すると、確認のバーが消え、案は反映済みになる
    await bar.locator(".review-bar-adopt").click();
    await bar.waitFor({ state: "detached", timeout: 30_000 });
    await col.locator(".agent-card.is-adopted").waitFor({ timeout: 30_000 });
    now = scenario();
    expect(now).toContain("アカリ「一つ目の直し」");
    expect(now).toContain("アカリ「二つ目の直し」");
    expect(now.split("一つ目の直し")).toHaveLength(2);
    expect(await page.locator(".cm-draft-hunk").count()).toBe(0);
    expect(errors).toEqual([]);
    await page.close();
  });
});
