import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Locator, Page } from "playwright-core";
import { startStudio, type StudioRun } from "./ai-e2e.ts";

/**
 * Studio の設定（「…」のメニューの「Studio 設定」。studio-settings.tsx。docs/design/ai-mode.md 第 17 章）を、lim studio の画面で確かめる。
 * 左に節の一覧（表示と言語、エディタ、コメントの名前。区切りの下に「AI を使う」の切り替えと、AI の節）、右に選んだ節。
 * - 開くと、ローカル設定（.liminalia/studio.json）の今の値が出る。配色、言語、目標の字数、TODO 対象キーワード、コメントに付ける名前
 * - 直すと、その欄を離れたときに studio.json に書き、今ある画面（チェックの進行状況と TODO コメント、コメントの名前の欄）にも出る
 * - 今ある画面で直したものは、設定を開き直すと出る
 * - 「AI を使う」を切ると画面を読み直し、AI の入口と AI の節が消える。読み直したあと、設定は開き直してあり、そこから入に戻せる
 * Chrome が要るので、LIMINALIA_E2E_BROWSER=1 のときだけ動かす。
 */
describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("Studio の設定（ブラウザ）", { timeout: 240_000 }, () => {
  let run: StudioRun;
  /** ローカル設定（.liminalia/studio.json）。開いていた場所（lastOpen）は Studio が自分で書くので除く。 */
  const studioJson = (): Record<string, unknown> => {
    const file = join(run.root, ".liminalia", "studio.json");
    const { lastOpen: _lastOpen, ...rest } = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
    return rest;
  };
  const writeStudioJson = (value: object) => {
    mkdirSync(join(run.root, ".liminalia"), { recursive: true });
    writeFileSync(join(run.root, ".liminalia", "studio.json"), `${JSON.stringify(value, null, 2)}\n`);
  };

  beforeAll(async () => {
    run = await startStudio({ tag: "studio-settings-e2e", env: { LIMINALIA_EXIT_WITH_PARENT: "1" } });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  const dialog = (page: Page) => page.locator("dialog.studio-settings[open]");
  /** 「…」のメニューから設定を開く（menu は、メニューの項目の名前）。 */
  async function openSettings(page: Page, menu = "Studio 設定"): Promise<Locator> {
    await page.locator(".topbar-more").click();
    await page.locator(".ctx-menu [role=menuitem]", { hasText: menu }).click();
    await dialog(page).waitFor({ state: "visible" });
    return dialog(page);
  }
  /** 設定の節を選ぶ（display、editor、reviewer と、AI の節）。 */
  async function section(d: Locator, id: string): Promise<void> {
    await d.locator(`.agents-set-item[data-section="${id}"]`).click();
    await d.locator(`.agents-pg[data-section="${id}"]`).waitFor();
  }
  async function closeSettings(page: Page) {
    await dialog(page).locator(".studio-settings-close").click();
    await dialog(page).waitFor({ state: "detached" });
  }
  /** チェックの画面の TODO コメントの欄を開く（見つかるまでは、たたんである）。 */
  async function openTodos(page: Page) {
    const details = page.locator("details.check-tool-details", { has: page.locator("#todo-title") });
    await details.waitFor({ timeout: 30_000 });
    if (!(await details.evaluate((d) => (d as HTMLDetailsElement).open))) await details.locator("summary").click();
  }
  const show = (page: Page, id: string) => page.evaluate((v) => (window as unknown as { __liminaliaStudio: { showView(id: string): void } }).__liminaliaStudio.showView(v), id);
  /** 上部のバーの AI の入口（「AI」のタブと、右の欄の AI のボタン）の数。 */
  const aiEntries = (page: Page) => page.locator(".topbar .tab-ai, .topbar .topbar-ai").count();

  it("開くと、節の一覧と、ローカル設定の今の値が出る。長い説明文は置かず、閉じる、Esc で閉じる", async () => {
    writeStudioJson({ reviewer: "初期の名前", textGoal: 5000, todoWords: ["TODO", "メモ"] });
    const { page, errors } = await run.open();
    try {
      const d = await openSettings(page);
      expect(await d.locator("#studio-settings-title").textContent()).toBe("Studio 設定");
      // 節の一覧: 表示と言語、エディタ、コメントの名前。区切りの下に「AI を使う」の切り替えと、AI の節
      expect(await d.locator(".agents-set-item").evaluateAll((els) => els.map((e) => e.getAttribute("data-section")))).toEqual(["display", "editor", "reviewer", "agents", "context", "perms", "saved", "notify"]);
      expect((await d.locator(".agents-set-item > span:first-child").allTextContents()).slice(0, 3)).toEqual(["表示と言語", "エディタ", "コメントの名前"]);
      const use = d.locator(".agents-set-use.agent-ai-switch");
      expect(await use.locator("b").textContent()).toBe("AI を使う");
      expect(await use.locator("input").isChecked()).toBe(true);
      expect(await use.locator("input").getAttribute("role")).toBe("switch");
      // はじめは「表示と言語」（配色と言語）。常設の説明は置かず、見出しの右に「ローカル設定」とだけ出す
      expect(await d.locator(".agents-set-item.on").getAttribute("data-section")).toBe("display");
      expect(await d.locator(".agents-set-title").textContent()).toBe("表示と言語");
      expect(await d.locator(".studio-settings-local").textContent()).toBe("ローカル設定");
      expect(await d.locator(".studio-settings-theme").inputValue()).toBe("auto");
      expect(await d.locator(".studio-settings-language").inputValue()).toBe("ja");
      // はじめのフォーカスは、選んでいる節の名前（切り替えの欄ではない。スペースで画面を読み直してしまうため）
      expect(await page.evaluate(() => document.activeElement?.classList.contains("agents-set-item"))).toBe(true);
      await section(d, "editor");
      expect(await d.getByLabel("目標の字数").inputValue()).toBe("5000");
      expect(await d.getByLabel("TODO 対象キーワード").inputValue()).toBe("TODO、メモ");
      await section(d, "reviewer");
      expect(await d.getByLabel("コメントに付ける名前").inputValue()).toBe("初期の名前");
      await page.keyboard.press("Escape");
      await dialog(page).waitFor({ state: "detached" });
      // 直さずに閉じても、設定は変わらない
      expect(studioJson()).toEqual({ reviewer: "初期の名前", textGoal: 5000, todoWords: ["TODO", "メモ"] });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("設定で直すと studio.json に書き、チェックの進行状況と TODO コメント、コメントの名前の欄にも出る", async () => {
    writeStudioJson({ reviewer: "初期の名前", textGoal: 5000, todoWords: ["TODO", "メモ"] });
    const { page, errors } = await run.open();
    try {
      let d = await openSettings(page);
      // 目標の字数: 欄を離れたときに書く
      await section(d, "editor");
      await d.getByLabel("目標の字数").fill("12000");
      await d.getByLabel("TODO 対象キーワード").focus();
      await expect.poll(() => studioJson().textGoal).toBe(12000);
      // TODO 対象キーワード: 読点で区切る
      await d.getByLabel("TODO 対象キーワード").fill("TODO、FIXME、NOTE");
      await d.getByLabel("目標の字数").focus();
      await expect.poll(() => studioJson().todoWords).toEqual(["TODO", "FIXME", "NOTE"]);
      // コメントに付ける名前（節を替えても、前の節で書いたものは残る）
      await section(d, "reviewer");
      await d.getByLabel("コメントに付ける名前").fill("担当A");
      await d.getByLabel("コメントに付ける名前").blur();
      await expect.poll(() => studioJson().reviewer).toBe("担当A");
      // ほかの項目を消さない
      expect(studioJson()).toEqual({ reviewer: "担当A", textGoal: 12000, todoWords: ["TODO", "FIXME", "NOTE"] });
      await closeSettings(page);

      // チェックの画面: 進行状況の目標と、TODO コメントの対象の言葉に出る
      await show(page, "check");
      await page.locator(".progress-goal").waitFor({ timeout: 30_000 });
      expect(await page.locator(".progress-goal").textContent()).toContain("12,000");
      await openTodos(page);
      await page.locator(".todo-words").waitFor({ timeout: 30_000 });
      expect(await page.locator(".todo-words").getAttribute("title")).toBe("TODO、FIXME、NOTE");
      // コメントの画面: 名前の欄に出る
      await show(page, "reviews");
      await page.locator(".reviews-author").waitFor();
      expect(await page.locator(".reviews-author").inputValue()).toBe("担当A");

      // 空にすると、目標は外れ、言葉は既定に戻る（既定と同じ並びは書かない）。欄には書いたあとの値が出る
      d = await openSettings(page);
      await section(d, "editor");
      await d.getByLabel("目標の字数").fill("");
      await d.getByLabel("TODO 対象キーワード").fill("");
      await d.getByLabel("目標の字数").focus();
      await expect.poll(() => "textGoal" in studioJson() || "todoWords" in studioJson()).toBe(false);
      await expect.poll(() => d.getByLabel("TODO 対象キーワード").inputValue()).toBe("TODO、FIXME、XXX");
      expect(await d.getByLabel("目標の字数").inputValue()).toBe("");
      // ほかの項目は残る（チェックの画面が書いた日ごとの字数 textDaily も）
      expect(studioJson().reviewer).toBe("担当A");
      expect(studioJson().textDaily).toBeDefined();
      expect("textGoal" in studioJson()).toBe(false);
      expect("todoWords" in studioJson()).toBe(false);
      await closeSettings(page);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("今ある画面で直したものは、設定を開くと出る（進行状況の目標、TODO コメントの言葉、コメントの名前）", async () => {
    writeStudioJson({ reviewer: "初期の名前", textGoal: 5000, todoWords: ["TODO", "メモ"] });
    const { page, errors } = await run.open();
    try {
      await show(page, "check");
      // 進行状況の目標: 押して直し、Enter で決める
      await page.locator(".progress-goal").waitFor({ timeout: 30_000 });
      await page.locator(".progress-goal").click();
      await page.locator(".progress-goal-input").fill("8000");
      await page.keyboard.press("Enter");
      await expect.poll(() => studioJson().textGoal).toBe(8000);
      // TODO コメントの対象の言葉
      await openTodos(page);
      await page.locator(".todo-words").waitFor({ timeout: 30_000 });
      await page.locator(".todo-words").click();
      await page.locator(".todo-words-input").fill("TODO、NOTE");
      await page.keyboard.press("Enter");
      await expect.poll(() => studioJson().todoWords).toEqual(["TODO", "NOTE"]);
      // コメントの名前
      await show(page, "reviews");
      await page.locator(".reviews-author").waitFor();
      await page.locator(".reviews-author").fill("担当B");
      await page.locator(".reviews-author").blur();
      await expect.poll(() => studioJson().reviewer).toBe("担当B");

      const d = await openSettings(page);
      await section(d, "editor");
      expect(await d.getByLabel("目標の字数").inputValue()).toBe("8000");
      expect(await d.getByLabel("TODO 対象キーワード").inputValue()).toBe("TODO、NOTE");
      await section(d, "reviewer");
      expect(await d.getByLabel("コメントに付ける名前").inputValue()).toBe("担当B");
      await closeSettings(page);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("欄を打っている途中で閉じても、打った変更は書く（Esc、外を押す、閉じるのどれでも。保存のボタンは無い）", async () => {
    writeStudioJson({ textGoal: 5000 });
    const { page, errors } = await run.open();
    try {
      // Esc
      let d = await openSettings(page);
      await section(d, "editor");
      // 保存のボタンは無い（欄を離れたときに書く）
      expect(await d.locator("footer, button[type=submit]").count()).toBe(0);
      await d.getByLabel("目標の字数").fill("7000");
      await page.keyboard.press("Escape");
      await dialog(page).waitFor({ state: "detached" });
      await expect.poll(() => studioJson().textGoal).toBe(7000);
      // 外（覆い）を押す
      d = await openSettings(page);
      await section(d, "editor");
      await d.getByLabel("目標の字数").fill("9000");
      await page.mouse.click(5, 5);
      await dialog(page).waitFor({ state: "detached" });
      await expect.poll(() => studioJson().textGoal).toBe(9000);
      // 閉じるのボタン
      d = await openSettings(page);
      await section(d, "editor");
      await d.getByLabel("目標の字数").fill("11000");
      await closeSettings(page);
      await expect.poll(() => studioJson().textGoal).toBe(11000);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("配色は、上部のバーの配色のボタンと同じ値。設定で替えると、その場で画面の配色が替わる", async () => {
    writeStudioJson({});
    const { page, errors } = await run.open();
    try {
      const d = await openSettings(page);
      await d.locator(".studio-settings-theme").selectOption("dark");
      await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");
      await d.locator(".studio-settings-theme").selectOption("light");
      await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe("light");
      await closeSettings(page);
      // 上部のバーの配色のボタンにも、同じ値が出ている（ライトの次はダーク）
      expect(await page.locator(".topbar-theme").getAttribute("title")).toBe("配色: ライト（クリックでダーク）");
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("「AI を使う」を切ると画面を読み直して AI の入口と AI の節が消え、開き直してある設定から入へ戻せる（ローカルだけの設定）", async () => {
    writeStudioJson({ reviewer: "担当B" });
    const { page, errors } = await run.open();
    try {
      expect(await aiEntries(page)).toBe(2);
      // 「…」のメニューに「AI を使う」の項目は無い（切り替えは、設定の節の一覧にある）
      await page.locator(".topbar-more").click();
      expect(await page.locator(".ctx-menu [role=menuitemcheckbox]", { hasText: "AI を使う" }).count()).toBe(0);
      await page.keyboard.press("Escape");
      let d = await openSettings(page);
      await Promise.all([page.waitForEvent("load"), d.locator(".agent-ai-switch input").click()]);
      await page.waitForSelector(".cm-content", { state: "attached" });
      // 読み直したあと、設定は開き直してある。切り替えは切で、AI の節は出ない（切り替えだけ）
      d = dialog(page);
      await d.waitFor();
      expect(await d.locator(".agent-ai-switch input").isChecked()).toBe(false);
      expect(await d.locator(".agents-set-item").evaluateAll((els) => els.map((e) => e.getAttribute("data-section")))).toEqual(["display", "editor", "reviewer"]);
      // 切: ローカル設定に書き、共有する設定には入れない。前からある項目は残る
      expect(studioJson()).toEqual({ reviewer: "担当B", ai: { enabled: false } });
      expect(existsSync(join(run.root, ".liminalia", "shared.json")) && "ai" in (JSON.parse(readFileSync(join(run.root, ".liminalia", "shared.json"), "utf8")) as object)).toBe(false);
      expect(await aiEntries(page)).toBe(0);
      // 入へ戻す
      await Promise.all([page.waitForEvent("load"), d.locator(".agent-ai-switch input").click()]);
      await page.waitForSelector(".cm-content", { state: "attached" });
      d = dialog(page);
      await d.waitFor();
      expect(await d.locator(".agent-ai-switch input").isChecked()).toBe(true);
      expect(await d.locator('.agents-set-item[data-section="agents"]').count()).toBe(1);
      expect("ai" in studioJson()).toBe(false);
      await closeSettings(page);
      await page.locator(".topbar .tab-ai").waitFor();
      expect(await aiEntries(page)).toBe(2);
      expect(studioJson().reviewer).toBe("担当B");
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("制限付きで開いたプロジェクトでは、設定は開けるが、「AI を使う」の切り替えも AI の節も出さない（AI を使えないため。AI の入口も出ない）", async () => {
    const second = await startStudio({ tag: "studio-settings-restricted", env: { LIMINALIA_RESTRICTED: "1", LIMINALIA_EXIT_WITH_PARENT: "1" } });
    try {
      const { page, errors } = await second.open();
      expect(await aiEntries(page)).toBe(0);
      const d = await openSettings(page);
      expect(await d.locator(".agent-ai-switch").count()).toBe(0);
      expect(await d.locator(".agents-set-item").evaluateAll((els) => els.map((e) => e.getAttribute("data-section")))).toEqual(["display", "editor", "reviewer"]);
      await section(d, "editor");
      for (const label of ["目標の字数", "TODO 対象キーワード"]) expect(await d.getByLabel(label).count(), label).toBe(1);
      await section(d, "reviewer");
      expect(await d.getByLabel("コメントに付ける名前").count()).toBe(1);
      expect(errors).toEqual([]);
      await page.close();
    } finally {
      await second.close();
    }
  });

  it("英語の表示でも開け、節と欄の名前が英語になる", async () => {
    writeStudioJson({});
    const { page, errors } = await run.open({ locale: "en-US" });
    try {
      // ブラウザの言語が英語なので、英語の表示で開く
      const d = await openSettings(page, "Studio settings");
      expect(await d.locator("#studio-settings-title").textContent()).toBe("Studio settings");
      expect((await d.locator(".agents-set-item > span:first-child").allTextContents()).slice(0, 3)).toEqual(["Display and language", "Editor", "Comment name"]);
      expect(await d.locator(".agent-ai-switch b").textContent()).toBe("Use AI");
      expect(await d.locator(".studio-settings-language").inputValue()).toBe("en");
      await section(d, "editor");
      for (const label of ["Goal in characters", "TODO comment markers"]) expect(await d.getByLabel(label).count(), label).toBe(1);
      expect(await d.getByLabel("TODO comment markers").inputValue()).toBe("TODO, FIXME, XXX");
      await section(d, "reviewer");
      expect(await d.getByLabel("Name on your comments").count()).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
