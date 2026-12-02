import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Locator, Page } from "playwright-core";
import { fakeAcp, fakeCli, openAiTab, pickAgents, setKind, startStudio, type StudioRun } from "./ai-e2e.ts";

/**
 * AI の設定（docs/design/ai-mode.md 第 17 章。画面案「設定」。agent-settings*.tsx）を、偽のエージェントで通す。
 * Studio の設定のダイアログの中の五つの節（エージェント、参照資料と指示、権限と承認、保存した依頼、通知）。値は制作画面のデータに書く
 * （共有するものは .liminalia/shared.json、ローカルのものは .liminalia/studio.json）。設定が、入力欄に効くことも見る。
 */
describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("AI の設定（ブラウザ）", { timeout: 240_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({
      tag: "settings-e2e",
      agents: [
        fakeAcp("alpha", "Alpha", "fake-acp.mjs"),
        fakeCli("gamma", "Gamma", "0"),
        fakeAcp("consult", "Consult", "fake-acp-consult.mjs"),
        // ログインしていない（session/new を認証の誤りで断る）
        fakeAcp("noauth", "Noauth", "fake-acp-noauth.mjs"),
      ],
      before: (root) => {
        mkdirSync(join(root, "docs"), { recursive: true });
        writeFileSync(join(root, "docs", "world.md"), "あ".repeat(10));
      },
    });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  const json = (path: string): Record<string, unknown> => (existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>) : {});
  const shared = () => json(join(run.root, ".liminalia", "shared.json"));
  const personal = () => json(join(run.root, ".liminalia", "studio.json"));
  /** 書き終えるまで待つ（保存は、読んでから書くので、少し遅れる）。 */
  const until = (check: () => boolean) => expect.poll(check, { timeout: 10_000 }).toBe(true);
  const dialog = (page: Page) => page.locator("dialog.studio-settings[open]");
  /** 制作画面を開き、Studio の設定を「エージェント」の節で開く（右の欄の AI の「AI の設定」から）。 */
  const open = async (): Promise<{ page: Page; errors: string[]; d: Locator }> => {
    const { page, errors } = await run.open();
    await page.locator(".topbar-ai").click();
    await page.locator(".right-tabs .right-ai-settings").click();
    const d = dialog(page);
    await d.locator('.agents-pg[data-section="agents"]').waitFor();
    return { page, errors, d };
  };
  const section = async (d: Locator, id: string) => {
    await d.locator(`.agents-set-item[data-section="${id}"]`).click();
    await d.locator(`.agents-pg[data-section="${id}"]`).waitFor();
  };
  const close = async (page: Page) => {
    await dialog(page).locator(".studio-settings-close").click();
    await dialog(page).waitFor({ state: "detached" });
  };

  it("エージェント: プロトコルと能力、依頼のときに最初から選択、初めの項目、別の設定、ローカルコマンドの追加と外す", async () => {
    const { page, errors, d } = await open();
    try {
      // 右の欄の AI の「AI の設定」は、「エージェント」の節で開く。AI の節は五つ
      expect(await d.locator(".agents-set-item.sub").evaluateAll((els) => els.map((e) => e.getAttribute("data-section")))).toEqual(["agents", "context", "perms", "saved", "notify"]);
      expect(await d.locator(".agents-set-item.on").getAttribute("data-section")).toBe("agents");
      const alpha = d.locator('.agents-agc[data-agent="local:alpha"]');
      await alpha.waitFor();
      // 項目とログインの状態が分かるまでは「確認中」の札が出る。分かると消える
      await alpha.locator(".agents-agc-head .agents-chip.busy").waitFor({ state: "detached" });
      expect(await alpha.locator(".agents-agc-head .agents-chip").allTextContents()).toEqual(["ACP", "ローカルコマンド"]);
      // 申告する能力（ACP は、承認、プロジェクトの MCP、ツールの記録を持つ）と、相談に対応すること
      await alpha.locator(".agents-caps .agents-pill").first().waitFor({ timeout: 30_000 });
      expect(await alpha.locator(".agents-caps .agents-pill").allTextContents()).toEqual(["経過", "中止", "承認", "追加で依頼", "プロジェクトの MCP", "ツールの記録", "相談に対応"]);
      // ローカルコマンド（CLI）は、依頼だけ（相談には使えない）。能力は出さない
      const gamma = d.locator('.agents-agc[data-agent="local:gamma"]');
      expect(await gamma.locator(".agents-agc-head .agents-chip").allTextContents()).toEqual(["CLI", "ローカルコマンド", "依頼だけ"]);
      expect(await gamma.locator(".agents-caps .agents-pill").count()).toBe(0);
      // ログインしていないエージェント: 「未ログイン」と、起動するコマンド、「もう一度確認」を出し、能力と項目は出さない
      const noauth = d.locator('.agents-agc[data-agent="local:noauth"]');
      await noauth.locator(".agents-chip.wr", { hasText: "未ログイン" }).waitFor({ timeout: 30_000 });
      expect(await noauth.locator(".agents-pill").count()).toBe(0);
      expect(await noauth.locator(".agents-code").textContent()).toBe(process.execPath);
      await noauth.getByRole("button", { name: "もう一度確認" }).click();
      await noauth.locator(".agents-chip.wr", { hasText: "未ログイン" }).waitFor({ timeout: 30_000 });
      // 見つからないエージェント（この機械に無いもの）は、薄く出す
      expect(await d.locator('.agents-agc.off[data-agent="claude"] .agents-chip', { hasText: "未検出" }).count()).toBe(1);
      // 依頼のときに最初から選択: ローカル設定の studio.json の aiAgents に書く。切ると消える
      await alpha.getByRole("switch").click();
      await until(() => JSON.stringify(personal().aiAgents) === JSON.stringify({ "local:alpha": { pick: true } }));
      await alpha.getByRole("switch").click();
      await until(() => personal().aiAgents === undefined);
      // 初めの項目（項目はエージェントが選ばせるもの。承認の段階）
      const approvals = alpha.locator(".agents-opts:not(.agents-variant) select").first();
      await approvals.waitFor({ timeout: 30_000 });
      await approvals.selectOption("ask");
      await until(() => JSON.stringify(personal().aiAgents) === JSON.stringify({ "local:alpha": { options: { approvals: "ask" } } }));
      await approvals.selectOption("");
      await until(() => personal().aiAgents === undefined);
      // 別の設定を追加: 同じエージェントで並べて比べる設定（studio.json の aiAgents の variants）。項目を選ぶと残り、外すと消える
      await alpha.locator(".agents-variant-add").click();
      await until(() => JSON.stringify(personal().aiAgents) === JSON.stringify({ "local:alpha": { variants: [{}] } }));
      await alpha.locator('.agents-variant[data-variant="0"] select').selectOption("all");
      await until(() => JSON.stringify(personal().aiAgents) === JSON.stringify({ "local:alpha": { variants: [{ approvals: "all" }] } }));
      await alpha.locator(".agents-variant .agents-x").click();
      await until(() => personal().aiAgents === undefined);
      // ローカルコマンドを追加すると、一覧に出る。外すと、登録だけが消える
      await d.locator(".agents-add-local").click();
      await d.locator(".agents-add input").first().fill("Zed");
      await d.locator(".agents-add input").nth(1).fill(process.execPath);
      await d.locator(".agents-add button[type=submit]").click();
      const zed = d.locator(".agents-agc", { has: page.locator(".agents-b", { hasText: /^Zed$/ }) });
      await zed.waitFor({ timeout: 20_000 });
      expect(await zed.locator(".agents-chip", { hasText: "ローカルコマンド" }).count()).toBe(1);
      await zed.locator(".agents-agent-remove").click();
      await page.locator("dialog[open] footer .primary").click();
      await zed.waitFor({ state: "detached", timeout: 15_000 });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("参照資料と指示: 資料の種類と大きさ、渡す、削除。指示は共有、依頼の前置きにも含める切り替えはローカルだけ", async () => {
    const { page, errors, d } = await open();
    try {
      await section(d, "context");
      await d.getByRole("button", { name: "ファイルを追加" }).click();
      await d.locator(".agents-reference-add input").fill("docs/world.md");
      await d.locator(".agents-reference-add input").press("Enter");
      const row = d.locator('.agents-references li[data-path="docs/world.md"]');
      await row.waitFor();
      // 種類と大きさ（あ が 10 字で 30 バイト）
      await row.locator(".agents-tn", { hasText: "30 B" }).waitFor();
      expect(await row.textContent()).toContain("ファイル");
      await until(() => JSON.stringify(shared().aiReferences) === JSON.stringify(["docs/world.md"]));
      // 渡さない（チェックを外す）と、資料は一覧に残り、渡さない資料に入る。戻すと消える
      await row.getByRole("checkbox").click();
      await until(() => JSON.stringify(shared().aiReferencesOff) === JSON.stringify(["docs/world.md"]));
      expect(JSON.stringify(shared().aiReferences)).toBe(JSON.stringify(["docs/world.md"]));
      await row.getByRole("checkbox").click();
      await until(() => shared().aiReferencesOff === undefined);
      // プロジェクト共通の指示: 欄を離れたときに、共有の shared.json に書く
      await d.locator(".agents-instructions").fill("台詞は短く。");
      await d.locator(".agents-instructions").blur();
      await until(() => shared().aiInstructions === "台詞は短く。");
      expect(personal().aiInstructions).toBeUndefined();
      // 依頼のプロンプト前文にも含める: ローカル設定の studio.json に、真のときだけ書く
      const toggle = d.getByRole("switch", { name: "依頼のプロンプト前文にも含める" });
      expect(await toggle.getAttribute("aria-checked")).toBe("false");
      await toggle.click();
      await until(() => personal().aiInstructionsInTasks === true);
      expect(shared().aiInstructionsInTasks).toBeUndefined();
      await toggle.click();
      await until(() => personal().aiInstructionsInTasks === undefined);
      // 削除すると、一覧からも、渡さない資料からも消える
      await row.locator(".agents-x").click();
      await until(() => JSON.stringify(shared().aiReferences ?? []) === "[]");
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("権限と承認: 承認の既定、エージェントごとの段階、ルールの表と追加と削除", async () => {
    const { page, errors, d } = await open();
    try {
      await section(d, "perms");
      // ルールの表: 既定と固定は外せない。作業コピーの外に出る操作は、毎回確認する（固定）
      await d.locator(".agents-rules .agents-trow.rules").first().waitFor();
      expect(await d.locator('.agents-rules li[data-origin="fixed"]').count()).toBe(1);
      expect(await d.locator('.agents-rules li[data-origin="default"]').count()).toBeGreaterThanOrEqual(4);
      expect(await d.locator('.agents-rules li[data-origin="fixed"] .agents-pill').textContent()).toBe("毎回確認");
      expect(await d.locator('.agents-rules li[data-origin="fixed"] button').count()).toBe(0);
      // つないだスマホで答えられる承認も、ここに出る
      expect(await d.locator(".agents-phone-rules .agents-pill").allTextContents()).toEqual(["スマホで許可できる", "この Studio で確認"]);
      // 承認の既定: ローカル設定の studio.json に、既定でないときだけ書く。既定を変えると、ルールの表の「ファイルの編集」の動作も変わる
      await d.getByRole("radio").nth(1).click();
      await until(() => personal().aiApprovalDefault === "ask");
      await d.getByRole("radio").nth(0).click();
      await until(() => personal().aiApprovalDefault === undefined);
      // エージェントごとの段階
      const alpha = d.locator('.agents-trow[data-agent="local:alpha"] select');
      await alpha.selectOption("all");
      await until(() => JSON.stringify(personal().aiAgents) === JSON.stringify({ "local:alpha": { options: { approvals: "all" } } }));
      await alpha.selectOption("");
      await until(() => personal().aiAgents === undefined);
      // ルールを追加（エージェントごと。ローカルだけ）して、削除
      await d.getByRole("button", { name: "ルールを追加" }).click();
      const form = d.locator(".agents-rule-form");
      await form.locator("select").nth(1).selectOption("command");
      await form.locator("input").fill("lim check");
      await form.locator("button[type=submit]").click();
      const rule = d.locator('.agents-rules li[data-origin="agent"]');
      await rule.waitFor();
      expect(await rule.textContent()).toContain("lim check");
      await until(() => Array.isArray(personal().aiApprovalRules) && (personal().aiApprovalRules as { key: string }[])[0]?.key === "lim check");
      expect((personal().aiApprovalRules as { action: string; origin: string }[])[0]).toMatchObject({ action: "allow", origin: "agent" });
      expect(shared().aiApprovalRules).toBeUndefined();
      await rule.locator("button").click();
      await until(() => personal().aiApprovalRules === undefined);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("保存した依頼: 追加、保存、編集、削除（共有する）。通知: 切ったものだけをローカルに書く", async () => {
    const { page, errors, d } = await open();
    try {
      await section(d, "saved");
      // クイック操作は八つ
      expect(await d.locator(".agents-tbl").first().locator(".agents-trow").count()).toBe(8);
      await d.locator(".agents-recipe-add").click();
      const form = d.locator(".agents-recipe-form");
      await form.locator(".agents-recipe-name").fill("口調をそろえる");
      await form.locator(".agents-recipe-prompt").fill("選んだ範囲の台詞の語尾をそろえてください。");
      await form.locator(".agents-seg").nth(1).click();
      await form.locator("select").first().selectOption("scene");
      // エージェントを一つ足す
      await form.locator(".agents-add-agent select").selectOption("local:alpha");
      await form.locator(".agents-recipe-save").click();
      await until(() => Array.isArray(shared().aiRecipes) && (shared().aiRecipes as unknown[]).length === 1);
      const saved = (shared().aiRecipes as { id: string; name: string; prompt: string; kind: string; target: string; agents?: { id: string }[] }[])[0]!;
      expect(saved).toMatchObject({ name: "口調をそろえる", prompt: "選んだ範囲の台詞の語尾をそろえてください。", kind: "task", target: "scene" });
      expect(saved.agents?.map((a) => a.id)).toEqual(["local:alpha"]);
      expect(personal().aiRecipes).toBeUndefined();
      // 一覧に並び、選ぶと編集できる。名前を変えて保存する
      await d.locator(`.agents-recipes li[data-recipe="${saved.id}"] .agents-recipe-open`).click();
      await form.locator(".agents-recipe-name").fill("語尾をそろえる");
      await form.locator(".agents-recipe-save").click();
      await until(() => (shared().aiRecipes as { name: string }[])[0]?.name === "語尾をそろえる");
      // 削除（確認してから）
      await form.locator("button.danger").click();
      await page.locator("dialog[open] footer .primary").click();
      await until(() => shared().aiRecipes === undefined);

      // 通知: 切ったものだけを false で、ローカル設定の studio.json に書く。戻すと消える
      await section(d, "notify");
      await d.getByRole("switch", { name: "承認待ち" }).click();
      await until(() => JSON.stringify(personal().aiNotify) === JSON.stringify({ approval: false }));
      await d.getByRole("switch", { name: "失敗" }).click();
      await until(() => JSON.stringify(personal().aiNotify) === JSON.stringify({ approval: false, failed: false }));
      await d.getByRole("switch", { name: "承認待ち" }).click();
      await d.getByRole("switch", { name: "失敗" }).click();
      await until(() => personal().aiNotify === undefined);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("設定が入力欄に効く: 最初から選ぶエージェント、承認の既定、保存した依頼の呼び出しと保存", async () => {
    const { page, errors, d } = await open();
    try {
      // 設定: Alpha を最初から選ぶ、承認の既定を「毎回確認」に、保存した依頼を一つ足す
      await d.locator('.agents-agc[data-agent="local:alpha"]').getByRole("switch").click();
      await until(() => JSON.stringify(personal().aiAgents) === JSON.stringify({ "local:alpha": { pick: true } }));
      await section(d, "perms");
      await d.getByRole("radio").nth(1).click();
      await until(() => personal().aiApprovalDefault === "ask");
      await section(d, "saved");
      await d.locator(".agents-recipe-add").click();
      const form = d.locator(".agents-recipe-form");
      await form.locator(".agents-recipe-name").fill("語尾をそろえる");
      await form.locator(".agents-recipe-prompt").fill("選んだ範囲の台詞の語尾をそろえてください。");
      await form.locator(".agents-seg").nth(1).click();
      await form.locator("select").first().selectOption("project");
      await form.locator(".agents-add-agent select").selectOption("local:alpha");
      await form.locator(".agents-recipe-save").click();
      await until(() => Array.isArray(shared().aiRecipes) && (shared().aiRecipes as unknown[]).length === 1);
      await close(page);

      // 「AI」のタブの新しい依頼: 初めから Alpha を選んでいる。承認の選択の先頭は、既定（毎回確認）の名前で、「編集を自動許可」も選べる
      const mid = await openAiTab(page);
      const chip = mid.locator(".agents-agent-chip");
      await expect.poll(() => chip.textContent()).toContain("Alpha");
      await setKind(mid, "task");
      await chip.click();
      const pop = page.locator(".agents-agent-pop");
      await pop.locator('.agent-row.on[data-agent="local:alpha"]').waitFor();
      expect(await pop.locator(".agent-approval-all option").allTextContents()).toEqual(["毎回確認", "編集を自動許可", "すべて自動許可"]);
      await page.keyboard.press("Escape");

      // 保存した依頼を呼び出す（クイック操作と同じメニュー）: 指示、種類、エージェントが入る（送信しない）
      await mid.locator(".agents-quick").click();
      await page.locator(".agents-quick-pop [data-recipe]", { hasText: "語尾をそろえる" }).click();
      expect(await mid.locator(".agents-cmp .agents-prompt").inputValue()).toBe("選んだ範囲の台詞の語尾をそろえてください。");
      expect(await mid.locator(".agents-cmp").getAttribute("data-kind")).toBe("task");
      expect(await page.locator(".agents-pane.list .agents-item").count()).toBe(0);

      // 送信する: 承認の段階を決めていない設定には、既定（毎回確認）が添う
      await mid.locator(".agents-cmp .agents-prompt").press("ControlOrMeta+Enter");
      await expect
        .poll(async () => ((await (await run.get("agents")).json()) as { tasks: { agent: { options?: Record<string, string> } }[] }).tasks[0]?.agent.options ?? null, { timeout: 20_000 })
        .toEqual({ approvals: "ask" });

      // 入力欄の「この依頼を保存」: いま入力欄にあるものを、保存した依頼に足す（指示、種類）
      await page.locator(".agents-pane.list .agents-new").click();
      await mid.locator(".agents-new-request .agents-prompt").fill("結びの台詞を短くしてください。");
      await mid.locator(".agents-quick").click();
      await page.locator(".agents-quick-pop .agents-recipe-save-now").click();
      await until(() => Array.isArray(shared().aiRecipes) && (shared().aiRecipes as unknown[]).length === 2);
      const added = (shared().aiRecipes as { prompt: string; kind: string; target: string }[])[1]!;
      expect(added).toMatchObject({ prompt: "結びの台詞を短くしてください。", kind: "task" });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("相談で渡す範囲: 読み取りのタグから、前後の行、未保存の本文、渡す資料を切り替え、頼みに添う", async () => {
    const { page, errors, d } = await open();
    try {
      // 設定の資料を一つ足し、Alpha を最初から選んでおく
      await section(d, "context");
      if ((await d.locator('.agents-references li[data-path="docs/world.md"]').count()) === 0) {
        await d.getByRole("button", { name: "ファイルを追加" }).click();
        await d.locator(".agents-reference-add input").fill("docs/world.md");
        await d.locator(".agents-reference-add input").press("Enter");
      }
      await d.locator('.agents-references li[data-path="docs/world.md"]').waitFor();
      await close(page);

      // 右の欄の AI の入力欄を相談にする。対象は、いまの選択（カーソルの行）。読み取りの行に、選んだ行と、参照資料 1 件が並ぶ
      const col = page.locator("aside.right .ai-col");
      await col.locator(".agents-prompt").waitFor();
      await setKind(col, "consult");
      await pickAgents(col, ["local:alpha"]);
      const wrap = col.locator(".agents-scope-wrap");
      await wrap.locator(".agents-scope-chip.is-selected").waitFor();
      expect(await wrap.locator(".agents-scope-chip.is-selected").textContent()).toBe("選んだ行 1 行");
      expect(await wrap.locator(".agents-scope-chip.is-refs").textContent()).toBe("参照資料 1 件");
      // 書き込みは、相談では「なし」
      expect(await wrap.locator(".agents-lbl.write + .agents-chip").textContent()).toBe("なし");

      // タグを押すと欄が開く。前後の行を「前後 10 行」に、未保存の本文と、資料を外す
      await wrap.locator(".agents-scope-chip").first().click();
      const pop = col.locator(".agents-scope-pop");
      await pop.waitFor();
      await pop.locator('[data-scope="around"] select').selectOption({ label: "前後 10 行" });
      await pop.locator('[data-scope="unsaved"]').getByRole("checkbox").click();
      expect(await pop.locator('[data-scope="unsaved"]').getByRole("checkbox").getAttribute("aria-checked")).toBe("false");
      await pop.locator('[data-path="docs/world.md"] .agents-pop-count', { hasText: "30 B" }).waitFor();
      await pop.locator('[data-path="docs/world.md"]').getByRole("checkbox").click();
      expect(await pop.textContent()).toContain("提案を返すのみで、ファイルは変更しません");
      await page.keyboard.press("Escape");
      await pop.waitFor({ state: "detached" });
      expect(await wrap.locator(".agents-scope-chip.is-refs").textContent()).toBe("参照資料 なし");

      // 送信すると、前後の行と、渡す資料の選び（空）が頼みに添う
      let sent: { around?: number; references?: string[]; mode?: string } | null = null;
      await page.route("**/agents/consult", async (route) => {
        sent = route.request().postDataJSON() as typeof sent;
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ tasks: [] }) });
      });
      await col.locator(".agents-cmp .agents-prompt").fill("この場面は、どう思う？");
      await col.locator(".agents-cmp .agents-prompt").press("ControlOrMeta+Enter");
      await expect.poll(() => sent, { timeout: 10_000 }).not.toBeNull();
      expect(sent).toMatchObject({ mode: "chat", around: 10, references: [] });
      await page.unroute("**/agents/consult");

      // 資料を足す: 欄の「資料を追加」から。設定の資料と同じ一覧（共有する）に入る
      await wrap.locator(".agents-scope-chip").first().click();
      await pop.waitFor();
      await pop.locator(".agents-scope-add").click();
      await pop.locator(".agents-reference-add input").fill("docs");
      await pop.locator(".agents-reference-add input").press("Enter");
      await until(() => JSON.stringify(shared().aiReferences) === JSON.stringify(["docs/world.md", "docs"]));
      await pop.locator('[data-path="docs"]').waitFor();
      // 欄の「設定で変更」で、設定の「参照資料と指示」が開く
      await pop.locator(".agents-scope-settings").click();
      await dialog(page).locator('.agents-set-item.on[data-section="context"]').waitFor();
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("別の設定: 最初から選ぶエージェントは、設定の数だけ、入力欄の選択に入る", async () => {
    const { page, errors, d } = await open();
    try {
      const alpha = d.locator('.agents-agc[data-agent="local:alpha"]');
      // 前のテストが残した設定の上から始める: 最初から選択を入にし、別の設定をいったんすべて外す
      const pick = alpha.getByRole("switch");
      await pick.waitFor();
      if ((await pick.getAttribute("aria-checked")) !== "true") await pick.click();
      await alpha.locator(".agents-opts:not(.agents-variant) select").first().waitFor({ timeout: 30_000 });
      while ((await alpha.locator(".agents-variant .agents-x").count()) > 0) await alpha.locator(".agents-variant .agents-x").first().click();
      await alpha.locator(".agents-variant-add").click();
      await alpha.locator('.agents-variant[data-variant="0"] select').selectOption("all");
      await until(() => {
        const a = (personal().aiAgents as Record<string, { pick?: boolean; variants?: Record<string, string>[] }> | undefined)?.["local:alpha"];
        return a?.pick === true && JSON.stringify(a.variants) === JSON.stringify([{ approvals: "all" }]);
      });
      await close(page);
      // 「AI」のタブの新しい依頼（前のテストの依頼は、開いていない）: Alpha が、最初の設定と別の設定の二つで選ばれている（設定の数だけ案ができる）
      const mid = await openAiTab(page);
      await mid.locator(".agents-new-request .agents-prompt").waitFor();
      const chip = mid.locator(".agents-agent-chip");
      await expect.poll(() => chip.textContent()).toContain("Alpha");
      await chip.click();
      const pop = page.locator(".agents-agent-pop");
      await expect.poll(() => pop.locator('.agent-row.on[data-agent="local:alpha"]').count()).toBe(2);
      // 設定が二つあるので、匿名比較を選べる。「別の設定を追加」で、三つ目を足せる
      expect(await pop.locator(".agent-row-all .agents-tg").isDisabled()).toBe(false);
      await pop.locator(".agent-variant-add").click();
      await expect.poll(() => pop.locator('.agent-row.on[data-agent="local:alpha"]').count()).toBe(3);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
