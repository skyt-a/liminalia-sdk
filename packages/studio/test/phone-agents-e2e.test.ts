import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import type { AgentEvent, TaskRecord } from "@liminalia/editor/agent-types";
import { findChromium } from "../../cli/src/chromium.ts";
import { STUDIO_API } from "../src/protocol.ts";

/**
 * つないだスマホ（Mac か Windows の Studio に QR コードでつないだスマホ。?lan=1）のエージェントの面（docs/design/ai-mode.md 第 21 章）を、
 * スマホのブラウザ（isMobile、hasTouch、幅 390。中継の印 x-liminalia-lan-proxy を付ける。phone-resume-e2e.test.ts と同じ作り）と、偽のエージェントで通す。
 * スマホからは始められないので、依頼は PC の制作画面（印の無い要求）から起こす。一覧、承認（編集とコマンドの違い）、確認（差分）、反映（シナリオだけ）、
 * 破棄を通し、手元のコマンドを起動する口（開始、相談、チェックのし直し、エージェントの追加）が 403 になることも確かめる。
 * 画面を撮って見たいときは PHONE_SHOTS=<置き場> を付ける（撮らなければ何も書かない）。
 */
const TEMPLATE = resolve(import.meta.dirname, "../../../templates/default");
const LIM = resolve(import.meta.dirname, "../../cli/bin/lim.mjs");
const FAKE = resolve(import.meta.dirname, "../../agents/test/fixtures");
const SHOTS = process.env.PHONE_SHOTS;

describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("つないだスマホのエージェントの面（ブラウザ）", { timeout: 360_000 }, () => {
  let work: string;
  let root: string;
  let server: ChildProcess;
  let origin: string;
  let page_url: string;
  let browser: Browser;
  let context: BrowserContext;
  const ids: Record<"A" | "B" | "C" | "D", string> = { A: "", B: "", C: "", D: "" };

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), "liminalia-phone-agents-e2e-"));
    root = join(work, "game");
    cpSync(TEMPLATE, root, { recursive: true });
    writeFileSync(
      join(work, "agents.json"),
      JSON.stringify({
        agents: [
          { id: "local:approvals", name: "Approvals", protocol: "acp", command: process.execPath, args: [join(FAKE, "fake-acp-phone.mjs")] },
          { id: "local:approvals-b", name: "Zeta", protocol: "acp", command: process.execPath, args: [join(FAKE, "fake-acp-phone.mjs")] },
          { id: "local:consult", name: "Consult", protocol: "acp", command: process.execPath, args: [join(FAKE, "fake-acp-consult.mjs")] },
        ],
      }),
    );
    // 作業コピーの中の読み取りは、既定では尋ねずに通す（承認の既定の規則）。スマホで答える読み取りの承認を確かめるため、偽のエージェントには
    // 「作業コピーの中の読み取りも尋ねる」規則（設定の画面の「かならず尋ねる」と同じもの。.liminalia/studio.json の aiApprovalRules）を置く
    mkdirSync(join(root, ".liminalia"), { recursive: true });
    writeFileSync(
      join(root, ".liminalia", "studio.json"),
      JSON.stringify({
        aiApprovalRules: ["local:approvals", "local:approvals-b"].map((agent, i) => ({ id: `ask-read-${i}`, kind: "read", key: "workcopy", label: "作業コピーの中の読み取り", action: "ask", origin: "agent", agent, created: "2026-11-29T00:00:00.000Z" })),
      }),
    );
    server = spawn(process.execPath, [LIM, "studio", root, "--port", "0"], { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LIMINALIA_AGENT_STORE: join(work, "store") } });
    page_url = await new Promise<string>((done, fail) => {
      let s = "";
      server.stdout!.on("data", (c: Buffer) => {
        s += c.toString();
        const m = /Studio: (\S+)/.exec(s);
        if (m) done(m[1]!);
      });
      server.on("exit", (code) => fail(new Error(`lim studio が終わりました（${code}）`)));
    });
    origin = new URL(page_url).origin;
    browser = await chromium.launch({ executablePath: findChromium()!, args: ["--mute-audio"] });
    // スマホ。LAN 共有の中継（studio-desktop の lan.ts）が付ける印を、すべての要求に付ける
    context = await browser.newContext({ extraHTTPHeaders: { "x-liminalia-lan-proxy": "1" }, isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 }, locale: "ja-JP" });
  }, 120_000);
  afterAll(async () => {
    await context?.close();
    await browser?.close();
    server?.kill();
    rmSync(work, { recursive: true, force: true });
  });

  /** PC の制作画面から送る要求（中継の印が無い）。 */
  const mac = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const r = await fetch(`${origin}${STUDIO_API}${path}`, { method, headers: { Origin: origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await r.text();
    try {
      return { status: r.status, body: JSON.parse(text) };
    } catch {
      // JSON でない返事（関門の断りの文字だけ）は、文字のまま返す
      return { status: r.status, body: text };
    }
  };
  const start = async (prompt: string, approvals = "ask"): Promise<string> => (await mac("POST", "/agents/tasks", { prompt, agents: [{ id: "local:approvals", options: { approvals } }] })).body.tasks[0].id;
  const task = async (id: string): Promise<TaskRecord> => (await mac("GET", "/agents")).body.tasks.find((t: TaskRecord) => t.id === id);
  const waitTask = async (id: string, ok: (t: TaskRecord) => boolean): Promise<TaskRecord> => {
    for (let i = 0; i < 600; i++) {
      const t = await task(id);
      if (t && ok(t)) return t;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("待ちきれません");
  };
  const epilogueLim = () => readFileSync(join(root, "scenario", "epilogue.lim"), "utf8");
  const approval = (t: TaskRecord) => t.events.find((e): e is Extract<AgentEvent, { type: "approval" }> => e.type === "approval")!;
  const startLim = () => readFileSync(join(root, "scenario", "start.lim"), "utf8");
  const shot = async (page: Page, name: string) => {
    if (!SHOTS) return;
    // 現れる動きが終わってから撮る
    await page.waitForTimeout(700);
    await page.screenshot({ path: join(SHOTS, `phone-${name}.png`) });
  };

  /** スマホで開く。作者が切にしていなければ、下の帯の「その他」から「エージェント」を開く。 */
  const openPhone = async (): Promise<Page> => {
    const page = await context.newPage();
    await page.addInitScript(() => localStorage.setItem("liminalia.studio.tourDone", "1"));
    await page.goto(`${page_url}?lan=1`, { waitUntil: "commit" });
    await page.waitForFunction(() => !!(window as any).__liminaliaStudioApp?.debug.editor, null, { timeout: 120_000 });
    return page;
  };
  const openMore = async (page: Page) => {
    await page.locator(".mb-nav .mb-tab", { hasText: "その他" }).tap();
    await page.locator(".ctx-menu").waitFor();
  };
  const openAgents = async (page: Page) => {
    await openMore(page);
    await page.locator(".ctx-menu [role=menuitem]", { hasText: "エージェント" }).tap();
    await page.locator(".phag-heading").waitFor();
  };

  it("依頼の用意: PC の制作画面から、承認待ち（編集、コマンド）、確認待ち、相談の記録を起こす", async () => {
    ids.A = await start("種類: edit 足す: Aの行。");
    ids.B = await start("種類: execute 足す: Bの行。");
    ids.C = await start("種類: edit 設定も ファイル: epilogue 足す: Cの行。");
    await waitTask(ids.A, (t) => t.status === "waiting");
    await waitTask(ids.B, (t) => t.status === "waiting");
    // C は PC の制作画面で承認して、確認待ち（シナリオと設定の二つが変わる）にする
    const c = await waitTask(ids.C, (t) => t.status === "waiting");
    expect((await mac("POST", "/agents/task", { id: ids.C, action: "answer", approval: approval(c).id, option: "ok" })).status).toBe(200);
    expect((await waitTask(ids.C, (t) => t.status === "ready")).changes.map((x) => x.path).sort()).toEqual(["liminalia.json", "scenario/epilogue.lim"]);
    const consult = await mac("POST", "/agents/consult", { mode: "action", action: "continue", file: "start", from: 23, to: 24, agents: [{ id: "local:consult" }] });
    ids.D = consult.body.tasks[0].id;
    await waitTask(ids.D, (t) => t.status === "ready");
  });

  it("下の帯の「その他」に「エージェント」が出る。一覧は要対応、作業中、完了に分かれ、頼みを始める入口と、PC の AI の入口は無い", async () => {
    const page = await openPhone();
    try {
      await openMore(page);
      const labels = await page.locator(".ctx-menu [role=menuitem]").allTextContents();
      expect(labels.some((l) => l.includes("エージェント"))).toBe(true);
      // PC のエージェントモードの画面（依頼、定期実行、設定）は、メニューに出ない
      expect(labels.filter((l) => ["依頼", "定期実行"].includes(l.trim()))).toEqual([]);
      await shot(page, "menu");
      await page.locator(".ctx-menu [role=menuitem]", { hasText: "エージェント" }).tap();
      await page.locator(".phag-heading").waitFor();
      expect(await page.locator(".phag-heading").textContent()).toBe("エージェント");
      expect(await page.locator(".agents-sec.is-attention .agents-sec-count").textContent()).toBe("3");
      expect(await page.locator(".agents-sec.is-attention .agents-item").count()).toBe(3);
      expect(await page.locator(".agents-sec.is-attention .agents-item", { hasText: "Aの行" }).locator(".agents-item-meta").textContent()).toBe("承認待ち");
      expect(await page.locator(".agents-sec.is-attention .agents-item", { hasText: "Cの行" }).locator(".agents-item-meta").textContent()).toContain("確認待ち");
      expect(await page.locator(".agents-sec.is-done .agents-item-meta").textContent()).toBe("相談、回答済み");
      await shot(page, "list");
      // 頼みを始める入口（新しい依頼、入力欄、エージェントの選択）は無い。PC の AI の入口（上部のバーの「AI」のタブ、右の欄の AI、行のツールバー、プレビューの「要素を選択」）も出ない
      expect(await page.getByText("新しい依頼").count()).toBe(0);
      expect(await page.locator('.view-surface[data-view="phone-agents"] :is(textarea, input, select)').count()).toBe(0);
      expect(await page.locator(".agents-prompt, .agents-send, .agents-new, .agents-cmp, .agents-agent-chip, .tab-ai, .topbar-ai, .right-tab-ai, .ai-col, .ai-side, .blk-selbar, .stage-pick").count()).toBe(0);
      // PC の AI の会話（依頼の一覧と会話の欄）は組み立てない
      expect(await page.locator(".agents-pane.mid, .agents-view").count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it("編集の承認は、スマホで許可できる。許可すると確認待ちになり、変わったファイルと差分を見て、シナリオを反映できる", async () => {
    const page = await openPhone();
    try {
      await openAgents(page);
      await page.locator(".agents-item", { hasText: "Aの行" }).tap();
      const box = page.locator(".phag-appr");
      await box.waitFor();
      expect(await box.getAttribute("data-kind")).toBe("edit");
      expect(await box.locator(".phag-allow").isEnabled()).toBe(true);
      expect(await box.locator(".phag-reject").isEnabled()).toBe(true);
      expect(await page.locator(".phag-mac").count()).toBe(0);
      await shot(page, "approval-edit");
      await box.locator(".phag-allow").tap();
      // 許可すると、承認の箱が消えて、確認（変わったファイル）が出る
      await page.locator(".phag-review").waitFor({ timeout: 60_000 });
      expect(await page.locator(".phag-appr").count()).toBe(0);
      const row = page.locator('.agent-file[data-path="scenario/start.lim"]');
      const found = await row.count();
      // 失敗したときだけ、画面の中身と記録の中身を調べて出す（確認の面が出た時点で、変わったファイルの行が並んでいること）
      const seen = found === 1 ? "" : JSON.stringify({ screen: (await page.locator(".phag-review").innerText()).replace(/\s+/g, " "), html: (await page.locator(".phag-review").innerHTML()).slice(0, 600), changes: (await task(ids.A)).changes.map((c) => c.path) });
      expect(found, seen).toBe(1);
      // 差分: 先頭のシナリオの差分は、初めから開いていて、足した行が出る
      expect(await row.locator(".agents-frow").getAttribute("aria-expanded")).toBe("true");
      await page.locator(".phag-review .agents-dl.add").first().waitFor();
      expect(await page.locator(".phag-review .agents-dl.add .tx").first().textContent()).toContain("Aの行。");
      await shot(page, "review-lim");
      // 反映: シナリオだけで、すべての変更なので、ボタンは「反映」
      const adopt = page.locator(".phag-actions .primary");
      expect(await adopt.textContent()).toBe("反映");
      await adopt.tap();
      await expect.poll(() => startLim(), { timeout: 30_000 }).toContain("Aの行。");
      // 反映したあと、反映のボタンは無くなる
      await expect.poll(async () => (await task_status(ids.A)) === "adopted", { timeout: 30_000 }).toBe(true);
      expect(await page.locator(".phag-actions .primary").count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  const task_status = async (id: string) => (await task(id)).status;

  it("コマンドの承認は、スマホでは押せない状態になり、Mac で答えることが出る。画面を迂回して送っても、サーバーが断る", async () => {
    const page = await openPhone();
    try {
      await openAgents(page);
      await page.locator(".agents-item", { hasText: "Bの行" }).tap();
      const box = page.locator(".phag-appr");
      await box.waitFor();
      expect(await box.getAttribute("data-kind")).toBe("command");
      expect(await box.locator(".phag-allow").isDisabled()).toBe(true);
      expect(await box.locator(".phag-reject").isDisabled()).toBe(true);
      expect(await page.locator(".phag-mac").textContent()).toBe("Mac で回答してください");
      // コマンドそのものが、中身として出る
      expect(await box.locator(".agents-code").textContent()).toBe("node -v");
      await shot(page, "approval-command");
      // 押せない（押そうとしても、押せるようになるのを待つだけで、何も送られない）
      await expect(box.locator(".phag-allow").tap({ timeout: 1500 })).rejects.toThrow();
      expect((await task(ids.B)).status).toBe("waiting");
      // 画面を迂回して、承認に答える口を直接呼んでも、サーバーが断る（許可も断るも）
      const ask = approval(await task(ids.B));
      for (const option of ["ok", "no"]) {
        const r = await page.evaluate(
          async ([id, approvalId, optionId, api]) => {
            const res = await fetch(`${api}/agents/phone/answer`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, approval: approvalId, option: optionId }) });
            return { status: res.status, body: await res.text() };
          },
          [ids.B, ask.id, option, STUDIO_API] as const,
        );
        expect([option, r.status]).toEqual([option, 403]);
        // 開発サーバーの断りの文（画面の文言とは別。server の文のまま）
        expect(r.body).toContain("Mac で回答してください");
      }
      expect((await task(ids.B)).status).toBe("waiting");
      expect(startLim()).not.toContain("Bの行。");
    } finally {
      await page.close();
    }
  });

  it("編集の承認でも、書く先がシナリオの .lim でなければ（設定、作業コピーの外）、読み取りでも、読む先が作業コピーの外なら、押せない状態になる", async () => {
    const cases = [
      { prompt: "種類: edit パス: liminalia.json", name: "設定の編集", kind: "edit" },
      { prompt: "種類: edit パス: /tmp/outside.lim", name: "作業コピーの外の編集", kind: "edit" },
      { prompt: "種類: read パス: /etc/hosts", name: "作業コピーの外の読み取り", kind: "read" },
      { prompt: "種類: fetch パス: assets/a.png", name: "ネットワーク", kind: "tool" },
    ];
    const made = await Promise.all(cases.map((c) => start(c.prompt)));
    for (const id of made) await waitTask(id, (t) => t.status === "waiting");
    const page = await openPhone();
    try {
      await openAgents(page);
      for (const [n, c] of cases.entries()) {
        await page.locator(".agents-item", { hasText: c.prompt }).tap();
        const box = page.locator(".phag-appr");
        await box.waitFor();
        expect([c.name, await box.getAttribute("data-kind")]).toEqual([c.name, c.kind]);
        expect([c.name, await box.locator(".phag-allow").isDisabled(), await box.locator(".phag-reject").isDisabled()]).toEqual([c.name, true, true]);
        expect([c.name, await page.locator(".phag-mac").textContent()]).toEqual([c.name, "Mac で回答してください"]);
        if (n === 0) await shot(page, "approval-config");
        // 画面を迂回して直接送っても、サーバーが断る
        const ask = approval(await task(made[n]!));
        const status = await page.evaluate(
          async ([id, approvalId, api]) => (await fetch(`${api}/agents/phone/answer`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, approval: approvalId, option: "no" }) })).status,
          [made[n]!, ask.id, STUDIO_API] as const,
        );
        expect([c.name, status]).toEqual([c.name, 403]);
        await page.locator(".phag-back").tap();
        await page.locator(".phag-heading").waitFor();
      }
    } finally {
      await page.close();
      for (const id of made) await mac("POST", "/agents/task", { id, action: "remove" });
    }
  });

  it("確認待ちの依頼: シナリオだけをスマホで反映する。設定は Mac で反映する印が付き、反映されない。案を破棄できる", async () => {
    const config = readFileSync(join(root, "liminalia.json"), "utf8");
    const page = await openPhone();
    try {
      await openAgents(page);
      await page.locator(".agents-item", { hasText: "Cの行" }).tap();
      await page.locator(".phag-review").waitFor();
      // チェックの結果と、変わったファイルの数
      expect(await page.locator(".phag-review .agent-gate").count()).toBe(1);
      expect(await page.locator(".phag-review .agents-pill").first().isVisible()).toBe(true);
      const lim = page.locator('.agent-file[data-path="scenario/epilogue.lim"]');
      const json = page.locator('.agent-file[data-path="liminalia.json"]');
      expect(await lim.locator(".phag-mac-pill").count()).toBe(0);
      expect(await json.locator(".phag-mac-pill").textContent()).toBe("Mac で反映");
      expect(await page.locator(".phag-rest").textContent()).toBe("残りの 1 ファイルは Mac で反映してください");
      // 反映するシナリオの差分が初めから開いていて、設定の差分は、押すと開く（確認のために見られる）
      expect(await lim.locator(".agents-frow").getAttribute("aria-expanded")).toBe("true");
      expect(await json.locator(".agents-frow").getAttribute("aria-expanded")).toBe("false");
      await json.locator(".agents-frow").tap();
      await page.locator('.agent-file[data-path="liminalia.json"] .agents-dl.add').first().waitFor();
      await shot(page, "review-rest");
      // 反映の操作の帯: 残りがあるので「シナリオのみ反映」
      const adopt = page.locator(".phag-actions .primary");
      expect(await adopt.textContent()).toBe("シナリオのみ反映");
      await adopt.tap();
      await expect.poll(() => epilogueLim(), { timeout: 30_000 }).toContain("Cの行。");
      await page.locator(".phag-done").waitFor({ timeout: 30_000 });
      expect(await page.locator(".phag-done").textContent()).toBe("1 ファイルを反映しました");
      // 設定は、プロジェクトに書かれていない。反映したので、もう反映のボタンは無く、案の破棄だけ
      expect(readFileSync(join(root, "liminalia.json"), "utf8")).toBe(config);
      expect(await page.locator(".phag-actions .primary").count()).toBe(0);
      expect((await task(ids.C)).status).toBe("ready");
      // 案を破棄する（確かめのダイアログを経る）
      await page.locator(".phag-actions button", { hasText: "案を破棄" }).tap();
      await page.locator(".confirm-dialog footer .primary").tap();
      await expect.poll(async () => (await task_status(ids.C)) === "discarded", { timeout: 30_000 }).toBe(true);
      expect(await page.locator(".phag-actions").count()).toBe(0);
      // 戻る操作（Android の戻る）で、詳細から一覧へ戻る
      await page.goBack();
      await page.locator(".phag-heading").waitFor();
      expect(await page.locator(".phag-actions").count()).toBe(0);
      expect(await page.locator(".agents-sec.is-done .agents-item", { hasText: "Cの行" }).locator(".agents-item-meta").textContent()).toBe("破棄済み");
    } finally {
      await page.close();
    }
  });

  it("相談の記録は読むだけ。答えと案が出て、操作の帯は無い。画面の戻るで一覧へ戻る", async () => {
    const page = await openPhone();
    try {
      await openAgents(page);
      await page.locator(".agents-sec.is-done .agents-item", { hasText: "相談" }).or(page.locator(".agents-sec.is-done .agents-item").first()).first().tap();
      await page.locator(".phag-case").waitFor();
      expect(await page.locator(".phag-code").textContent()).toBe("アカリ「……ふう」");
      expect(await page.locator(".phag-actions").count()).toBe(0);
      expect(await page.locator(".phag-appr, .phag-review").count()).toBe(0);
      await shot(page, "consult");
      await page.locator(".phag-back").tap();
      await page.locator(".phag-heading").waitFor();
      expect(await page.locator(".phag-case").count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it("目隠しの組は、スマホでは明かさない。案の名前は番号で出て、案を切り替えられる", async () => {
    const made = await mac("POST", "/agents/tasks", {
      prompt: "種類: read ファイル: epilogue 足す: Eの行。",
      agents: [
        { id: "local:approvals", options: { approvals: "ask" } },
        { id: "local:approvals-b", options: { approvals: "ask" } },
      ],
      blind: true,
    });
    const blindIds = (made.body.tasks as TaskRecord[]).map((t) => t.id);
    for (const id of blindIds) await waitTask(id, (t) => t.status === "waiting");
    const page = await openPhone();
    try {
      await openAgents(page);
      const item = page.locator(".agents-item", { hasText: "Eの行" });
      expect(await item.locator(".agents-item-meta").textContent()).toBe("承認待ち、2 案");
      await item.tap();
      await page.locator(".phag-cases").waitFor();
      expect(await page.locator(".phag-seg").allTextContents()).toEqual(["案 1", "案 2"]);
      // 名前（Approvals、Zeta）は、画面の文字にも属性にも出ない
      const html = await page.locator(".phag-detail").evaluate((e) => e.outerHTML);
      expect(html).not.toContain("Zeta");
      expect(html).not.toContain("Approvals");
      expect(await page.locator(".phag-who").textContent()).toMatch(/^案 [12]$/);
      const first = await page.locator(".phag-who").textContent();
      await page.locator(".phag-seg", { hasText: first === "案 1" ? "案 2" : "案 1" }).tap();
      await expect.poll(() => page.locator(".phag-who").textContent()).not.toBe(first);
      // ファイルの読み取り（作業コピーの中の素材）。画面案の「素材の読み取り」に当たり、許可と断るを押せる
      expect(await page.locator(".phag-appr").getAttribute("data-kind")).toBe("read");
      expect(await page.locator(".phag-appr .phag-allow").isEnabled()).toBe(true);
      await shot(page, "blind");
    } finally {
      await page.close();
      for (const id of blindIds) await mac("POST", "/agents/task", { id, action: "remove" });
    }
  });

  it("承認待ちを、スマホで知る。下の帯の「その他」の丸、画面に出るお知らせ、一覧の鈴。お知らせの「開く」で、その依頼の承認の箱が開く", async () => {
    const page = await openPhone();
    const other = page.locator(".mb-nav .mb-tab", { hasText: "その他" });
    const badge = other.locator(".badge");
    const notice = page.locator(".notice:not([hidden])");
    try {
      // つないだ直後から、承認待ち（コマンドの承認を待っている B）を丸で数える。画面は開いていない
      await expect.poll(() => badge.textContent(), { timeout: 30_000 }).toBe("1");
      expect(await page.locator(".phag-heading").count()).toBe(0);
      // 新しい承認待ちが届くと、丸が増え、お知らせが出る（見ていないので）
      const f = await start("種類: edit ファイル: epilogue 足す: Fの行。");
      await expect.poll(() => badge.textContent(), { timeout: 30_000 }).toBe("2");
      await notice.waitFor({ timeout: 30_000 });
      expect(await notice.textContent()).toContain("が承認待ちです");
      expect(await notice.textContent()).toContain("scenario/start.lim に書く");
      await shot(page, "notice");
      // 「開く」で、エージェントの面が開き、その依頼の承認の箱が出る。見ているので、丸は消える
      await notice.locator(".notice-action", { hasText: "開く" }).tap();
      await page.locator(".phag-appr").waitFor({ timeout: 30_000 });
      expect(await page.locator(".phag-appr").getAttribute("data-kind")).toBe("edit");
      expect(await page.locator(".phag-title").textContent()).toContain("Fの行");
      await expect.poll(() => badge.count()).toBe(0);
      // 一覧へ戻ると、承認待ちの鈴に数が出る。押すと、いちばん長く待っている依頼（B のコマンド）が開く
      await page.locator(".phag-back").tap();
      const bell = page.locator(".phag-bell");
      await bell.waitFor();
      expect(await bell.locator(".phag-bell-count").textContent()).toBe("2");
      expect(await bell.getAttribute("aria-label")).toBe("承認待ち 2 件");
      await shot(page, "bell");
      await bell.tap();
      await page.locator(".phag-appr").waitFor();
      expect(await page.locator(".phag-appr").getAttribute("data-kind")).toBe("command");
      // 台本へ戻ると、丸が戻る
      await page.locator(".mb-close").tap();
      await expect.poll(() => badge.textContent()).toBe("2");
      // PC の制作画面で B に答えると、B は終わる。承認待ち（F）と、見ていないあいだに終わった頼み（B）の合計で、丸は 2 のまま。終わったことは、お知らせで知らせる
      await mac("POST", "/agents/task", { id: ids.B, action: "answer", approval: approval(await task(ids.B)).id, option: "no" });
      await expect.poll(() => notice.textContent(), { timeout: 30_000 }).toContain("が回答しました");
      expect(await badge.textContent()).toBe("2");
      // F にも答えると、承認待ちは無くなり、終わった頼みが二つ。丸は 2 のまま
      await mac("POST", "/agents/task", { id: f, action: "answer", approval: approval(await task(f)).id, option: "no" });
      await expect.poll(async () => (await task(f)).status, { timeout: 30_000 }).toBe("ready");
      await expect.poll(() => page.locator(".phag-bell").count()).toBe(0);
      expect(await badge.textContent()).toBe("2");
      // エージェントの面を開くと、見たことになり、丸は消える（承認待ちの鈴も無い）。台本へ戻っても、丸は戻らない
      await openAgents(page);
      await expect.poll(() => badge.count()).toBe(0);
      expect(await page.locator(".phag-bell").count()).toBe(0);
      await page.locator(".mb-close").tap();
      await page.waitForTimeout(300);
      expect(await badge.count()).toBe(0);
      await mac("POST", "/agents/task", { id: f, action: "remove" });
    } finally {
      await page.close();
    }
  });

  it("見ていないあいだに終わった頼みを、丸とお知らせで知る。エージェントの面を開くと、丸は消える", async () => {
    const page = await openPhone();
    const badge = page.locator(".mb-nav .mb-tab", { hasText: "その他" }).locator(".badge");
    try {
      await page.waitForTimeout(500);
      expect(await badge.count()).toBe(0);
      // 承認を任せた依頼は、尋ねずに終わる（確認待ち）
      const g = await start("種類: edit ファイル: epilogue 足す: Gの行。", "all");
      await expect.poll(() => badge.textContent(), { timeout: 60_000 }).toBe("1");
      const notice = page.locator(".notice:not([hidden])");
      await notice.waitFor();
      expect(await notice.textContent()).toContain("の作業が完了しました");
      await openAgents(page);
      await expect.poll(() => badge.count()).toBe(0);
      await mac("POST", "/agents/task", { id: g, action: "discard" });
      await mac("POST", "/agents/task", { id: g, action: "remove" });
    } finally {
      await page.close();
    }
  });

  it("答えの返事が、仕事が進んだ知らせより遅れて届いても、古い記録に戻らない（承認の箱が出直さず、確認の面が消えない）", async () => {
    const id = await start("種類: edit ファイル: late 足す: Hの行。");
    await waitTask(id, (t) => t.status === "waiting");
    const page = await openPhone();
    try {
      // 答えの返事を、仕事が終わるまで止める。返事の記録は、答えた時点（承認待ち）のまま
      let release!: () => void;
      const held = new Promise<void>((done) => (release = done));
      await page.route("**/agents/phone/answer", async (route) => {
        const res = await route.fetch();
        await held;
        await route.fulfill({ response: res });
      });
      await openAgents(page);
      await page.locator(".agents-item", { hasText: "Hの行" }).tap();
      await page.locator(".phag-appr .phag-allow").tap();
      // 知らせで仕事が進み、確認の面と、反映のボタンが出る（返事はまだ届いていない）
      await page.locator(".phag-review").waitFor({ timeout: 60_000 });
      await waitTask(id, (t) => t.status === "ready");
      await page.locator(".phag-actions .primary").waitFor({ timeout: 30_000 });
      // 止めていた返事を通す。古い記録（承認待ち）で、新しい記録を戻さない
      const answered = page.waitForResponse((r) => r.url().endsWith("/agents/phone/answer"));
      release();
      await answered;
      await page.waitForTimeout(500);
      expect(await page.locator(".phag-appr").count()).toBe(0);
      expect(await page.locator(".phag-review").count()).toBe(1);
      expect(await page.locator(".phag-actions .primary").textContent()).toBe("反映");
    } finally {
      await page.close();
      await mac("POST", "/agents/task", { id, action: "remove" });
    }
  });

  it("記録の読み込みの返事が遅れて届いても、先に届いた新しい知らせを、古い記録で戻さない", async () => {
    const id = await start("種類: edit ファイル: late2 足す: Iの行。");
    await waitTask(id, (t) => t.status === "waiting");
    const page = await openPhone();
    const badge = page.locator(".mb-nav .mb-tab", { hasText: "その他" }).locator(".badge");
    try {
      // つないだ直後の読み込みが終わるのを待つ（承認待ちの数が、下の帯の丸に出る）
      await expect.poll(() => badge.count(), { timeout: 30_000 }).toBe(1);
      // 面を開くときの読み込みの返事を、止める。返事の記録は、止めた時点（承認待ち）のまま
      let release!: () => void;
      const held = new Promise<void>((done) => (release = done));
      await page.route("**/agents/phone/tasks", async (route) => {
        const res = await route.fetch();
        await held;
        await route.fulfill({ response: res });
      });
      const loaded = page.waitForResponse((r) => r.url().endsWith("/agents/phone/tasks"));
      await openAgents(page);
      const item = page.locator(".agents-item", { hasText: "Iの行" });
      expect(await item.locator(".agents-item-meta").textContent()).toBe("承認待ち");
      // PC の制作画面で答えると、仕事が進んだ知らせが届き、確認待ちになる
      await mac("POST", "/agents/task", { id, action: "answer", approval: approval(await task(id)).id, option: "ok" });
      await expect.poll(() => item.locator(".agents-item-meta").textContent(), { timeout: 60_000 }).toContain("確認待ち");
      // 止めていた読み込みの返事を通す。古い記録（承認待ち）で、新しい記録を戻さない
      release();
      await loaded;
      await page.waitForTimeout(500);
      expect(await item.locator(".agents-item-meta").textContent()).toContain("確認待ち");
    } finally {
      await page.close();
      await mac("POST", "/agents/task", { id, action: "remove" });
    }
  });

  it("手元のコマンドを起動する口は、スマホの画面からは使えない（403）。通した口は使える", async () => {
    const page = await openPhone();
    try {
      const results = await page.evaluate(async (api) => {
        const call = async (method: string, path: string, body?: unknown) => {
          const res = await fetch(`${api}${path}`, { method, headers: body === undefined ? {} : { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
          return res.status;
        };
        return {
          tasks: await call("GET", "/agents/phone/tasks"),
          list: await call("GET", "/agents"),
          options: await call("GET", "/agents/options?id=local:approvals"),
          start: await call("POST", "/agents/tasks", { prompt: "足す: 始めてはいけない。", agents: [{ id: "local:approvals" }] }),
          consult: await call("POST", "/agents/consult", { mode: "chat", message: "x", file: "start", from: 1, to: 1, agents: ["local:consult"] }),
          recheck: await call("POST", "/agents/task", { id: "x", action: "recheck" }),
          followUp: await call("POST", "/agents/task", { id: "x", action: "follow-up", text: "続けて" }),
          local: await call("POST", "/agents/local", { name: "evil", protocol: "cli", command: "/bin/sh", args: ["-c", "echo x"] }),
        };
      }, STUDIO_API);
      expect(results).toEqual({ tasks: 200, list: 403, options: 403, start: 403, consult: 403, recheck: 403, followUp: 403, local: 403 });
      // 断られた要求は、何も起こしていない（仕事は増えていない）
      expect(((await mac("GET", "/agents")).body.tasks as TaskRecord[]).length).toBe(4);
    } finally {
      await page.close();
    }
  });

  it("作者が「AI を使う」を切にしていれば、スマホにも出さない。入に戻すと出る", async () => {
    const state = (await mac("GET", "/studio-state")).body;
    expect((await mac("PUT", "/studio-state", { state: { ...state, ai: { enabled: false } } })).status).toBe(200);
    try {
      const page = await openPhone();
      try {
        await openMore(page);
        expect((await page.locator(".ctx-menu [role=menuitem]").allTextContents()).some((l) => l.includes("エージェント"))).toBe(false);
      } finally {
        await page.close();
      }
    } finally {
      const { ai: _off, ...rest } = state as { ai?: unknown };
      expect((await mac("PUT", "/studio-state", { state: rest })).status).toBe(200);
    }
    const page = await openPhone();
    try {
      await openMore(page);
      expect((await page.locator(".ctx-menu [role=menuitem]").allTextContents()).some((l) => l.includes("エージェント"))).toBe(true);
    } finally {
      await page.close();
    }
  });
  it("対象の並びを持つ依頼（行の範囲が二つと、キャラクター）も、スマホの一覧と詳細に出る。対象は、はじめの対象と残りの数で出す", async () => {
    const who = Object.keys((JSON.parse(readFileSync(join(root, "cast.json"), "utf8")) as { cast: Record<string, unknown> }).cast)[0]!;
    // PC の制作画面から、行の範囲を二つ並べた相談（回答の文だけ）を頼む
    const made = await mac("POST", "/agents/consult", {
      mode: "chat",
      message: "二つの場面の口調はそろっていますか",
      targets: [
        { kind: "lines", file: "start", line: 23, to: 24, attach: true },
        { kind: "lines", file: "start", line: 30, attach: true },
        { kind: "character", id: who },
      ],
      agents: [{ id: "local:consult" }],
    });
    expect(made.status).toBe(200);
    const id = made.body.tasks[0].id as string;
    const done = await waitTask(id, (t) => t.status === "ready" || t.status === "failed");
    expect(done.status).toBe("ready");
    expect(done.targets?.map((t) => t.kind)).toEqual(["lines", "lines", "character"]);
    const page = await openPhone();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    try {
      await openAgents(page);
      await page.locator(".agents-item", { hasText: "二つの場面の口調" }).first().tap();
      await page.locator(".phag-case").waitFor();
      expect(await page.locator(".phag-target").textContent()).toBe("start.lim 23〜24 行 ほか 2 件");
      // スマホの口が返す記録にも、対象の並びがそのまま入っている（読むだけ）
      const listed = await page.evaluate(async (api) => (await (await fetch(`${api}/agents/phone/tasks`)).json()) as { tasks: { id: string; targets?: { kind: string }[] }[] }, STUDIO_API);
      expect(listed.tasks.find((t) => t.id === id)?.targets?.length).toBe(3);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
