import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeAcp, startStudio, type StudioRun } from "./ai-e2e.ts";

/**
 * 「AI」のタブの、プロジェクトの状態からの提案（画面案「AI のタブ」）のうち、全ルートテストで未到達の行と、表記ゆれの候補。
 * どこからも行けないシーンを足し、同じ語の別の書き方を足して、全ルートテストを流してから開く。押すと、頼む内容を入力欄に書く（送信はしない）。
 * 提案は「AI」のタブにだけ出し、右の欄の AI（入力欄だけの狭い形）には出さない。
 */
describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("プロジェクトの状態からの提案（ブラウザ）", { timeout: 240_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({
      tag: "suggest-e2e",
      agents: [fakeAcp("alpha", "Alpha", "fake-acp.mjs")],
      before: (root) => {
        // どこからも行けないシーンと、同じ語の別の書き方（できる／出来る）、インポート後の未対応報告
        writeFileSync(join(root, "scenario", "orphan.lim"), "#orphan\n\n  だれも来ない場面。\n  ここは、全ルートテストでも通らない。\n");
        appendFileSync(join(root, "scenario", "orphan.lim"), "\n  それは、もうできる。\n  やっと出来る。\n");
        writeFileSync(
          join(root, "renpy-import-report.md"),
          [
            "# 取り込みの報告（renpy、1 ファイル）",
            "",
            "## 対応表に無いタグとコマンド（コメントにしたもの）",
            "",
            "- custom_flash: 1",
            "",
            "## 手作業が必要な箇所",
            "",
            "- script.rpy:24 [renpy-python] python ブロックは変換していません",
            "",
          ].join("\n"),
        );
      },
    });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  it("未到達の行と表記ゆれの候補を提案に出し、押すと入力欄に書く（送信はしない）", async () => {
    const { page, errors } = await run.open();
    try {
      // 全ルートテストを流して、結果を残す（提案は、前に流した結果を読む）
      const covered = (await (await run.post("coverage", {})).json()) as { files: { file: string; unreached: number[] }[] };
      expect(covered.files.find((f) => f.file === "orphan")?.unreached.length).toBeGreaterThan(0);

      await page.locator(".rail .rail-ai").click();
      const mid = page.locator(".desk.ai-wide .agents-pane.mid");
      await mid.waitFor();
      const imported = mid.locator('.agents-sug[data-kind="import"]');
      const unreached = mid.locator('.agents-sug[data-kind="unreached"]');
      const variants = mid.locator('.agents-sug[data-kind="variants"]');
      await imported.waitFor({ timeout: 30_000 });
      await unreached.waitFor({ timeout: 30_000 });
      await variants.waitFor({ timeout: 30_000 });
      expect(await mid.locator(".agents-suggest-head b").textContent()).toBe("プロジェクトの状態から提案");
      expect(await imported.textContent()).toContain("インポート後の未対応箇所 2 件");
      expect(await imported.locator(".agents-sug-action").textContent()).toBe("AI で修正");
      expect(await unreached.textContent()).toMatch(/未到達の行 \d+ 件/);
      expect(await unreached.locator(".agents-sug-action").textContent()).toBe("AI で確認");
      expect(await variants.textContent()).toMatch(/表記ゆれの候補 \d+ 件/);
      expect(await variants.locator(".agents-sug-action").textContent()).toBe("相談する");

      // インポート後の未対応箇所: 依頼になり、報告ファイル名とプラグイン・UI を含む移行指示と残件明細が入る
      await imported.locator(".agents-sug-action").click();
      expect(await mid.locator(".agents-cmp").getAttribute("data-kind")).toBe("task");
      const importPrompt = await mid.locator(".agents-cmp .agents-prompt").inputValue();
      expect(importPrompt).toContain("renpy-import-report.md");
      expect(importPrompt).toContain("plugins/");
      expect(importPrompt).toContain("- script.rpy:24 [renpy-python] python ブロックは変換していません");
      expect(importPrompt).toContain("- 未対応: custom_flash: 1");

      // 未到達の行: 依頼になり、未到達の行が書かれる。対象のタグは外れる（プロジェクト全体への依頼）
      await unreached.locator(".agents-sug-action").click();
      expect(await mid.locator(".agents-cmp").getAttribute("data-kind")).toBe("task");
      expect(await mid.locator(".agents-cmp .agents-kind .agents-seg.on").textContent()).toBe("依頼");
      const prompt = await mid.locator(".agents-cmp .agents-prompt").inputValue();
      expect(prompt).toContain("全ルートテストで未到達の行");
      expect(prompt).toMatch(/- orphan\.lim:\d+/);
      expect(await mid.locator('.agents-cmp .agents-tgt[data-target="fixed"]').count()).toBe(0);

      // 表記ゆれ: 相談になり、候補の書き方が書かれる
      await variants.locator(".agents-sug-action").click();
      expect(await mid.locator(".agents-cmp").getAttribute("data-kind")).toBe("consult");
      expect(await mid.locator(".agents-cmp .agents-prompt").inputValue()).toContain("表記ゆれの候補");
      // 入力欄に書くだけで、送信はしない（依頼は一つも増えていない）
      expect(await page.locator(".agents-pane.list .agents-item").count()).toBe(0);

      // 右の欄の AI は、入力欄だけの狭い形で、提案は出さない。書いた文は、同じ入力欄なので残っている
      await page.locator(".rail .rail-group .rail-btn").first().click();
      await page.waitForSelector(".desk:not(.ai-wide)");
      const aiTabBtn = page.locator('.script-tools button[aria-label="AI"]');
      if ((await aiTabBtn.getAttribute("aria-pressed")) !== "true") await aiTabBtn.click();
      const col = page.locator(".ai-col:visible");
      await col.locator(".agents-prompt").waitFor();
      expect(await col.locator(".agents-prompt").inputValue()).toContain("表記ゆれの候補");
      expect(await col.locator(".agents-suggest").count()).toBe(0);

      // デスクトップ完了ダイアログ等が呼ぶ __liminaliaStudio.fixImport() でも、依頼の下書きが入って AI の欄が開く
      await page.evaluate(() => (window as unknown as { __liminaliaStudio: { fixImport(): Promise<void> } }).__liminaliaStudio.fixImport());
      await expect.poll(() => col.locator(".agents-prompt").inputValue(), { timeout: 10_000 }).toContain("renpy-import-report.md");
      expect(await col.locator(".agents-cmp").getAttribute("data-kind")).toBe("task");
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
