import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { findChromium } from "../../cli/src/chromium.ts";
import { STUDIO_API } from "@liminalia/editor/protocol";

/**
 * AI のブラウザのテスト（*-e2e.test.ts。LIMINALIA_E2E_BROWSER=1 のときだけ動く）が使う道具。
 * ひな形の写しに偽のエージェントを足して lim studio を立て、headless の Chromium（音は出さない）で開く。
 * 画面の作りは docs/design/ai-mode.md（右の欄の AI、「AI」のタブ、入力欄、シナリオの中の差分）。
 * - この機械に入っている本物のエージェントは探させない（空のフォルダを PATH に渡す。偽のエージェントだけが選べる）
 * - lim studio は開発サーバーだけを起こし（窓は出さない）、ブラウザは headless。音は --mute-audio で出さない
 */
export const TEMPLATE = resolve(import.meta.dirname, "../../../templates/default");
export const LIM = resolve(import.meta.dirname, "../../cli/bin/lim.mjs");
/** 偽のエージェント（ACP、Claude Code、Codex をプロセスごと動かす）の置き場。 */
export const FAKE = resolve(import.meta.dirname, "../../agents/test/fixtures");

/** 偽の ACP エージェント（fixtures の file）を agents.json に書く形にする。 */
export function fakeAcp(id: string, name: string, file: string, ...args: string[]): Record<string, unknown> {
  return { id: `local:${id}`, name, protocol: "acp", command: process.execPath, args: [join(FAKE, file), ...args] };
}

/** node -e で動くローカルコマンド（CLI）のエージェントを agents.json に書く形にする。 */
export function fakeCli(id: string, name: string, script: string): Record<string, unknown> {
  return { id: `local:${id}`, name, protocol: "cli", command: process.execPath, args: ["-e", script] };
}

export interface StudioRun {
  /** 一時フォルダ（agents.json、store、game を置く）。 */
  work: string;
  /** 写したプロジェクト。 */
  root: string;
  /** 制作画面の URL。 */
  url: string;
  origin: string;
  browser: Browser;
  /** 制作画面の口を、制作画面のオリジンから呼ぶ（path は agents/tasks のように、口の名前から）。 */
  post(path: string, body: unknown): Promise<Response>;
  get(path: string): Promise<Response>;
  /** 制作画面を開く（はじめての案内は出さない）。errors には、ページの中で投げられたエラーが入る。 */
  open(o?: { width?: number; height?: number; locale?: string; /** URL に足す問い合わせ（?lang=en など）。 */ query?: string; init?: () => void }): Promise<{ page: Page; errors: string[] }>;
  close(): Promise<void>;
}

/**
 * ひな形の写しで lim studio を立て、ブラウザを起こす。
 * agents は agents.json に書く偽のエージェント（一時フォルダを使うなら、それを受け取る関数）。before は、開発サーバーを立てる前に、写したプロジェクトに手を入れる。
 */
export async function startStudio(o: {
  tag: string;
  agents?: readonly Record<string, unknown>[] | ((work: string) => readonly Record<string, unknown>[]);
  before?(root: string, work: string): void;
  env?: Record<string, string>;
}): Promise<StudioRun> {
  const work = mkdtempSync(join(tmpdir(), `liminalia-${o.tag}-`));
  const root = join(work, "game");
  cpSync(TEMPLATE, root, { recursive: true });
  const emptyBin = join(work, "bin");
  mkdirSync(emptyBin);
  writeFileSync(join(work, "agents.json"), JSON.stringify({ agents: typeof o.agents === "function" ? o.agents(work) : (o.agents ?? []) }));
  o.before?.(root, work);
  const server: ChildProcess = spawn(process.execPath, [LIM, "studio", root, "--port", "0"], {
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, LIMINALIA_AGENT_STORE: join(work, "store"), LIMINALIA_AGENT_PATH: emptyBin, ...o.env },
  });
  const url = await new Promise<string>((done, fail) => {
    let s = "";
    server.stdout!.on("data", (c: Buffer) => {
      s += c.toString();
      const m = /Studio: (\S+)/.exec(s);
      if (m) done(m[1]!);
    });
    server.on("exit", (code) => fail(new Error(`lim studio が終わりました（${code}）`)));
  });
  const origin = new URL(url).origin;
  let browser: Browser;
  try {
    browser = await chromium.launch({ executablePath: findChromium()!, args: ["--mute-audio"] });
  } catch (e) {
    server.kill();
    rmSync(work, { recursive: true, force: true });
    throw e;
  }
  return {
    work,
    root,
    url,
    origin,
    browser,
    post: (path, body) => fetch(`${origin}${STUDIO_API}/${path}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body) }),
    get: (path) => fetch(`${origin}${STUDIO_API}/${path}`, { headers: { Origin: origin } }),
    open: async (p = {}) => {
      const page = await browser.newPage({ viewport: { width: p.width ?? 1440, height: p.height ?? 900 }, locale: p.locale ?? "ja-JP" });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.addInitScript(() => localStorage.setItem("liminalia.studio.tourDone", "1"));
      if (p.init) await page.addInitScript(p.init);
      await page.goto(`${url}${p.query ?? ""}`);
      await page.waitForSelector(".cm-content", { state: "attached" });
      // 上部のバーの「AI」のタブと右の欄のボタンは、画面の組み立てが済むと出る（AI を使わない設定では出ない）
      await page.waitForSelector(".topbar .topbar-more");
      return { page, errors };
    },
    close: async () => {
      await browser.close();
      server.kill();
      rmSync(work, { recursive: true, force: true });
    },
  };
}

/** 上部のバーの「AI」のタブ（会話を広く表示する配分）を開き、真ん中の欄を返す。 */
export async function openAiTab(page: Page): Promise<Locator> {
  await page.locator(".topbar .tab-ai").click();
  await page.waitForSelector(".desk.ai-wide .agents-pane.mid");
  return page.locator(".desk.ai-wide .agents-pane.mid");
}

/** 「シナリオ」のタブ（ふつうの配分）へ戻る。 */
export async function openScenarioTab(page: Page): Promise<void> {
  await page.locator(".tabs-main .tab").first().click();
  await page.waitForSelector(".desk:not(.ai-wide)");
}

/** 右の欄の AI を開き（開いていれば、そのまま）、その欄（.ai-col）を返す。 */
export async function openAiSide(page: Page): Promise<Locator> {
  const button = page.locator(".topbar-ai");
  if ((await button.getAttribute("aria-pressed")) !== "true") await button.click();
  const col = page.locator(".ai-col:visible");
  await col.waitFor();
  return col;
}

/** 入力欄の種類（相談、依頼）を選ぶ。scope は入力欄を含む要素。種類のボタンは、相談、依頼の順（表示の言語によらず、順で選ぶ）。 */
export async function setKind(scope: Locator | Page, kind: "consult" | "task"): Promise<void> {
  const cmp = scope.locator(".agents-cmp").first();
  await cmp.locator(".agents-kind .agents-seg").nth(kind === "consult" ? 0 : 1).click();
  await scope.locator(`.agents-cmp[data-kind="${kind}"]`).first().waitFor();
}

/**
 * 入力欄のエージェントの選択を、ids（local:alpha など）だけにする。approval を渡すと、承認の段階（"" は編集を自動許可、ask は毎回確認、all はすべて自動許可）も選ぶ。
 * 選び終えたら、選択の欄を閉じる。
 */
export async function pickAgents(scope: Locator | Page, ids: readonly string[], o: { approval?: "" | "ask" | "all"; blind?: boolean } = {}): Promise<void> {
  const page = "page" in scope ? scope.page() : scope;
  await scope.locator(".agents-agent-chip").first().click();
  const pop = page.locator(".agents-agent-pop");
  await pop.waitFor();
  // 項目の取得を待ってから必要な所だけ切り替える。最後の一つを外して既定の選択に戻す操作を避ける。
  for (const id of ids) {
    const row = pop.locator(`.agent-row[data-agent="${id}"]`).first();
    await row.waitFor();
    if (await row.locator(".agents-cb").getAttribute("aria-checked") !== "true") await row.locator(".agents-cb").click();
    await pop.locator(`.agent-row.on[data-agent="${id}"]`).first().waitFor();
  }
  for (const row of await pop.locator(".agent-row.on").all()) {
    if (!ids.includes((await row.getAttribute("data-agent")) ?? "")) await row.locator(".agents-cb").click();
  }
  if (o.approval !== undefined) await pop.locator(".agent-approval-all").selectOption(o.approval);
  if (o.blind !== undefined) {
    const toggle = pop.locator(".agent-row-all .agents-tg");
    if (((await toggle.getAttribute("aria-checked")) === "true") !== o.blind) await toggle.click();
  }
  await page.keyboard.press("Escape");
  await pop.waitFor({ state: "detached" });
}

/** 入力欄に文を入れて送信する。 */
export async function send(scope: Locator | Page, text: string): Promise<void> {
  await scope.locator(".agents-prompt").first().fill(text);
  await scope.locator(".agents-send").first().click();
}

/** 新しい依頼の入力欄で、種類とエージェントを選び、文を入れて送信する。 */
export async function request(scope: Locator | Page, o: { kind: "consult" | "task"; agents: readonly string[]; text: string; approval?: "" | "ask" | "all"; blind?: boolean }): Promise<void> {
  await setKind(scope, o.kind);
  await pickAgents(scope, o.agents, { ...(o.approval !== undefined ? { approval: o.approval } : {}), ...(o.blind !== undefined ? { blind: o.blind } : {}) });
  await send(scope, o.text);
}

/** 開発サーバーの口から依頼を始める（画面を通さずに、確認待ちの案を用意する）。返すのは、始めた記録の id。 */
export async function startTask(run: StudioRun, body: Record<string, unknown>): Promise<string[]> {
  const r = await run.post("agents/tasks", body);
  if (r.status !== 200) throw new Error(`agents/tasks: ${r.status} ${await r.text()}`);
  const j = (await r.json()) as { tasks: { id: string }[] };
  return j.tasks.map((t) => t.id);
}

/** 依頼の記録（開発サーバーが持つもの）。 */
export async function tasks(run: StudioRun): Promise<{ id: string; status: string; prompt: string; agent: { id: string }; changes: { path: string }[] }[]> {
  const r = await run.get("agents");
  const j = (await r.json()) as { tasks: { id: string; status: string; prompt: string; agent: { id: string }; changes: { path: string }[] }[] };
  return j.tasks;
}

/** 記録の状態が want になるまで待つ（画面でなく、開発サーバーの記録を見る）。 */
export async function waitStatus(run: StudioRun, id: string, want: string | readonly string[], timeout = 60_000): Promise<void> {
  const wants = typeof want === "string" ? [want] : want;
  const until = Date.now() + timeout;
  let last = "";
  while (Date.now() < until) {
    last = (await tasks(run)).find((t) => t.id === id)?.status ?? "";
    if (wants.includes(last)) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`記録 ${id} が ${wants.join("、")} になりません（今は ${last || "記録なし"}）`);
}

/**
 * テストプレイのタブ（ゲームのオリジンのプレイヤー。同じ headless のブラウザの別のページ）を開き、はじめのページが出るまで待つ。
 * studio は開いている制作画面のページ（ゲームのオリジンの番号を読む）。
 */
export async function openTestPlay(run: StudioRun, studio: Page, o: { query?: string; width?: number; height?: number } = {}): Promise<Page> {
  const origins = JSON.parse((await studio.locator('meta[name="liminalia-origins"]').getAttribute("content"))!) as { game: number };
  const play = await run.browser.newPage({ viewport: { width: o.width ?? 1280, height: o.height ?? 800 }, locale: "ja-JP" });
  await play.goto(`http://${new URL(run.url).hostname}:${origins.game}/?${o.query ?? "play=1&start=start"}`);
  await play.locator(".layer.start").click();
  await play.waitForFunction(() => (window as unknown as { __liminalia?: { host?: { waiting?: boolean } } }).__liminalia?.host?.waiting === true, undefined, { timeout: 30_000 });
  // テストプレイの道具（開発サーバーのときだけ読む）が出るまで
  await play.locator(".lm-play-dev-entry").waitFor();
  return play;
}

/**
 * ゲームのオリジンのページから、開発サーバーの WebSocket へ、テストプレイの知らせを直接送る口を作る（作品のスクリプトが送る知らせをまねる）。
 * 返す send は知らせを一つ送り、seen は、そのページに届いた知らせ（制作画面からの返事を含む。流れているものをすべて）を返す。
 */
export async function gameSocket(play: Page): Promise<{ send(data: unknown): Promise<void>; seen(): Promise<Record<string, unknown>[]> }> {
  await play.evaluate(async () => {
    const client = await (await fetch("/@vite/client")).text();
    const token = /wsToken = "([^"]+)"/.exec(client)![1]!;
    const ws = new WebSocket(`ws://${location.host}/?token=${token}`, "vite-hmr");
    await new Promise((ok) => ws.addEventListener("open", ok));
    const w = window as unknown as { fakeSeen: unknown[]; fakeSend(data: unknown): void };
    w.fakeSeen = [];
    w.fakeSend = (data) => ws.send(JSON.stringify({ type: "custom", event: "liminalia:test-play", data }));
    ws.addEventListener("message", (e) => {
      const m = JSON.parse(String(e.data)) as { type: string; event?: string; data?: unknown };
      if (m.type === "custom" && m.event === "liminalia:test-play") w.fakeSeen.push(m.data);
    });
  });
  return {
    send: (data) => play.evaluate((d) => (window as unknown as { fakeSend(data: unknown): void }).fakeSend(d), data),
    seen: () => play.evaluate(() => (window as unknown as { fakeSeen: Record<string, unknown>[] }).fakeSeen),
  };
}
