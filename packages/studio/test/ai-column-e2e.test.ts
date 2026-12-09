import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Page } from "playwright-core";
import { fakeAcp, openAiSide, openAiTab, pickAgents, startStudio, type StudioRun } from "./ai-e2e.ts";

/**
 * 右の欄の AI（docs/design/ai-mode.md 第 4.2 章、第 4.6 章、第 6 章）を、偽のエージェントで通す。
 * - 上部のバーのボタンでの開閉、「詳細｜AI」のタブ、いまの選択に合わせて変わる対象のタグ、クイック操作で相談し、回答を後ろに追加して元に戻すこと、
 *   同じ会話が「AI」のタブにもそのまま出ること、⌘K の操作、⌥⌘A
 * - 選んだ行の行番号の右クリックのメニューから「AI に相談」し、選んだ行の下のその場の入力から送信して、回答を行の位置で「置き換える」
 * - 狭い窓とダーク配色
 * エディタの横の小さな AI の欄（editor-ai）は無くなり、右の欄の AI に替わった。そのテスト（editor-ai-pane-e2e）の役目を、ここへ移した。
 */
const OPS = ["続きを提案", "表現を磨く", "描写を膨らませる", "情景を追加", "演出を提案", "やりたいことからコマンド", "整合性チェック", "シナリオを校正"];

describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("右の欄の AI（ブラウザ）", { timeout: 240_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({ tag: "ai-column-e2e", agents: [fakeAcp("consult", "Consult", "fake-acp-consult.mjs")] });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });
  const scenario = () => readFileSync(join(run.root, "scenario", "start.lim"), "utf8");
  type Editor = { view: { dispatch(t: unknown): void }; state: { doc: { line(n: number): { from: number; to: number } } }; gotoLine(n: number): void };
  type App = { open(f: string, line: number): Promise<void>; debug: { editor: Editor } };
  /** シナリオのカーソルを、その行へ置く。 */
  const goto = (page: Page, line: number) => page.evaluate((l) => (window as unknown as { __liminaliaStudioApp: App }).__liminaliaStudioApp.open("start", l), line);
  /** シナリオの from 行から to 行までを選ぶ（その行が見える所へ移ってから）。 */
  const selectLines = (page: Page, from: number, to: number) =>
    page.evaluate(
      ([a, b]) => {
        const ed = (window as unknown as { __liminaliaStudioApp: App }).__liminaliaStudioApp.debug.editor;
        ed.gotoLine(a);
        ed.view.dispatch({ selection: { anchor: ed.state.doc.line(a).from, head: ed.state.doc.line(b).to } });
      },
      [from, to] as const,
    );

  it("開閉、対象のタグ、クイック操作で相談して後ろに追加と元に戻す、「AI」のタブで同じ会話、⌘K の操作、コード表示の ⌥⌘A", async () => {
    const { page, errors } = await run.open();
    const before = scenario();
    const lines = before.split("\n");
    const at = lines.findIndex((l) => l.includes("坂をのぼりきった先に")) + 1;
    await goto(page, at);
    // はじめは閉じている。上部のバーの右のボタンで、右の欄の「AI」のタブが開く（画面は替わらない）
    expect(await page.locator(".topbar-ai").getAttribute("aria-pressed")).toBe("false");
    expect(await page.locator(".right-tabs .seg:visible").allTextContents()).toEqual(["詳細", "AI"]);
    const col = await openAiSide(page);
    expect(await page.locator(".topbar-ai").getAttribute("aria-pressed")).toBe("true");
    expect(await page.locator(".right-tab-ai").getAttribute("aria-pressed")).toBe("true");
    expect(await page.locator(".desk").getAttribute("class")).not.toContain("ai-wide");
    // 依頼が無いときは、空の一覧の下に入力欄。対象のタグは、いまの選択（カーソルの行）に合わせて変わる破線のタグ
    await col.locator(".agents-prompt").waitFor();
    expect(await col.locator(".agents-list-note").textContent()).toBe("依頼はまだありません");
    await col.locator('.agents-tgt.live[data-target="live"]', { hasText: `start.lim ${at} 行` }).waitFor();
    await goto(page, at + 1);
    await col.locator('.agents-tgt.live[data-target="live"]', { hasText: `start.lim ${at + 1} 行` }).waitFor();
    await goto(page, at);
    await col.locator('.agents-tgt.live[data-target="live"]', { hasText: `start.lim ${at} 行` }).waitFor();
    // エージェントを選ぶまでは、クイック操作を押せない。選ぶと、八つの操作が押せる
    await col.locator(".agents-quick").click();
    expect((await page.locator(".agents-quick-pop [data-action]").allTextContents()).map((t) => t.replace("指示を入力", "").trim())).toEqual(OPS);
    expect(await page.locator('.agents-quick-pop [data-action="continue"]').isDisabled()).toBe(true);
    await page.keyboard.press("Escape");
    await pickAgents(col, ["local:consult"]);
    await col.locator(".agents-quick").click();
    expect(await page.locator('.agents-quick-pop [data-action="continue"]').isDisabled()).toBe(false);
    // 「続きを提案」: 回答のカードが会話に出る（校閲を通してから）。タブの行は、一覧へ戻るボタンと、依頼の操作になる
    await page.locator('.agents-quick-pop [data-action="continue"]').click();
    const card = col.locator(".consult-card").first();
    await col.locator(".consult-card.is-ready").waitFor({ timeout: 60_000 });
    expect(await col.locator(".agents-title").textContent()).toBe("続きを提案");
    expect(await card.locator(".agents-dl.add .tx").textContent()).toBe("アカリ「……ふう」");
    expect(await card.locator(".agents-dl.add .n").nth(1).textContent()).toBe(String(at + 1));
    expect(await card.locator(".agents-pill.ok", { hasText: "校閲済み" }).count()).toBe(1);
    expect(await card.locator(".agent-card-meta").textContent()).toBe(`${at} 行目の後ろ`);
    expect(await card.locator(".consult-actions button", { hasText: /^後ろに追加$/ }).getAttribute("class")).toContain("primary");
    expect(await card.locator(".consult-actions button", { hasText: /^置き換える$/ }).count()).toBe(1);
    expect(await page.locator(".right-tabs .right-ai-back").count()).toBe(1);
    // 回答は、シナリオの行の位置にも出る（読み取りだけで、シナリオは変わらない。承認も無い）
    const hunk = page.locator('.cm-draft-hunk[data-hunk^="consult:"]');
    await hunk.waitFor();
    expect(await hunk.locator(".cm-draft-head > span:not(.agents-pill)").textContent()).toBe(`続きを提案　Consult　${at} 行`);
    expect(await hunk.locator(".cm-draft-add").allTextContents()).toEqual(["アカリ「……ふう」"]);
    expect(await hunk.locator(".cm-draft-foot button").allTextContents()).toEqual(["後ろに追加", "置き換える", "別案", "案でプレビュー", "追加で相談", "削除"]);
    // 後ろに追加の案なので、削除される行は無い
    expect(await page.locator(".cm-line.cm-draft-del").count()).toBe(0);
    expect(await col.locator(".agent-approval").count()).toBe(0);
    expect(scenario()).toBe(before);
    // 後ろに追加: 選んだ行の後ろに入り、保存され、お知らせの「元に戻す」で戻せる
    await card.locator(".consult-actions button", { hasText: /^後ろに追加$/ }).click();
    await page.locator(".notice", { hasText: "AI の案を後ろに追加しました" }).waitFor();
    const inserted = [...lines.slice(0, at), "アカリ「……ふう」", ...lines.slice(at)].join("\n");
    await expect.poll(scenario, { timeout: 10_000 }).toBe(inserted);
    // 入れたあとは、カードが一行（入れた位置、時刻、元に戻す）になり、シナリオの行の位置の案は消える
    await col.locator(".agents-applied").waitFor({ timeout: 10_000 });
    expect(await col.locator(".agents-applied").textContent()).toContain(`${at} 行目の後ろに追加しました`);
    await hunk.waitFor({ state: "detached" });
    await page.locator(".notice button", { hasText: "元に戻す" }).click();
    await expect.poll(scenario, { timeout: 10_000 }).toBe(before);
    // 戻したら、入れたしるしも外れ、もう一度入れられる
    await card.locator(".consult-actions button", { hasText: /^後ろに追加$/ }).waitFor({ timeout: 10_000 });

    // 同じ会話が、「AI」のタブにもそのまま出る（開いている依頼は共通）。「シナリオのタブで開く」で戻ると、右の欄の AI に同じ会話
    await page.locator(".right-tabs .right-ai-expand").click();
    const mid = page.locator(".desk.ai-wide .agents-pane.mid");
    await mid.locator(".consult-card.is-ready").waitFor();
    expect(await mid.locator(".agents-title").textContent()).toBe("続きを提案");
    expect(await page.locator(".agents-pane.list .agents-item.on .agents-item-title").textContent()).toBe("続きを提案");
    expect(await page.locator(".agents-pane.list .agents-item.on .agents-item-meta").textContent()).toBe("相談、回答済み");
    await page.locator(".agents-pane.side .agents-open-editor").click();
    await page.locator(".desk:not(.ai-wide)").waitFor();
    await col.locator(".consult-card.is-ready").waitFor();
    // 一覧へ戻ると、その依頼が一覧に並ぶ
    await page.locator(".right-tabs .right-ai-back").click();
    await col.locator('.agents-sec-toggle[aria-expanded="false"]').click();
    await col.locator(".agents-item", { hasText: "続きを提案" }).waitFor();
    expect(await col.locator(".agents-item").count()).toBe(1);

    // ⌘K: 相談のクイック操作が並び、選ぶと、いまの選択（カーソルの行）を対象に相談する
    await page.keyboard.press("ControlOrMeta+KeyK");
    await page.locator(".quick-input").fill("整合性チェック");
    await page.locator(".quick-list li", { hasText: "整合性チェック" }).first().click();
    await col.locator(".consult-issues li").first().waitFor({ timeout: 60_000 });
    expect(await col.locator(".agent-card-name").last().textContent()).toBe("整合性チェック");
    expect(await col.locator(".consult-issues li strong").allTextContents()).toEqual(["呼び方", "時系列"]);
    // 「依頼に変換」: 同じ依頼の入力欄のまま、種類が依頼になる（送信しない）
    await col.locator(".agents-cmp-wrap .agents-to-task").click();
    expect(await col.locator(".agents-cmp-wrap .agents-cmp").getAttribute("data-kind")).toBe("task");
    // 開いた依頼の入力欄の、行の対象のタグ（固定）を押すと、シナリオのその行を開く（カーソルがほかの行にあっても）
    const cursorLine = () => page.evaluate(() => (window as unknown as { __liminaliaStudioApp: { debug: { editor: { cursorLine(): number } } } }).__liminaliaStudioApp.debug.editor.cursorLine());
    const pinned = col.locator('.agents-cmp-wrap .agents-tgt[data-target="fixed"] .agents-tgt-body');
    expect(await pinned.count()).toBe(1);
    const pinnedLine = Number(/\.lim (\d+)/.exec(await pinned.innerText())![1]);
    await goto(page, pinnedLine === 1 ? 2 : 1);
    await expect.poll(cursorLine).not.toBe(pinnedLine);
    await pinned.click();
    await expect.poll(cursorLine).toBe(pinnedLine);
    expect(await col.locator(".agents-cmp-wrap .agents-cmp").getAttribute("data-kind")).toBe("task");

    // ⌥⌘A: 右の欄の AI を閉じていても、カーソルの行の下にその場の入力が開き、そこへ移る（右の欄は開かない）
    await page.locator(".topbar-ai").click();
    await col.waitFor({ state: "hidden" });
    await page.locator(".cm-content").click();
    await page.keyboard.press("ControlOrMeta+Alt+KeyA");
    await page.waitForFunction(() => document.activeElement?.matches(".cm-draft-hunk.accent textarea.blk-ask-prompt") === true);
    expect(await page.locator(".topbar-ai").getAttribute("aria-pressed")).toBe("false");
    await page.keyboard.press("Escape");
    await page.locator(".cm-draft-hunk.accent").waitFor({ state: "detached" });
    expect(errors).toEqual([]);
    await page.close();
  });

  it("行を選んで「AI に相談」し、その場の入力から送信して、回答を行の位置で「置き換える」。お知らせから元に戻せる", async () => {
    const { page, errors } = await run.open();
    const before = scenario();
    const lines = before.split("\n");
    const from = lines.findIndex((l) => l.startsWith("アカリ「着いた……っ。")) + 1;
    // 二行を選び、選んだ範囲の上の行番号を右クリックすると、メニューに「2 行を AI に相談」が出る
    await selectLines(page, from, from + 1);
    await page.locator(".cm-lineNumbers .cm-gutterElement", { hasText: new RegExp(`^${from}$`) }).click({ button: "right" });
    const menu = page.locator(".ctx-menu").last();
    await menu.waitFor();
    const items = (await menu.locator("[role=menuitem]").allTextContents()).map((t) => t.trim());
    expect(items.some((t) => t.startsWith("2 行を AI に相談"))).toBe(true);
    expect(items.some((t) => t.startsWith("クイック操作"))).toBe(true);
    // 「AI に相談」: 選んだ行の下に、その場の入力が開く（右の欄は開かない）。対象は選んだ行、種類は相談
    await menu.locator("[role=menuitem]", { hasText: "2 行を AI に相談" }).click();
    const ask = page.locator(".cm-draft-hunk.accent .blk-ask");
    await ask.waitFor();
    expect(await ask.locator(".blk-ask-target .agents-tgt-text").textContent()).toBe(`start.lim ${from}〜${from + 1} 行`);
    expect(await ask.locator(".agents-kind .agents-seg.on").textContent()).toBe("相談");
    expect(await page.locator(".topbar-ai").getAttribute("aria-pressed")).toBe("false");
    await pickAgents(ask, ["local:consult"]);
    expect(await ask.locator(".agents-op").allTextContents()).toEqual(["表現を磨く", "続きを提案", "描写を膨らませる", "演出を提案", "整合性チェック"]);
    // その場の入力のクイック操作で送信する。回答は、選んだ行の位置に出る
    await ask.locator('.agents-op[data-action="continue"]').click();
    const hunk = page.locator('.cm-draft-hunk[data-hunk^="consult:"]');
    await hunk.locator(".cm-draft-foot").waitFor({ timeout: 60_000 });
    expect(await hunk.locator(".cm-draft-head > span:not(.agents-pill)").textContent()).toBe(`続きを提案　Consult　${from}〜${from + 1} 行`);
    expect(await hunk.locator(".cm-draft-head .agents-pill.ok").textContent()).toBe("校閲済み");
    expect(await hunk.locator(".cm-draft-add").allTextContents()).toEqual(["アカリ「……ふう」"]);
    expect(scenario()).toBe(before);
    // 置き換える: 選んだ二行が、回答の一行になる。変更履歴に残り、お知らせの「元に戻す」で戻せる
    await hunk.locator(".cm-draft-foot button", { hasText: /^置き換える$/ }).click();
    await page.locator(".notice", { hasText: "AI の案で置き換えました" }).waitFor();
    const replaced = [...lines.slice(0, from - 1), "アカリ「……ふう」", ...lines.slice(from + 1)].join("\n");
    await expect.poll(scenario, { timeout: 10_000 }).toBe(replaced);
    await hunk.waitFor({ state: "detached" });
    // 送信した相談は、右の欄の AI に入っている（その依頼の会話が開いている）。回答のカードは、置き換えた一行になっている
    const col = await openAiSide(page);
    await col.locator(".agents-applied").waitFor({ timeout: 10_000 });
    expect(await col.locator(".agents-title").textContent()).toBe("続きを提案");
    expect(await col.locator(".agents-applied").textContent()).toContain(`${from}〜${from + 1} 行目を置き換えました`);
    await page.locator(".notice button", { hasText: "元に戻す" }).click();
    await expect.poll(scenario, { timeout: 10_000 }).toBe(before);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("狭い窓（幅 900）とダーク配色でも崩れない。右の欄は、プレビュー、詳細、AI のタブになる", async () => {
    const page = await run.browser.newPage({ viewport: { width: 900, height: 700 }, locale: "ja-JP", colorScheme: "dark" });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(() => localStorage.setItem("liminalia.studio.tourDone", "1"));
    await page.goto(run.url);
    await page.waitForSelector(".cm-content", { state: "attached" });
    // 上部のバーの「AI」のタブと、右の欄を開閉するボタンは、狭い窓でも出る
    await page.locator(".topbar .tab-ai").waitFor();
    expect(await page.locator(".topbar-ai").isVisible()).toBe(true);
    const col = await openAiSide(page);
    await col.locator(".agents-prompt").waitFor();
    expect(await page.locator(".right-tabs .seg:visible").allTextContents()).toEqual(["プレビュー", "詳細", "AI"]);
    // 欄の中身が、右の欄の幅からはみ出さない
    const over = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>(".desk > .right .ai-col")!;
      const box = el.getBoundingClientRect();
      const right = document.querySelector<HTMLElement>(".desk > .right")!.getBoundingClientRect();
      const kids = [...el.querySelectorAll<HTMLElement>("*")].filter((e) => e.getClientRects().length > 0).map((e) => e.getBoundingClientRect().right);
      return { pane: box.right - right.right, kids: Math.max(...kids) - right.right, scroll: el.scrollWidth - el.clientWidth };
    });
    expect(over.pane).toBeLessThanOrEqual(1);
    expect(over.kids).toBeLessThanOrEqual(1);
    expect(over.scroll).toBeLessThanOrEqual(0);
    // ダーク配色: 文字と背景の色が違う（色の変数で読める）
    const colors = await page.evaluate(() => {
      const t = getComputedStyle(document.querySelector(".ai-col .agents-prompt")!);
      const r = getComputedStyle(document.querySelector(".desk > .right")!);
      return { text: t.color, bg: r.backgroundColor };
    });
    expect(colors.text).not.toBe(colors.bg);
    // 見た目を目で確かめるときは LIMINALIA_SHOT_DIR に撮る
    if (process.env.LIMINALIA_SHOT_DIR) await page.screenshot({ path: join(process.env.LIMINALIA_SHOT_DIR, "ai-column-900-dark.png") });
    // プレビューのタブに替えると、AI は隠れ、上部のバーのボタンは押していない見た目に戻る
    await page.locator(".right-tab-stage").click();
    await col.waitFor({ state: "hidden" });
    expect(await page.locator(".topbar-ai").getAttribute("aria-pressed")).toBe("false");
    // 「AI」のタブも開ける
    await openAiTab(page);
    expect(errors).toEqual([]);
    await page.close();
  });
});
