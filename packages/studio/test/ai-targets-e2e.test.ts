import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Locator, Page } from "playwright-core";
import { fakeAcp, openAiSide, openAiTab, pickAgents, send, setKind, startStudio, waitStatus, type StudioRun } from "./ai-e2e.ts";

/**
 * 複数の固定した対象（docs/design/ai-mode.md 第 7 章。画面案「入力欄の状態」の「対象を固定して、複数を渡す」、「AI のタブ」の入力欄の対象のタグの行）。
 * 入力欄で、行、シーン、キャラクター、素材を実線のタグとして固定して送信し、記録の対象の並びと、会話の見出しの札、追加で依頼の対象、
 * 行の範囲が二つ以上の相談（回答の文だけ）を確かめる。
 */
type Target = { kind: string; file?: string; line?: number; to?: number; label?: string; id?: string; path?: string; text?: string };
type Record = { id: string; prompt: string; status: string; target?: { file: string; line?: number; label?: string }; targets?: Target[]; events: { type: string; text?: string; targets?: Target[] }[]; consult?: { source?: unknown; result?: { kind: string; lim: string } } };

describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("複数の固定した対象（ブラウザ）", { timeout: 240_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({ tag: "ai-targets-e2e", agents: [fakeAcp("alpha", "Alpha", "fake-acp.mjs"), fakeAcp("consult", "Consult", "fake-acp-consult.mjs")] });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  const records = async () => ((await (await run.get("agents")).json()) as { tasks: Record[] }).tasks;
  const tags = (cmp: Locator) => cmp.locator(".agents-cmp-chips .agents-tgt").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.target ?? ""));
  /** 「@ 対象を追加」から、候補を一つ選ぶ（mention は、候補の data-mention。前方一致）。 */
  const addTarget = async (page: Page, cmp: Locator, mention: string) => {
    await cmp.locator(".agents-mention-chip").click();
    const pop = page.locator(".agents-mention-pop");
    await pop.waitFor();
    await pop.locator(`.agents-pop-item[data-mention^="${mention}"]`).first().click();
    await pop.waitFor({ state: "detached" });
  };

  it("行、シーン、キャラクター、素材を固定して依頼を送信すると、記録に対象の並びが残り、会話の見出しに札が並ぶ。追加で依頼にも対象を渡せる", async () => {
    const { page, errors } = await run.open();
    try {
      const mid = await openAiTab(page);
      const cmp = mid.locator(".agents-new-request .agents-cmp");
      await cmp.locator(".agents-prompt").waitFor();
      await setKind(mid, "task");
      await pickAgents(mid, ["local:alpha"]);
      // はじめは、いまの選択の破線のタグが一つ。押すと、実線のタグ（固定した対象）になり、破線のタグは出ない
      expect(await tags(cmp)).toEqual(["live"]);
      await cmp.locator('.agents-tgt[data-target="live"] .agents-tgt-body').click();
      await cmp.locator('.agents-tgt[data-target="fixed"]').waitFor();
      expect(await tags(cmp)).toEqual(["fixed"]);
      // 「@ 対象を追加」から、シーン、キャラクター、素材を足す（固定した順に並ぶ）
      await addTarget(page, cmp, "#night");
      await addTarget(page, cmp, "アカリ");
      await addTarget(page, cmp, "backgrounds/");
      expect(await tags(cmp)).toEqual(["fixed", "fixed", "thing", "thing"]);
      expect(await cmp.locator('.agents-tgt[data-target="thing"]').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.thing))).toEqual(["character", "asset"]);
      // 固定した行の範囲とシーンのタグは、押すとシナリオのその場所を開く（行の範囲ははじめの行、シーンはラベルの行）。タグはそのまま
      const cursorLine = () => page.evaluate(() => (window as any).__liminaliaStudioApp.debug.editor.cursorLine() as number);
      const fixedBodies = cmp.locator('.agents-tgt[data-target="fixed"] .agents-tgt-body');
      const night = readFileSync(join(run.root, "scenario/start.lim"), "utf8").split(/\r?\n/).findIndex((l) => l.trim() === "# night") + 1;
      expect(night).toBeGreaterThan(0);
      await fixedBodies.nth(1).click();
      await expect.poll(cursorLine).toBe(night);
      const from = Number(/\.lim (\d+)/.exec(await fixedBodies.nth(0).innerText())![1]);
      expect(from).not.toBe(night);
      await fixedBodies.nth(0).click();
      await expect.poll(cursorLine).toBe(from);
      expect(await page.locator(".desk.ai-wide .agents-pane.mid").count()).toBe(1);
      expect(await tags(cmp)).toEqual(["fixed", "fixed", "thing", "thing"]);
      // 同じ対象は二度足さない。× で一つ外せる
      await addTarget(page, cmp, "#night");
      expect(await tags(cmp)).toEqual(["fixed", "fixed", "thing", "thing"]);
      await cmp.locator('.agents-tgt[data-thing="character"] .agents-tgt-x').click();
      expect(await tags(cmp)).toEqual(["fixed", "fixed", "thing"]);
      await addTarget(page, cmp, "アカリ");
      expect(await tags(cmp)).toEqual(["fixed", "fixed", "thing", "thing"]);
      // 送信
      const prompt = "足す: 対象を四つ渡した行。";
      await send(mid, prompt);
      await mid.locator(".agents-title", { hasText: prompt }).waitFor();
      const made = (await records()).find((t) => t.prompt.startsWith(prompt))!;
      await waitStatus(run, made.id, "ready");
      const t = (await records()).find((x) => x.id === made.id)!;
      // 記録: 対象の並び（行、シーン、素材、キャラクター）と、前の版の読み手のための target（はじめの行）
      expect(t.targets!.map((x) => x.kind)).toEqual(["lines", "scene", "asset", "character"]);
      expect(t.targets![0]).toMatchObject({ file: "start" });
      expect(t.targets![0]!.text).toBeTruthy();
      expect(t.targets![1]).toMatchObject({ kind: "scene", file: "start", label: "night" });
      expect(t.targets![2]!.path).toMatch(/^backgrounds\//);
      expect(t.targets![3]).toMatchObject({ kind: "character" });
      expect(t.target).toMatchObject({ file: "start", line: t.targets![0]!.line });
      // 頼みの文には、素材とキャラクターの資料（引用）が添えてある
      expect(t.prompt).toContain("対象の素材");
      expect(t.prompt).toContain("対象のキャラクター");
      // エージェントには、対象の並びが届いている（偽のエージェントが、はじめの対象を返事に添える）
      expect(t.events.flatMap((e) => (e.type === "message" ? [e.text ?? ""] : [])).join("")).toContain("（対象: シナリオの行: scenario/start.lim");
      // 会話の見出しと、頼みの下に、対象の札が四つ並ぶ
      await mid.locator(".agents-thread-head .agents-chips .agents-chip.on").nth(3).waitFor();
      expect(await mid.locator(".agents-thread-head .agents-chips .agents-chip.on").count()).toBe(4);
      expect(await mid.locator(".agents-thread-head .agents-chips .agents-chip-thing").count()).toBe(2);
      expect(await mid.locator(".agents-turn .agents-me-meta .agents-chip.square").count()).toBeGreaterThanOrEqual(4);
      // 送信したあとの新しい依頼の入力欄は、破線のタグへ戻っている
      await page.locator(".agents-pane.list .agents-new").click();
      await cmp.locator(".agents-prompt").waitFor();
      expect(await tags(cmp)).toEqual(["live"]);

      // 追加で依頼: 開いた依頼の入力欄に、破線のタグと「@ 対象を追加」。シーンを固定しても、いまの選択の破線のタグは横に並ぶ
      await page.locator(".agents-pane.list .agents-item").first().click();
      const follow = mid.locator('.agents-cmp[data-kind="follow-up"]');
      await follow.locator(".agents-prompt").waitFor();
      expect(await tags(follow)).toEqual(["live"]);
      await addTarget(page, follow, "#night");
      expect(await tags(follow)).toEqual(["fixed", "live"]);
      await follow.locator('.agents-tgt[data-target="live"] .agents-tgt-x').click();
      expect(await tags(follow)).toEqual(["fixed"]);
      await follow.locator(".agents-prompt").fill("足す: 追加で頼んだ行。");
      await follow.locator(".agents-send").click();
      await expect
        .poll(async () => (await records()).find((x) => x.id === made.id)!.events.filter((e) => e.type === "status" && e.text?.startsWith("続けて頼みました: ")).length, { timeout: 30_000 })
        .toBe(1);
      await waitStatus(run, made.id, "ready");
      const after = (await records()).find((x) => x.id === made.id)!;
      const asked = after.events.find((e) => e.type === "status" && e.text?.startsWith("続けて頼みました: "))!;
      expect(asked.text).toBe("続けて頼みました: 足す: 追加で頼んだ行。");
      expect(asked.targets).toMatchObject([{ kind: "scene", file: "start", label: "night" }]);
      // 追加の頼みの下に、対象の札が出る。送ったあとは、破線のタグへ戻る
      await mid.locator(".agents-me-follow .agents-me-meta .agents-chip").first().waitFor();
      expect(await tags(follow)).toEqual(["live"]);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("行の範囲が二つ以上の相談は、回答の文だけを受け取る（置き換えの案にしない）。クイック操作は使えない", async () => {
    const { page, errors } = await run.open();
    try {
      const mid = await openAiTab(page);
      const cmp = mid.locator(".agents-new-request .agents-cmp");
      await cmp.locator(".agents-prompt").waitFor();
      await setKind(mid, "consult");
      await pickAgents(mid, ["local:consult"]);
      await addTarget(page, cmp, "#night");
      await addTarget(page, cmp, "#menu");
      await cmp.locator('.agents-tgt[data-target="live"] .agents-tgt-x').click();
      expect(await tags(cmp)).toEqual(["fixed", "fixed"]);
      // クイック操作は、行の範囲が一つのときだけ（送信せずに知らせる）
      const before = (await records()).length;
      await cmp.locator(".agents-quick").click();
      await page.locator('.agents-quick-pop .agents-pop-item[data-action="polish"]').click();
      await page.locator(".notice", { hasText: "クイック操作は、行の範囲が一つのときに使えます" }).waitFor();
      expect((await records()).length).toBe(before);
      // 自由な相談は送れる
      const prompt = "この二つのシーンで、口調はそろっていますか";
      await send(mid, prompt);
      await mid.locator(".agents-title", { hasText: prompt }).waitFor();
      const made = (await records()).find((t) => t.prompt.startsWith(prompt))!;
      await waitStatus(run, made.id, ["ready", "failed"]);
      const t = (await records()).find((x) => x.id === made.id)!;
      expect(t.status).toBe("ready");
      // 記録: 行の範囲なしの相談と同じに、出どころを持たず、答えは文だけ。対象の並びに、二つのシーン（選んだ行の本文つき）
      expect(t.consult!.source).toBeUndefined();
      expect(t.consult!.result).toMatchObject({ kind: "text", lim: "" });
      expect(t.targets!.map((x) => [x.kind, x.label])).toEqual([
        ["scene", "night"],
        ["scene", "menu"],
      ]);
      expect(t.targets!.every((x) => !!x.text)).toBe(true);
      // 回答のカードに、置き換えるボタンは出ない
      await mid.locator(".consult-card").first().waitFor();
      expect(await mid.locator(".consult-card .consult-actions .agent-inline-show").count()).toBe(0);
      expect(await mid.locator(".consult-card .consult-actions button.primary").count()).toBe(0);
      // 追加の相談の入力欄は、同じ二つのシーンを固定している（続きも、同じ対象を送り直す）
      const next = mid.locator(".agents-cmp-wrap .agents-cmp");
      await next.locator(".agents-prompt").waitFor();
      expect(await tags(next)).toEqual(["fixed", "fixed", "live"]);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
  it("タグの行を出さない入口（行のその場の入力、⌘K のクイック操作）は、送らずに残した固定した対象を引き継がない", async () => {
    const { page, errors } = await run.open();
    try {
      // 右の欄の AI の入力欄に、キャラクターを固定したまま、送らずに置く
      const col = await openAiSide(page);
      const cmp = col.locator(".agents-cmp").first();
      await cmp.locator(".agents-prompt").waitFor();
      await addTarget(page, cmp, "アカリ");
      expect(await tags(cmp)).toEqual(["thing", "live"]);
      const before = (await records()).length;

      // 行を選び、行番号の右クリックの「AI に相談」: その場の入力のクイック操作で送信する。対象は、選んだ行だけ（固定していたキャラクターは付かない）
      const lines = readFileSync(join(run.root, "scenario", "start.lim"), "utf8").split("\n");
      const from = lines.findIndex((l) => l.startsWith("アカリ「着いた……っ。")) + 1;
      await page.evaluate(
        ([a, b]) => {
          type Editor = { view: { dispatch(t: unknown): void }; state: { doc: { line(n: number): { from: number; to: number } } }; gotoLine(n: number): void };
          const ed = (window as unknown as { __liminaliaStudioApp: { debug: { editor: Editor } } }).__liminaliaStudioApp.debug.editor;
          ed.gotoLine(a);
          ed.view.dispatch({ selection: { anchor: ed.state.doc.line(a).from, head: ed.state.doc.line(b).to } });
        },
        [from, from + 1] as const,
      );
      await page.locator(".cm-lineNumbers .cm-gutterElement", { hasText: new RegExp(`^${from}$`) }).click({ button: "right" });
      await page.locator(".ctx-menu").last().locator("[role=menuitem]", { hasText: "2 行を AI に相談" }).click();
      const ask = page.locator(".cm-draft-hunk.accent .blk-ask");
      await ask.waitFor();
      await pickAgents(ask, ["local:consult"]);
      await ask.locator('.agents-op[data-action="continue"]').click();
      await expect.poll(async () => (await records()).length, { timeout: 30_000 }).toBe(before + 1);
      const first = (await records())[0]!;
      expect(first.targets).toBeUndefined();
      expect(first.target).toMatchObject({ file: "start", line: from, to: from + 1 });
      expect(first.consult!.source).toMatchObject({ file: "start", from, to: from + 1 });
      await waitStatus(run, first.id, ["ready", "failed"]);

      // もう一度、キャラクターを固定して置く。⌘K のクイック操作は、いまの選択（カーソルの行）だけを対象にする
      await page.locator(".right-tabs .right-ai-back").click();
      await cmp.locator(".agents-prompt").waitFor();
      await addTarget(page, cmp, "アカリ");
      expect(await tags(cmp)).toEqual(["thing", "live"]);
      await page.keyboard.press("ControlOrMeta+KeyK");
      await page.locator(".quick-input").fill("整合性チェック");
      await page.locator(".quick-list li", { hasText: "整合性チェック" }).first().click();
      await expect.poll(async () => (await records()).length, { timeout: 30_000 }).toBe(before + 2);
      const second = (await records())[0]!;
      expect(second.targets).toBeUndefined();
      expect(second.consult!.source).toBeTruthy();
      expect(second.prompt).not.toContain("対象のキャラクター");
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
