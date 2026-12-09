import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Frame, Locator, Page } from "playwright-core";
import { fakeAcp, fakeCli, openAiSide, openAiTab, openScenarioTab, pickAgents, request, send, setKind, startStudio, type StudioRun } from "./ai-e2e.ts";

/**
 * AI の会話（右の欄の AI と、上部のバーの「AI」のタブ。docs/design/ai-mode.md 第 4 章から第 9 章）を、偽のエージェントで通す。
 * 依頼する、承認に答える、チェックの結果、シナリオの中の差分、案を比べる（並べてテストプレイ）、反映する。相談、匿名比較、
 * 「@ 対象を追加」、狭い窓、承認の注記、「AI を使う」の切り替え、「依頼に変換」。
 * AI は本体の機能なので、プラグインを入れていないプロジェクトで通す。エディタとエージェントのモードは無い。
 */
const BEFORE = "アカリ「着いた……っ。この坂、こんなに長かったっけ」";
const AFTER = "アカリ「やっと着いた。坂の上は、星がよく見える」";
const REWRITE = `const f=require('fs');const p='scenario/start.lim';f.writeFileSync(p,f.readFileSync(p,'utf8').replace(${JSON.stringify(BEFORE)},${JSON.stringify(AFTER)}))`;

describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("AI の会話（ブラウザ）", { timeout: 240_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({
      tag: "agents-e2e",
      agents: [
        fakeAcp("alpha", "Alpha", "fake-acp.mjs"),
        fakeCli("gamma", "Gamma", REWRITE),
        // 相談（読み取りだけ）に答える偽のエージェント
        fakeAcp("consult", "Consult", "fake-acp-consult.mjs"),
      ],
      before: (root) => {
        mkdirSync(join(root, "docs"), { recursive: true });
        writeFileSync(join(root, "docs", "world.md"), "世界の決まり。");
      },
    });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });
  const scenario = () => readFileSync(join(run.root, "scenario", "start.lim"), "utf8");
  type Editor = { view: { posAtDOM(node: Node): number }; state: { doc: { lineAt(pos: number): { number: number } } }; cursorLine(): number };
  type App = { open(f: string, line: number): Promise<void>; debug: { file: string | null; editor: Editor } };
  /** シナリオのカーソルの行。 */
  const cursorLine = (page: Page) => page.evaluate(() => (window as unknown as { __liminaliaStudioApp: App }).__liminaliaStudioApp.debug.editor.cursorLine());
  const goto = (page: Page, file: string, line: number) => page.evaluate(([f, l]) => (window as unknown as { __liminaliaStudioApp: App }).__liminaliaStudioApp.open(f, l), [file, line] as const);
  /** 依頼の一覧（「AI」のタブの左）。 */
  const list = (page: Page) => page.locator(".desk.ai-wide .agents-pane.list");
  /** 新しい依頼の入力欄へ（「新しい依頼」）。 */
  const fresh = async (page: Page, mid: Locator) => {
    await list(page).locator(".agents-new").click();
    await mid.locator(".agents-new-request .agents-prompt").waitFor();
  };

  it("シナリオで折りたたんだプレビューも、AI のプレビュータブでは選んだ台詞を表示する", async () => {
    const { page, errors } = await run.open();
    try {
      const stage = page.locator(".desk > .right .stage-frame");
      const message = stage.contentFrame().locator(".message .text");
      const fold = page.locator(".desk > .right .stage-fold");
      const line = scenario().split("\n").indexOf(BEFORE) + 1;
      await goto(page, "start", line);
      await message.getByText("着いた……っ。この坂、こんなに長かったっけ").waitFor();
      const timeOrigin = await message.evaluate(() => performance.timeOrigin);
      await fold.click();
      await stage.waitFor({ state: "hidden" });

      const dock = page.locator(".script-tools").getByRole("button", { name: "AI", exact: true });
      if ((await dock.getAttribute("aria-pressed")) !== "true") await dock.click();
      await page.locator(".ai-dock-head").getByRole("button", { name: "AI のタブで広げる" }).click();
      const side = page.locator(".desk.ai-wide .agents-pane.side");
      await side.locator('button[data-side="scenario"]').click();
      await side.locator('button[data-side="preview"]').click();
      await stage.waitFor();
      await message.getByText("着いた……っ。この坂、こんなに長かったっけ").waitFor();
      expect(await message.evaluate(() => performance.timeOrigin)).toBe(timeOrigin);

      await side.locator(".agents-open-editor").click();
      expect(await fold.getAttribute("aria-expanded")).toBe("false");
      await stage.waitFor({ state: "hidden" });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("コマンドの詳細を開いたまま、右のシナリオとプレビューへ切り替えられる", async () => {
    const { page, errors } = await run.open();
    try {
      const dock = page.locator(".script-tools").getByRole("button", { name: "AI", exact: true });
      if ((await dock.getAttribute("aria-pressed")) !== "true") await dock.click();
      await page.locator(".ai-dock-head").getByRole("button", { name: "AI のタブで広げる" }).click();
      const desk = page.locator(".desk.ai-wide");
      const tab = (name: string) => desk.locator(`.agents-pane.side button[data-side="${name}"]`);
      const active = (name: string) => expect.poll(() => tab(name).getAttribute("aria-pressed")).toBe("true");
      const stage = desk.locator(".stage-frame");
      const inspector = desk.locator(".inspector");
      const commandLine = scenario().split("\n").findIndex((line) => line.startsWith("@bg ")) + 1;

      await goto(page, "start", commandLine);
      await inspector.waitFor();
      await active("detail");
      const frame = await stage.elementHandle();

      await tab("scenario").click();
      await active("scenario");
      await desk.locator(".script .cm-content").waitFor();
      await inspector.waitFor({ state: "hidden" });

      await tab("preview").click();
      await active("preview");
      await stage.waitFor();
      await inspector.waitFor({ state: "hidden" });
      expect(await stage.evaluate((el, original) => el === original, frame)).toBe(true);

      await tab("detail").click();
      await active("detail");
      await inspector.waitFor();
      expect(await inspector.locator("header .muted").textContent()).toBe("@bg");
      await inspector.locator("header button").click();
      await tab("detail").waitFor({ state: "detached" });
      await active("preview");
      await stage.waitFor();
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("プラグインなしで、並べて依頼し、承認に答え、チェックの結果とシナリオの中の差分を見て、案を比べ、反映する", async () => {
    const { page, errors } = await run.open();
    // 上部のバーに、モードの切り替えは無い。主な画面の並びの最後に「AI」のタブ、右に、右の欄の AI を開閉するボタン
    expect(await page.locator(".tabs-main .tab").allTextContents()).toEqual([expect.stringContaining("シナリオ"), expect.stringContaining("フローチャート"), expect.stringContaining("チェック"), expect.stringContaining("AI")]);
    expect(await page.locator(".topbar-ai").count()).toBe(1);
    // 「AI」のタブ: シナリオの画面の配分の切り替え（左に依頼の一覧、真ん中に会話と入力欄、右にシナリオ）。別の画面ではない
    const mid = await openAiTab(page);
    expect(await page.locator(".tabs-main .tab.on").textContent()).toContain("AI");
    expect(await page.locator(".desk").getAttribute("data-ai-side")).toBe("scenario");
    expect(await page.locator(".desk.ai-wide .script").isVisible()).toBe(true);
    expect(await page.locator(".topbar-ai").isVisible()).toBe(false);
    // エージェントの選択: 一行に一つの設定。ローカルコマンド（CLI）には「依頼だけ」と出て、相談にしているあいだは選べない
    await setKind(mid, "consult");
    await mid.locator(".agents-agent-chip").click();
    const pop = page.locator(".agents-agent-pop");
    expect(await pop.locator('.agent-row[data-agent="local:gamma"] .agent-row-state').textContent()).toBe("依頼だけ");
    await pop.locator('.agent-row[data-agent="local:gamma"] .agents-cb').click();
    await page.keyboard.press("Escape");
    // CLI だけを選んでいるあいだは、相談を選べない（種類は依頼になる）
    await mid.locator('.agents-cmp[data-kind="task"]').waitFor();
    expect(await mid.locator(".agents-kind .agents-seg").first().isDisabled()).toBe(true);
    // 並べて依頼する: Alpha（毎回確認）と Gamma。別の設定を追加すると行が増え、外すと減る
    await mid.locator(".agents-agent-chip").click();
    await pop.locator('.agent-row[data-agent="local:alpha"] .agents-cb').click();
    await pop.locator('.agent-row.on[data-agent="local:alpha"]').waitFor();
    await pop.locator(".agent-variant-add").click();
    await expect.poll(() => pop.locator('.agent-row.on[data-agent="local:alpha"]').count()).toBe(2);
    await pop.locator('.agent-row.on[data-agent="local:alpha"] .agents-cb').nth(1).click();
    await expect.poll(() => pop.locator('.agent-row.on[data-agent="local:alpha"]').count()).toBe(1);
    await pop.locator(".agent-approval-all").selectOption("ask");
    await page.keyboard.press("Escape");
    expect(await mid.locator(".agents-agent-chip").textContent()).toContain("ほか 1");
    await send(mid, "足す: アカリ「あ、流れ星」");
    // ACP の案は、書く前に承認を求める。送信すると、左の一覧の要対応にその依頼が入り、真ん中に会話が開く（承認を待つ案が選ばれる）
    await mid.locator(".agent-approval button.primary").waitFor({ timeout: 30_000 });
    expect(await list(page).locator(".agents-sec.is-attention .agents-item.on .agents-item-meta").textContent()).toContain("承認待ち");
    expect(await mid.locator(".agents-title").textContent()).toBe("足す: アカリ「あ、流れ星」");
    expect(await mid.locator(".agents-case.on").textContent()).toContain("Alpha");
    // 承認を待っているあいだも、この依頼に新しい頼みを積める入力欄が出る（前の頼みと同じエージェントが初めの選択）
    expect(await mid.locator(".agents-cmp-wrap .agents-prompt").getAttribute("placeholder")).toBe("追加で依頼");
    expect(await mid.locator(".agents-cmp-wrap .agents-kind .agents-seg.on").textContent()).toBe("依頼");
    expect(await mid.locator(".agents-cmp-wrap .agents-agent-chip").textContent()).toContain("ほか 1");
    // 「シナリオ」のタブへ戻っても、承認待ちは「AI」のタブのバッジで知らせる。「AI」のタブへ戻ると、バッジは消える
    await openScenarioTab(page);
    await page.locator(".topbar .tab-ai .badge:not([hidden])").waitFor({ timeout: 10_000 });
    expect(await page.locator(".topbar .tab-ai .badge").textContent()).toBe("1");
    await openAiTab(page);
    expect(await page.locator(".topbar .tab-ai .badge").isVisible()).toBe(false);
    // 承認待ちの一覧: 要対応の見出しから開き、承認を待つ案を依頼をまたいでまとめて見る。戻っても承認は残る
    expect(await list(page).locator(".agents-sec-inbox").textContent()).toBe("承認待ち 1 件");
    await list(page).locator(".agents-sec-inbox").click();
    const inbox = page.locator(".agents-inbox");
    await inbox.waitFor();
    expect(await inbox.locator(".agents-inbox-title").textContent()).toBe("足す: アカリ「あ、流れ星」");
    expect(await inbox.locator(".agent-approval").count()).toBe(1);
    await inbox.locator(".agents-inbox-close").click();
    await inbox.waitFor({ state: "detached" });
    expect(await mid.locator(".agent-approval").count()).toBe(1);
    // 承認待ちの一覧からも、許可を答えられる（答えると、一覧は空になる）
    await list(page).locator(".agents-sec-inbox").click();
    await inbox.locator(".agent-approval button.primary").click();
    await inbox.locator(".agents-inbox-body .agents-note", { hasText: "承認待ちはありません" }).waitFor({ timeout: 30_000 });
    await inbox.locator(".agents-inbox-close").click();
    await page.waitForFunction(() => document.querySelectorAll(".agents-pane.mid .agents-case.is-ready").length === 2, null, { timeout: 90_000 });
    expect(await list(page).locator(".agents-sec.is-attention .agents-item.on .agents-item-meta").textContent()).toBe("確認待ち、2 案");

    // 確認は、会話の確認カードと、右のシナリオの中の差分。案の行を押すと、その案のカードが開く。Alpha の案のチェックの結果: 足した行が未到達
    await mid.locator(".agents-case", { hasText: "Alpha" }).click();
    await expect.poll(() => mid.locator(".agents-case.on").textContent()).toContain("Alpha");
    const alpha = mid.locator(".agent-card.is-ready");
    await alpha.locator(".agent-gate .agents-pill.warn", { hasText: "未到達の行" }).waitFor({ timeout: 60_000 });
    // チェックの結果は、0 件でも出る（エラー 0）
    expect(await alpha.locator(".agent-gate .agents-pill", { hasText: /^エラー 0$/ }).count()).toBe(1);
    expect(await alpha.locator(".agent-card-name").textContent()).toMatch(/^案 [AB] の確認$/);
    // Gamma の案へ移ると、チェックを通った案。右のシナリオの差分も、その案のものに替わる
    await mid.locator(".agents-case", { hasText: "Gamma" }).click();
    await expect.poll(() => mid.locator(".agents-case.on").textContent()).toContain("Gamma");
    const gamma = mid.locator(".agent-card.is-ready");
    await gamma.locator(".agent-gate .agents-pill.ok", { hasText: "チェック通過" }).waitFor({ timeout: 60_000 });
    const bar = page.locator(".desk .script .review-bar");
    await bar.locator(".review-bar-count", { hasText: "変更 1 か所" }).waitFor({ timeout: 30_000 });
    const hunk = page.locator(".desk .script .cm-draft-hunk");
    await hunk.waitFor();
    expect(await hunk.locator(".cm-draft-add").allTextContents()).toEqual([AFTER]);
    // 削除される行は、いまのシナリオの BEFORE の行（文書の行に印が付く）
    const del = page.locator(".desk .script .cm-line.cm-draft-del");
    expect(await del.count()).toBe(1);
    expect(await del.textContent()).toBe(BEFORE);
    const delLine = await del.evaluate((el) => {
      const ed = (window as unknown as { __liminaliaStudioApp: App }).__liminaliaStudioApp.debug.editor;
      return ed.state.doc.lineAt(ed.view.posAtDOM(el)).number;
    });
    expect(delLine).toBe(scenario().split("\n").indexOf(BEFORE) + 1);
    expect(await gamma.locator(".agent-inline-show").getAttribute("aria-pressed")).toBe("true");
    // 右の面をプレビューに替えると、「今のプロジェクト｜案」の切り替えが出る（案を入れた中身でプレビューする）
    await page.locator('.agents-pane.side .agents-seg[data-side="preview"]').click();
    const preview = page.locator(".draft-preview-switch");
    await preview.waitFor();
    expect(await preview.locator(".agents-seg").allTextContents()).toEqual(["今のプロジェクト", expect.stringMatching(/^案 [AB]$/)]);
    await preview.locator(".agents-seg").nth(1).click();
    await preview.locator(".agents-seg.on", { hasText: /^案 [AB]$/ }).waitFor();
    await preview.locator(".agents-seg").nth(0).click();
    await page.locator('.agents-pane.side .agents-seg[data-side="scenario"]').click();

    // 案の比較（会話の「比較」）: 列は今のプロジェクトと案。はじめは、並べてテストプレイ（案の枠は、案のシナリオで動く）
    await mid.locator(".agents-cases-head .agents-compare").click();
    const compare = page.locator(".agents-compare-view");
    await compare.waitFor();
    expect(await compare.locator(".agents-cmp-col").count()).toBe(3);
    expect(await compare.locator(".agents-phd .agents-seg.on").textContent()).toBe("並べてテストプレイ");
    await expect.poll(() => page.frames().filter((f) => f.url().includes("play=1")).length, { timeout: 30_000 }).toBe(3);
    const frames = (): Frame[] => page.frames().filter((f) => f.url().includes("play=1"));
    expect(await compare.locator(".agents-cmp-foot button.primary").count()).toBe(2);
    expect(await compare.locator(".agents-cmp-col", { hasText: "Gamma" }).locator(".agents-pill.ok", { hasText: "チェック通過" }).count()).toBe(1);
    // 一緒に進める: すべての枠が進む（本文が変わる）。案の枠は、書き換えた台詞へ届く
    const lines = () => Promise.all(frames().map((f) => f.evaluate(() => (document.querySelector(".message .text")?.textContent ?? "").replace(/▼$/, "").trim())));
    await expect.poll(async () => (await lines()).every((t) => t !== ""), { timeout: 60_000 }).toBe(true);
    // 先に本文を読み、まだなら進める（進めてから読むと、文字送りの途中の本文を読んで、次の回で通り過ぎることがある。文字送りの途中に進めると、その行を出し終える）
    await expect
      .poll(
        async () => {
          if ((await lines()).some((t) => t.includes("やっと"))) return true;
          await compare.locator(".agents-cmp-step").click();
          return false;
        },
        { timeout: 90_000, interval: 700 },
      )
      .toBe(true);
    // 差分だけに切り替えると、プレビューの枠を外す。差分は列ごとに出る。戻すと、枠を置き直す
    await compare.locator(".agents-phd .agents-seg", { hasText: /^差分$/ }).click();
    await page.waitForFunction(() => document.querySelectorAll("iframe.agents-cmp-stage").length === 0);
    await compare.locator(".agents-cmp-col .agents-dl.add").first().waitFor();
    expect((await compare.locator(".agents-cmp-col .agents-dl.add").allTextContents()).join("")).toContain("やっと着いた");
    await compare.locator(".agents-phd .agents-seg", { hasText: "並べてテストプレイ" }).click();
    await page.waitForFunction(() => document.querySelectorAll("iframe.agents-cmp-stage").length === 3);
    // 案に追加で依頼: 依頼の会話へ戻り、その案を選んで、入力欄へ移る
    await compare.locator(".agents-cmp-col", { hasText: "Gamma" }).locator(".agents-cmp-foot button", { hasText: "追加で依頼" }).click();
    await page.waitForFunction(() => !document.querySelector(".agents-compare-view") && document.activeElement?.classList.contains("agents-prompt") === true);
    // 確認カードの「すべて反映」で反映する（プロジェクトのシナリオが変わり、確認のバーが消える）
    await mid.locator(".agent-card.is-ready .agent-adopt").click();
    await mid.locator(".agent-card.is-adopted").waitFor({ timeout: 30_000 });
    expect(scenario()).toContain(AFTER);
    await bar.waitFor({ state: "detached" });
    // 反映したことを、お知らせで知らせる（反映したファイルの数）
    await page.locator(".notice", { hasText: "1 ファイルを反映しました" }).waitFor();
    expect(errors).toEqual([]);
    await page.close();
  });

  /**
   * 相談（読み取りだけ）。回答を後ろに追加して、カードの一行の「元に戻す」で戻し、追加で相談し（会話が続く）、クイック操作を同じ依頼に積む。
   * 整合性チェックの指摘から、シナリオのその行へ移る。答えないエージェントを中止する。設定の参照資料は、プロジェクトの外を断る。
   * 相談の記録は依頼と同じ一覧に並び、作業コピーも承認も持たない。
   */
  it("相談: 回答を入れて戻し、追加で相談し、クイック操作を同じ依頼に積み、指摘から行へ移り、中止する。参照資料はプロジェクトの中だけ", async () => {
    const { page, errors } = await run.open();
    const before = scenario();
    const all = before.split("\n");
    const at = all.findIndex((l) => l.includes("坂をのぼりきった先に")) + 1;
    await goto(page, "start", at);
    const mid = await openAiTab(page);
    await fresh(page, mid);
    await setKind(mid, "consult");
    await pickAgents(mid, ["local:consult"]);
    // 指示が要るクイック操作（やりたいことからコマンド）は、指示が空なら、送信せずに知らせる
    await mid.locator(".agents-quick").click();
    expect(await page.locator('.agents-quick-pop [data-action="command"] .agents-pop-count').textContent()).toBe("指示を入力");
    await page.locator('.agents-quick-pop [data-action="command"]').click();
    await page.locator(".notice", { hasText: "やりたいことを入力してから再度実行してください" }).waitFor();
    expect(await mid.locator(".consult-card").count()).toBe(0);
    // 「続きを提案」: 回答は校閲を通してから出る
    await mid.locator(".agents-quick").click();
    await page.locator('.agents-quick-pop [data-action="continue"]').click();
    await mid.locator(".consult-card.is-ready").waitFor({ timeout: 60_000 });
    const card = mid.locator(".consult-card").first();
    expect(await mid.locator(".agents-title").textContent()).toBe("続きを提案");
    expect(await list(page).locator(".agents-item.on .agents-item-meta").textContent()).toBe("相談、回答済み");
    expect(await mid.locator(".agent-approval").count()).toBe(0);
    const insert = () => card.locator(".consult-actions button", { hasText: /^後ろに追加$/ });
    await insert().click();
    const inserted = [...all.slice(0, at), "アカリ「……ふう」", ...all.slice(at)].join("\n");
    await expect.poll(scenario, { timeout: 10_000 }).toBe(inserted);
    // 入れたあとは、カードが一行（入れた位置、時刻、元に戻す）になる。一行の「元に戻す」でも戻せ、戻すと、もう一度入れられる
    const applied = mid.locator(".agents-applied").first();
    await applied.waitFor({ timeout: 10_000 });
    expect(await applied.textContent()).toContain(`${at} 行目の後ろに追加しました`);
    await applied.locator("button", { hasText: "元に戻す" }).click();
    await expect.poll(scenario, { timeout: 10_000 }).toBe(before);
    await insert().waitFor({ timeout: 10_000 });
    await insert().click();
    await expect.poll(scenario, { timeout: 10_000 }).toBe(inserted);
    await applied.waitFor({ timeout: 10_000 });
    // 追加で相談する（同じ依頼の新しい組。同じエージェントの会話が続く）。新しい頼みの組が、会話のいちばん下に増える
    const reply = async (text: string) => {
      const n = await mid.locator(".agents-turn").count();
      await mid.locator(".agents-cmp-wrap .agents-prompt").fill(text);
      await mid.locator(".agents-cmp-wrap .agents-prompt").press("ControlOrMeta+Enter");
      await page.waitForFunction((count) => document.querySelectorAll(".agents-pane.mid .agents-turn").length > count && !!document.querySelector(".agents-pane.mid .agents-turn:last-of-type .consult-card.is-ready"), n, { timeout: 60_000 });
    };
    await reply("このあとは？");
    expect(await mid.locator(".consult-card").last().locator(".agent-answer").textContent()).toContain("1 回目");
    await reply("ほかには？");
    expect(await mid.locator(".consult-card").last().locator(".agent-answer").textContent()).toContain("2 回目");
    // 前の組の案は、入れた一行のままで、もう入れ直せない（しるしは記録が持つ）。シナリオには一度だけ入っている
    const first = mid.locator(".agents-turn").first();
    await first.locator(".agents-applied").waitFor({ timeout: 10_000 });
    expect(await first.locator("button", { hasText: /^後ろに追加$/ }).count()).toBe(0);
    expect(scenario()).toBe(inserted);
    const stored = readdirSync(join(run.work, "store", "tasks")).map((f) => JSON.parse(readFileSync(join(run.work, "store", "tasks", f), "utf8")) as { consult?: { applied?: string } });
    expect(stored.filter((t) => t.consult?.applied === "insert")).toHaveLength(1);
    // 追加の相談は、一つの依頼の会話の中で、頼んだ順（古いものが上）に並ぶ。一覧には、その依頼は一つだけ
    expect(await mid.locator(".agents-me-text").allTextContents()).toEqual(["このあとは？", "ほかには？"]);
    expect(await list(page).locator(".agents-item", { hasText: "続きを提案" }).count()).toBe(1);

    // 整合性チェック: 新しい依頼から頼むと、指摘の一覧が出て、行を押すとシナリオのその行へ移る
    await fresh(page, mid);
    await mid.locator(".agents-quick").click();
    await page.locator('.agents-quick-pop [data-action="consistency"]').click();
    await mid.locator(".consult-issues li").first().waitFor({ timeout: 60_000 });
    expect(await mid.locator(".consult-issues li strong").allTextContents()).toEqual(["呼び方", "時系列"]);
    expect(await mid.locator(".consult-issues li.is-info .consult-line").count()).toBe(0);
    await goto(page, "start", 60);
    await mid.locator(".consult-issues li.is-warning .consult-line").click();
    await expect.poll(() => cursorLine(page), { timeout: 10_000 }).toBe(23);
    // 中止: 答えないエージェントを中止すると、中止の記録になる（失敗の理由は出さない）
    await openAiTab(page);
    await fresh(page, mid);
    await mid.locator(".agents-quick").click();
    await page.locator('.agents-quick-pop [data-action="direction"]').click();
    await mid.locator(".consult-card.is-running .agent-card-foot button").first().click({ timeout: 30_000 });
    await mid.locator(".consult-card.is-cancelled").waitFor({ timeout: 30_000 });
    expect(await mid.locator(".consult-card.is-cancelled .agent-status").textContent()).toBe("中止");
    expect(await mid.locator(".consult-card.is-cancelled .agent-error").count()).toBe(0);
    // 相談で最後に使ったエージェントは、ローカル設定の studio.json に書く
    await expect.poll(() => (JSON.parse(readFileSync(join(run.root, ".liminalia", "studio.json"), "utf8")) as { aiConsult?: unknown }).aiConsult).toEqual({ agent: "local:consult" });

    // 設定の「参照資料と指示」: プロジェクトの外のパスは断り、書き方をそろえて、共有の shared.json に書く
    await list(page).locator(".agents-item").first().waitFor();
    await openScenarioTab(page);
    await openAiSide(page);
    await page.locator(".right-tabs .right-ai-back").click();
    await page.locator(".right-tabs .right-ai-settings").click();
    const d = page.locator("dialog.studio-settings[open]");
    await d.locator('.agents-set-item[data-section="context"]').click();
    await d.getByRole("button", { name: "ファイルを追加" }).click();
    await d.locator(".agents-reference-add input").fill("../outside.md");
    await d.locator(".agents-reference-add input").press("Enter");
    await d.locator(".agents-pg .agent-error").waitFor();
    await d.locator(".agents-reference-add input").fill("./docs\\world.md");
    await d.locator(".agents-reference-add input").press("Enter");
    await d.locator(".agents-references li[data-path]").waitFor();
    expect(await d.locator(".agents-references li[data-path]").evaluateAll((els) => els.map((e) => e.getAttribute("data-path")))).toEqual(["docs/world.md"]);
    const shared = () => (existsSync(join(run.root, ".liminalia", "shared.json")) ? (JSON.parse(readFileSync(join(run.root, ".liminalia", "shared.json"), "utf8")) as { aiReferences?: string[] }) : {});
    await expect.poll(() => shared().aiReferences, { timeout: 10_000 }).toEqual(["docs/world.md"]);
    writeFileSync(join(run.root, "scenario", "start.lim"), before);
    expect(errors).toEqual([]);
    await page.close();
  });

  /**
   * 匿名比較: 並べて依頼するとき匿名比較にすると、名前を表示するまで、エージェントの名前が画面のどこにも出ない（一覧、見出しのタグ、案の行、カード、確認のバー）。
   * 名前を表示すると出る。追加で依頼すると、頼みの文が会話に残る（選んだ案に対して）。
   */
  it("匿名比較: 名前を表示するまでエージェントの名前を出さず、表示すると出る。追加で依頼すると、頼みの文が会話に残る", async () => {
    const { page, errors } = await run.open();
    const mid = await openAiTab(page);
    await fresh(page, mid);
    await setKind(mid, "task");
    // 匿名比較は、二つ以上の設定を選んだときだけ選べる
    await mid.locator(".agents-agent-chip").click();
    const pop = page.locator(".agents-agent-pop");
    await pop.waitFor();
    while ((await pop.locator(".agent-row.on .agents-cb").count()) > 0) await pop.locator(".agent-row.on .agents-cb").first().click();
    await pop.locator('.agent-row[data-agent="local:alpha"] .agents-cb').click();
    expect(await pop.locator(".agent-row-all .agents-tg").isDisabled()).toBe(true);
    await page.keyboard.press("Escape");
    await pickAgents(mid, ["local:alpha", "local:gamma"], { approval: "all", blind: true });
    await send(mid, "足す: アカリ「匿名比較のテスト」");
    await page.waitForFunction(() => document.querySelectorAll(".agents-pane.mid .agents-case.is-ready").length === 2, null, { timeout: 90_000 });
    // 画面の文字と、タグや名前に付く属性のどこにも、エージェントの名前が無い（依頼の一覧、会話、右のシナリオの確認のバー）
    const shown = () =>
      page.evaluate(() => {
        const root = document.querySelector(".desk.ai-wide") as HTMLElement;
        const attrs = [...root.querySelectorAll(".agents-pane [title], .agents-pane [aria-label], .review-bar [title], .review-bar [aria-label]")].map((e) => `${e.getAttribute("title") ?? ""} ${e.getAttribute("aria-label") ?? ""}`).join("\n");
        const text = [...root.querySelectorAll<HTMLElement>(".agents-pane, .review-bar")].map((e) => e.innerText).join("\n");
        return `${text}\n${attrs}`;
      });
    await page.locator(".desk .script .review-bar").waitFor({ timeout: 30_000 });
    expect(await shown()).not.toMatch(/Alpha|Gamma/);
    // 案は番号（案 1、案 2）で出る
    expect(await mid.locator(".agents-case .agents-case-title").allTextContents()).toEqual([expect.stringMatching(/^案 [12]/), expect.stringMatching(/^案 [12]/)]);
    // 匿名比較のあいだは、「この案について質問」ができない
    expect(await mid.locator(".agents-cmp-wrap .agents-ask").count()).toBe(0);
    // 名前を表示（送信のあとに決める）すると、名前が出て、案の記号は番号から A、B に変わる
    await mid.locator(".agents-cases-head .agents-reveal").click();
    await expect.poll(() => mid.locator(".agents-cases").innerText()).toMatch(/Alpha/);
    expect(await mid.locator(".agents-cases").innerText()).toMatch(/Gamma/);
    expect(await mid.locator(".agents-cases").innerText()).toMatch(/案 A/);
    // 追加で依頼: Alpha の案に（エージェントが申告している）。頼みの文が会話に残り、案はまた確認待ちになる
    await mid.locator(".agents-case", { hasText: "Alpha" }).click();
    await mid.locator('.agents-cmp-wrap .agents-cmp[data-kind="follow-up"]').waitFor();
    await mid.locator(".agents-cmp-wrap .agents-prompt").fill("足す: アカリ「もう一言」");
    await mid.locator(".agents-cmp-wrap .agents-prompt").press("ControlOrMeta+Enter");
    await mid.locator(".agents-me-follow").waitFor();
    expect(await mid.locator(".agents-me-follow .agents-me-text").allTextContents()).toEqual(["足す: アカリ「もう一言」"]);
    await page.waitForFunction(() => document.querySelectorAll(".agents-pane.mid .agents-case.is-ready").length === 2, null, { timeout: 90_000 });
    expect(errors).toEqual([]);
    await page.close();
  });

  /**
   * 新しい依頼の入力欄: プロジェクトの状態から（TODO コメントなど）の提案を出し、押すと頼む内容を書く。「@」で、シーン、キャラクター、素材を呼び出して入れる。
   */
  it("新しい依頼: プロジェクトの状態から提案を出し、@ でシーンやキャラクターを呼び出して入力欄に入れる", async () => {
    // TODO コメントを書いた別のシナリオを足す（提案に出る）
    const extra = join(run.root, "scenario", "e2e-todo.lim");
    writeFileSync(extra, "# e2e_todo\n// TODO: 台詞を足す\n　足すところ。\n");
    const { page, errors } = await run.open();
    try {
      const mid = await openAiTab(page);
      await fresh(page, mid);
      // 提案: 数と、押したときの入力欄（種類は依頼、件数と先頭の数件）
      const todos = mid.locator('.agents-sug[data-kind="todos"]');
      await todos.waitFor({ timeout: 20_000 });
      expect(await todos.textContent()).toContain("TODO コメント 1 件");
      await todos.locator(".agents-sug-action").click();
      expect(await mid.locator(".agents-cmp").getAttribute("data-kind")).toBe("task");
      const drafted = await mid.locator(".agents-prompt").inputValue();
      expect(drafted).toContain("TODO コメント 1 件に対応してください。");
      expect(drafted).toContain("e2e-todo.lim:2");
      // 「@ 対象を追加」から開く: 名前で絞って選んだシーンは、対象に固定する（指示の文には入れない）
      await mid.locator(".agents-prompt").fill("");
      await mid.locator(".agents-mention-chip").click();
      const pop = mid.locator(".agents-mention-pop");
      await pop.locator("input").fill("e2e_todo");
      await pop.locator('[data-mention="#e2e_todo"]').click();
      await mid.locator('.agents-tgt[data-target="fixed"]', { hasText: "#e2e_todo" }).waitFor();
      expect(await mid.locator(".agents-prompt").inputValue()).toBe("");
      // 指示の文で「@」を打つと開く: 打った言葉で絞り、押すと「@ア」の部分が、選んだ名前に替わる
      await mid.locator(".agents-prompt").pressSequentially("このとき @ア");
      await pop.waitFor();
      await pop.locator('[data-mention="アカリ"]').click();
      expect(await mid.locator(".agents-prompt").inputValue()).toBe("このとき アカリ ");
      // 「@」を打って選んだシーンは、名前を指示の文に入れる
      await mid.locator(".agents-prompt").fill("");
      await mid.locator(".agents-prompt").pressSequentially("@night");
      await pop.locator('[data-mention="#night"]').click();
      expect(await mid.locator(".agents-prompt").inputValue()).toBe("#night ");
      // 素材は、見本つきで並ぶ
      await mid.locator(".agents-prompt").fill("");
      await mid.locator(".agents-mention-chip").click();
      await pop.locator(".agents-thumb").first().waitFor();
      expect(await pop.locator('[data-mention^="backgrounds/"]').count()).toBeGreaterThan(0);
      expect(errors).toEqual([]);
    } finally {
      rmSync(extra, { force: true });
      await page.close();
    }
  });

  /**
   * 制作アプリの窓の最小幅は 900。窓の幅が 1000px までのとき、上部のバーは、検索とコマンド、書き出し、配色を「…」のメニューへ移し、
   * 「AI」のタブと、右の欄を開閉するボタンは、いつも出す（docs/design/ai-mode.md 第 4.8 章）。右端の「…」は窓の中に残る。
   */
  it("窓が狭いとき、上部のバーの「AI」のタブと右の欄のボタンは残り、検索、書き出し、配色は「…」のメニューへ移る。右端の「…」は窓の中に残る", async () => {
    const { page, errors } = await run.open({ width: 900, height: 700 });
    const edge = () => page.evaluate(() => Math.round(document.querySelector(".topbar-more")!.getBoundingClientRect().right));
    expect(await edge()).toBeLessThanOrEqual(900);
    expect(await page.locator(".topbar .tab-ai").isVisible()).toBe(true);
    expect(await page.locator(".topbar-ai").isVisible()).toBe(true);
    for (const moved of [".topbar-search", ".topbar-export", ".topbar-theme"]) expect([moved, await page.locator(moved).isVisible()]).toEqual([moved, false]);
    await page.locator(".topbar-more").click();
    const items = await page.locator(".ctx-menu [role=menuitem]").allTextContents();
    for (const want of ["検索とコマンド", "書き出し", "配色"]) expect([want, items.some((t) => t.includes(want))]).toEqual([want, true]);
    await page.keyboard.press("Escape");
    // 「AI」のタブへ移っても、右端は窓の中
    await openAiTab(page);
    expect(await edge()).toBeLessThanOrEqual(900);
    await openScenarioTab(page);
    // 広げると、検索、書き出し、配色が上部のバーへ戻る
    await page.setViewportSize({ width: 1440, height: 700 });
    await expect.poll(() => page.locator(".topbar-search").isVisible()).toBe(true);
    expect(await page.locator(".topbar-export").isVisible()).toBe(true);
    expect(await page.locator(".topbar-theme").isVisible()).toBe(true);
    // 測り直し（fit）が落ち着く: 狭い幅で、タブの出し入れが回り続けない（hidden の書き換えを数える）
    await page.setViewportSize({ width: 900, height: 700 });
    await expect.poll(() => page.locator(".topbar-search").isVisible()).toBe(false);
    await page.evaluate(() => {
      const w = window as unknown as { __topbarMutations: number };
      w.__topbarMutations = 0;
      new MutationObserver((list) => (w.__topbarMutations += list.length)).observe(document.querySelector(".topbar")!, { attributes: true, subtree: true, attributeFilter: ["hidden"] });
    });
    // 置き直しのあいだは書き換えが起きる。回り続けなければ、続けて見た二回のあいだ、数が変わらなくなる
    let last = -1;
    await expect
      .poll(
        async () => {
          const n = await page.evaluate(() => (window as unknown as { __topbarMutations: number }).__topbarMutations);
          const still = n === last;
          last = n;
          return still;
        },
        { timeout: 15_000, interval: 800 },
      )
      .toBe(true);
    expect(errors).toEqual([]);
    await page.close();
  });

  /**
   * 承認を「すべて自動許可」にした依頼は、見出しの下に、承認が来ないことと、作業コピーの外にも触れることを出す。案ごとに設定が違うときは、出さない
   * （案ごとの設定は、エージェントのタグが名前に添えて出す）。
   */
  it("承認をすべて自動許可にした依頼は、見出しの下に注記を出し、案ごとに設定が違えば出さない", async () => {
    const { page, errors } = await run.open();
    try {
      const mid = await openAiTab(page);
      await fresh(page, mid);
      // Alpha だけを「すべて自動許可」で依頼する（承認は来ずに終わる）
      await request(mid, { kind: "task", agents: ["local:alpha"], approval: "all", text: "足す: アカリ「承認なしのテスト」" });
      const head = mid.locator(".agents-thread-head");
      await head.locator(".agents-chip.err").waitFor({ timeout: 30_000 });
      expect(await head.locator(".agents-chip.err").textContent()).toBe("作業コピー外にもアクセス可能");
      expect(await head.locator(".agents-chip", { hasText: "承認 すべて自動許可" }).count()).toBe(1);
      expect(await head.locator(".agents-note").textContent()).toContain("承認は確認されません");
      // 案が一つの依頼は、案の一覧を出さない。カードで、終わったことを待つ
      await mid.locator(".agent-card.is-ready").waitFor({ timeout: 60_000 });
      expect(await mid.locator(".agents-cases").count()).toBe(0);
      expect(await mid.locator(".agent-approval").count()).toBe(0);
      // 設定の違う案を並べて依頼すると、案ごとに違うので、承認のタグと注記は出さない（Alpha は、すべて自動許可と、既定の二つの設定）
      await fresh(page, mid);
      await setKind(mid, "task");
      await mid.locator(".agents-agent-chip").click();
      const pop = page.locator(".agents-agent-pop");
      await pop.waitFor();
      while ((await pop.locator(".agent-row.on .agents-cb").count()) > 0) await pop.locator(".agent-row.on .agents-cb").first().click();
      await pop.locator('.agent-row[data-agent="local:alpha"] .agents-cb').click();
      await pop.locator(".agent-approval-all").selectOption("all");
      await pop.locator('.agent-row[data-agent="local:gamma"] .agents-cb').click();
      await page.keyboard.press("Escape");
      await send(mid, "足す: アカリ「設定がまちまちのテスト」");
      await page.waitForFunction(() => document.querySelectorAll(".agents-pane.mid .agents-case").length === 2, null, { timeout: 30_000 });
      expect(await head.locator(".agents-chip.err").count()).toBe(0);
      expect(await head.locator(".agents-chip", { hasText: /^承認 / }).count()).toBe(0);
      expect(await head.locator(".agents-note").count()).toBe(0);
      await page.waitForFunction(() => document.querySelectorAll(".agents-pane.mid .agents-case.is-ready").length === 2, null, { timeout: 60_000 });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("「AI を使う」を切り替えて読み直したあとは、URL に残った file と line ではなく、いま開いている場所へ戻る", async () => {
    const { page, errors } = await run.open({ query: "?file=epilogue&line=1" });
    const openFile = () => page.evaluate(() => (window as unknown as { __liminaliaStudioApp: App }).__liminaliaStudioApp.debug.file);
    await expect.poll(openFile).toBe("epilogue");
    await goto(page, "start", 5);
    await expect.poll(openFile).toBe("start");
    /** Studio の設定の「AI を使う」を切り替える（画面を読み直し、設定は開き直してある）。 */
    const toggle = async () => {
      if ((await page.locator("dialog.studio-settings[open]").count()) === 0) {
        await page.locator(".topbar-more").click();
        await page.locator(".ctx-menu [role=menuitem]", { hasText: "Studio 設定" }).click();
      }
      const box = page.locator("dialog.studio-settings[open] .agent-ai-switch input");
      await box.waitFor();
      await Promise.all([page.waitForEvent("load"), box.click()]);
      await page.waitForSelector(".cm-content", { state: "attached" });
      await page.locator("dialog.studio-settings[open] .agent-ai-switch input").waitFor();
    };
    await toggle();
    await expect.poll(openFile).toBe("start");
    expect(page.url()).not.toContain("file=");
    expect(await page.locator(".topbar .tab-ai").count()).toBe(0);
    // 入へ戻す（後ろのテストの前提）
    await toggle();
    await page.locator("dialog.studio-settings .studio-settings-close").click();
    await page.locator(".topbar .tab-ai").waitFor();
    expect(errors).toEqual([]);
    await page.close();
  });

  it("「依頼に変換」を送信すると、相談の依頼の続きに、依頼の頼みが積まれる（新しい依頼は増えない）", async () => {
    const { page, errors } = await run.open();
    try {
      const mid = await openAiTab(page);
      // 前のテストが残した、相談の依頼を開く
      await list(page).locator(".agents-item", { hasText: "続きを提案" }).first().click();
      await mid.locator(".agents-turn").first().waitFor();
      const items = await list(page).locator(".agents-item").count();
      const turns = await mid.locator(".agents-turn").count();
      await mid.locator(".agents-cmp-wrap .agents-to-task").click();
      expect(await mid.locator(".agents-cmp-wrap .agents-cmp").getAttribute("data-kind")).toBe("task");
      // 指示と対象を引き継ぐ（書いていなければ、最後の頼みの文が入る）
      expect(await mid.locator('.agents-cmp-wrap .agents-tgt[data-target="fixed"]').count()).toBe(1);
      expect(await mid.locator(".agents-cmp-wrap .agents-prompt").inputValue()).not.toBe("");
      // Alpha を「すべて自動許可」で依頼する
      await pickAgents(mid.locator(".agents-cmp-wrap"), ["local:alpha"], { approval: "all" });
      await mid.locator(".agents-cmp-wrap .agents-send").click();
      await page.waitForFunction((n) => document.querySelectorAll(".agents-pane.mid .agents-turn").length > n, turns, { timeout: 30_000 });
      await mid.locator(".agents-turn:last-of-type .agent-card.is-ready").waitFor({ timeout: 60_000 });
      // 一覧に新しい依頼は増えず、題も相談のまま。会話の最後の組が、依頼の案
      expect(await list(page).locator(".agents-item").count()).toBe(items);
      expect(await mid.locator(".agents-title").textContent()).toBe("続きを提案");
      expect(await mid.locator(".agents-turn:last-of-type .agent-card").count()).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
