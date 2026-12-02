import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Frame, Page } from "playwright-core";
import { fakeAcp, pickAgents, startStudio, tasks, type StudioRun } from "./ai-e2e.ts";

/**
 * エディタに統合した AI の流れ（docs/design/ai-mode.md 第 4.7 章、第 10 章 4、第 11 章）を、偽のエージェントで通す。
 * - プレビューの上で場所を選んでコメントを付け、「まとめて AI で修正」から依頼し、すべて反映すると、対象のコメントが解決済みになる
 * - チェックの問題から「AI で修正」で、その問題を対象にした依頼を始める
 * - 「AI を使う」が切のとき、主な画面のどこにも AI の入口が出ない（入のときに、同じ数え方で入口が出ていることを、対照に取る）
 */
/** チェックでエラーになる行（無い素材と、無いシーンへのジャンプ）。 */
const BROKEN = "\n# broken\n@bg no_such_file.webp\n@jump #nowhere\n";

describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("エディタに統合した AI の流れ（ブラウザ）", { timeout: 240_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({
      tag: "ai-flows-e2e",
      agents: [fakeAcp("alpha", "Alpha", "fake-acp.mjs")],
      // どこからも行けないシーンに、チェックの問題を置く（はじめからの流れは変えない）
      before: (root) => appendFileSync(join(root, "scenario", "epilogue.lim"), BROKEN),
    });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  type Thread = { id: string; file: string; line: number; resolved?: boolean; stage?: { x: number; y: number }; comments: { body: string }[] };
  const threads = async () => ((await (await run.get("reviews")).json()) as { threads: Thread[] }).threads;
  /** プレビューの枠（URL に含む印で探す）。 */
  async function stageFrame(page: Page): Promise<Frame> {
    await expect.poll(() => page.frames().some((x) => x.url().includes("studio=1")), { timeout: 30_000 }).toBe(true);
    return page.frames().find((x) => x.url().includes("studio=1"))!;
  }
  const show = (page: Page, id: string) => page.evaluate((v) => (window as unknown as { __liminaliaStudio: { showView(id: string): void } }).__liminaliaStudio.showView(v), id);

  it("プレビューでコメントを付け、「まとめて AI で修正」から依頼し、すべて反映すると、コメントが解決済みになる", async () => {
    const { page, errors } = await run.open();
    try {
      const frame = await stageFrame(page);
      await frame.waitForSelector(".message[data-lim-source]", { timeout: 60_000 });
      // プレビューの「コメント」を押すと、プレビューの上で場所を選ぶ待ちになる。押した場所に、コメントの入力が開く
      await page.locator(".stage-mark").click();
      expect(await page.locator(".stage-mark").getAttribute("aria-pressed")).toBe("true");
      const layer = page.locator(".stage-mark-layer");
      await layer.waitFor();
      const box = (await layer.boundingBox())!;
      await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.8);
      const card = page.locator(".stage-mark-card");
      await card.waitFor();
      const line = Number(await card.getAttribute("data-line"));
      expect(line).toBeGreaterThan(0);
      // スクリーンショットは添えない（添えると、保存したあとに開発サーバーが撮る）
      const shot = card.locator(".stage-mark-shot .agents-cb");
      if ((await shot.count()) > 0 && (await shot.getAttribute("aria-checked")) === "true") await shot.click();
      await card.locator(".stage-mark-input").fill("ここの言い回しを、もう少しやわらかく。");
      await card.locator(".stage-mark-post").click();
      await card.waitFor({ state: "detached" });
      // コメントは、その場面の行と、画面の中の場所を持つ。プレビューの上のピンと、プレビューの下の「未解決のコメント」の並びに出る
      await expect.poll(async () => (await threads()).length, { timeout: 10_000 }).toBe(1);
      const made = (await threads())[0]!;
      expect(made).toMatchObject({ file: "start", line, comments: [{ body: "ここの言い回しを、もう少しやわらかく。" }] });
      expect(made.stage?.x).toBeGreaterThan(0.3);
      expect(made.stage?.y).toBeGreaterThan(0.6);
      await page.locator(".stage-pin").first().waitFor();
      const open = page.locator(".open-reviews");
      await open.waitFor();
      expect(await open.locator(".open-reviews-count").textContent()).toBe("1");
      expect(await open.locator(`.open-review[data-review="${made.id}"]`).count()).toBe(1);

      // 「まとめて AI で修正」: 右の欄の AI が開き、そのコメントを対象にした依頼の入力欄になる（送信しない）
      await open.locator(".open-reviews-fix").click();
      const col = page.locator("aside.right .ai-col");
      await col.locator(".agents-tgt-comments").waitFor({ timeout: 10_000 });
      expect(await col.locator(".agents-tgt-comments .agents-tgt-text").textContent()).toBe("コメント 1 件");
      expect(await col.locator(".agents-cmp").getAttribute("data-kind")).toBe("task");
      expect(await col.locator(".agents-prompt").inputValue()).toBe("コメントの内容を直してください。");
      // 入力欄の上に、対象のコメントの一覧と、「反映したらコメントを解決」（既定は入）
      const list = col.locator(".agents-comments");
      expect(await list.locator(`.agents-comment[data-review="${made.id}"] .agents-comment-text`).textContent()).toBe("ここの言い回しを、もう少しやわらかく。");
      const resolveAfter = list.locator(".agents-comments-opt").nth(1).locator(".agents-cb");
      expect(await resolveAfter.getAttribute("aria-checked")).toBe("true");
      expect((await tasks(run)).length).toBe(0);
      // 送信する（承認は求めない設定）。依頼に添える文に、コメントの本文が入る
      await pickAgents(col, ["local:alpha"], { approval: "all" });
      await col.locator(".agents-send").click();
      await col.locator(".agent-card.is-ready").waitFor({ timeout: 60_000 });
      const sent = (await tasks(run))[0]!;
      expect(sent.prompt).toContain("コメントの内容を直してください。");
      expect(sent.prompt).toContain("ここの言い回しを、もう少しやわらかく。");
      // 依頼の途中は、コメントはまだ未解決（確認待ちでも解決しない）
      expect((await threads())[0]!.resolved ?? false).toBe(false);
      // すべて反映すると、対象のコメントが解決済みになり、未解決のコメントの並びが消える
      await col.locator(".agent-card.is-ready .agent-adopt").click();
      await col.locator(".agent-card.is-adopted").waitFor({ timeout: 30_000 });
      await expect.poll(async () => (await threads())[0]!.resolved, { timeout: 10_000 }).toBe(true);
      await open.waitFor({ state: "detached" });
      expect(readFileSync(join(run.root, "scenario", "start.lim"), "utf8")).toContain("AI が足した行。");
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("チェックの問題から「AI で修正」で、その問題を対象にした依頼の入力欄を開き、送信すると、問題の写しが頼みに添う", async () => {
    const { page, errors } = await run.open();
    try {
      const before = (await tasks(run)).length;
      await page.locator(".tabs-main .tab", { hasText: /^チェック/ }).click();
      // 問題の行（無い素材）に、「AI で修正」がある
      const row = page.locator("li.check-row", { hasText: "no_such_file.webp" }).first();
      await row.waitFor({ timeout: 60_000 });
      await row.locator(".check-row-ai").click();
      // チェックの画面の右に AI が開き、その問題を対象にした依頼の入力欄になる（送信しない）
      const side = page.locator(".check-surface .ai-side");
      const tag = side.locator('.agents-tgt[data-target="problem"]');
      await tag.waitFor({ timeout: 10_000 });
      expect(await tag.count()).toBe(1);
      expect(await tag.locator(".agents-pill").textContent()).toBe("エラー");
      expect(await tag.locator(".agents-tgt-text").textContent()).toMatch(/^epilogue\.lim \d+ 行$/);
      expect(await side.locator(".agents-cmp").getAttribute("data-kind")).toBe("task");
      expect(await side.locator(".agents-prompt").inputValue()).toBe("選んだ問題を修正してください。");
      expect(await side.locator(".agents-problems-chip").textContent()).toBe("チェックの結果");
      expect(await page.locator(".topbar-ai").getAttribute("aria-pressed")).toBe("true");
      expect((await tasks(run)).length).toBe(before);
      // 問題をチェックで選ぶと、まとめて渡せる（二件）
      await page.locator("li.check-row", { hasText: "nowhere" }).first().locator(".check-row-pick").click();
      await row.locator(".check-row-pick").click();
      const picked = page.locator(".check-fix-picked");
      await picked.waitFor();
      await picked.click();
      await expect.poll(() => tag.count()).toBe(2);
      // タグの × で、問題を一つ外せる（無いシーンへのジャンプの問題を外し、無い素材の問題を残す）
      await side.locator('.agents-tgt[data-target="problem"][title*="nowhere"] .agents-tgt-x').click();
      await expect.poll(() => tag.count()).toBe(1);
      expect(await tag.getAttribute("title")).toContain("no_such_file.webp");
      // 送信する: 頼みに、問題の写し（種別、場所、文）が引用として添う
      await pickAgents(side, ["local:alpha"], { approval: "all" });
      await side.locator(".agents-send").click();
      await side.locator(".agent-card").first().waitFor({ timeout: 30_000 });
      const sent = (await tasks(run)).find((t) => t.prompt.includes("選んだ問題を修正してください。"))!;
      expect(sent.prompt).toContain("no_such_file.webp");
      expect(sent.prompt).toContain("epilogue");
      // 会話の見出しに、対象の資料を添えたことが出る
      await side.locator('.agents-attached[data-attached="context"]').waitFor({ timeout: 10_000 });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("「AI を使う」が切のとき、主な画面のどこにも AI の入口が出ない（入のときは、同じ数え方で出ている）", async () => {
    /** AI の入口（開く、頼む、切り替える操作と、AI の欄）。コメントの機能そのもの（付ける、数）は、AI の機能ではないので数えない。 */
    const ENTRANCES = [
      ".topbar .tab-ai",
      ".topbar .topbar-ai",
      ".right-tab-ai",
      ".right-ai-expand",
      ".stage-pick",
      ".blk-selbar",
      ".open-reviews-fix",
      ".ai-col",
      ".ai-side",
      ".agents-cmp",
      '.check-tabs .seg[data-tab="routines"]',
      ".check-row-ai",
      ".check-row-pick",
      ".check-ai",
      ".reviews-fix",
      ".map-selbar-ai",
      ".chars-consult",
      '[data-tab="ai"]',
      ".agent-ai-switch ~ .agents-set-item",
    ].join(", ");
    /** 主な画面を回って、画面ごとの AI の入口の数を数える。 */
    const count = async (page: Page): Promise<Record<string, number>> => {
      const out: Record<string, number> = {};
      const here = () => page.locator(ENTRANCES).count();
      // シナリオ: 行を選ぶ（AI を使うときは、ツールバーが出る）。未解決のコメントの並びも出ている
      await page.locator('.blk-line-row[data-from="27"]').click({ position: { x: 300, y: 30 } });
      await page.locator('.blk-line-row[data-from="28"]').click({ position: { x: 300, y: 10 }, modifiers: ["Shift"] });
      await page.locator(".open-reviews").waitFor();
      out.desk = await here();
      // チェック: 問題の行が出るまで待つ
      await show(page, "check");
      await page.locator("li.check-row", { hasText: "no_such_file.webp" }).first().waitFor({ timeout: 60_000 });
      out.check = await here();
      // コメント
      await show(page, "reviews");
      await page.locator(".reviews-row").first().waitFor();
      out.reviews = await here();
      // フローチャート: カードを押して選ぶ
      await show(page, "map");
      await page.locator(".map-card").first().click();
      await page.locator(".map-selbar").waitFor();
      out.map = await here();
      // キャラクター、素材（素材を一つ選ぶ）、画面パーツとCSS
      await show(page, "cast");
      await page.locator(".chars-layout").waitFor();
      out.cast = await here();
      await show(page, "assets");
      await page.locator('.view-surface[data-view="assets"] .asset-tile').first().click();
      await page.locator('.view-surface[data-view="assets"] .assets-detail').waitFor();
      out.assets = await here();
      await show(page, "screens");
      await page.locator('.view-surface[data-view="screens"] .screens-item').first().waitFor();
      out.screens = await here();
      // Studio の設定（AI の節）
      await show(page, "desk");
      await page.locator(".topbar-more").click();
      await page.locator(".ctx-menu [role=menuitem]", { hasText: "Studio 設定" }).click();
      await page.locator("dialog.studio-settings[open]").waitFor();
      out.settings = await here();
      await page.locator("dialog.studio-settings .studio-settings-close").click();
      // ⌘K（検索とコマンド）に並ぶ、AI の操作
      await page.locator(".topbar-search").click();
      await page.locator(".quick-input").fill("AI");
      await page.locator(".quick-list").waitFor();
      out.quick = await page.locator(".quick-list li", { hasText: /AI に相談|右の欄の AI|エージェントの設定|定期実行/ }).count();
      await page.keyboard.press("Escape");
      return out;
    };
    // 未解決のコメントを一つ置く（コメントの機能は、AI を使わなくても出る。「まとめて AI で修正」だけが AI の入口）
    expect((await run.post("reviews", { kind: "create", file: "start", line: 27, text: "アカリ「着いた……っ。この坂、こんなに長かったっけ」", body: "AI を使わないときも出るコメント" })).status).toBe(200);

    // 入のとき: どの画面にも、AI の入口が出ている
    const on = await run.open();
    const withAi = await count(on.page);
    for (const [screen, n] of Object.entries(withAi)) expect([screen, n > 0]).toEqual([screen, true]);
    expect(on.errors).toEqual([]);
    await on.page.close();

    // 切にする（ローカル設定の studio.json。新規プロジェクトの質問で「使わない」を選んだときと同じ値）
    mkdirSync(join(run.root, ".liminalia"), { recursive: true });
    const file = join(run.root, ".liminalia", "studio.json");
    const state = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...state, ai: { enabled: false } }));
    try {
      const off = await run.open();
      const withoutAi = await count(off.page);
      expect(withoutAi).toEqual(Object.fromEntries(Object.keys(withAi).map((k) => [k, 0])));
      // コメントの機能は残る（プレビューの「コメント」、未解決のコメントの並び、コメントの画面の行）
      expect(await off.page.locator(".stage-mark").count()).toBe(1);
      expect(await off.page.locator(".open-reviews .open-review").count()).toBeGreaterThan(0);
      // 設定の「AI を使う」の切り替えだけは残る（入へ戻す入口）
      await off.page.locator(".topbar-more").click();
      await off.page.locator(".ctx-menu [role=menuitem]", { hasText: "Studio 設定" }).click();
      expect(await off.page.locator("dialog.studio-settings[open] .agent-ai-switch input").isChecked()).toBe(false);
      expect(off.errors).toEqual([]);
      await off.page.close();
    } finally {
      writeFileSync(file, JSON.stringify(state));
    }
  });
});
