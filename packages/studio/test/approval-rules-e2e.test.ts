import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeAcp, openAiTab, request, startStudio, type StudioRun } from "./ai-e2e.ts";

/**
 * 承認のブロックと、承認待ちの一覧（docs/design/ai-mode.md 第 8 章。画面案「作業中と承認待ち」）を、偽の ACP エージェント（fake-acp-approvals.mjs）で通す。
 * 読み取りをまとめたブロックと「この依頼中は読み取りを許可」、コマンドの「作業コピー内」のタグ、ネットワークに出るコマンドの赤い箱、
 * 編集の「差分を表示」、承認待ちの一覧の下の、依頼のルール（× で外す）、「権限と承認の設定」。
 */
describe.skipIf(!process.env.LIMINALIA_E2E_BROWSER)("承認のルール（ブラウザ）", { timeout: 240_000 }, () => {
  let run: StudioRun;
  beforeAll(async () => {
    const plan = [
      // どこを読むか分からない読み取りは尋ねる（同じ鍵なので一つの箱にまとまる）
      [
        { name: "r1", kind: "read", title: "素材を読む 1" },
        { name: "r2", kind: "read", title: "素材を読む 2" },
      ],
      // 作品の MCP の読み取りは尋ねない。同じ鍵の読み取りは、覚えた規則で尋ねない
      [{ name: "mcp", title: "mcp_liminalia_check" }, { name: "r3", kind: "read", title: "素材を読む 3" }],
      // コマンド（作業コピーの中）、ネットワークに出るコマンド、編集（毎回尋ねる設定）を同時に
      [
        { name: "cmd", kind: "execute", title: "lim check --json", rawInput: { command: "lim check --json" } },
        { name: "net", kind: "execute", title: "npm install sharp", rawInput: { command: "npm install sharp" } },
        { name: "edit", kind: "edit", title: "start.lim に書く", content: [{ type: "diff", path: "scenario/e2e.lim", oldText: "一行目\n", newText: "一行目\n足した行\n" }] },
      ],
    ];
    run = await startStudio({
      tag: "approval-e2e",
      before: (_root, work) => writeFileSync(join(work, "plan.json"), JSON.stringify(plan)),
      agents: (work) => [fakeAcp("beta", "Beta", "fake-acp-approvals.mjs", join(work, "plan.json"))],
    });
  }, 120_000);
  afterAll(async () => {
    await run?.close();
  });

  it("読み取りをまとめて覚え、外に出るコマンドは赤い箱で覚えさせず、編集の差分を開き、依頼のルールを外せる", async () => {
    const { page, errors } = await run.open();
    const mid = await openAiTab(page);
    await request(mid, { kind: "task", agents: ["local:beta"], approval: "ask", text: "承認のルールを確かめる" });

    // 会話のカード: 読み取り二つが一つのブロック（「素材の読み取りの承認リクエスト」「2 件」）。ボタンは「2 件を許可」「この依頼中は読み取りを許可」「拒否」
    const box = mid.locator(".agent-card .agent-approval");
    await box.first().waitFor({ timeout: 30_000 });
    await page.waitForFunction(() => document.querySelectorAll(".agents-pane.mid .agent-card .agent-approval li").length === 2, null, { timeout: 10_000 });
    expect(await box.count()).toBe(1);
    expect(await box.locator("li").allTextContents()).toEqual(["素材を読む 1", "素材を読む 2"]);
    expect(await box.locator(".agents-appr-head b").textContent()).toBe("素材の読み取りの承認リクエスト");
    expect(await box.locator(".agents-appr-head .agents-pill").textContent()).toBe("2 件");
    expect(await box.locator(".agent-approval-actions button").allTextContents()).toEqual(["2 件を許可", "この依頼中は読み取りを許可", "以後はすべて自動許可", "拒否"]);
    // どこを読むか分からないものには、見立てのタグを付けない
    expect(await box.locator(".agents-appr-chip").count()).toBe(0);
    await box.locator(".agents-appr-remember").click();

    // 次の組: プロジェクトの MCP の読み取りと、覚えたルールに当たる読み取りは確認せずに通り、三つの承認を、承認待ちの一覧で見る
    await page.waitForFunction(() => document.querySelectorAll(".agents-pane.mid .agent-card .agent-approval").length === 3, null, { timeout: 30_000 });
    const openInbox = async () => {
      await page.locator(".agents-pane.list .agents-sec-inbox").click();
      await page.locator(".agents-inbox").waitFor();
    };
    expect(await page.locator(".agents-pane.list .agents-sec-inbox").textContent()).toBe("承認待ち 3 件");
    await openInbox();
    // 承認待ちの一覧は、ダイアログでなく、その場の表示
    const inbox = page.locator(".agents-inbox");
    expect(await page.locator("dialog[open]").count()).toBe(0);
    expect(await inbox.locator(".agents-phd-title").textContent()).toBe("承認待ち");
    expect(await inbox.locator(".agents-sec-count").textContent()).toBe("3");
    expect(await inbox.locator(".agents-inbox-title").first().textContent()).toBe("承認のルールを確かめる");
    // 見出しの右に、依頼のルールの数。下に、依頼のルール（この依頼中 素材の読み取り）
    expect(await inbox.locator(".agents-inbox-rules").textContent()).toBe("許可ルール 1 件");
    expect(await inbox.locator(".agents-inbox-foot .agents-lbl").textContent()).toBe("許可ルール");
    expect(await inbox.locator(".agents-inbox-rule").textContent()).toBe("この依頼中素材の読み取り");
    // 下に、設定の「権限と承認」を開く口がある。押すと、Studio の設定のダイアログが、その節で開く。閉じて、承認待ちの一覧を開き直せば、続けられる
    await inbox.locator(".agents-inbox-perms").click();
    const settings = page.locator("dialog.studio-settings[open]");
    await settings.locator('.agents-set-item.on[data-section="perms"]').waitFor({ timeout: 10_000 });
    await settings.locator(".studio-settings-close").click();
    await settings.waitFor({ state: "detached" });
    await openInbox();
    const boxes = inbox.locator(".agent-approval");
    // コマンド: 作業コピー内のタグ、コマンドの欄、「この依頼中は許可」
    const cmd = boxes.filter({ hasText: "lim check --json" });
    expect(await cmd.locator(".agents-appr-head b").textContent()).toBe("コマンド実行");
    expect(await cmd.locator(".agents-chip.ok").textContent()).toBe("作業コピー内");
    expect(await cmd.locator(".agents-code").textContent()).toBe("lim check --json");
    expect(await cmd.locator(".agent-approval-actions button").allTextContents()).toEqual(["許可", "この依頼中は許可", "以後はすべて自動許可", "拒否"]);
    // ネットワークに出るコマンド: 赤い箱、警告の見出し、ネットワークのタグ、「許可」「拒否」だけと添え書き
    const net = boxes.filter({ hasText: "npm install sharp" });
    expect(await net.getAttribute("class")).toContain("agents-appr-risk");
    expect(await net.locator(".agents-appr-head b").textContent()).toBe("作業コピー外にアクセスするコマンド");
    expect(await net.locator(".agents-chip.err").textContent()).toBe("ネットワーク");
    expect(await net.locator(".agent-approval-actions button").allTextContents()).toEqual(["許可", "以後はすべて自動許可", "拒否"]);
    expect(await net.locator(".agents-appr-note").textContent()).toBe("「この依頼中は許可」は選択できません");
    expect(await net.locator(".agents-appr-remember").count()).toBe(0);
    // 編集: 毎回確認の設定のタグ、パスと追加の行数、「差分を表示」で差分を開く
    const edit = boxes.filter({ hasText: "scenario/e2e.lim" });
    expect(await edit.locator(".agents-appr-chip").textContent()).toBe("毎回確認");
    expect(await edit.locator(".agents-appr-edit .agents-pill.ok").textContent()).toBe("+1");
    // パスは編集の行にだけ出す（一覧に重ねない）
    expect(await edit.locator(".agents-paths").count()).toBe(0);
    expect(await edit.locator(".agent-approval-actions button").allTextContents()).toEqual(["許可", "以後はすべて自動許可", "差分を表示", "拒否"]);
    await edit.locator(".agents-appr-diff-open").click();
    await edit.locator(".agents-appr-diff .agents-dl.add").waitFor();
    expect(await edit.locator(".agents-appr-diff .agents-dl.add .tx").textContent()).toBe("足した行");
    expect(await edit.locator(".agents-appr-diff-open").textContent()).toBe("差分を閉じる");

    // 覚えさせて答える、拒否する、許可する
    await cmd.locator(".agents-appr-remember").click();
    await page.waitForFunction(() => document.querySelectorAll(".agents-inbox-rule").length === 2, null, { timeout: 10_000 });
    expect(await inbox.locator(".agents-inbox-rule").allTextContents()).toEqual(["この依頼中素材の読み取り", "この依頼中lim check"]);
    // ルールを外す（× で）
    await inbox.locator(".agents-inbox-rule", { hasText: "lim check" }).locator(".agents-inbox-rule-remove").click();
    await page.waitForFunction(() => document.querySelectorAll(".agents-inbox-rule").length === 1, null, { timeout: 10_000 });
    await net.locator("button.danger").click();
    await edit.locator("button.primary").click();
    await page.waitForFunction(() => !document.querySelector(".agents-inbox .agent-approval"), null, { timeout: 10_000 });
    expect(await inbox.locator(".agents-inbox-body .agents-note").textContent()).toBe("承認待ちはありません");
    // 一覧へ戻る（承認待ちの一覧の見出しの戻るボタン）と、会話に戻り、案は確認待ちになる
    await inbox.locator(".agents-inbox-close").click();
    await inbox.waitFor({ state: "detached" });
    await mid.locator(".agent-card.is-ready").waitFor({ timeout: 30_000 });
    const reply = await mid.locator(".agent-card").textContent();
    for (const part of ["r1:ok", "r2:ok", "mcp:ok", "r3:ok", "cmd:ok", "net:no", "edit:ok"]) expect(reply).toContain(part);
    expect(errors).toEqual([]);
    await page.close();
  });
});
