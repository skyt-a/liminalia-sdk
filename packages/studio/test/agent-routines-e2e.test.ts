import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright-core";
import { fakeAcp, startStudio, type StudioRun } from "./ai-e2e.ts";

/**
 * 定期実行（docs/design/ai-mode.md 第 10 章 2。画面案「定期実行」）。チェックの画面の中の面（agent-routines-view.tsx）を、偽のエージェントで通す。
 * 追加、予定と実行する内容の編集（ローカル設定 studio.json に残る）、今すぐ実行、結果の指摘、指摘から AI の入力欄、無視、
 * Studio を開いたときの実行（時計）、終わったときのお知らせ。
 */
describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("定期実行（ブラウザ）", { timeout: 240_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({ tag: "routines-e2e", agents: [fakeAcp("consult", "Consult", "fake-acp-consult.mjs")] });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  type Routine = { id: string; name: string; enabled: boolean; schedule: { kind: string; time?: string; day?: number }; run: string[]; agent?: { id: string }; notify: { found: boolean; clean: boolean } };
  const studioState = () => JSON.parse(readFileSync(join(run.root, ".liminalia", "studio.json"), "utf8")) as { aiRoutines?: Routine[] };
  /** チェックの画面の「定期実行」の面を開く。 */
  const openRoutines = async (page: Page) => {
    await page.locator(".tabs-main .tab", { hasText: /^チェック/ }).click();
    await page.locator('.check-tabs .seg[data-tab="routines"]').click();
    await page.locator(".routines-body").waitFor();
    return page.locator(".routines-body");
  };

  it("追加し、予定と実行する内容を直し、今すぐ実行して指摘を読み、指摘から AI の入力欄を開き、無視できる", async () => {
    const { page, errors } = await run.open();
    // 定期実行は、チェックの画面の「問題｜定期実行」の切り替えの中にある（「AI」のタブの中の画面ではない）
    const body = await openRoutines(page);
    expect(await page.locator('.check-tabs .seg[data-tab="routines"]').getAttribute("aria-pressed")).toBe("true");
    // まだ何もないときは、そう出す。実行していないので、結果の欄に「実行中…」は出ない
    await body.locator(".routines-list .agents-list-note").waitFor();
    expect(await body.locator(".routines-list .agents-list-note").textContent()).toBe("定期実行はまだありません");
    expect(await body.locator(".routines-result .routines-none").textContent()).toBe("実行結果はありません");
    expect(await body.locator(".routines-running").count()).toBe(0);

    // 追加: 毎日 2:00 に構文チェック。名前を直せる
    await page.locator(".check-head .routines-add").click();
    await body.locator(".routines-item.on").waitFor();
    expect(await body.locator(".routines-title").inputValue()).toBe("新しい定期実行");
    expect(await body.locator(".routines-next").textContent()).toContain("次の実行");
    await body.locator(".routines-title").fill("毎晩の確認");
    await body.locator(".routines-title").blur();
    // 実行する内容: 「AI で確認」を足し、エージェントを選ぶ。読み取りだけであることが出る
    await body.locator("input[data-kind=aiReview]").check();
    expect(await body.locator(".routines-readonly").textContent()).toBe("読み取りだけ");
    // エージェントの選択は、エージェントの一覧を読み終えると出る（はじめて読むとき、開発サーバーは ACP Registry も取りに行くので、重いときは時間がかかる）
    await body.locator(".routines-agent").waitFor({ timeout: 60_000 });
    await body.locator(".routines-agent").selectOption("local:consult");
    // 最後の一つは外せない（構文チェックを外すと、残った「AI で確認」は外せなくなる）
    await body.locator("input[data-kind=check]").uncheck();
    expect(await body.locator("input[data-kind=aiReview]").isDisabled()).toBe(true);
    expect(await body.locator("input[data-kind=aiReview]").isChecked()).toBe(true);
    await body.locator("input[data-kind=check]").check();
    expect(await body.locator("input[data-kind=aiReview]").isDisabled()).toBe(false);
    // スケジュール: 毎週にすると曜日の欄が出る
    expect(await body.locator(".routines-day").count()).toBe(0);
    await body.locator(".routines-repeat").selectOption("weekly");
    await body.locator(".routines-day").selectOption("1");
    await body.locator(".routines-time").fill("09:30");
    await body.locator(".routines-time").blur();
    await expect.poll(() => body.locator(".routines-item .agents-item-time").textContent()).toContain("9:30");
    await body.locator(".routines-repeat").selectOption("daily");
    expect(await body.locator(".routines-day").count()).toBe(0);
    // ローカル設定（studio.json）に、直したものが残る（書き込みは順に行うので、最後のものが書かれるまで待つ。追加したときも毎日なので、時刻まで見る）
    await vi.waitFor(() => expect(studioState().aiRoutines?.[0]?.schedule).toEqual({ kind: "daily", time: "09:30" }), { timeout: 10_000 });
    const saved = studioState().aiRoutines!;
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ name: "毎晩の確認", enabled: true, schedule: { kind: "daily", time: "09:30" }, run: ["check", "aiReview"], agent: { id: "local:consult" }, notify: { found: true, clean: false } });
    // 共同作者に届く共有の置き場（shared.json）には入れない
    expect(existsSync(join(run.root, ".liminalia", "shared.json")) ? readFileSync(join(run.root, ".liminalia", "shared.json"), "utf8") : "").not.toContain("aiRoutines");

    // 今すぐ実行: 終わると履歴と結果が出る。「AI で確認」の表記ゆれ（偽のエージェント）が指摘として出る
    await body.locator(".routines-run-now").click();
    await body.locator(".routines-history .routines-run").waitFor({ timeout: 60_000 });
    const card = body.locator(".routines-finding[data-kind=variant]");
    await card.waitFor({ timeout: 20_000 });
    expect(await body.locator(".routines-findings .routines-counts [data-kind=variant]").textContent()).toBe("表記ゆれ 1");
    expect(await card.locator(".routines-place").textContent()).toBe("start.lim 1 行");
    expect(await card.locator(".routines-text").textContent()).toBe("呼び方の揺れ");
    expect(await card.locator(".routines-actions button").allTextContents()).toEqual(["AI で修正", "AI に相談", "1 行を開く", "無視"]);
    // 結果の見出しに、指摘をまとめて AI に渡す操作が出る
    expect((await body.locator(".routines-fix-all").textContent())?.trim()).toBe("1 件を AI で修正");
    // 終わったときのお知らせ（指摘があったとき）
    await page.getByText(/定期実行「毎晩の確認」完了: 指摘 \d+ 件/).first().waitFor({ timeout: 10_000 });

    // 指摘の「AI に相談」: チェックの画面の右の AI が開き、その指摘を対象にした入力欄になる（送信しない。種類は相談）
    await card.locator(".routines-consult").click();
    const side = page.locator(".ai-side");
    await side.locator('.agents-tgt[data-target="problem"]').waitFor({ timeout: 10_000 });
    expect(await side.locator('.agents-tgt[data-target="problem"] .agents-pill').textContent()).toBe("表記ゆれ");
    expect(await side.locator('.agents-tgt[data-target="problem"] .agents-tgt-text').textContent()).toBe("start.lim 1 行");
    expect(await side.locator(".agents-cmp").getAttribute("data-kind")).toBe("consult");
    expect(await side.locator(".agents-prompt").inputValue()).not.toBe("");
    // 「AI で修正」にすると、同じ入力欄が依頼になる
    await card.locator(".routines-fix").click();
    await side.locator('.agents-cmp[data-kind="task"]').waitFor();
    // 入力欄を開くだけで、送信はしない（依頼は一つも増えていない）
    expect(await side.locator(".agents-item").count()).toBe(0);
    // 画面は定期実行のまま。指摘を無視すると隠れ、戻せる
    await card.locator(".routines-ignore").click();
    await card.waitFor({ state: "detached" });
    expect(await body.locator(".routines-clean").textContent()).toBe("指摘はありません");
    await body.locator(".routines-show-ignored").click();
    expect(await body.locator(".routines-finding.is-ignored").count()).toBe(1);
    await body.locator(".routines-finding.is-ignored .routines-restore").click();
    await body.locator(".routines-finding[data-kind=variant]:not(.is-ignored)").waitFor();

    // 削除（名前の行の「…」のメニューから。確認してから）。履歴も消える
    await body.locator(".routines-more").click();
    await page.getByRole("menuitem", { name: "削除" }).click();
    await page.locator("dialog[open] footer .primary").click();
    await body.locator(".routines-list .agents-list-note").waitFor();
    expect(errors).toEqual([]);
    await page.close();
  });

  it("「Studio 起動時」の定期実行は、画面を開くと一度だけ動く。開き直しても近いうちは重ねて動かさず、無効にしたものは動かさない", async () => {
    mkdirSync(join(run.root, ".liminalia"), { recursive: true });
    writeFileSync(
      join(run.root, ".liminalia", "studio.json"),
      JSON.stringify({
        aiRoutines: [
          { id: "on-open", name: "開いたときの確認", enabled: true, schedule: { kind: "open" }, run: ["check"], notify: { found: true, clean: true } },
          { id: "off", name: "切にした確認", enabled: false, schedule: { kind: "open" }, run: ["check"], notify: { found: true, clean: false } },
        ],
      }),
    );
    const { page } = await run.open();
    // 時計は、予定を読み終えてから動く。終わるとお知らせが出る（指摘がなくても知らせる設定）
    const notice = page.locator(".notice", { hasText: /定期実行「開いたときの確認」完了/ });
    await notice.waitFor({ timeout: 60_000 });
    // お知らせの「結果を見る」で、チェックの画面の定期実行の面が開く
    expect(await notice.locator(".notice-action").textContent()).toBe("結果を見る");
    await notice.locator(".notice-action").click();
    await page.locator('.routines-body .routines-item[data-routine="on-open"]').waitFor();
    const runs = async () => ((await (await run.get("agents/routines")).json()) as { runs: { routine: string; trigger: string }[] }).runs;
    const first = await runs();
    expect(first.filter((r) => r.routine === "on-open").map((r) => r.trigger)).toEqual(["open"]);
    expect(first.filter((r) => r.routine === "off")).toEqual([]);
    // 開き直しても、近いうち（開発サーバーが覚えている最後の実行から 10 分）は、同じきっかけで重ねて動かさない。
    // 開き直した画面の時計は、もう一度実行を頼み、開発サーバーが「直前に実行したばかり」と断る
    const refused = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/agents/routines/run"), { timeout: 60_000 });
    await page.reload();
    expect(await (await refused).json()).toEqual({ started: false, reason: "recent" });
    expect((await runs()).filter((r) => r.routine === "on-open")).toHaveLength(1);
    // 「次の実行」は、時刻のない予定では、きっかけの言葉で出る
    const body = await openRoutines(page);
    await body.locator('.routines-item[data-routine="on-open"]').waitFor();
    expect(await body.locator(".routines-next").textContent()).toBe("次の実行 Studio 起動時");
    await page.close();
  });
  it("面を開いた直後に追加しても、遅れて届いた読み込みの返事で、追加した定期実行が画面から消えない", async () => {
    const { page, errors } = await run.open();
    try {
      await page.locator(".tabs-main .tab", { hasText: /^チェック/ }).click();
      await page.locator('.check-tabs .seg[data-tab="routines"]').waitFor();
      // 定期実行の面は、見えたときに、保存してある定期実行を読む（GET studio-state）。その返事を止めておく（重いとき、遅い回線のとき）
      let release!: () => void;
      const gate = new Promise<void>((done) => (release = done));
      let held = 0;
      await page.route("**/studio-state", async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        held++;
        await gate;
        await route.continue();
      });
      await page.locator('.check-tabs .seg[data-tab="routines"]').click();
      const body = page.locator(".routines-body");
      await body.waitFor();
      await expect.poll(() => held, { timeout: 10_000 }).toBeGreaterThan(0);
      const before = await body.locator(".routines-item").count();
      // 読み込みの返事が届く前に、追加する
      await page.locator(".check-head .routines-add").click();
      await body.locator(".routines-item.on").waitFor();
      expect(await body.locator(".routines-item").count()).toBe(before + 1);
      const id = await body.locator(".routines-item.on").getAttribute("data-routine");
      // 止めていた返事（追加する前の並び）を通す。追加した定期実行は、画面に残る
      const done = page.waitForResponse((r) => r.request().method() === "GET" && r.url().endsWith("/studio-state"));
      release();
      await (await done).finished();
      await page.unroute("**/studio-state");
      // 定期実行の実行の記録も読み終える（読み込みの終わり）のを待ってから比べる
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
      expect(await body.locator(`.routines-item[data-routine="${id}"]`).count()).toBe(1);
      expect(await body.locator(".routines-edit .routines-title").inputValue()).toBe("新しい定期実行");
      // 保存もされている
      await vi.waitFor(() => expect(studioState().aiRoutines?.some((r) => r.id === id)).toBe(true), { timeout: 10_000 });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
