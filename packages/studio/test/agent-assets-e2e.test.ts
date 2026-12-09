import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright-core";
import { fakeAcp, openAiTab, startStudio, startTask, type StudioRun } from "./ai-e2e.ts";

/**
 * 素材の変更（docs/design/ai-mode.md 第 10 章 3。画面案「素材の変更」）。偽のエージェントが、素材を増やし、書き換え、シナリオに使う行を足した案を、
 * 素材の画面の中で確認する。会話の確認カードの「素材 N 件を確認」から素材の画面へ移り、反映するもの、保存先、同じ名前があるときの扱い
 * （別の名前で追加、上書き）を選んで反映し、上書きした素材を元に戻す。別の名前で追加した素材は、シナリオを反映するとき、案で足した行の指定が新しい名前になる。
 * 音は鳴らさない。
 */
describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("素材の変更の確認（ブラウザ）", { timeout: 240_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({
      tag: "agent-assets-e2e",
      agents: [fakeAcp("alpha", "Alpha", "fake-acp.mjs")],
      // 保存先の選択に出るフォルダ
      before: (root) => mkdirSync(join(root, "assets", "backgrounds", "night"), { recursive: true }),
    });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  const mine = (path: string) => join(run.root, "assets", ...path.split("/"));
  const view = (page: Page) => page.locator('.view-surface[data-view="assets"]');
  /** 素材の種類の一覧の、その種類のボタン。 */
  const kind = (page: Page, name: string) => view(page).locator(".assets-kind", { hasText: name });
  /** 一覧の、案の素材のカード（file は素材の名前）。 */
  const tile = (page: Page, file: string) => view(page).locator(`.asset-tile.is-draft[data-path="${file}"]`);
  /** 一覧の、案の素材のカードに重なる、反映するものを選ぶチェック。 */
  const check = (page: Page, file: string) => view(page).locator(`.asset-cell:has(.asset-tile.is-draft[data-path="${file}"]) .asset-check`);
  /** 右の詳細の、案の素材（path は素材のフォルダからの相対）。 */
  const detail = (page: Page, path: string) => view(page).locator(`.assets-draft[data-asset="${path}"]`);

  it("案の素材を素材の画面で確認し、保存先と扱いを選んで反映し、上書きは元に戻せる。シナリオを反映すると、別の名前にした素材の指定が替わる", async () => {
    const dusk = readFileSync(mine("backgrounds/hill_dusk.webp"));
    await startTask(run, { prompt: "足す: @bg hill_dusk.webp time=300ms\n素材: backgrounds/cape_dawn.png\n素材: sound/wind_soft.wav\n素材: backgrounds/hill_dusk.webp", agents: [{ id: "local:alpha", options: { approvals: "all" } }] });
    const { page, errors } = await run.open();
    // 「AI」のタブで依頼を開く。確認待ちになると、素材の変更のある案の確認カードに「素材 3 件を確認」が出る。押すと、素材の画面へ移る
    const mid = await openAiTab(page);
    await page.locator(".agents-pane.list .agents-item").first().click();
    const entry = mid.locator(".agent-card.is-ready .agent-assets-entry");
    await entry.waitFor({ timeout: 60_000 });
    expect((await entry.textContent())?.trim()).toBe("素材 3 件を確認");
    await entry.click();
    const bar = view(page).locator(".assets-review-bar");
    await bar.waitFor();
    // 一覧の上の帯: 案、依頼の題、素材の数、選んだ素材を反映、シナリオの変更を確認、案を閉じる
    expect((await bar.locator(".agents-chip").textContent())?.trim()).toBe("案 A");
    // 素材の数は、案の素材の一覧を読み終えると出る
    await bar.locator(".agents-note", { hasText: "素材 3 件" }).waitFor({ timeout: 30_000 });
    expect((await bar.locator('[data-act="adopt-assets"]').textContent())?.trim()).toBe("選んだ 3 件を反映");
    expect(await bar.locator('[data-act="show-scenario"]').count()).toBe(1);
    // 種類の一覧には、案が追加した数と、変更した数が付く
    expect(await kind(page, "背景").locator(".assets-kind-draft .agents-pill").allTextContents()).toEqual(["+1", "変更 1"]);
    expect(await kind(page, "効果音").locator(".assets-kind-draft .agents-pill").allTextContents()).toEqual(["+1"]);
    // 背景: 案の素材が一覧の先頭に出る（追加、変更）。絞り込みに「案の変更」
    await kind(page, "背景").click();
    await tile(page, "cape_dawn.png").waitFor();
    expect(await view(page).locator(".asset-tile.is-draft").evaluateAll((els) => els.map((e) => `${e.getAttribute("data-path")}:${e.getAttribute("data-draft")}`))).toEqual(["cape_dawn.png:added", "hill_dusk.webp:modified"]);
    expect(await view(page).locator(".assets-grid > *").first().locator(".asset-tile.is-draft").count()).toBe(1);
    expect(await view(page).locator('.assets-filter[data-filter="draft"] .assets-filter-count').textContent()).toBe("2");

    // 追加の画像: 見本の画像が読め、大きさと保存先の選択、使用箇所が出る
    await tile(page, "cape_dawn.png").click();
    const dawn = detail(page, "backgrounds/cape_dawn.png");
    await dawn.waitFor();
    await page.waitForFunction(() => {
      const img = document.querySelector<HTMLImageElement>('.assets-draft[data-asset="backgrounds/cape_dawn.png"] .assets-draft-thumb img');
      return !!img && img.complete && img.naturalWidth === 1280;
    });
    expect(await view(page).locator(".assets-draft-head .assets-title").textContent()).toBe("cape_dawn.png");
    expect(await view(page).locator(".assets-draft-head .agents-pill").textContent()).toBe("追加");
    expect(await view(page).locator(".assets-draft-head .agents-note").textContent()).toBe("1280 × 720");
    expect(await dawn.locator("select[data-place] option").allTextContents()).toEqual(["assets/backgrounds/", "assets/backgrounds/night/"]);
    expect(await dawn.locator("select[data-place]").inputValue()).toBe("backgrounds");
    expect(await dawn.locator(".assets-draft-uses .agents-note").textContent()).toBe("案 A では使用箇所なし");
    // 同じ名前があるもの: 今の素材と案の見本、既存素材を上書き（既定）か別名で追加、使用箇所
    await tile(page, "hill_dusk.webp").click();
    const dusky = detail(page, "backgrounds/hill_dusk.webp");
    await dusky.waitFor();
    expect(await view(page).locator(".assets-draft-head .agents-pill").textContent()).toBe("変更");
    expect(await dusky.locator(".assets-draft-ba .assets-draft-thumb").count()).toBe(2);
    expect(await dusky.locator(".assets-draft-side .agents-note:not(.tn)").allTextContents()).toEqual(["今の素材", "案 A"]);
    expect(await dusky.locator(".assets-draft-choice b").textContent()).toBe("同じ名前の素材があります");
    expect((await dusky.locator(".assets-draft-choice label").allTextContents()).map((t) => t.trim())).toEqual(["別の名前で追加hill_dusk_2.webp", "上書き"]);
    expect(await dusky.locator('[data-conflict="overwrite"]').isChecked()).toBe(true);
    expect(await dusky.locator(".assets-draft-use .mono").textContent()).toMatch(/^start\.lim \d+ 行$/);
    expect(await dusky.locator(".assets-draft-uses > .agents-note").textContent()).toMatch(/^案 A の start\.lim \d+ 行ほか 1 か所で使用$/);
    // 「画像を比較」で、見本を大きくして並べる
    await dusky.locator(".assets-draft-compare").click();
    await dusky.locator(".assets-draft-ba.is-large").waitFor();
    await dusky.locator(".assets-draft-compare").click();
    // 追加の音: 試聴の欄（押さない）
    await kind(page, "効果音").click();
    await tile(page, "wind_soft.wav").click();
    const wind = detail(page, "sound/wind_soft.wav");
    await wind.waitFor();
    expect(await wind.locator('.assets-draft-thumb[data-media="audio"] audio').count()).toBe(1);

    // 一回目: 音は外し、保存先を選び、上書きを選んで反映する
    await check(page, "wind_soft.wav").uncheck();
    await expect.poll(async () => (await bar.locator('[data-act="adopt-assets"]').textContent())?.trim()).toBe("選んだ 2 件を反映");
    await kind(page, "背景").click();
    await tile(page, "cape_dawn.png").click();
    await dawn.locator("select[data-place]").selectOption("backgrounds/night");
    await tile(page, "hill_dusk.webp").click();
    await dusky.locator('[data-conflict="overwrite"]').check();
    await bar.locator('[data-act="adopt-assets"]').click();
    await vi.waitFor(() => expect(existsSync(mine("backgrounds/night/cape_dawn.png"))).toBe(true), { timeout: 30_000 });
    await tile(page, "hill_dusk.webp").and(page.locator('[data-draft="adopted"]')).waitFor({ timeout: 30_000 });
    expect(existsSync(mine("backgrounds/cape_dawn.png"))).toBe(false);
    expect(readFileSync(mine("backgrounds/hill_dusk.webp")).includes("ai\0bgimage/hill_dusk.webp")).toBe(true);
    expect(existsSync(mine("sound/wind_soft.wav"))).toBe(false);
    // 上書きの元の素材は、ごみ箱にある
    const trashed = readdirSync(join(run.root, ".liminalia", "trash"));
    expect(trashed).toHaveLength(1);
    expect(readFileSync(join(run.root, ".liminalia", "trash", trashed[0]!, "backgrounds", "hill_dusk.webp"))).toEqual(dusk);
    expect(await dusky.locator(".assets-draft-note").textContent()).toBe("上書きしました（元の素材はごみ箱に移動しました）");
    // 反映済みの素材には、反映するものを選ぶチェックを出さない。残りは音の一件（外してあるので、選んだ数は 0）
    expect(await check(page, "hill_dusk.webp").count()).toBe(0);
    expect(await bar.locator('[data-act="adopt-assets"]').isDisabled()).toBe(true);
    await page.locator(".notice", { hasText: "素材 2 件を反映しました" }).waitFor();

    // 元に戻す: 元の素材が戻り、また「変更」になる（上書きした案の素材は、ごみ箱へ）
    await dusky.locator('[data-act="restore"]').click();
    await tile(page, "hill_dusk.webp").and(page.locator('[data-draft="modified"]')).waitFor({ timeout: 30_000 });
    expect(readFileSync(mine("backgrounds/hill_dusk.webp"))).toEqual(dusk);
    expect(readdirSync(join(run.root, ".liminalia", "trash"))).toHaveLength(1);

    // 二回目: 別の名前で追加にして、この素材だけを反映する（詳細の「この素材を反映」）。音は、一覧のチェックを入れて、帯から反映する
    await tile(page, "hill_dusk.webp").click();
    // 選んだ扱い（上書き）は、元に戻したあとも残る。今度は、別の名前で追加する
    expect(await dusky.locator('[data-conflict="overwrite"]').isChecked()).toBe(true);
    await dusky.locator('[data-conflict="rename"]').check();
    await dusky.locator('[data-act="adopt-one"]').click();
    await vi.waitFor(() => expect(existsSync(mine("backgrounds/hill_dusk_2.webp"))).toBe(true), { timeout: 30_000 });
    expect(readFileSync(mine("backgrounds/hill_dusk.webp"))).toEqual(dusk);
    expect(readFileSync(mine("backgrounds/hill_dusk_2.webp")).includes("ai\0bgimage/hill_dusk.webp")).toBe(true);
    await expect.poll(() => dusky.locator(".assets-draft-note").textContent(), { timeout: 10_000 }).toBe("backgrounds/hill_dusk_2.webp として追加しました");
    expect(await view(page).locator(".assets-draft-head .assets-title").textContent()).toBe("hill_dusk_2.webp");
    expect(await tile(page, "hill_dusk_2.webp").locator(".agents-pill").textContent()).toBe("別名で追加済み");
    expect(await tile(page, "hill_dusk_2.webp").locator(".asset-meta").textContent()).toBe("使用箇所なし");
    await kind(page, "効果音").click();
    await check(page, "wind_soft.wav").check();
    await expect.poll(async () => (await bar.locator('[data-act="adopt-assets"]').textContent())?.trim()).toBe("選んだ 1 件を反映");
    await bar.locator('[data-act="adopt-assets"]').click();
    await vi.waitFor(() => expect(existsSync(mine("sound/wind_soft.wav"))).toBe(true), { timeout: 30_000 });

    // 素材の反映のお知らせの「元に戻す」: 足した素材はごみ箱へ入り、案の素材の一覧で、また反映できるものに戻る
    const adoptedNote = page.locator(".notice", { hasText: "素材 1 件を反映しました" });
    await adoptedNote.locator(".notice-action", { hasText: "元に戻す" }).click();
    await vi.waitFor(() => expect(existsSync(mine("sound/wind_soft.wav"))).toBe(false), { timeout: 30_000 });
    await page.locator(".notice", { hasText: "素材 1 件の反映を元に戻しました" }).waitFor();
    await expect.poll(async () => check(page, "wind_soft.wav").count(), { timeout: 30_000 }).toBe(1);
    // もう一度反映する
    await check(page, "wind_soft.wav").check();
    await expect.poll(async () => (await bar.locator('[data-act="adopt-assets"]').textContent())?.trim()).toBe("選んだ 1 件を反映");
    await bar.locator('[data-act="adopt-assets"]').click();
    await vi.waitFor(() => expect(existsSync(mine("sound/wind_soft.wav"))).toBe(true), { timeout: 30_000 });

    // 「シナリオの変更を確認」で、シナリオの中の差分へ移る。反映すると、案で足した行の指定が、別の名前に替わる（もとからある行の指定は変わらない）
    await bar.locator('[data-act="show-scenario"]').click();
    const review = page.locator(".desk .review-bar:not(.assets-review-bar)");
    await review.waitFor({ timeout: 30_000 });
    await review.locator(".review-bar-adopt").click();
    await vi.waitFor(() => expect(readFileSync(join(run.root, "scenario", "start.lim"), "utf8")).toContain("@bg hill_dusk_2.webp time=300ms"), { timeout: 30_000 });
    const start = readFileSync(join(run.root, "scenario", "start.lim"), "utf8");
    expect(start.split("\n").filter((l) => l === "@bg hill_dusk.webp")).toHaveLength(1);
    expect(errors).toEqual([]);
    await page.close();
  });
});
