import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeAcp, openAiSide, openAiTab, send, pickAgents, setKind, startStudio, type StudioRun } from "./ai-e2e.ts";

/** 最小の 1x1 PNG バイト列。 */
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("AI コンポーザーの外部ファイル添付（ブラウザ）", { timeout: 180_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    run = await startStudio({
      tag: "agent-attachments-e2e", agents: [fakeAcp("alpha", "Alpha", "fake-acp.mjs")],
      before(root) {
        const target = join(root, "assets/backgrounds/nested/current.png");
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(join(import.meta.dirname, "../../web/test/e2e/fixtures/layer-top.png"), target);
        writeFileSync(join(root, "scenario/asset-scene.lim"), "@bg nested/current.png time=350ms\n# scene\n画像を表示した。\n@stop\n");
      },
    });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  it("右下の AI 欄でテキスト・画像・PDF を添付して送信でき、相談モードの制限と貼り付けも機能する", async () => {
    const { page, errors } = await run.open();
    try {
      // 右の欄の AI タブを開く
      const col = await openAiSide(page);
      const cmp = col.locator(".agents-cmp").first();
      await cmp.waitFor();
      await pickAgents(col, ["local:alpha"]);

      // 1. ファイル選択からテキストと画像を添付
      await setKind(col, "task");
      const input = cmp.locator(".agents-attach-input");
      await input.setInputFiles([
        { name: "plot-notes.md", mimeType: "text/markdown", buffer: Buffer.from("# メモ\n登場人物の設定") },
        { name: "reference.png", mimeType: "image/png", buffer: TINY_PNG },
      ]);
      await cmp.locator('.agents-tgt-file[data-attachment="text"]', { hasText: "plot-notes.md" }).waitFor();
      const imgChip = cmp.locator('.agents-tgt-file[data-attachment="image"]', { hasText: "reference.png" });
      await imgChip.waitFor();
      expect(await imgChip.locator("img").count()).toBe(1);

      // 2. PDF を入力欄へドラッグ＆ドロップ（プロジェクト素材の取り込み確認は出さない）
      await cmp.evaluate((el) => {
        const dt = new DataTransfer();
        dt.items.add(new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00])], "spec.pdf", { type: "application/pdf" }));
        el.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
        el.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
      });
      const pdfChip = cmp.locator('.agents-tgt-file[data-attachment="file"]', { hasText: "spec.pdf" });
      await pdfChip.waitFor();
      expect(await page.locator(".drop-cover").isVisible()).toBe(false);
      expect(await page.locator(".drop-list").count()).toBe(0);

      // 3. 相談へ切り替えると PDF に警告が出て送信ボタンが無効になり、依頼へ戻すと解除される
      await setKind(col, "consult");
      await cmp.locator(".agents-prompt").fill("資料を確認してください");
      await cmp.locator(".agents-attach-warn").waitFor();
      expect(await pdfChip.evaluate((el) => el.classList.contains("is-warn"))).toBe(true);
      expect(await cmp.locator(".agents-send").isDisabled()).toBe(true);

      await setKind(col, "task");
      await cmp.locator(".agents-attach-warn").waitFor({ state: "detached" });
      expect(await cmp.locator(".agents-send").isDisabled()).toBe(false);

      // 4. クリップボードから画像を貼り付けて追加し、1 件外してから送信
      await cmp.locator(".agents-prompt").evaluate((el, b64) => {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const dt = new DataTransfer();
        dt.items.add(new File([bytes], "clipboard.png", { type: "image/png" }));
        el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
      }, TINY_PNG.toString("base64"));
      const clipChip = cmp.locator('.agents-tgt-file[data-attachment="image"]', { hasText: "clipboard.png" });
      await clipChip.waitFor();
      await clipChip.locator(".agents-tgt-x").click();
      await clipChip.waitFor({ state: "detached" });

      // 5. 送信すると POST /agents/attachments と POST /agents/tasks が通り、会話にファイル札が出て入力欄の添付が消える
      await cmp.locator(".agents-send").click();
      await col.locator(".agents-file-pill", { hasText: "plot-notes.md" }).waitFor({ timeout: 10_000 });
      expect(await col.locator(".agents-file-pill").count()).toBe(3);

      const tasks = ((await (await run.get("agents")).json()) as { tasks: { attachments?: { name: string; kind: string }[] }[] }).tasks;
      expect(tasks[0]?.attachments?.map((a) => `${a.kind}:${a.name}`)).toEqual([
        "text:plot-notes.md",
        "image:reference.png",
        "file:spec.pdf",
      ]);

      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("添付の PNG で背景だけを差し替え、作者が確認して上書きし、元の画像にも戻せる", async () => {
    const { page, errors } = await run.open();
    const dest = join(run.root, "assets/backgrounds/nested/current.png");
    const before = readFileSync(dest);
    const script = join(run.root, "scenario/asset-scene.lim");
    const scenario = readFileSync(script);
    const scenarioTab = await run.open({ query: "?file=asset-scene&line=3" });
    const stage = scenarioTab.page.frameLocator("iframe.stage-frame");
    const image = stage.locator('.background img[src*="nested/current.png"]').last();
    const width = () => image.evaluate(el => (el as HTMLImageElement).naturalWidth);
    const originalWidth = before.readUInt32BE(16);
    try {
      await expect.poll(width, { timeout: 20_000 }).toBe(originalWidth);
      const body = await stage.locator("body").elementHandle();
      const pane = await openAiTab(page);
      await page.locator(".agents-pane.list .agents-new").click();
      await setKind(pane, "task");
      await pickAgents(pane, ["local:alpha"]);
      await pane.locator(".agents-attach-input").setInputFiles({ name: "background-" + "long-name-".repeat(12) + "scene.png", mimeType: "image/png", buffer: TINY_PNG });
      await pane.locator('.agents-tgt-file[data-attachment="image"]').waitFor();
      await send(pane, "添付で差し替え: nested/current.png");
      const entry = pane.locator(".agent-assets-entry");
      await entry.waitFor({ timeout: 30_000 });
      expect(await entry.textContent()).toContain("素材 1 件を確認");
      expect(readFileSync(dest)).toEqual(before);
      await entry.click();
      const view = page.locator('.view-surface[data-view="assets"]');
      await view.locator('.asset-tile.is-draft[data-path="nested/current.png"]').click();
      const detail = view.locator('.assets-draft[data-asset="backgrounds/nested/current.png"]');
      expect(await detail.isVisible()).toBe(true);
      expect(await detail.locator('[data-conflict="overwrite"]').isChecked()).toBe(true);
      expect(await view.locator('[data-filter="draft"]').getAttribute("aria-pressed")).toBe("true");
      expect(await view.locator(".asset-tile.is-dir").count()).toBe(0);
      await view.locator('[data-tab="ai"]').click();
      const thread = view.locator(".ai-col .agents-thread");
      await thread.locator(".agents-file-pill").waitFor();
      expect(await thread.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await view.locator('[data-tab="detail"]').click();
      await view.locator('[data-filter="draft"]').click();
      await view.locator(".assets-crumbs button", { hasText: "nested" }).waitFor();
      await view.locator(".assets-crumbs button").first().click();
      expect(await view.locator('.asset-tile.is-draft').count()).toBe(0);
      await view.locator('.is-dir[data-path="nested"] .icon-folder').click();
      await view.locator('.asset-tile.is-draft[data-path="nested/current.png"]').click();
      // 反映前に、素材の詳細から実際のテストプレイを開く。同じ行を出している作品側と見比べる。
      const popup = page.waitForEvent("popup");
      await detail.locator('[data-act="play-draft"]').click();
      const preview = await popup;
      try {
        await preview.locator(".layer.start").click({ timeout: 15_000 });
        const bg = preview.locator('.background img[data-bg="nested/current.png"]').last();
        await bg.waitFor({ timeout: 15_000 });
        await expect.poll(() => bg.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(1);
        expect(await width()).toBe(originalWidth);
        expect(readFileSync(dest)).toEqual(before);
      } finally {
        await preview.close();
      }
      await view.locator('.assets-review-bar [data-act="adopt-assets"]', { hasText: "上書きして反映" }).click();
      await expect.poll(() => readFileSync(dest).equals(TINY_PNG)).toBe(true);
      expect(existsSync(join(dirname(dest), "current_2.png"))).toBe(false);
      expect(readFileSync(script)).toEqual(scenario);
      await view.locator(".assets-draft-head .agents-pill", { hasText: "上書き済み" }).waitFor();
      expect(await view.locator('.assets-review-bar [data-act="adopt-assets"]').count()).toBe(0);
      await expect.poll(width, { timeout: 8000 }).toBe(1);
      await detail.locator('[data-act="restore"]').click();
      await expect.poll(() => readFileSync(dest).equals(before)).toBe(true);
      await expect.poll(width, { timeout: 8000 }).toBe(originalWidth);
      expect(await body!.evaluate(el => el.isConnected)).toBe(true);
      expect(await stage.locator(".message .text").textContent()).toContain("画像を表示した。");
      expect(scenarioTab.errors).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await scenarioTab.page.close();
      await page.close();
    }
  });

  it("インライン AI 相談と AI 欄全体へのドラッグ＆ドロップで外部画像を添付でき、素材登録にイベントを奪われない", async () => {
    const { page, errors } = await run.open();
    try {
      // 1. AI 欄で、入力欄（.agents-cmp）以外の領域へ画像をドラッグ＆ドロップしても AI 添付になる
      const col = page.locator(".ai-col:visible");
      await col.waitFor();
      const cmp = col.locator(".agents-cmp").first();
      await cmp.waitFor();
      await pickAgents(col, ["local:alpha"]);
      await col.locator(".agents-pane.list").evaluate((el, b64) => {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const dt = new DataTransfer();
        dt.items.add(new File([bytes], "panel-drop.png", { type: "image/png" }));
        el.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
        el.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
      }, TINY_PNG.toString("base64"));
      const panelChip = cmp.locator('.agents-tgt-file[data-attachment="image"]', { hasText: "panel-drop.png" });
      await panelChip.waitFor();
      expect(await page.locator(".drop-cover").isVisible()).toBe(false);
      expect(await page.locator(".drop-list").count()).toBe(0);
      await panelChip.locator(".agents-tgt-x").click();
      await panelChip.waitFor({ state: "detached" });

      // 2. シナリオ行からインライン AI 相談を開き、ファイル選択とドラッグ＆ドロップで外部画像を添付する
      await page.locator(".cm-content").click();
      await page.keyboard.press("ControlOrMeta+Alt+KeyA");

      const ask = page.locator(".cm-draft-hunk.accent .blk-ask");
      await ask.waitFor();
      await ask.locator(".agents-attach-input").setInputFiles({
        name: "inline-pick.png",
        mimeType: "image/png",
        buffer: TINY_PNG,
      });
      await ask.locator('.agents-tgt-file[data-attachment="image"]', { hasText: "inline-pick.png" }).waitFor();

      // エディタ内（.cm-editor 配下）のインライン相談へ画像をドラッグ＆ドロップしても素材登録に奪われない
      await ask.evaluate((el, b64) => {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const dt = new DataTransfer();
        dt.items.add(new File([bytes], "inline-drop.png", { type: "image/png" }));
        el.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
        el.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
      }, TINY_PNG.toString("base64"));
      await ask.locator('.agents-tgt-file[data-attachment="image"]', { hasText: "inline-drop.png" }).waitFor();
      expect(await page.locator(".drop-cover").isVisible()).toBe(false);
      expect(await page.locator(".drop-list").count()).toBe(0);

      // 相談モードで PDF をドロップすると警告が出て送信・クイック操作が無効になり、依頼に切り替えると送信できる
      await ask.locator(".agents-kind .agents-seg").first().click();
      await ask.evaluate((el) => {
        const dt = new DataTransfer();
        dt.items.add(new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00])], "inline.pdf", { type: "application/pdf" }));
        el.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
        el.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
      });
      await ask.locator(".agents-attach-warn").waitFor();
      await ask.locator(".blk-ask-prompt").fill("インラインから画像を添付して依頼");
      expect(await ask.locator(".blk-ask-send").isDisabled()).toBe(true);
      expect(await ask.locator(".agents-op").first().isDisabled()).toBe(true);

      await ask.locator(".agents-kind .agents-seg").nth(1).click();
      await ask.locator(".agents-attach-warn").waitFor({ state: "detached" });
      expect(await ask.locator(".blk-ask-send").isDisabled()).toBe(false);

      const beforeTasks = ((await (await run.get("agents")).json()) as { tasks: unknown[] }).tasks.length;
      await ask.locator(".blk-ask-send").click();
      await ask.waitFor({ state: "detached" });

      await expect
        .poll(async () => ((await (await run.get("agents")).json()) as { tasks: unknown[] }).tasks.length, { timeout: 10_000 })
        .toBe(beforeTasks + 1);
      const tasks = ((await (await run.get("agents")).json()) as { tasks: { attachments?: { name: string; kind: string }[] }[] }).tasks;
      expect(tasks[0]?.attachments?.map((a) => `${a.kind}:${a.name}`)).toEqual([
        "image:inline-pick.png",
        "image:inline-drop.png",
        "file:inline.pdf",
      ]);

      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
