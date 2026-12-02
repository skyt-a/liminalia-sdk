import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Frame, type Page } from "playwright-core";
import { findChromium } from "../../../cli/src/chromium.ts";
import { e2e, startProject, type TestProject } from "./harness.ts";

/**
 * 制作画面の「プレビューの要素を指す」のプレイヤーの側（pick.ts）。制作画面のオリジンのページにプレイヤー（ゲームのオリジン。?play=1）の枠を置き、
 * 親から座標を送って、座標の下の要素（data-lim-source の付いたもの）が返ることを確かめる。入力は制作画面が受け持つので、指しても本文は進まない。
 * セーブから組み立て直した背景と立ち絵（出した行の印が無い）は、種類と名前（data-who、data-bg）で返る。
 * 親の画面（制作画面のオリジン）以外からの知らせは扱わない。
 * 親のページは Playwright の route で出すので、Chromium のローカルネットワークの確かめ（出どころの分からないページから localhost の枠を開く道を止める）を外して起こす
 * （制作画面の本物のページでは起きない。WebKit にはこの確かめが無いが、このテストは Chromium だけで通す）。
 */
describe.skipIf(!e2e)("プレビューの要素を指す（プレイヤー。ブラウザ）", () => {
  let project: TestProject;
  let browser: Browser;
  beforeAll(async () => {
    project = await startProject({
      scenario: { a: "@bg hill_dusk.webp time=0ms\n@chara アカリ normal at=left time=0ms\n一行目。\nアカリ「二行目」\n@stop" },
      config: { entry: "a" },
    });
    browser = await chromium.launch({ executablePath: findChromium()!, args: ["--mute-audio", "--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessSendPreflights,BlockInsecurePrivateNetworkRequests"] });
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
    await project?.close();
  });

  /** 制作画面のオリジンのページに、プレイヤーの枠を置く（親から送って、届いた返事を溜める）。 */
  async function host(): Promise<{ page: Page; frame: Frame; send(m: unknown): Promise<void>; replies(): Promise<{ type: string; [k: string]: unknown }[]> }> {
    const page = await browser.newPage({ viewport: { width: 1000, height: 640 } });
    const game = new URL(project.url).origin;
    const studio = new URL(project.studioUrl).origin;
    await page.route(`${studio}/__pick-host`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><body style="margin:0"><iframe id="f" src="${project.url}?play=1&autostart=1&start=a" style="width:960px;height:540px;border:0" allow="autoplay"></iframe><script>
          window.__replies = [];
          window.addEventListener("message", (e) => { if (e.source === document.getElementById("f").contentWindow && e.origin === ${JSON.stringify(game)}) window.__replies.push(e.data); });
          window.__send = (m) => document.getElementById("f").contentWindow.postMessage(m, ${JSON.stringify(game)});
        </script></body>`,
      }),
    );
    await page.goto(`${studio}/__pick-host`);
    const frame = await (async () => {
      for (let i = 0; i < 200; i++) {
        const f = page.frames().find((x) => x.url().startsWith(game));
        if (f) return f;
        await page.waitForTimeout(50);
      }
      throw new Error("プレイヤーの枠が見つかりません");
    })();
    await frame.waitForSelector(".message .text .ch", { timeout: 60_000 });
    await frame.evaluate("document.fonts.ready.then(() => undefined)");
    return {
      page,
      frame,
      send: (m) => page.evaluate((x) => (window as unknown as { __send(m: unknown): void }).__send(x), m),
      replies: () => page.evaluate(() => (window as unknown as { __replies: { type: string }[] }).__replies),
    };
  }

  const LABELS = { message: "メッセージウィンドウ", background: "背景", sprite: "立ち絵", choice: "選択肢" };

  it("指すを始めると指せる要素が返り、座標の下の要素が分かる。指しても本文は進まず、やめると囲みが消える", async () => {
    {
      const name = "chromium";
      const h = await host();
      await h.frame.waitForFunction(() => document.querySelector<HTMLElement>(".message")?.dataset.limSource === "a:3");
      // 行の終わりのクリック待ちの印（▼）は、本文を出し終えてから付く。出し終える時刻に左右されないよう、印は除いて比べる
      const shownNow = () => h.frame.evaluate(() => ({ text: (document.querySelector(".message .text")?.textContent ?? "").replace(/▼$/, ""), source: document.querySelector<HTMLElement>(".message")?.dataset.limSource }));
      const before = await shownNow();
      await h.send({ type: "liminalia:pick-start", labels: LABELS });
      await h.page.waitForFunction(() => (window as unknown as { __replies: { type: string }[] }).__replies.some((r) => r.type === "liminalia:pick-elements"));
      const elements = ((await h.replies()).find((r) => r.type === "liminalia:pick-elements") as unknown as { elements: { source: string; kind: string }[] }).elements;
      // メッセージウィンドウ、背景、立ち絵の順
      expect(elements.map((e) => e.kind), name).toEqual(["message", "background", "sprite"]);
      expect(elements.map((e) => e.source), name).toEqual(["a:3", "a:1", "a:2"]);
      // 囲みの層がある（点線の囲みが要素の数だけ）
      expect(await h.frame.evaluate(() => document.querySelectorAll("#lm-pick > div").length), name).toBe(3);
      // メッセージウィンドウの上（舞台の下のほう）に座標を置く
      const box = await h.frame.evaluate(() => {
        const r = document.querySelector(".message")!.getBoundingClientRect();
        return { x: (r.left + r.width / 2) / innerWidth, y: (r.top + r.height / 2) / innerHeight };
      });
      await h.send({ type: "liminalia:pick-hover", at: box });
      await h.page.waitForFunction(() => (window as unknown as { __replies: { type: string; element?: { kind: string } | null }[] }).__replies.some((r) => r.type === "liminalia:pick-hovered" && r.element?.kind === "message"));
      // 囲んでいる要素には名札が付く（ファイル:行と、種類の名前。画面の言葉）
      expect(await h.frame.evaluate(() => [...document.querySelectorAll("#lm-pick div div")].map((d) => d.textContent)), name).toEqual(["a.lim:3  メッセージウィンドウ"]);
      await h.send({ type: "liminalia:pick-at", x: box.x, y: box.y });
      await h.page.waitForFunction(() => (window as unknown as { __replies: { type: string }[] }).__replies.some((r) => r.type === "liminalia:pick-result"));
      const result = (await h.replies()).find((r) => r.type === "liminalia:pick-result") as unknown as { element: { source: string; kind: string } };
      expect(result.element, name).toEqual({ source: "a:3", kind: "message" });
      // 立ち絵（左）の上で、メッセージウィンドウが覆っていない所
      const sprite = await h.frame.evaluate(() => {
        const r = document.querySelector(".sprite")!.getBoundingClientRect();
        return { x: (r.left + r.width / 2) / innerWidth, y: (r.top + r.height * 0.15) / innerHeight };
      });
      await h.send({ type: "liminalia:pick-at", x: sprite.x, y: sprite.y });
      await h.page.waitForFunction(() => (window as unknown as { __replies: { type: string; element?: { kind: string } | null }[] }).__replies.filter((r) => r.type === "liminalia:pick-result").length === 2);
      expect(((await h.replies()).filter((r) => r.type === "liminalia:pick-result")[1] as unknown as { element: { kind: string } }).element.kind, name).toBe("sprite");
      // 指しても、ゲームは入力を受けていない（本文は進まない）
      expect(await shownNow(), name).toEqual(before);
      // 何もない所（舞台の外の座標は 0 から 1 の範囲で、要素の無い隅）は null
      await h.send({ type: "liminalia:pick-at", x: 0.995, y: 0.005 });
      await h.page.waitForFunction(() => (window as unknown as { __replies: { type: string }[] }).__replies.filter((r) => r.type === "liminalia:pick-result").length === 3);
      // やめる: 囲みが消える
      await h.send({ type: "liminalia:pick-stop" });
      await h.frame.waitForFunction(() => !document.getElementById("lm-pick"));
      await h.page.close();
    }
  });

  it("セーブから組み立て直した背景と立ち絵（出した行の印が無い）は、種類と名前で答える", async () => {
    {
      const name = "chromium";
      const h = await host();
      await h.frame.waitForFunction(() => document.querySelector<HTMLElement>(".message")?.dataset.limSource === "a:3");
      // 今の状態のセーブを読み直す（行へ飛んだときと同じに、舞台を状態から組み立て直す。そのあいだ、実行中の行が無い）
      await h.frame.evaluate(async () => {
        const l = (window as unknown as { __liminalia: { system: { loadSave(save: unknown): Promise<void> }; runtime(): { save(): unknown } } }).__liminalia;
        await l.system.loadSave(l.runtime().save());
      });
      await h.frame.waitForFunction(() => {
        const s = document.querySelector<HTMLElement>(".sprite");
        return !!s && Number(getComputedStyle(s).opacity) > 0.9 && !!document.querySelector(".background > [data-bg]");
      });
      expect(await h.frame.evaluate(() => [document.querySelector<HTMLElement>(".sprite")?.dataset.limSource ?? null, document.querySelector<HTMLElement>(".background > [data-bg]")?.dataset.limSource ?? null]), name).toEqual([null, null]);
      await h.send({ type: "liminalia:pick-start", labels: LABELS });
      await h.page.waitForFunction(() => (window as unknown as { __replies: { type: string }[] }).__replies.some((r) => r.type === "liminalia:pick-elements"));
      const elements = ((await h.replies()).filter((r) => r.type === "liminalia:pick-elements").at(-1) as unknown as { elements: { source?: string; kind: string; name?: string }[] }).elements;
      // 背景と立ち絵は、種類と名前だけ（行は、制作画面が自分の状態から引く）
      expect(elements.filter((e) => e.kind !== "message"), name).toEqual([{ kind: "background", name: "hill_dusk.webp" }, { kind: "sprite", name: "アカリ" }]);
      const sprite = await h.frame.evaluate(() => {
        const r = document.querySelector(".sprite")!.getBoundingClientRect();
        return { x: (r.left + r.width / 2) / innerWidth, y: (r.top + r.height * 0.15) / innerHeight };
      });
      await h.send({ type: "liminalia:pick-hover", at: sprite });
      await h.page.waitForFunction(() => (window as unknown as { __replies: { type: string; element?: { kind: string } | null }[] }).__replies.some((r) => r.type === "liminalia:pick-hovered" && r.element?.kind === "sprite"));
      // 名札は、種類と名前
      expect(await h.frame.evaluate(() => [...document.querySelectorAll("#lm-pick div div")].map((d) => d.textContent)), name).toEqual(["立ち絵  アカリ"]);
      await h.send({ type: "liminalia:pick-at", x: sprite.x, y: sprite.y });
      await h.page.waitForFunction(() => (window as unknown as { __replies: { type: string }[] }).__replies.some((r) => r.type === "liminalia:pick-result"));
      expect(((await h.replies()).find((r) => r.type === "liminalia:pick-result") as unknown as { element: unknown }).element, name).toEqual({ kind: "sprite", name: "アカリ" });
      // 背景（左上のすみ）
      await h.send({ type: "liminalia:pick-at", x: 0.02, y: 0.04 });
      await h.page.waitForFunction(() => (window as unknown as { __replies: { type: string }[] }).__replies.filter((r) => r.type === "liminalia:pick-result").length === 2);
      expect(((await h.replies()).filter((r) => r.type === "liminalia:pick-result")[1] as unknown as { element: unknown }).element, name).toEqual({ kind: "background", name: "hill_dusk.webp" });
      // 種類と名前で囲ませる（一覧で選んでいる要素）。形の違う名前では、囲まない
      await h.send({ type: "liminalia:pick-hover", at: null });
      await h.send({ type: "liminalia:pick-mark", source: null, named: { kind: "background", name: "hill_dusk.webp" } });
      await h.frame.waitForFunction(() => [...document.querySelectorAll("#lm-pick div div")].some((d) => d.textContent === "背景  hill_dusk.webp"));
      await h.send({ type: "liminalia:pick-mark", source: null, named: { kind: "message", name: "x" } });
      await h.frame.waitForFunction(() => document.querySelectorAll("#lm-pick div div").length === 0);
      await h.page.close();
    }
  });

  it("親の画面以外からの知らせは扱わない（自分自身と、決まった形でない座標も）", async () => {
    {
      const name = "chromium";
      const h = await host();
      await h.frame.waitForFunction(() => document.querySelector<HTMLElement>(".message")?.dataset.limSource === "a:3");
      // 枠の中のページ（作品のスクリプトと同じ場所）が、自分自身へ送っても、始まらない（送り元は親の窓でも、制作画面のオリジンでもない）
      await h.frame.evaluate(() => window.postMessage({ type: "liminalia:pick-start", labels: {} }, "*"));
      await h.page.waitForTimeout(400);
      expect(await h.frame.evaluate(() => !!document.getElementById("lm-pick")), name).toBe(false);
      // 親から始めたあとの、決まった形でない座標は扱わない
      await h.send({ type: "liminalia:pick-start", labels: { message: 5, sprite: "x".repeat(500) } });
      await h.page.waitForFunction(() => (window as unknown as { __replies: { type: string }[] }).__replies.some((r) => r.type === "liminalia:pick-elements"));
      const n = (await h.replies()).length;
      for (const bad of [{ type: "liminalia:pick-at", x: -1, y: 0.5 }, { type: "liminalia:pick-at", x: "0.5", y: 0.5 }, { type: "liminalia:pick-at", x: Number.NaN, y: 0.5 }, { type: "liminalia:pick-at", y: 0.5 }]) await h.send(bad);
      await h.page.waitForTimeout(300);
      expect((await h.replies()).length, name).toBe(n);
      // 名札の言葉は長さを区切って、文字として出す（種類の名前が文字でなければ空）
      await h.send({ type: "liminalia:pick-hover", at: { x: 0.5, y: 0.9 } });
      await h.page.waitForFunction(() => (window as unknown as { __replies: { type: string }[] }).__replies.some((r) => r.type === "liminalia:pick-hovered"));
      const tags = await h.frame.evaluate(() => [...document.querySelectorAll("#lm-pick div div")].map((d) => d.textContent));
      expect(tags.every((t) => (t ?? "").length < 80), name).toBe(true);
      await h.page.close();
    }
  });
});
