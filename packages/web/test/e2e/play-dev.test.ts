import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { findChromium } from "../../../cli/src/chromium.ts";
import { browsers, e2e, startProject, type TestProject } from "./harness.ts";

/**
 * テストプレイの道具（開発サーバーだけ。src/play-dev.ts）を、実際のブラウザで確かめる。
 * - シナリオを直すと遊んでいる途中のプレイヤーに「シナリオが変わりました」と「この場所から読み直す」を出し、⇧R で今のページから読み直す
 *   （直した文が出る。履歴と変数は引き継ぐ）。タイトルでは出さない
 * - ⇧E で今のページの位置を、制作画面へ BroadcastChannel で送る（受けたら返事。返事が無ければ「Studio が開いていません」）
 * - 実行時の問題を右上に数で出し、BroadcastChannel でも送る
 * - M でこの場面にコメントを付けるカードを出す。送るのは場所、本文、スクリーンショットを添付するか、AI の入力欄に入れるかだけで、
 *   制作画面の返事（保存した、保存しなかった、返事なし）で出し分ける。書いている字で本文は進まない。「AI で修正」は、制作画面が AI を使うと知らせたときだけ
 */

const SCRIPT = ["@window show", "@set game.n = 3", "一ページ目。", "@open-screen nowhere_screen", "二ページ目。もとの文。", "三ページ目。"].join("\n");

const text = (p: Page) => p.evaluate(`document.querySelector(".message .text")?.textContent ?? ""`) as Promise<string>;
const waitText = (p: Page, s: string) => p.waitForFunction((s) => document.querySelector(".message .text")?.textContent?.includes(s) && window.__liminalia!.host.waiting, s, { timeout: 15_000 });

describe.skipIf(!e2e)("テストプレイの道具（ブラウザ）", { timeout: 240_000 }, () => {
  it("制作画面の中に並べた枠と、AI の案で遊ぶときは、コメントの道具を出さない（M はゲームのキーのまま）", async () => {
    // 出すかどうかは main.ts が決める（AI の案の台本は作業コピーのもので、行がプロジェクトの行と合わない）
    expect(readFileSync(join(import.meta.dirname, "../../src/main.ts"), "utf8")).toMatch(/comment: !draftId && window\.parent === window,/);
    // 親のページは Playwright の route で出すので、Chromium のローカルネットワークの確かめを外して起こす（pick-element.test.ts と同じ）
    const browser = await chromium.launch({ executablePath: findChromium()!, args: ["--mute-audio", "--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessSendPreflights,BlockInsecurePrivateNetworkRequests"] });
    const context = await browser.newContext({ viewport: { width: 1000, height: 640 }, locale: "ja-JP" });
    const page = await context.newPage();
    // 制作画面のオリジンのページに、プレイヤーの枠を置く（案の比較の枠と同じ置き方）
    const studio = new URL(project.studioUrl).origin;
    await page.route(`${studio}/__play-host`, (route) => route.fulfill({ contentType: "text/html", body: `<!doctype html><body style="margin:0"><iframe id="f" src="${project.url}?play=1&start=a" style="width:960px;height:540px;border:0"></iframe></body>` }));
    await page.goto(`${studio}/__play-host`);
    const frame = page.frameLocator("#f");
    await frame.locator(".layer.start").click();
    await frame.locator(".lm-play-dev-entry").waitFor();
    await frame.locator(".message .text").first().waitFor();
    // 入口は三つの点だけ。メニューは、今までの二つ
    expect(await frame.locator(".lm-play-dev-comments").isVisible()).toBe(false);
    await frame.locator(".lm-play-dev-entry").click();
    expect(await frame.locator(".lm-play-dev-menu > button").allTextContents()).toEqual(["この場所から読み直す⇧R", "このページをシナリオで開く⇧E"]);
    await page.keyboard.press("Escape");
    // M を押しても、カードは出ない
    await frame.locator(".message").click({ position: { x: 5, y: 5 } }).catch(() => undefined);
    await page.keyboard.press("m");
    await page.waitForTimeout(400);
    expect(await frame.locator(".lm-play-dev-card").count()).toBe(0);
    await browser.close();
  });


  let project: TestProject;
  let list: { name: string; browser: Browser }[];
  beforeAll(async () => {
    list = await browsers();
    project = await startProject({ scenario: { a: SCRIPT }, config: { entry: "a" } });
  });
  afterAll(async () => {
    for (const b of list ?? []) await b.browser.close();
    await project?.close();
  });

  it("シナリオを直したら知らせ、⇧R で今のページから読み直す。⇧E と実行時の問題、M のコメントは制作画面へ送る", async () => {
    const file = join(project.dir, "scenario", "a.lim");
    for (const { name, browser } of list) {
      writeFileSync(file, SCRIPT);
      // 開発用の道具の言葉はブラウザの言語で決まる（日本語で確かめる）
      const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale: "ja-JP" });
      const p = await context.newPage();
      // 制作画面の代わり（制作画面のオリジンのページで、開発サーバーの WebSocket を聞き、「開く」に返事する。
      // テストプレイはゲームのオリジンなので、BroadcastChannel ではなく開発サーバーを通して届く）
      const studio = await context.newPage();
      // 制作画面のオリジンのページ（立ち絵の位置調整。テストプレイの知らせは受けない）
      await studio.goto(`${project.studioUrl}__liminalia/cast`);
      await studio.evaluate(async () => {
        const w = window as unknown as { got: unknown[] };
        w.got = [];
        const client = await (await fetch("/@vite/client")).text();
        const token = /wsToken = "([^"]+)"/.exec(client)![1]!;
        const ws = new WebSocket(`ws://${location.host}/?token=${token}`, "vite-hmr");
        await new Promise((ok) => ws.addEventListener("open", ok));
        const send = (data: unknown) => ws.send(JSON.stringify({ type: "custom", event: "liminalia:test-play", data }));
        (w as unknown as { tell(data: unknown): void }).tell = send;
        ws.addEventListener("message", (e) => {
          const m = JSON.parse(String(e.data)) as { type: string; event?: string; data?: { type?: string; id?: string; body?: string } };
          if (m.type !== "custom" || m.event !== "liminalia:test-play" || m.data?.type === "test-play-ack" || m.data?.type === "test-play-comments") return;
          w.got.push(m.data);
          if (m.data?.type === "test-play-open" || m.data?.type === "test-play-reviews") send({ type: "test-play-ack", id: m.data.id });
          // コメント: 本文に「断る」とあれば保存しなかった返事、「黙る」とあれば返事をしない。ほかは保存した返事と、増えた数
          if (m.data?.type === "test-play-comment" && !m.data.body?.includes("黙る")) {
            const ok = !m.data.body?.includes("断る");
            send({ type: "test-play-ack", id: m.data.id, ...(ok ? {} : { ok: false }) });
            if (ok) send({ type: "test-play-comments", count: 3, ai: true });
          }
        });
      });
      type Got = { type: string; id?: string; session?: string; file?: string; line?: number; body?: string; shot?: boolean; ai?: boolean; diagnostic?: { code: string; line: number } };
      const got = () => studio.evaluate(() => (window as unknown as { got: Got[] }).got);
      const tell = (data: unknown) => studio.evaluate((d) => (window as unknown as { tell(data: unknown): void }).tell(d), data);

      await p.goto(`${project.url}?play=1&start=a`);
      await p.locator(".layer.start").click();
      await waitText(p, "一ページ目");
      await p.evaluate("window.__liminalia.host.advance()");
      await waitText(p, "もとの文");
      await p.waitForFunction(() => document.querySelector(".lm-play-dev-count")?.textContent === "警告 1", undefined, { timeout: 5000 });
      expect((await got()).some((m) => m.type === "test-play-diagnostic" && m.diagnostic?.code === "unknown-screen" && m.diagnostic.line === 4), name).toBe(true);
      expect((await got()).some((m) => m.type === "test-play-start"), name).toBe(true);

      // 直す → 知らせ → ⇧R
      writeFileSync(file, SCRIPT.replace("もとの文", "直した文").replace("@set game.n = 3", "@set game.n = 3\n// 行を一つ足す"));
      await p.waitForSelector(".lm-play-dev-banner", { timeout: 10_000 });
      expect(await text(p), name).toContain("もとの文");
      const logBefore = (await p.evaluate("window.__liminalia.system.backlog.length")) as number;
      await p.keyboard.press("Shift+R");
      await waitText(p, "直した文");
      expect(await p.locator(".lm-play-dev-banner").count(), name).toBe(0);
      expect(await p.evaluate("window.__liminalia.runtime().state.game.n"), name).toBe(3);
      expect((await p.evaluate("window.__liminalia.system.backlog.length")) as number, name).toBeGreaterThanOrEqual(logBefore);
      // 行がずれたので、今のページは 6 行目（ずれの知らせは右上に数えない）
      expect(await p.locator(".lm-play-dev-count").textContent(), name).toBe("警告 1");

      // ⇧E: 今のページの位置を送り、返事があれば知らせない
      await p.keyboard.press("Shift+E");
      await p.waitForTimeout(400);
      const open = (await got()).filter((m) => m.type === "test-play-open");
      expect(open.at(-1), name).toMatchObject({ file: "a", line: 6 });
      expect(await p.locator(".lm-play-dev-banner").count(), name).toBe(0);
      // ---- この場面にコメント（M）----
      // 制作画面から数が届くまでは「コメント」だけ。届くと「コメント N」
      expect(await p.locator(".lm-play-dev-comments").textContent(), name).toBe("コメント");
      await tell({ type: "test-play-comments", count: 2, ai: false });
      await p.waitForFunction(() => document.querySelector(".lm-play-dev-comments")?.textContent === "コメント 2", undefined, { timeout: 5000 });
      const shown = await text(p);
      await p.keyboard.press("m");
      const card = p.locator(".lm-play-dev-card");
      await card.waitFor();
      expect(await card.locator(".lm-play-dev-pin").textContent(), name).toBe("3");
      expect(await card.locator(".lm-play-dev-sub").textContent(), name).toBe("a.lim 6 行、スクリーンショットを添付");
      // AI を使わない（と制作画面が知らせた）あいだは、「AI で修正」を出さない
      expect(await card.locator(".lm-play-dev-fix").isVisible(), name).toBe(false);
      // 書いている字（本文を送るキー、セーブやバックログのキー）で、ゲームは動かない
      await p.keyboard.type("s a b ");
      await p.keyboard.press("Enter");
      await p.keyboard.type("断る");
      await p.waitForTimeout(300);
      expect(await text(p), name).toBe(shown);
      expect(await p.evaluate("[window.__liminalia.system.mode, window.__liminalia.system.screen]"), name).toEqual(["game", null]);
      expect(await card.locator(".lm-play-dev-input").inputValue(), name).toBe("s a b \n断る");
      // 保存しなかった返事: カードを閉じず、書いた文も消さない
      await p.keyboard.press("ControlOrMeta+Enter");
      await p.waitForFunction(() => document.querySelector(".lm-play-dev-note")?.textContent === "コメントを追加できませんでした", undefined, { timeout: 5000 });
      expect(await card.locator(".lm-play-dev-input").inputValue(), name).toBe("s a b \n断る");
      // 保存した返事: カードを閉じて知らせ、制作画面から届いた数に替える。送るのは、場所、本文、真偽二つだけ
      await tell({ type: "test-play-comments", count: 2, ai: true });
      await card.locator(".lm-play-dev-fix").waitFor();
      await card.locator(".lm-play-dev-shot").click();
      await card.locator(".lm-play-dev-input").fill("  言い回しがかたい  ");
      await card.locator(".lm-play-dev-fix").click();
      await p.waitForFunction(() => document.querySelector(".lm-play-dev-banner")?.textContent?.includes("Studio の AI に渡しました"), undefined, { timeout: 5000 });
      expect(await card.count(), name).toBe(0);
      expect(await p.locator(".lm-play-dev-comments").textContent(), name).toBe("コメント 3");
      const sent = (await got()).filter((m) => m.type === "test-play-comment");
      expect(sent, name).toHaveLength(2);
      expect(Object.keys(sent[1]!).sort(), name).toEqual(["ai", "body", "file", "id", "line", "session", "shot", "type"]);
      expect(sent[1], name).toMatchObject({ file: "a", line: 6, body: "言い回しがかたい", shot: false, ai: true });
      expect(sent[0], name).toMatchObject({ file: "a", line: 6, body: "s a b \n断る", shot: true, ai: false });
      expect(sent[1]!.id, name).toMatch(/^[a-z0-9]{1,32}$/);
      expect(sent[1]!.id, name).not.toBe(sent[0]!.id);
      expect(sent[1]!.session, name).toBe((await got()).find((m) => m.type === "test-play-start")!.session);
      // メニューの「コメントの一覧を Studio で開く」
      await p.locator(".lm-play-dev-banner button").last().click();
      await p.locator(".lm-play-dev-entry").click();
      expect(await p.locator(".lm-play-dev-menu > button").allTextContents(), name).toEqual(["コメントを追加M", "この場所から読み直す⇧R", "このページをシナリオで開く⇧E", "コメントの一覧を Studio で開く"]);
      await p.locator(".lm-play-dev-menu > button").nth(3).click();
      await p.waitForTimeout(400);
      expect((await got()).some((m) => m.type === "test-play-reviews"), name).toBe(true);
      expect(await p.locator(".lm-play-dev-banner").count(), name).toBe(0);

      // 制作画面が無ければ知らせる
      await studio.close();
      await p.keyboard.press("Shift+E");
      await p.waitForSelector(".lm-play-dev-banner", { timeout: 5000 });
      expect(await p.locator(".lm-play-dev-banner").textContent(), name).toContain("Studio が開いていません");
      // コメントも、返事が無ければ「Studio が開いていません」と出し、書いた文は消さない
      await p.locator(".lm-play-dev-banner button").last().click();
      await p.keyboard.press("m");
      await p.locator(".lm-play-dev-input").fill("だれも受けない");
      await p.keyboard.press("ControlOrMeta+Enter");
      await p.waitForFunction(() => document.querySelector(".lm-play-dev-note")?.textContent === "Studio が開いていません", undefined, { timeout: 10_000 });
      expect(await p.locator(".lm-play-dev-input").inputValue(), name).toBe("だれも受けない");
      // Esc でカードを閉じる（ゲームのメニューは開かない）
      await p.keyboard.press("Escape");
      expect(await p.locator(".lm-play-dev-card").count(), name).toBe(0);
      expect(await p.evaluate("[window.__liminalia.system.mode, window.__liminalia.system.screen]"), name).toEqual(["game", null]);

      // タイトルでは知らせない
      const title = await context.newPage();
      await title.goto(`${project.url}?play=1`);
      await title.waitForTimeout(1000);
      writeFileSync(file, readFileSync(file, "utf8").replace("直した文", "三度目"));
      await title.waitForTimeout(2000);
      expect(await title.locator(".lm-play-dev-banner").count(), name).toBe(0);
      await context.close();
    }
  });
});
