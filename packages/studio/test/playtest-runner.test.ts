import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConsultSession } from "@liminalia/agents";
import { PLAYTEST_RUNS_KEEP } from "@liminalia/editor/playtest-types";
import { buildStoryMap, CORE_COMMANDS, createRegistry, parse } from "@liminalia/lang";
import { combinePlugins } from "@liminalia/plugin-host";
import std from "@liminalia/std/commands";
import type { StageState } from "@liminalia/runtime";
import { locateLine, matchesScreenExclude, PLAYTESTS_FILE, PlaytestRunner, runsWithin, type PlaytestHost, type PlaytestStart } from "../src/server/playtest/runner.ts";
import type { ReadPage } from "../src/server/reader/reader-host.ts";
import { lookPages } from "../src/server/reader/run.ts";
import { hashText } from "../src/server/workspace.ts";

const MEMO_SCRIPT = fileURLToPath(new URL("../src/server/reader/memo-mcp.mjs", import.meta.url));

/** AI でテストプレイの実行と記録（偽の読者で）。作品は本物の実行器で流し、読者の答えだけを偽のものにする。 */

const { implementations } = combinePlugins([std]);

const START = [
  "# start", // 1
  "ハル「今夜で、この灯台は最後だ」", // 2
  "鐘がひとつ鳴った。", // 3
  "@choice", // 4
  "- 手伝う -> #help", // 5
  "- 見ている -> #watch", // 6
  "@end", // 7
  "# help", // 8
  "ユイカ「手伝います」", // 9
  "@jump #lamp", // 10
  "# watch", // 11
  "ユイカ「ここで見ています」", // 12
  "@jump #lamp", // 13
  "# lamp", // 14
  "@choice", // 15
  "- 階段をのぼる -> #night", // 16
  "- 下で待つ -> #night", // 17
  "@end", // 18
  "# night", // 19
  "ハル「灯りをつけよう」", // 20
  "光の帯が、ゆっくりと海をなでていく。", // 21
  "# promise", // 22
  "ユイカ「また来ます」", // 23
];

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "liminalia-playtests-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

type Answer = (prompt: string, n: number, signal: AbortSignal | undefined, opts?: Parameters<ConsultSession["ask"]>[1]) => Promise<{ text: string; reason: "done" | "cancelled" | "failed"; error?: string }>;

interface Fake {
  host: PlaytestHost;
  files: Map<string, string>;
  asked: string[];
  opened: { agent: string; instructions: string; options?: Record<string, string> }[];
  closed: { n: number };
  /** 会話ごとの頼み（開いた順）。 */
  sessions: string[][];
}

const labelsOf = (text: string) => text.split("\n").flatMap((l, i) => (l.startsWith("# ") ? [{ name: l.slice(2).trim(), line: i + 1 }] : []));

function fake(answer: Answer, over: Partial<PlaytestHost> = {}): Fake {
  const files = new Map([["start", START.join("\n")]]);
  const asked: string[] = [];
  const opened: Fake["opened"] = [];
  const closed = { n: 0 };
  const sessions: string[][] = [];
  const host: PlaytestHost = {
    scripts: async () => [...files].map(([file, text]) => ({ file, text, hash: hashText(text), labels: labelsOf(text) })),
    runtime: async () => ({ speakers: ["ハル", "ユイカ"], commands: implementations }),
    entry: async () => "start",
    openConsult: async (agent, o) => {
      opened.push({ agent, ...o });
      const mine: string[] = [];
      sessions.push(mine);
      const session: ConsultSession = {
        ask: async (prompt, opts) => {
          asked.push(prompt);
          mine.push(prompt);
          return answer(prompt, asked.length, opts?.signal, opts);
        },
        close: async () => {
          closed.n++;
        },
      };
      return session;
    },
    ...over,
  };
  return { host, files, asked, opened, closed, sessions };
}

const json = (v: unknown) => ({ text: JSON.stringify(v), reason: "done" as const });
const isChoice = (p: string) => p.includes("ここで選択肢が出ました");
const isFinal = (p: string) => p.includes("ここまでの感想");

/** ふつうの読者: 最初の区切りで鐘に引っかかり、手伝うを選び、二つ目の選択肢は二つ目を選び、最後に感想を言う。 */
const reader: Answer = async (prompt) => {
  if (isFinal(prompt)) return json({ reactions: [{ page: 4, kind: "moved", text: "灯りがついて胸が熱くなった" }], interest: 3, overall: "静かな別れの話で、最後の灯りが良かった", best: { page: 4, why: "灯りをつける台詞" }, worst: { page: 2, why: "鐘の意味が分からない" }, recommend: 3 });
  if (isChoice(prompt) && prompt.includes("手伝う")) return json({ reactions: [{ page: 2, kind: "odd", text: "鐘が鳴った理由が分からない" }, { page: 1, kind: "guess", text: "灯台が取り壊されると思う" }], interest: 2, choice: { pick: 1, reason: "一人で最後の夜を過ごさせたくない" } });
  if (isChoice(prompt)) return json({ reactions: [], interest: 2, choice: { pick: 2, reason: "下から灯りを見たい" } });
  return json({ reactions: [], interest: 2 });
};

const START_OPTIONS: PlaytestStart = { persona: "ノベルゲームをときどき遊ぶ人", personaKind: "casual", agent: { id: "claude", name: "Claude Code", options: { model: "opus" }, label: "Opus" } };

async function runOnce(r: PlaytestRunner, o: Partial<PlaytestStart> = {}) {
  const started = await r.start({ ...START_OPTIONS, ...o });
  await r.settled();
  if (!started.started) throw new Error("始まりませんでした");
  return r.view(started.id);
}

describe("AI でテストプレイの実行", () => {
  it("遊ぶ順に読み、読者が選んだ選択肢で進み、反応と感想を、ファイルと行と一緒に記録する", async () => {
    const f = fake(reader);
    const r = new PlaytestRunner(root, f.host);
    const run = await runOnce(r);
    expect(run.status).toBe("done");
    expect(run.start).toBe("start");
    expect(run.entry).toBe(true);
    expect(run.pages.map((p) => [p.n, p.line])).toEqual([
      [1, 2],
      [2, 3],
      [3, 9],
      [4, 20],
      [5, 21],
      [6, 23],
    ]);
    expect(run.pages[0]).toMatchObject({ file: "start", speaker: "ハル" });
    // 読者の前置きには遊ぶ人の読者像を入れ、選んだエージェントの項目で開く。会話は終わったら閉じる
    // 読書メモの道具（memo-mcp.mjs と、その一時のファイル）も渡す
    expect(f.opened).toEqual([{ agent: "claude", instructions: expect.stringContaining("読者像: ノベルゲームをときどき遊ぶ人"), options: { model: "opus" }, mcp: { name: "reader_memo", script: expect.stringMatching(/memo-mcp\.mjs$/), args: [expect.stringMatching(/memo\.json$/)], tools: ["memo_list", "memo_add", "memo_edit", "memo_remove"] } }]);
    expect(f.closed.n).toBe(1);
    // 選んだ選択肢と理由。二つ目はどれを選んでも同じ所（#night）へ進む
    expect(run.choices).toEqual([
      { after: 2, file: "start", line: 4, options: ["手伝う", "見ている"], picked: 0, reason: "一人で最後の夜を過ごさせたくない" },
      { after: 3, file: "start", line: 15, options: ["階段をのぼる", "下で待つ"], picked: 1, reason: "下から灯りを見たい", same: "start#night" },
    ]);
    // 反応は、そのページの行と、行の中身を持つ。鍵は実行ごとに決まる
    const odd = run.reactions.find((x) => x.kind === "odd")!;
    expect(odd).toMatchObject({ page: 2, file: "start", line: 3, source: "鐘がひとつ鳴った。", text: "鐘が鳴った理由が分からない" });
    expect(odd.id).toMatch(/^[0-9a-f]{16}$/);
    expect(new Set(run.reactions.map((x) => x.id)).size).toBe(run.reactions.length);
    expect(run.reactions.find((x) => x.kind === "moved")).toMatchObject({ page: 4, line: 20 });
    // 区切りの見出し（ページの範囲）
    expect(run.turns.map((t) => [t.from, t.to])).toEqual([
      [1, 2],
      [3, 3],
      [4, 6],
    ]);
    expect(run.final).toEqual({ overall: "静かな別れの話で、最後の灯りが良かった", best: { page: 4, why: "灯りをつける台詞", file: "start", line: 20, source: "ハル「灯りをつけよう」" }, worst: { page: 2, why: "鐘の意味が分からない", file: "start", line: 3, source: "鐘がひとつ鳴った。" }, recommend: 3 });
    // 読んだファイルのハッシュと、終わったときのシーン
    expect(run.hashes).toEqual({ start: hashText(START.join("\n")) });
    expect(run.upto).toEqual({ scene: "promise", next: null });
    expect(run.changed).toBe(false);
    expect(run.pending).toBeUndefined();
    // 一覧には、無視していない指摘（違和感、退屈、分かりにくい）の数と、最後に読んだ場所
    const [summary] = r.state().runs;
    expect(summary).toMatchObject({ id: run.id, status: "done", pages: 6, findings: 1, last: { file: "start", line: 23 }, agent: { name: "Claude Code", label: "Opus" } });
    expect(r.state().running).toBeNull();
  });

  it("実行中は、渡して答えを待っている区切り（ページの範囲、行の範囲、選択肢の場所）を見せる", async () => {
    let release!: () => void;
    const gate = new Promise<void>((done) => (release = done));
    const f = fake(async (prompt, n) => {
      if (n === 1) await gate;
      return reader(prompt, n, undefined);
    });
    const r = new PlaytestRunner(root, f.host);
    const started = await r.start(START_OPTIONS);
    if (!started.started) throw new Error("始まりませんでした");
    // 二つ目は始めない
    expect(await r.start(START_OPTIONS)).toEqual({ started: false, reason: "busy" });
    await vi_waitFor(() => f.asked.length === 1);
    const live = await r.view(started.id);
    expect(live.status).toBe("running");
    expect(live.pending).toEqual({ from: 1, to: 2, places: [{ file: "start", from: 2, to: 3 }], choice: { file: "start", line: 4 } });
    expect(r.state()).toMatchObject({ running: started.id, runs: [{ id: started.id, status: "running", pages: 2 }] });
    // 動いている実行は消せない
    expect(() => r.remove(started.id)).toThrow(/動いているテストプレイは消せません/);
    release();
    await r.settled();
    expect((await r.view(started.id)).status).toBe("done");
  });

  it("始める場所を選べ、読む量に上限は無く、長い作品も最後まで読む", async () => {
    const f = fake(reader);
    const long = ["# start", "ハル「はじめ」", "# night", ...Array.from({ length: 40 }, (_, i) => `夜の地の文、その${i + 1}。${"波の音が続いている。".repeat(8)}`), "# promise", "ユイカ「また来ます」"];
    f.files.set("start", long.join("\n"));
    const r = new PlaytestRunner(root, f.host);
    const run = await runOnce(r, { start: "start#night" });
    expect(run.status).toBe("done");
    expect(run.entry).toBe(false);
    expect(run.start).toBe("start#night");
    // night の 40 ページと promise の 1 ページを、区切りに分けて全部読む
    expect(run.pages).toHaveLength(41);
    expect(run.pages.at(-1)).toMatchObject({ line: 45, text: "「また来ます」" });
    expect(run.turns.length).toBeGreaterThan(1);
    expect(run.upto).toEqual({ scene: "promise", next: null });
    expect(run.loop).toBeUndefined();
    expect(f.asked.at(-1)).toContain("ここでゲームが終わりました");
  });

  it("新しい行が出ないまま同じ所を繰り返したら、繰り返しで中止として、繰り返していた所を残す", async () => {
    const f = fake(reader);
    f.files.set("start", ["# start", "ハル「はじめ」", "# again", "ハル「また同じ夜だ」", "@jump #again"].join("\n"));
    const r = new PlaytestRunner(root, f.host, { idle: 5 });
    const run = await runOnce(r);
    expect(run.status).toBe("loop");
    // 新しい行は 2 行と 4 行だけ。4 行を新しい行なしで 5 回続けて読んだところで止める
    expect(run.pages.map((p) => p.line)).toEqual([2, 4, 4, 4, 4, 4, 4]);
    expect(run.loop).toEqual({ file: "start", line: 4 });
    expect(run.upto).toEqual({ scene: "again", next: null });
    expect(r.state().runs[0]).toMatchObject({ status: "loop", loop: { file: "start", line: 4 } });
    // 感想は聞く（物語はまだ続く）
    expect(f.asked.at(-1)).toContain("物語はまだ続きます");
    expect(run.final).not.toBeNull();
  });

  it("ページを出さない命令が続いても、命令の数の上限まで進んでも、繰り返しで中止にする", async () => {
    const spin = fake(reader);
    spin.files.set("start", ["# start", "ハル「はじめ」", "# spin", "@jump #spin"].join("\n"));
    const quiet = await runOnce(new PlaytestRunner(root, spin.host, { steps: 50 }));
    expect(quiet.status).toBe("loop");
    expect(quiet.pages.map((p) => p.line)).toEqual([2]);
    expect(quiet.loop?.file).toBe("start");
    expect([3, 4]).toContain(quiet.loop?.line);

    const busy = fake(reader);
    const many = await runOnce(new PlaytestRunner(join(root, "steps"), busy.host, { maxSteps: 12 }));
    expect(many.status).toBe("loop");
    expect(many.loop?.file).toBe("start");
    expect(many.pages.length).toBeLessThan(6);
  });

  it("作品が自分で止まったとき（表示する選択肢が無い）は、その先を読めないので最後までとする", async () => {
    const f = fake(reader);
    f.files.set("start", ["# start", "ハル「鍵がかかっている」", "@choice", "- 鍵を使う -> #door if=(false)", "# door", "ユイカ「開いた」"].join("\n"));
    const run = await runOnce(new PlaytestRunner(root, f.host));
    expect(run.status).toBe("done");
    expect(run.pages.map((p) => p.line)).toEqual([2]);
    expect(run.loop).toBeUndefined();
  });

  it("読者の答えから選択肢が選べなければ一度聞き直し、それでも選べなければ選べる先頭で進める", async () => {
    const f = fake(async (prompt) => {
      if (isFinal(prompt)) return json({ reactions: [], interest: 2, overall: "ふつう", best: null, worst: null, recommend: 2 });
      if (isChoice(prompt) || prompt.includes("選べる選択肢の番号は")) return json({ reactions: [], interest: 2 });
      return json({ reactions: [], interest: 2 });
    });
    const r = new PlaytestRunner(root, f.host);
    const run = await runOnce(r);
    expect(run.status).toBe("done");
    expect(run.choices[0]).toMatchObject({ picked: 0, reason: "", fallback: true });
    expect(f.asked.filter((p) => p.includes("選べる選択肢の番号は")).length).toBe(2);
    // 先頭（手伝う）で進んだ
    expect(run.pages.map((p) => p.line)).toContain(9);
  });

  it("止めたときは中止として、それまでに届いた反応を残す", async () => {
    let r!: PlaytestRunner;
    const f = fake(async (prompt, n, signal) => {
      if (n === 1) return reader(prompt, n, undefined);
      // 二つ目の問い合わせの途中で止める
      r.cancel();
      await new Promise<void>((done) => (signal?.aborted ? done() : signal?.addEventListener("abort", () => done())));
      return { text: "", reason: "cancelled" };
    });
    r = new PlaytestRunner(root, f.host);
    const run = await runOnce(r);
    expect(run.status).toBe("cancelled");
    expect(run.reactions.map((x) => x.kind)).toEqual(["odd", "guess"]);
    expect(run.final).toBeNull();
    expect(f.closed.n).toBe(1);
  });

  it("読者の答えが頼み直しても届かなければ失敗として理由を残し、時間の上限を越えたときは印を付ける", async () => {
    const f = fake(async (prompt, n) => (n === 1 ? reader(prompt, n, undefined) : { text: "", reason: "failed", error: "接続が切れました" }));
    const r = new PlaytestRunner(root, f.host, { retries: 2, retryWait: 1 });
    const failed = await runOnce(r);
    expect(failed).toMatchObject({ status: "failed", error: "接続が切れました" });
    expect(failed.timeout).toBeUndefined();
    expect(failed.reactions).toHaveLength(2);
    // 最初の答えのあと、一回頼んで二回頼み直した（一回目は同じ会話で、二回目は新しい会話で）
    expect(f.asked).toHaveLength(4);
    expect(f.sessions.map((x) => x.length)).toEqual([3, 1]);

    const slow = fake(async (_prompt, _n, signal) => {
      await new Promise<void>((done) => (signal?.aborted ? done() : signal?.addEventListener("abort", () => done())));
      return { text: "", reason: "cancelled" };
    });
    const r2 = new PlaytestRunner(join(root, "slow"), slow.host, { turn: 20, retries: 1, retryWait: 1 });
    const timedOut = await runOnce(r2);
    expect(timedOut).toMatchObject({ status: "failed", timeout: true });
    expect(slow.asked).toHaveLength(2);
  });

  it("読者が答えず、エージェントの誤りの文が届き続けたら、先頭を選び続けずに失敗として止め、ログインが要るときはそう知らせる", async () => {
    // ログインが切れたとき、Claude Code は誤りの文を答えとして返す（選択肢を選ばず、反応も無い）
    const auth = fake(async () => ({ text: "Failed to authenticate: OAuth session expired and could not be refreshed", reason: "done" }));
    const r = new PlaytestRunner(root, auth.host, { retries: 2, retryWait: 1 });
    const run = await runOnce(r);
    expect(run.status).toBe("failed");
    expect(run.error).toContain("ログイン");
    expect(run.choices).toHaveLength(0);
    expect(auth.asked).toHaveLength(1);

    // エージェントが失敗として返したログインの誤りも、頼み直さずに止める
    const refused = fake(async () => ({ text: "", reason: "failed", error: "Invalid API key · Please run /login" }));
    const r2 = new PlaytestRunner(join(root, "refused"), refused.host, { retries: 2, retryWait: 1 });
    const run2 = await runOnce(r2);
    expect(run2).toMatchObject({ status: "failed" });
    expect(run2.error).toContain("ログイン");
    expect(refused.asked).toHaveLength(1);

    const subscription = fake(async () => ({ text: "", reason: "failed", error: "Claude Code can't use your Claude subscription" }));
    const blocked = await runOnce(new PlaytestRunner(join(root, "subscription"), subscription.host, { retries: 2, retryWait: 1 }));
    expect(blocked).toMatchObject({ status: "failed", choices: [] });
    expect(blocked.error).toContain("サブスクリプション");
    expect(subscription.asked).toHaveLength(1);

    // レート制限・利用上限エラーもリトライや新規セッション再接続をせず 1 回で即座に止める
    const rateLimited = fake(async () => ({ text: "", reason: "failed", error: "HTTP 429" }));
    const limitedRun = await runOnce(new PlaytestRunner(join(root, "ratelimit"), rateLimited.host, { retries: 3, retryWait: 1 }));
    expect(limitedRun).toMatchObject({ status: "failed", choices: [] });
    expect(limitedRun.error).toContain("レート制限");
    expect(rateLimited.asked).toHaveLength(1);

    const offline = fake(async () => ({ text: "", reason: "failed", error: "connection reset" }));
    const capped = await runOnce(new PlaytestRunner(join(root, "capped"), offline.host, { maxAsks: 1, retries: 3, retryWait: 1 }));
    expect(capped.error).toContain("上限");
    expect(offline.asked).toHaveLength(1);
    expect(offline.opened).toHaveLength(1);

    const quotaText = fake(async () => ({ text: "You've hit your usage limit. Resets at 9pm.", reason: "done" }));
    const quotaRun = await runOnce(new PlaytestRunner(join(root, "quotatext"), quotaText.host, { retries: 3, retryWait: 1 }));
    expect(quotaRun).toMatchObject({ status: "failed", choices: [] });
    expect(quotaRun.error).toContain("レート制限");
    expect(quotaText.asked).toHaveLength(1);

    // JSON でない答えが続いたら、三回で止める（答えの頭を理由に残す）
    const garbled = fake(async () => ({ text: "すみません、うまく読めませんでした。", reason: "done" }));
    const r3 = new PlaytestRunner(join(root, "garbled"), garbled.host);
    const run3 = await runOnce(r3);
    expect(run3.status).toBe("failed");
    expect(run3.error).toContain("3 回続けて読めませんでした");
    expect(run3.error).toContain("うまく読めませんでした");
    // 最初の選択肢は、聞き直しても読めずに先頭で一度進むが、その次の読めない答えで止まる
    expect(run3.choices.filter((c) => c.fallback).length).toBeLessThanOrEqual(1);
    expect(garbled.asked).toHaveLength(3);
  });

  it("答えが流れはじめてから止まったら、待ち切らずに見切り、同じ会話で頼み直して最後まで読む", async () => {
    const f = fake(async (prompt, n, signal, opts) => {
      if (n !== 2) return reader(prompt, n, undefined);
      // 二つ目の問い合わせは、字が少し届いたところで止まる（止められるまで返らない）
      opts?.onDelta?.('{"reactions":[{"page":');
      opts?.onProgress?.();
      await new Promise<void>((done) => (signal?.aborted ? done() : signal?.addEventListener("abort", () => done())));
      return { text: "", reason: "cancelled" };
    });
    const r = new PlaytestRunner(root, f.host, { stall: 30, turn: 60_000, retryWait: 1 });
    const t0 = Date.now();
    const run = await runOnce(r);
    expect(run.status).toBe("done");
    // 時間の上限（1 分）を待たずに頼み直した
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect(f.asked[2]).toContain("通信が途切れて届きませんでした");
    // 同じ会話のまま
    expect(f.opened).toHaveLength(1);
    expect(run.final?.overall).toBe("静かな別れの話で、最後の灯りが良かった");
  });

  it("止めても応えない会話は閉じ、新しい会話に、読んだページを付けて頼み直す", async () => {
    const f = fake(async (prompt, n) => {
      // 二つ目の問い合わせは、止めても返らない（エージェントが固まった）
      if (n === 2) return new Promise<never>(() => undefined);
      return reader(prompt, n, undefined);
    });
    const r = new PlaytestRunner(root, f.host, { turn: 20, grace: 20, retryWait: 1 });
    const run = await runOnce(r);
    expect(run.status).toBe("done");
    expect(f.opened).toHaveLength(2);
    expect(f.closed.n).toBe(2);
    // 新しい会話のはじめの頼みに、前の会話が途切れたことと、そこまでに読んだページ（最初の区切り）が付く
    const first = f.sessions[1]![0]!;
    expect(first).toContain("前の会話が途切れたので");
    expect(first).toContain("［1］");
    expect(first).toContain("ここまでに読んだページです");
  });

  it("エージェントを開けなければ、読まずに失敗として残す", async () => {
    const f = fake(reader, {
      openConsult: async () => {
        throw new Error("エージェント claude が見つかりません");
      },
    });
    const r = new PlaytestRunner(root, f.host);
    const run = await runOnce(r);
    expect(run).toMatchObject({ status: "failed", error: "エージェント claude が見つかりません", pages: [] });
  });
});

/** 会話の引き継ぎを確かめる作品（背景、二つ続く選択肢、背景の変わる夜）。 */
const HANDOFF = [
  "# start", // 1
  "@bg cape.png", // 2
  "ハル「今夜で最後だ」", // 3
  "ユイカ「知っています」", // 4
  "鐘がひとつ鳴った。", // 5
  "@choice", // 6
  "- 手伝う -> #help", // 7
  "- 見ている -> #help", // 8
  "@end", // 9
  "# help", // 10
  "@choice", // 11
  "- 階段をのぼる -> #night", // 12
  "- 下で待つ -> #night", // 13
  "@end", // 14
  "# night", // 15
  "@bg night.png", // 16
  "ハル「灯りをつけよう」", // 17
  "光の帯が海をなでる。", // 18
  "ユイカ「きれい」", // 19
  "# promise", // 20
  "ユイカ「また来ます」", // 21
];

/** 記録の続きから再開した会話の、はじめの頼みの頭。 */
const RESUMED = "前に読んだ所の続きから、新しい会話で読みます。\n\n";

/** 区切りを一ページずつにし、どの区切りも新しい会話で読ませる。失敗から再開する流れを見るので、頼み直さない。 */
const HANDOFF_LIMITS = { chunk: 1, talk: 1, retries: 0 };
const isSummary = (p: string) => p.includes("会話が長くなったので");
const SUMMARY = { summary: "灯台の最後の夜に、ハルとユイカが灯りをつける", feeling: "静かで好き", guesses: ["二人は昔会っている"], best: { page: 1, why: "はじまり" }, worst: null };

/** 同じ頼みには同じ答えを返す読者（再開しても、通しで読んだときと同じ記録になる）。読んだ区切りの最後のページに感動する。 */
const steady: Answer = async (prompt) => {
  if (isSummary(prompt)) return json(SUMMARY);
  if (isFinal(prompt)) return json({ reactions: [], interest: 3, overall: "良い夜だった", best: { page: 1, why: "はじまり" }, worst: null, recommend: 3 });
  if (isChoice(prompt)) return json({ reactions: [], interest: 2, choice: { pick: 1, reason: "近くで見たい" } });
  const last = [...prompt.matchAll(/^［(\d+)］/gm)].map((m) => Number(m[1])).at(-1);
  return json({ reactions: last ? [{ page: last, kind: "moved", text: `${last} ページが良い` }] : [], interest: 2 });
};

/** 一度だけ失敗する読者（when に当てはまる最初の頼み）。 */
function failingOnce(when: (prompt: string) => boolean): Answer {
  let failed = false;
  return async (prompt, n, signal) => {
    if (!failed && when(prompt)) {
      failed = true;
      return { text: "", reason: "failed", error: "接続が切れました" };
    }
    return steady(prompt, n, signal);
  };
}

/** 記録の中身（鍵、時間、実行ごとのものを除く。通しで読んだ記録と、再開した記録を比べる）。 */
function contents(run: Awaited<ReturnType<PlaytestRunner["view"]>>) {
  return {
    status: run.status,
    pages: run.pages.map((p) => [p.n, p.line, p.speaker, p.text]),
    reactions: run.reactions.map((x) => [x.page, x.kind, x.text, x.line, x.source]),
    choices: run.choices,
    turns: run.turns,
    handoffs: run.handoffs,
    final: run.final,
  };
}

/** 通しで読んだ記録と、会話ごとの頼み。 */
async function straight() {
  const f = fake(steady);
  f.files.set("start", HANDOFF.join("\n"));
  const run = await runOnce(new PlaytestRunner(join(root, "straight"), f.host, HANDOFF_LIMITS));
  return { run, sessions: f.sessions };
}

describe("会話の引き継ぎと再開", () => {
  it("会話が長くなったら、AI が書いたあらすじと予想を新しい会話のはじめに渡して続け、引き継ぎを記録に残す", async () => {
    const f = fake(steady);
    f.files.set("start", HANDOFF.join("\n"));
    const run = await runOnce(new PlaytestRunner(root, f.host, HANDOFF_LIMITS));
    expect(run.status).toBe("done");
    expect(run.pages.map((p) => p.line)).toEqual([3, 4, 5, 17, 18, 19, 21]);
    // 区切りごとに新しい会話で読ませ、前の会話には、閉じる前にここまでのことを書かせる。開いた会話は全部閉じる
    const handoffs = run.handoffs ?? [];
    expect(f.opened).toHaveLength(handoffs.length + 1);
    expect(f.closed.n).toBe(f.opened.length);
    for (const session of f.sessions.slice(0, -1)) expect(isSummary(session.at(-1)!)).toBe(true);
    expect(f.sessions.at(-1)!.some(isSummary)).toBe(false);
    // 前置き（読者像と答えの形）は、どの会話も同じ
    expect(new Set(f.opened.map((o) => o.instructions)).size).toBe(1);
    // 新しい会話のはじめの頼みに、引き継ぎ（何ページまで読んだか、あらすじ、気持ち、予想、良かった所）を付ける
    const second = f.sessions[1]![0]!;
    expect(second).toMatch(/^これまでの続きです。あなたはこのゲームを 1 ページまで読み/);
    expect(second).toContain(`あらすじ: ${SUMMARY.summary}`);
    expect(second).toContain(`ここまでの気持ち: ${SUMMARY.feeling}`);
    expect(second).toContain("- 二人は昔会っている");
    expect(second).toContain("ここまでで良かったページ: ［1］はじまり");
    // 新しい会話の最初のページには、そのときの舞台の全部を添える（前の会話で伝えた背景も、もう一度）
    expect(second).toContain("［2］ 〔背景 cape〕");
    // 引き継いだ会話で書かせるあらすじは、引き継いだ分も含めて、はじめからまとめ直させる（最初の会話には言わない）
    expect(f.sessions[0]!.at(-1)).not.toContain("前の会話から引き継いだ");
    expect(f.sessions[1]!.at(-1)).toContain("前の会話から引き継いだあらすじと予想も含めて");
    // 引き継ぎの位置（読み終えていたページの数と、そのときの選択肢の数）。選択肢が二つ続く所では、選択肢の前後に分かれる
    expect(handoffs.map((h) => [h.after, h.choices])).toEqual([
      [1, 0],
      [2, 0],
      [3, 1],
      [3, 2],
      [4, 2],
      [5, 2],
    ]);
    expect(handoffs[0]).toEqual({ after: 1, choices: 0, ...SUMMARY });
    // 引き継いでも、反応と選択肢は一つの記録に続けて残す。最後の感想は、最後の会話で聞く
    expect(run.choices.map((c) => [c.after, c.line, c.picked])).toEqual([
      [3, 6, 0],
      [3, 11, 0],
    ]);
    expect(run.reactions.map((x) => x.page)).toEqual([1, 2, 4, 5, 6]);
    expect(isFinal(f.sessions.at(-1)!.at(-1)!)).toBe(true);
    expect(run.final?.overall).toBe("良い夜だった");
    // 最後まで読んだ実行は再開しない
    expect(new PlaytestRunner(root, f.host).state().runs[0]).not.toHaveProperty("resumeFrom");
  });

  it("引き継ぎの答えが JSON でなくても、その文をあらすじとして渡して続ける", async () => {
    const f = fake(async (prompt, n, signal) => (isSummary(prompt) ? { text: "ハルとユイカが灯台にいる。", reason: "done" } : steady(prompt, n, signal)));
    f.files.set("start", HANDOFF.join("\n"));
    const run = await runOnce(new PlaytestRunner(root, f.host, HANDOFF_LIMITS));
    expect(run.status).toBe("done");
    expect(run.handoffs?.[0]).toEqual({ after: 1, choices: 0, summary: "ハルとユイカが灯台にいる。", feeling: "", guesses: [], best: null, worst: null });
    expect(f.sessions[1]![0]).toContain("あらすじ: ハルとユイカが灯台にいる。");
  });

  it("失敗したら、答えの届いた所の次から再開でき、通しで読んだときと同じ記録になる", async () => {
    const whole = await straight();
    // 4 ページ目を渡す頼み（新しい会話のはじめ）で、一度だけ失敗する
    const f = fake(failingOnce((p) => /^［4］/m.test(p)));
    f.files.set("start", HANDOFF.join("\n"));
    const r = new PlaytestRunner(root, f.host, HANDOFF_LIMITS);
    const failed = await runOnce(r);
    expect(failed).toMatchObject({ status: "failed", error: "接続が切れました" });
    expect(failed.handoffs?.map((h) => [h.after, h.choices])).toEqual([
      [1, 0],
      [2, 0],
      [3, 1],
      [3, 2],
    ]);
    // 一覧に再開できるページ（答えの届いた所の次）を出す。記録のほかに控えは残さない
    expect(r.state().runs[0]).toMatchObject({ id: failed.id, status: "failed", resumeFrom: 4 });
    const saved = JSON.parse(readFileSync(join(root, PLAYTESTS_FILE), "utf8")) as { runs: Record<string, unknown>[] };
    expect(saved.runs[0]).not.toHaveProperty("checkpoint");
    // 開き直しても再開できる
    const again = new PlaytestRunner(root, f.host, HANDOFF_LIMITS);
    expect(again.state().runs[0]).toMatchObject({ resumeFrom: 4 });

    const opened = f.sessions.length;
    expect(await again.resume(failed.id)).toEqual({ started: true, id: failed.id });
    await again.settled();
    const resumed = await again.view(failed.id);
    // 記録をなぞるあいだは聞かず、新しい会話のはじめの頼みで、前に読んだ所の続きからと知らせる。そのあとは、通しで読んだときの同じ所の頼みと同じ
    // （引き継ぎ、舞台の全部、4 ページ目）
    const first = f.sessions[opened]![0]!;
    expect(first).toMatch(/^前に読んだ所の続きから、新しい会話で読みます。\n\nこれまでの続きです。あなたはこのゲームを 3 ページまで読み/);
    expect(first).toContain("［4］ 〔背景 night〕");
    expect(whole.sessions.some((session) => `${RESUMED}${session[0]}` === first)).toBe(true);
    expect(contents(resumed)).toEqual(contents(whole.run));
    // 同じ記録のまま（id も、一覧の数も同じ）。最後まで読んだので、もう再開はしない
    expect(again.state().runs.map((x) => x.id)).toEqual([failed.id]);
    expect(again.state().runs[0]).not.toHaveProperty("resumeFrom");
    expect(resumed.status).toBe("done");
  });

  it("選択肢を渡す所で失敗しても、その選択肢から再開でき、通しで読んだときと同じ記録になる", async () => {
    const whole = await straight();
    // 二つ目の選択肢（ページを挟まずに続く）を渡す頼みで、一度だけ失敗する
    const f = fake(failingOnce((p) => isChoice(p) && p.includes("階段をのぼる") && !/^［\d+］/m.test(p)));
    f.files.set("start", HANDOFF.join("\n"));
    const r = new PlaytestRunner(root, f.host, HANDOFF_LIMITS);
    const failed = await runOnce(r);
    expect(failed.status).toBe("failed");
    expect(failed.choices).toHaveLength(1);
    expect(r.state().runs[0]).toMatchObject({ resumeFrom: 4 });
    const opened = f.sessions.length;
    await r.resume(failed.id);
    await r.settled();
    const resumed = await r.view(failed.id);
    // 一つ目の選択肢は記録のとおりに選び、二つ目の選択肢から聞く
    const first = f.sessions[opened]![0]!;
    expect(first).toMatch(/^前に読んだ所の続きから、新しい会話で読みます。\n\nこれまでの続きです。あなたはこのゲームを 3 ページまで読み/);
    expect(isChoice(first)).toBe(true);
    expect(whole.sessions.some((session) => `${RESUMED}${session[0]}` === first)).toBe(true);
    expect(contents(resumed)).toEqual(contents(whole.run));
  });

  it("記録のあとでシナリオを変えても、記録と同じ所へ戻れれば再開し、戻れなければ元の記録のまま断る", async () => {
    const whole = await straight();
    const f = fake(failingOnce((p) => /^［4］/m.test(p)));
    f.files.set("start", HANDOFF.join("\n"));
    const r = new PlaytestRunner(root, f.host, HANDOFF_LIMITS);
    const failed = await runOnce(r);
    const opened = f.sessions.length;
    // 選択肢の数が変わると記録と合わない。エージェントは開かず、記録はそのまま
    const extraChoice = [...HANDOFF];
    extraChoice.splice(6, 0, "- 別の道 -> #a");
    f.files.set("start", extraChoice.join("\n"));
    await expect(r.resume(failed.id)).rejects.toThrow("start.lim 6 行の選択肢から、記録と合いません");
    expect(f.sessions).toHaveLength(opened);
    expect(r.state()).toMatchObject({ running: null, runs: [{ id: failed.id, status: "failed", error: "接続が切れました", resumeFrom: 4 }] });
    expect(await r.view(failed.id)).toMatchObject({ pages: failed.pages, reactions: failed.reactions, choices: failed.choices });
    // 選択肢そのものが無くなると、選択肢まで進めないので断る
    const noChoice = HANDOFF.slice(0, 5);
    f.files.set("start", noChoice.join("\n"));
    await expect(r.resume(failed.id)).rejects.toThrow("start.lim 6 行の選択肢まで進めません");
    // 読んだ行の本文だけを変えたとき: 同じ所へ戻れるので再開する（読み終えたページは、読者が読んだときの本文のまま）
    const reworded = [...HANDOFF];
    reworded[3] = "ユイカ「知っていました」";
    f.files.set("start", reworded.join("\n"));
    await r.resume(failed.id);
    await r.settled();
    const resumed = await r.view(failed.id);
    expect(contents(resumed)).toEqual(contents(whole.run));
    // 前に読んだファイルは、前のハッシュのまま（読んだあとで変えた行の反応を、変わったものとして見せる）
    expect(resumed.changed).toBe(true);
    expect(resumed.stale).toEqual([resumed.reactions.find((x) => x.page === 2)!.id]);
  });

  it("記録のあとで上にコメント行を足して行番号がずれても、選択肢の流れと再開地点が合えば再開できる", async () => {
    const f = fake(failingOnce((p) => /^［4］/m.test(p)));
    f.files.set("start", HANDOFF.join("\n"));
    const r = new PlaytestRunner(root, f.host, HANDOFF_LIMITS);
    const failed = await runOnce(r);
    f.files.set("start", ["// 書き足した行", ...HANDOFF].join("\n"));
    await r.resume(failed.id);
    await r.settled();
    const resumed = await r.view(failed.id);
    expect(resumed.status).toBe("done");
    expect(resumed.pages).toHaveLength(7);
    expect(resumed.pages[3]?.line).toBe(18);
  });

  it("再開した実行は、動いているあいだ元の記録の代わりに出し、先へ進まずに止めたら、読んだ分は元の記録のまま中止にする", async () => {
    const f = fake(failingOnce((p) => /^［4］/m.test(p)));
    f.files.set("start", HANDOFF.join("\n"));
    let r!: PlaytestRunner;
    let gate = false;
    /** 再開した会話の最初の頼みのときの一覧（会話の中で確かめると、失敗が実行の失敗に紛れるので、外で確かめる）。 */
    let seen: ReturnType<PlaytestRunner["state"]> | null = null;
    const base = f.host.openConsult;
    // 再開した会話の最初の頼みで止める
    f.host.openConsult = async (agent, o) => {
      const session = await base(agent, o);
      if (!gate) return session;
      return {
        ...session,
        ask: async (prompt, opts) => {
          seen ??= structuredClone(r.state());
          r.cancel();
          return session.ask(prompt, opts);
        },
      };
    };
    r = new PlaytestRunner(root, f.host, HANDOFF_LIMITS);
    const original = await runOnce(r);
    gate = true;
    await r.resume(original.id);
    await r.settled();
    // 動いているあいだは、元の記録の代わりに、答えの届いた所までに切り詰めた記録を出す（同じ id は一つだけ。渡して答えを待っている 4 ページ目まで）
    expect(original.pages).toHaveLength(5);
    expect(seen).toMatchObject({ running: original.id, runs: [{ id: original.id, status: "running", pages: 4 }] });
    expect(seen!.runs.filter((x) => x.id === original.id)).toHaveLength(1);
    const after = await r.view(original.id);
    // 終わり方は今回のもの（作者が止めたので中止。前の失敗の理由は消す）。読んだ分と再開できる所は元のまま
    expect(original).toMatchObject({ status: "failed", error: "接続が切れました" });
    expect(after.status).toBe("cancelled");
    expect(after).not.toHaveProperty("error");
    expect(after.pages).toEqual(original.pages);
    expect(after.reactions).toEqual(original.reactions);
    expect(after.handoffs).toEqual(original.handoffs);
    expect(r.state().runs[0]).toMatchObject({ status: "cancelled", resumeFrom: 4 });
    // 開き直しても同じ
    expect(new PlaytestRunner(root, f.host).state().runs[0]).toMatchObject({ status: "cancelled", pages: 5, resumeFrom: 4 });
  });

  it("再開してもまた失敗し、先へ進まなかったときは、読んだ分は元のまま、新しい失敗の理由を出す", async () => {
    let opens = 0;
    const f = fake(failingOnce((p) => /^［4］/m.test(p)), {});
    f.files.set("start", HANDOFF.join("\n"));
    const base = f.host.openConsult;
    f.host.openConsult = async (agent, o) => {
      // 再開したときは、エージェントを開けない
      if (++opens > 5) throw new Error("エージェント claude が見つかりません");
      return base(agent, o);
    };
    const r = new PlaytestRunner(root, f.host, HANDOFF_LIMITS);
    const original = await runOnce(r);
    expect(opens).toBe(5);
    await r.resume(original.id);
    await r.settled();
    const after = await r.view(original.id);
    expect(after).toMatchObject({ status: "failed", error: "エージェント claude が見つかりません" });
    expect(after.pages).toEqual(original.pages);
    expect(r.state().runs[0]).toMatchObject({ resumeFrom: 4 });
  });

  it("再開できないもの（最後まで、答えが一つも届く前の失敗、無い記録、ほかが動いているとき）は断る", async () => {
    const f = fake(failingOnce((p) => /^［4］/m.test(p)));
    f.files.set("start", HANDOFF.join("\n"));
    const r = new PlaytestRunner(root, f.host, HANDOFF_LIMITS);
    const failed = await runOnce(r);
    // エンディングで終えた最後までの記録（エンディングを通らずに終えたものは、選択肢から再開できる）
    f.files.set("start", [...HANDOFF, "@title-screen ending=good"].join("\n"));
    const done = await runOnce(r);
    await expect(r.resume(done.id)).rejects.toThrow(/再開できる所がありません/);
    await expect(r.resume("nothing")).rejects.toThrow(/記録はありません/);
    // 答えが一つも届く前に失敗した実行は、再実行と同じなので、再実行だけ
    const early = fake(async () => ({ text: "", reason: "failed", error: "接続が切れました" }));
    early.files.set("start", HANDOFF.join("\n"));
    const r2 = new PlaytestRunner(join(root, "early"), early.host, HANDOFF_LIMITS);
    const first = await runOnce(r2);
    expect(r2.state().runs[0]).not.toHaveProperty("resumeFrom");
    await expect(r2.resume(first.id)).rejects.toThrow(/再開できる所がありません/);
    // ほかが動いていれば始めない
    let release!: () => void;
    const hold = new Promise<void>((done) => (release = done));
    const slow = fake(async (prompt, n, signal) => {
      await hold;
      return steady(prompt, n, signal);
    });
    slow.files.set("start", HANDOFF.join("\n"));
    const busy = new PlaytestRunner(root, slow.host, HANDOFF_LIMITS);
    const started = await busy.start(START_OPTIONS);
    expect(await busy.resume(failed.id)).toEqual({ started: false, reason: "busy" });
    release();
    await busy.settled();
    if (!started.started) throw new Error("始まりませんでした");
  });
});

/** バッドエンドからのやり直しを確かめる作品（森と海はバッドエンド、丘は最後まで）。 */
const BAD = [
  "# start", // 1
  "ハル「どちらへ行く？」", // 2
  "@choice", // 3
  "- 森へ -> #forest", // 4
  "- 海へ -> #sea", // 5
  "- 丘へ -> #hill", // 6
  "@end", // 7
  "# forest", // 8
  "ユイカ「暗くて道が分からない」", // 9
  '@title-screen ending=bad title="迷子"', // 10
  "# sea", // 11
  "ユイカ「波が高い」", // 12
  '@title-screen ending=bad title="高波"', // 13
  "# hill", // 14
  "ユイカ「星が見える」", // 15
  '@title-screen ending=good title="星空"', // 16
];

/** 選択肢ではいつも 1 番を選ぼうとし、選べないと言われたら、選べる最初の番号を選ぶ読者。 */
const stubborn: Answer = async (prompt) => {
  if (isFinal(prompt)) return json({ reactions: [], interest: 2, overall: "三度目で星を見た", best: null, worst: null, recommend: 2 });
  const again = /選べる選択肢の番号は (\d+)/.exec(prompt);
  if (again) return json({ reactions: [], interest: 2, choice: { pick: Number(again[1]), reason: "選べるもの" } });
  if (isChoice(prompt)) return json({ reactions: [], interest: 2, choice: { pick: 1, reason: "森が気になる" } });
  return json({ reactions: [], interest: 2 });
};

describe("バッドエンドからのやり直し", () => {
  it("バッドエンドになったら選択肢に戻り、前に選んだものを除いて選び直し、やり直しと結末を記録に残す", async () => {
    const f = fake(stubborn);
    f.files.set("start", BAD.join("\n"));
    const r = new PlaytestRunner(root, f.host);
    const run = await runOnce(r);
    expect(run.status).toBe("done");
    // バッドエンドまでのページも、戻ったあとのページも、読んだ順に続けて残す
    expect(run.pages.map((p) => [p.n, p.line])).toEqual([
      [1, 2],
      [2, 9],
      [3, 12],
      [4, 15],
    ]);
    // 戻った選択肢では、前に選んだものに印を付け、バッドエンドになったことを知らせる（バッドエンドまでの残りのページと一緒に）
    const back = f.asked.filter(isChoice)[1]!;
    expect(back).toContain("［2］");
    expect(back).toContain("ここでバッドエンド（迷子）になりました。選択肢に戻って、やり直します。");
    expect(back).toContain("1. 森へ（前に選んだ）\n2. 海へ\n3. 丘へ");
    // 前に選んだものを選んだら、選べる番号を示して頼み直す
    expect(f.asked).toContain("選べる選択肢の番号は 2、3 です。もう一度、JSON で答えてください。");
    expect(f.asked).toContain("選べる選択肢の番号は 3 です。もう一度、JSON で答えてください。");
    expect(run.choices.map((c) => [c.after, c.line, c.picked])).toEqual([
      [1, 3, 0],
      [2, 3, 1],
      [3, 3, 2],
    ]);
    expect(run.retries).toEqual([
      { after: 2, choices: 1, ending: { kind: "bad", title: "迷子", bad: true }, at: { file: "start", line: 10 }, back: 0 },
      { after: 3, choices: 2, ending: { kind: "bad", title: "高波", bad: true }, at: { file: "start", line: 13 }, back: 1 },
    ]);
    // 最後はバッドエンドでない結末で、ふつうに感想を聞く
    expect(f.asked.at(-1)).toContain("ここでゲームが終わりました。");
    expect(run.ending).toEqual({ kind: "good", title: "星空" });
    expect(r.state().runs[0]).toMatchObject({ status: "done", ending: { kind: "good", title: "星空" } });
    expect(r.state().runs[0]).not.toHaveProperty("resumeFrom");
    expect(r.state().runs[0]).not.toHaveProperty("resumeChoice");
    // 開き直しても同じ
    const again = await new PlaytestRunner(root, f.host).view(run.id);
    expect(again.retries).toEqual(run.retries);
    expect(again.ending).toEqual(run.ending);
  });

  it("戻れる選択肢が尽きたら、そのバッドエンドで終え、バッドエンドとして感想を聞く（作品が足した避けるエンディングも）", async () => {
    const f = fake(stubborn, { avoidEndings: async () => ["星空"] });
    f.files.set("start", BAD.join("\n"));
    const r = new PlaytestRunner(root, f.host);
    const run = await runOnce(r);
    expect(run.status).toBe("done");
    expect(run.retries?.map((x) => x.ending.title)).toEqual(["迷子", "高波"]);
    expect(f.asked.at(-1)).toContain("ここでバッドエンド（星空）になり、ゲームが終わりました。");
    expect(run.ending).toEqual({ kind: "good", title: "星空", bad: true });
    expect(run.final?.overall).toBe("三度目で星を見た");
  });

  it("どれを選んでも同じ所へ進む選択肢には戻らず、その前の選択肢から選び直す", async () => {
    const f = fake(stubborn);
    const same = [...BAD];
    // 森の中に、どれを選んでも迷う分かれ道を置く
    same.splice(9, 0, "@choice", "- 右 -> #lost", "- 左 -> #lost", "@end", "# lost");
    f.files.set("start", same.join("\n"));
    const run = await runOnce(new PlaytestRunner(root, f.host));
    expect(run.choices.map((c) => [c.line, c.options[c.picked]])).toEqual([
      [3, "森へ"],
      [10, "右"],
      [3, "海へ"],
      [3, "丘へ"],
    ]);
    expect(run.retries?.map((x) => x.back)).toEqual([0, 2]);
  });

  it("外れの選択肢がどれも同じバッドエンドの場面に着いても（新しい行を読まなくても）、残りの選択肢を試す", async () => {
    const f = fake(stubborn);
    f.files.set(
      "start",
      [
        "# start",
        "ハル「どちらへ行く？」",
        "@choice", // 3
        "- 森へ -> #dead",
        "- 海へ -> #dead",
        "- 丘へ -> #hill",
        "@end",
        "# dead",
        "ユイカ「道が分からない」",
        '@title-screen ending=bad title="迷子"', // 10
        "# hill",
        "ユイカ「星が見える」",
        '@title-screen ending=good title="星空"',
      ].join("\n"),
    );
    const run = await runOnce(new PlaytestRunner(root, f.host));
    expect(run.status).toBe("done");
    expect(run.choices.map((c) => [c.line, c.options[c.picked]])).toEqual([
      [3, "森へ"],
      [3, "海へ"],
      [3, "丘へ"],
    ]);
    expect(run.retries?.map((x) => [x.back, x.ending.title, x.at?.line])).toEqual([
      [0, "迷子", 10],
      [1, "迷子", 10],
    ]);
    expect(run.ending).toEqual({ kind: "good", title: "星空" });
  });

  it("失敗したら、やり直しもなぞって再開し、通しで読んだときと同じ記録になる", async () => {
    const whole = fake(stubborn);
    whole.files.set("start", BAD.join("\n"));
    const straightRun = await runOnce(new PlaytestRunner(join(root, "straight"), whole.host));
    // 二度目のバッドエンドのあとの選択肢で、一度だけ失敗する
    let failed = false;
    const f = fake(async (prompt, n, signal) => {
      if (!failed && prompt.includes("バッドエンド（高波）")) {
        failed = true;
        return { text: "", reason: "failed", error: "接続が切れました" };
      }
      return stubborn(prompt, n, signal);
    });
    f.files.set("start", BAD.join("\n"));
    const r = new PlaytestRunner(root, f.host, { retries: 0 });
    const broken = await runOnce(r);
    expect(broken).toMatchObject({ status: "failed", retries: [{ back: 0 }, { back: 1 }] });
    expect(r.state().runs[0]).toMatchObject({ resumeFrom: 3 });
    const opened = f.sessions.length;
    await r.resume(broken.id);
    await r.settled();
    const resumed = await r.view(broken.id);
    // 最初のやり直しまでは記録のとおりに進め、二度目のバッドエンドから聞く
    const first = f.sessions[opened]![0]!;
    expect(first.startsWith(RESUMED)).toBe(true);
    expect(first).toContain("ここまでに読んだページです（反応はもう答えてあります）。");
    expect(first).toContain("［3］");
    expect(first).toContain("ここでバッドエンド（高波）になりました。");
    expect(first).toContain("1. 森へ（前に選んだ）\n2. 海へ（前に選んだ）\n3. 丘へ");
    expect({ ...contents(resumed), retries: resumed.retries, ending: resumed.ending }).toEqual({ ...contents(straightRun), retries: straightRun.retries, ending: straightRun.ending });
  });

  it("結末を記録しなかった前の版の最後までの記録は、バッドエンドなら選択肢から続け、そうでなければ聞かずに結末だけを残す", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(root, ".liminalia"), { recursive: true });
    const f = fake(stubborn);
    f.files.set("start", BAD.join("\n"));
    const base = { at: "2026-12-03T00:00:00Z", start: "start", entry: true, persona: "p", personaKind: "casual", agent: { id: "claude", name: "Claude Code" }, status: "done", ms: 10, reactions: [], hashes: {} };
    const page = (n: number, line: number, speaker: string, text: string) => ({ n, file: "start", line, speaker, text });
    const lost = { ...base, id: "lost1", pages: [page(1, 2, "ハル", "「どちらへ行く？」"), page(2, 9, "ユイカ", "「暗くて道が分からない」")], choices: [{ after: 1, file: "start", line: 3, options: ["森へ", "海へ", "丘へ"], picked: 0, reason: "森が気になる" }], turns: [{ from: 1, to: 1, interest: 2 }, { from: 2, to: 2, interest: 2 }], final: { overall: "迷子で終わった", best: null, worst: null, recommend: 1 } };
    const stars = { ...base, id: "stars1", pages: [page(1, 2, "ハル", "「どちらへ行く？」"), page(2, 15, "ユイカ", "「星が見える」")], choices: [{ after: 1, file: "start", line: 3, options: ["森へ", "海へ", "丘へ"], picked: 2, reason: "星を見たい" }], turns: [{ from: 1, to: 1, interest: 2 }, { from: 2, to: 2, interest: 3 }], final: { overall: "星がきれいだった", best: null, worst: null, recommend: 3 } };
    writeFileSync(join(root, PLAYTESTS_FILE), JSON.stringify({ runs: [lost, stars], ignored: [] }));
    const r = new PlaytestRunner(root, f.host);
    expect(r.state().runs.map((x) => [x.id, x.resumeChoice, x.resumeFrom])).toEqual([
      ["lost1", true, undefined],
      ["stars1", true, undefined],
    ]);
    // バッドエンドの記録は、記録のとおりにそこまで進め、選択肢に戻って聞く
    expect(await r.resume("lost1")).toEqual({ started: true, id: "lost1" });
    await r.settled();
    const resumed = await r.view("lost1");
    const first = f.sessions[0]![0]!;
    expect(first.startsWith(RESUMED)).toBe(true);
    expect(first).toContain("ここでバッドエンド（迷子）になりました。選択肢に戻って、やり直します。");
    expect(resumed.pages.map((p) => p.line)).toEqual([2, 9, 12, 15]);
    expect(resumed.retries?.map((x) => [x.after, x.choices, x.back, x.ending.title])).toEqual([
      [2, 1, 0, "迷子"],
      [3, 2, 1, "高波"],
    ]);
    expect(resumed).toMatchObject({ status: "done", ending: { kind: "good", title: "星空" }, final: { overall: "三度目で星を見た" } });
    // バッドエンドでない記録は、なぞって同じ終わりに着くだけなので、聞かずに結末だけを残す（感想は元のまま）
    const asked = f.asked.length;
    expect(await r.resume("stars1")).toEqual({ started: true, id: "stars1", ended: true });
    await r.settled();
    expect(f.asked).toHaveLength(asked);
    expect(await r.view("stars1")).toMatchObject({ status: "done", ending: { kind: "good", title: "星空" }, final: { overall: "星がきれいだった" } });
    expect(r.state().runs.find((x) => x.id === "stars1")).not.toHaveProperty("resumeChoice");
  });

  it("早い選択肢で立てた旗であとからバッドエンドへ分かれたら、間の選択肢を飛ばして、その選択肢へ戻る", async () => {
    const FLAG = [
      "# start", // 1
      "ハル「鍵を預ける？」", // 2
      "@choice", // 3
      "- 預ける -> #give", // 4
      "- 預けない -> #keep", // 5
      "@end", // 6
      "# give", // 7
      "@set game.lost = 1", // 8
      "ユイカ「預けた」", // 9
      "@jump #mid", // 10
      "# keep", // 11
      "ユイカ「持っておく」", // 12
      "@jump #mid", // 13
      "# mid", // 14
      "ハル「どの道で帰る？」", // 15
      "@choice", // 16
      "- 右 -> #right", // 17
      "- 左 -> #left", // 18
      "@end", // 19
      "# right", // 20
      "ユイカ「右の道」", // 21
      "@jump #road", // 22
      "# left", // 23
      "ユイカ「左の道」", // 24
      "@jump #road", // 25
      "# road", // 26
      "ハル「門に着いた」", // 27
      "@if game.lost == 1", // 28
      "@jump #locked", // 29
      "@end", // 30
      "@jump #home", // 31
      "# locked", // 32
      "ユイカ「鍵が無い」", // 33
      '@title-screen ending=bad title="締め出し"', // 34
      "# home", // 35
      "ユイカ「ただいま」", // 36
      '@title-screen ending=good title="帰宅"', // 37
    ].join("\n");
    const storyMap = async () => buildStoryMap({ scripts: new Map([["start", { script: parse(FLAG, "start"), text: FLAG }]]), registry: createRegistry(CORE_COMMANDS), entry: "start", hooks: new Map(), data: () => undefined });
    // 地図があれば、旗を立てた最初の選択肢へまっすぐ戻る（道の選択肢は試さない）
    const f = fake(stubborn, { storyMap });
    f.files.set("start", FLAG);
    const run = await runOnce(new PlaytestRunner(root, f.host));
    expect(run.retries?.map((x) => [x.back, x.ending.title])).toEqual([[0, "締め出し"]]);
    expect(run).toMatchObject({ status: "done", ending: { kind: "good", title: "帰宅" } });
    // 地図が無ければ、いままでどおり一番新しい選択肢から試す
    const plain = fake(stubborn);
    plain.files.set("start", FLAG);
    const before = await runOnce(new PlaytestRunner(join(root, "plain"), plain.host));
    expect(before.retries?.map((x) => x.back)).toEqual([1, 0]);
  });

  it("戻した選択肢の先で誤答の問いが出直しても、出直した問いへ戻り続けず、前の選択肢へ下がる", async () => {
    const RIDDLE = [
      "# start", // 1
      "ハル「鍵を預ける？」", // 2
      "@choice", // 3
      "- 預ける -> #give", // 4
      "- 預けない -> #q", // 5
      "@end", // 6
      "# give", // 7
      "@set game.key = 1", // 8
      "@jump #q", // 9
      "# q", // 10
      "ハル「門の合言葉は？」", // 11
      "@choice", // 12
      "- 月 -> #miss", // 13
      "- 星 -> #after", // 14
      "@end", // 15
      "# miss", // 16
      "ユイカ「違うみたい」", // 17
      "@jump #q", // 18
      "# after", // 19
      "@if game.key == 1", // 20
      "@jump #drop", // 21
      "@end", // 22
      "@jump #road", // 23
      "# drop", // 24
      "@set game.lost = 1", // 25
      "@jump #road", // 26
      "# road", // 27
      "ハル「門に着いた」", // 28
      "@if game.lost == 1", // 29
      "@jump #locked", // 30
      "@end", // 31
      "@jump #home", // 32
      "# locked", // 33
      "ユイカ「鍵が無い」", // 34
      '@title-screen ending=bad title="締め出し"', // 35
      "# home", // 36
      "ユイカ「ただいま」", // 37
      '@title-screen ending=good title="帰宅"', // 38
    ].join("\n");
    const storyMap = async () => buildStoryMap({ scripts: new Map([["start", { script: parse(RIDDLE, "start"), text: RIDDLE }]]), registry: createRegistry(CORE_COMMANDS), entry: "start", hooks: new Map(), data: () => undefined });
    // 合言葉は、聞かれるたびに月と星を交互に答える（星のあとに戻ると、まず月を答えて問いが出直す）
    let turn = 0;
    const alternate: Answer = async (prompt, ...rest) => {
      if (isChoice(prompt) && prompt.includes("合言葉")) return json({ reactions: [], interest: 2, choice: { pick: 1 + (turn++ % 2), reason: "交互" } });
      return stubborn(prompt, ...rest);
    };
    const f = fake(alternate, { storyMap });
    f.files.set("start", RIDDLE);
    const run = await runOnce(new PlaytestRunner(root, f.host));
    expect(run).toMatchObject({ status: "done", ending: { kind: "good", title: "帰宅" } });
    // 出直した問いへは戻らず、合言葉の最初の問い、鍵の選択肢と下がる
    expect(run.retries?.length).toBeLessThanOrEqual(3);
    expect(run.retries?.at(-1)?.back).toBe(0);
  });

  it("選んだ旗を別の場面で別の旗に移してから分かれても、旗をさかのぼって、間の選択肢を飛ばして戻る", async () => {
    const steps = (n: number) => [`# u${n}`, `ハル「寄り道${n}」`, "@choice", `- 寄る -> #y${n}`, `- 寄らない -> #u${n + 1}`, "@end", `# y${n}`, `ユイカ「寄った${n}」`, `@jump #u${n + 1}`];
    const PUZZLE = [
      "# start",
      "ハル「誰を調べる？」",
      "@choice",
      "- 杏子 -> #a",
      "- 唯 -> #b",
      "- 蛍 -> #c",
      "@end",
      "# a",
      "@set game.pick = 3",
      "@jump #u1",
      "# b",
      "@set game.pick = 1",
      "@jump #u1",
      "# c",
      "@set game.pick = 4",
      "@jump #u1",
      ...steps(1),
      ...steps(2),
      ...steps(3),
      "# u4",
      "@if game.pick == 1",
      "@jump #visited",
      "@end",
      "@jump #check",
      "# visited",
      "ユイカ「話を聞いた」",
      "@set game.pick = 2",
      "@jump #check",
      "# check",
      "@if game.pick == 2",
      "@jump #fin",
      "@end",
      "@set game.fail = 1",
      "@jump #fin",
      "# fin",
      "ハル「答え合わせ」",
      "@if game.fail == 1",
      "@jump #bad",
      "@end",
      "@jump #good",
      "# bad",
      "ユイカ「見当違い」",
      '@title-screen ending=bad title="迷宮入り"',
      "# good",
      "ユイカ「解けた」",
      '@title-screen ending=good title="解決"',
    ].join("\n");
    const storyMap = async () => buildStoryMap({ scripts: new Map([["start", { script: parse(PUZZLE, "start"), text: PUZZLE }]]), registry: createRegistry(CORE_COMMANDS), entry: "start", hooks: new Map(), data: () => undefined });
    const f = fake(stubborn, { storyMap });
    f.files.set("start", PUZZLE);
    const run = await runOnce(new PlaytestRunner(root, f.host));
    expect(run).toMatchObject({ status: "done", ending: { kind: "good", title: "解決" } });
    // 最後の寄り道（旗が変わった区間の頭）を試したあと、寄り道1と2は飛ばして人選へ戻る
    expect(run.retries?.map((x) => x.back)).toEqual([3, 0]);
  });

  it("旗をじかに変える選択肢は、一度選び直して変わらなくても見切らず、選択肢を使い切るまで試す", async () => {
    const DOOR = [
      "# start",
      "ハル「寄り道する？」",
      "@choice",
      "- 寄る -> #side",
      "- 寄らない -> #door",
      "@end",
      "# side",
      "ユイカ「寄った」",
      "@jump #door",
      "# door",
      "ハル「どの扉を開ける？」",
      "@choice",
      "- 赤 -> #red",
      "- 青 -> #blue",
      "- 白 -> #white",
      "@end",
      "# red",
      "@set game.trap = 1",
      "@jump #rest",
      "# blue",
      "@set game.trap = 1",
      "@jump #rest",
      "# white",
      "@jump #rest",
      "# rest",
      "ハル「ひと休みする？」",
      "@choice",
      "- 休む -> #sit",
      "- 休まない -> #hall",
      "@end",
      "# sit",
      "ユイカ「座った」",
      "@jump #hall",
      "# hall",
      "ハル「廊下に出た」",
      "@if game.trap == 1",
      "@jump #fall",
      "@end",
      "@jump #out",
      "# fall",
      "ユイカ「床が抜けた」",
      '@title-screen ending=bad title="落とし穴"',
      "# out",
      "ユイカ「外に出た」",
      '@title-screen ending=good title="脱出"',
    ].join("\n");
    const storyMap = async () => buildStoryMap({ scripts: new Map([["start", { script: parse(DOOR, "start"), text: DOOR }]]), registry: createRegistry(CORE_COMMANDS), entry: "start", hooks: new Map(), data: () => undefined });
    const f = fake(stubborn, { storyMap });
    f.files.set("start", DOOR);
    const run = await runOnce(new PlaytestRunner(root, f.host));
    expect(run).toMatchObject({ status: "done", ending: { kind: "good", title: "脱出" } });
    // 赤のあと青を選んでも旗は同じだが、扉の選択肢へもう一度戻って白を選ぶ（扉の前後の、旗に関わらない選択肢へは戻らない）
    expect(run.retries?.map((x) => run.choices[x.back]?.line)).toEqual([12, 12]);
    expect(run.choices.filter((c) => c.line === 12).at(-1)).toMatchObject({ picked: 2 });
  });

  it("エンディングを通らずに終えた記録は、あとからシナリオにエンディングを書き足せば、選択肢から続けられる", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(root, ".liminalia"), { recursive: true });
    const f = fake(stubborn);
    f.files.set("start", BAD.join("\n"));
    const page = (n: number, line: number, speaker: string, text: string) => ({ n, file: "start", line, speaker, text });
    // 読んだときはエンディングの指定が無く、結末なし（null）で終えた記録
    const open = { id: "open1", at: "2026-12-05T00:00:00Z", start: "start", entry: true, persona: "p", personaKind: "casual", agent: { id: "claude", name: "Claude Code" }, status: "done", ms: 10, reactions: [], hashes: {}, ending: null, pages: [page(1, 2, "ハル", "「どちらへ行く？」"), page(2, 9, "ユイカ", "「暗くて道が分からない」")], choices: [{ after: 1, file: "start", line: 3, options: ["森へ", "海へ", "丘へ"], picked: 0, reason: "森が気になる" }], turns: [{ from: 1, to: 1, interest: 2 }, { from: 2, to: 2, interest: 2 }], final: { overall: "急に終わった", best: null, worst: null, recommend: 1 } };
    writeFileSync(join(root, PLAYTESTS_FILE), JSON.stringify({ runs: [open], ignored: [] }));
    const r = new PlaytestRunner(root, f.host);
    expect(r.state().runs[0]).toMatchObject({ id: "open1", resumeChoice: true });
    expect(r.state().runs[0]).not.toHaveProperty("ending");
    expect(await r.resume("open1")).toEqual({ started: true, id: "open1" });
    await r.settled();
    const resumed = await r.view("open1");
    expect(f.sessions[0]![0]!).toContain("ここでバッドエンド（迷子）になりました。選択肢に戻って、やり直します。");
    expect(resumed).toMatchObject({ status: "done", ending: { kind: "good", title: "星空" } });
  });
});

/** 画面を見せるのを確かめる作品（背景が a、b、c と変わる）。 */
const LOOK = [
  "# start", // 1
  "@bg a.png", // 2
  "ハル「一」", // 3
  "ユイカ「二」", // 4
  "@bg b.png", // 5
  "ハル「三」", // 6
  "@choice", // 7
  "- 上 -> #up", // 8
  "- 下 -> #down", // 9
  "@end", // 10
  "# up", // 11
  "ユイカ「四」", // 12
  "@bg c.png", // 13
  "ハル「五」", // 14
  "@jump #last", // 15
  "# down", // 16
  "ユイカ「六」", // 17
  "# last", // 18
  "ハル「おわり」", // 19
];

/** 画面写真を数える偽のカメラ（撮った舞台と、開いた数と、閉じた数）。fail は、その回から撮れない。 */
describe("答えを知っている読者と、自分で考える読者", () => {
  const TWO = [
    "# start", // 1
    "ハル「どこへ行く？」", // 2
    "@choice", // 3
    "- 海 -> #sea", // 4
    "- 山 -> #mountain", // 5
    "@end", // 6
    "# sea", // 7
    "ユイカ「海に着いた」", // 8
    "@title-screen ending=other", // 9
    "# mountain", // 10
    "ユイカ「山に着いた」", // 11
    "@title-screen ending=other", // 12
  ].join("\n");
  const twoMap = async () => buildStoryMap({ scripts: new Map([["start", { script: parse(TWO, "start"), text: TWO }]]), registry: createRegistry(CORE_COMMANDS), entry: "start", hooks: new Map(), data: () => undefined });

  it("目指すエンディングを決めたら、ほかの結末に着いても選択肢へ戻ってやり直し、目指す場面の結末で終える", async () => {
    // 決めなければ、最初に着いた結末で終える
    const plain = fake(stubborn, { storyMap: twoMap });
    plain.files.set("start", TWO);
    const first = await runOnce(new PlaytestRunner(root, plain.host));
    expect(first.status).toBe("done");
    expect(first.retries ?? []).toHaveLength(0);
    expect(first.pages.at(-1)?.line).toBe(8);

    const f = fake(stubborn, { storyMap: twoMap });
    f.files.set("start", TWO);
    const run = await runOnce(new PlaytestRunner(join(root, "goal"), f.host), { goal: "start#mountain" });
    expect(run).toMatchObject({ status: "done", goal: "start#mountain" });
    expect(run.retries?.map((x) => x.back)).toEqual([0]);
    expect(run.pages.at(-1)?.line).toBe(11);
    // 読者には、決まった結末を目指していることと、別の結末だったことを伝える
    expect(f.opened[0]!.instructions).toContain("決まった結末を目指して読みます");
    expect(f.asked.some((p) => p.includes("目指す結末とは別の結末になりました"))).toBe(true);
  });

  it("読書メモの道具を渡せた会話では、はじめの頼みにだけ道具の案内を付け、道具の書き換えは答えが届いた回だけ受け取る", async () => {
    const QUIZ = ["# start", "ハル「鍵はどこ？」", "# ask", "@choice", "- 机 -> #wrong", "- 棚 -> #right", "@end", "# wrong", "ハル「ちがう」", "@jump #ask", "# right", "ハル「あった」"].join("\n");
    // 本物の道具（memo-mcp.mjs）を、渡された一時のファイルで動かす
    const run1 = (file: string, name: string, args: Record<string, unknown>) =>
      spawnSync(process.execPath, [MEMO_SCRIPT, file], { input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })}\n`, encoding: "utf8" });
    let file = "";
    let n = 0;
    const answer: Answer = async (prompt) => {
      n++;
      if (isFinal(prompt)) return json({ reactions: [], interest: 2, overall: "x", best: null, worst: null, recommend: 2 });
      if (n === 1) {
        // 一回目は道具で書き足してから、通信が途切れたことにする（この書き換えは捨てる）
        run1(file, "memo_add", { text: "途切れた回のメモ" });
        return { text: "", reason: "failed", error: "接続が切れました" };
      }
      // 頼み直し（同じ会話で、直前の選択肢の頼みに答え直す）にも答える
      if ((isChoice(prompt) || prompt.includes("直前の答えは")) && !prompt.includes("前にここで選んだもの")) {
        run1(file, "memo_add", { text: "棚の上で何かが光った" });
        return json({ reactions: [], interest: 2, choice: { pick: 1, reason: "机" } });
      }
      if (isChoice(prompt)) {
        run1(file, "memo_edit", { id: 1, text: "光っていたのは鍵だった" });
        return json({ reactions: [], interest: 2, choice: { pick: 2, reason: "棚" } });
      }
      return json({ reactions: [], interest: 2 });
    };
    const f = fake(answer, {
      openConsult: async (agent, o) => {
        f.opened.push({ agent, ...o });
        file = o.mcp!.args[0]!;
        return {
          tools: true,
          ask: async (prompt: string) => {
            f.asked.push(prompt);
            return answer(prompt, f.asked.length, undefined);
          },
          close: async () => undefined,
        } as ConsultSession;
      },
    });
    f.files.set("start", QUIZ);
    const run = await runOnce(new PlaytestRunner(root, f.host, { retries: 2, retryWait: 1 }));
    expect(run.status).toBe("done");
    // 道具の案内は、はじめに届いた頼みと、頼み直した頼みにだけ（届いたあとは付けない）
    expect(f.asked.filter((p) => p.includes("この会話では、読書メモを道具でも扱えます"))).toHaveLength(2);
    expect(f.asked.at(-2)).not.toContain("この会話では、読書メモを道具でも扱えます");
    // 二つ目の選択肢には、道具で書いたメモが番号付きで渡る
    expect(f.asked.filter(isChoice).at(-1)).toContain("#1 ［1］棚の上で何かが光った");
    expect(run.memo).toEqual([{ id: 1, page: 1, text: "光っていたのは鍵だった" }]);
    expect(run.memoLog?.map((e) => [e.op, e.id, e.text])).toEqual([["add", 1, "棚の上で何かが光った"], ["edit", 1, "光っていたのは鍵だった"]]);
    // 一時のファイルは片づける
    expect(existsSync(file)).toBe(false);
  });

  it("攻略メモと前提知識を別々に渡し、前提知識を再読み込みできるように記録する", async () => {
    const f = fake(reader);
    const r = await runOnce(new PlaytestRunner(root, f.host), {
      guide: "灯台では手伝うを選ぶ", priorKnowledge: "前作では風見鶏が直前に壊れた。",
    });
    expect(f.opened[0]!.instructions).toContain("--- 攻略メモ ---\n灯台では手伝うを選ぶ");
    expect(f.opened[0]!.instructions).toContain("前作では風見鶏が直前に壊れた。");
    const restored = new PlaytestRunner(root, f.host);
    expect(restored.state().runs.find((run) => run.id === r.id)?.hasPriorKnowledge).toBe(true);
    expect((await restored.view(r.id)).priorKnowledge).toBe("前作では風見鶏が直前に壊れた。");
    const g = fake(reader);
    await runOnce(new PlaytestRunner(join(root, "none"), g.host));
    expect(g.opened[0]!.instructions).not.toContain("攻略メモ");
    expect(g.opened[0]!.instructions).toContain("先の展開は渡していません");
  });

  it("違う答えで同じ問いが出直したら前にここで選んだものを伝え、読者が書き足した読書メモを選択肢のときに渡して記録に残す", async () => {
    const QUIZ = [
      "# start", // 1
      "ハル「鍵はどこ？」", // 2
      "# ask", // 3
      "@choice", // 4
      "- 机 -> #wrong", // 5
      "- 棚 -> #right", // 6
      "@end", // 7
      "# wrong", // 8
      "ハル「ちがう」", // 9
      "@jump #ask", // 10
      "# right", // 11
      "ハル「あった」", // 12
    ].join("\n");
    // 一度目は机を選んで手がかりを書き、出直したら別の答えを選ぶ読者
    const thinker: Answer = async (prompt) => {
      if (isFinal(prompt)) return json({ reactions: [], interest: 2, overall: "見つかった", best: null, worst: null, recommend: 2 });
      if (isChoice(prompt) && prompt.includes("前にここで選んだもの")) return json({ reactions: [], interest: 2, choice: { pick: 2, reason: "机は違った" } });
      if (isChoice(prompt)) return json({ reactions: [], interest: 2, memo: ["棚の上で何かが光った"], choice: { pick: 1, reason: "机が怪しい" } });
      return json({ reactions: [], interest: 2 });
    };
    const f = fake(thinker);
    f.files.set("start", QUIZ);
    const run = await runOnce(new PlaytestRunner(root, f.host));
    expect(run.status).toBe("done");
    expect(run.choices.map((c) => c.picked)).toEqual([0, 1]);
    const second = f.asked.filter(isChoice)[1]!;
    expect(second).toContain("前にここで選んだもの: 「机」");
    expect(second).toContain("あなたの読書メモ:");
    expect(second).toContain("棚の上で何かが光った");
    // はじめの選択肢では、まだ前に選んだものは無い
    expect(f.asked.filter(isChoice)[0]).not.toContain("前にここで選んだもの");
    expect(run.memo).toEqual([{ id: 1, page: 1, text: "棚の上で何かが光った" }]);
    expect(run.memoLog).toEqual([{ op: "add", id: 1, page: 1, text: "棚の上で何かが光った" }]);
    expect(readFileSync(join(root, ".liminalia", "playtest-notes", `${run.id}.md`), "utf8")).toContain("棚の上で何かが光った");

    // 誤答のたびに同じ台詞が出て問いへ戻る輪で、同じ答えを選び続ける読者は、既読の台詞しか出ないので、選び方を一巡したところで止める
    const stuck = fake(async (prompt) => (isFinal(prompt) ? json({ reactions: [], interest: 2, overall: "x", best: null, worst: null, recommend: 2 }) : isChoice(prompt) ? json({ reactions: [], interest: 2, choice: { pick: 1, reason: "机" } }) : json({ reactions: [], interest: 2 })));
    stuck.files.set("start", QUIZ);
    const looped = await runOnce(new PlaytestRunner(join(root, "stuck"), stuck.host));
    expect(looped).toMatchObject({ status: "loop", loop: { file: "start", line: 4 } });
    expect(looped.choices.length).toBeLessThanOrEqual(6);
  });
});

function fakeCamera(o: { fail?: number; refuse?: boolean } = {}) {
  const shots: StageState[] = [];
  const counts = { opened: 0, closed: 0 };
  const camera = async () => {
    counts.opened++;
    if (o.refuse) throw new Error("Chromium が見つかりません");
    return {
      shoot: async (stage: StageState) => {
        if (o.fail !== undefined && shots.length + 1 >= o.fail) throw new Error("画面を組み立てられませんでした");
        shots.push(stage);
        return Buffer.from([0xff, 0xd8, 0xff, 0xe0, shots.length]);
      },
      close: async () => {
        counts.closed++;
      },
    };
  };
  return { camera, shots, counts };
}

/** 画像を受け取れる会話にする。 */
function seeing(f: Fake): void {
  const open = f.host.openConsult;
  f.host.openConsult = async (agent, o) => ({ ...(await open(agent, o)), images: true });
}

describe("画面を見せる", () => {
  /** 頼みごとに添えられた画像の名前と、添えた画像の形式。 */
  const attached: string[][] = [];
  const types = new Set<string>();
  const looker: Answer = async (prompt, _n, _signal, opts) => {
    attached.push((opts?.attachments ?? []).map((a) => a.name));
    for (const a of opts?.attachments ?? []) types.add(a.mimeType);
    if (isFinal(prompt)) return json({ reactions: [], interest: 3, overall: "背景がきれいだった", best: null, worst: null, recommend: 3 });
    if (isChoice(prompt)) return json({ reactions: [], interest: 2, choice: { pick: 1, reason: "上へ" } });
    return json({ reactions: [], interest: 2 });
  };
  beforeEach(() => {
    attached.length = 0;
    types.clear();
  });

  it("画像を受け取れるエージェントには、舞台が変わったページと選択肢が出たときの画面を添え、見せたページと選択肢に印を付ける", async () => {
    const f = fake(looker);
    f.files.set("start", LOOK.join("\n"));
    seeing(f);
    const cam = fakeCamera();
    const r = new PlaytestRunner(root, f.host);
    const run = await runOnce(r, { screen: true, camera: cam.camera });
    expect(run.status).toBe("done");
    expect(run.pages.map((p) => p.line)).toEqual([3, 4, 6, 12, 14, 19]);
    // 選択肢の頼み: はじめのページ（背景 a）と、選択肢が出たときの画面（背景 b のページ。区切りの最後のページなので一枚で兼ねる）
    const choice = f.asked.findIndex(isChoice);
    expect(attached[choice]).toEqual(["page-1.jpg", "page-3.jpg"]);
    expect(f.asked[choice]).toContain("スクリーンショットを 2 枚添えました（縮めてあります）。順に、［1］のページの画面と、選択肢が出る直前の画面です。");
    // 最後の頼み: 背景が c に変わったページだけ
    const final = f.asked.findIndex(isFinal);
    expect(attached[final]).toEqual(["page-5.jpg"]);
    expect(f.asked[final]).toContain("スクリーンショットを 1 枚添えました（縮めてあります）。順に、［5］のページの画面です。");
    expect([...types]).toEqual(["image/jpeg"]);
    // 撮ったのは、そのページの舞台に本文を入れたもの
    expect(cam.shots.map((x) => JSON.stringify(x).match(/[abc]\.png/)?.[0])).toEqual(["a.png", "b.png", "c.png"]);
    expect(JSON.stringify(cam.shots[0])).toContain("一");
    // 記録: 見せたページと選択肢に印。カメラは一度だけ開き、終わりに閉じる
    expect(run.pages.filter((p) => p.seen).map((p) => p.n)).toEqual([1, 3, 5]);
    expect(run.choices[0]?.seen).toBe(true);
    expect(run).toMatchObject({ screen: true });
    expect(run).not.toHaveProperty("screenNote");
    expect(cam.counts).toEqual({ opened: 1, closed: 1 });
    // 開き直しても印は残る
    const again = await new PlaytestRunner(root, f.host).view(run.id);
    expect(again.pages.filter((p) => p.seen).map((p) => p.n)).toEqual([1, 3, 5]);
    expect(again.choices[0]?.seen).toBe(true);
  });

  it("画像を受け取れないエージェントでは、撮らずに文だけで読み、文だけに戻した理由（agent）を残す", async () => {
    const f = fake(looker);
    f.files.set("start", LOOK.join("\n"));
    const cam = fakeCamera();
    const r = new PlaytestRunner(root, f.host);
    const run = await runOnce(r, { screen: true, camera: cam.camera });
    expect(run.status).toBe("done");
    expect(attached.flat()).toEqual([]);
    expect(f.asked.some((p) => p.includes("スクリーンショット"))).toBe(false);
    expect(cam.counts.opened).toBe(0);
    expect(run.pages.some((p) => p.seen)).toBe(false);
    expect(run).toMatchObject({ screen: true, screenNote: "agent" });
    expect(r.state().runs[0]).toMatchObject({ screen: true, screenNote: "agent" });
  });

  it("撮れなかったら、そこから文だけで続け、撮れた分だけを添えて、文だけに戻した理由（shot）を残す", async () => {
    const f = fake(looker);
    f.files.set("start", LOOK.join("\n"));
    seeing(f);
    const cam = fakeCamera({ fail: 2 });
    const r = new PlaytestRunner(root, f.host);
    const run = await runOnce(r, { screen: true, camera: cam.camera });
    expect(run.status).toBe("done");
    expect(attached[f.asked.findIndex(isChoice)]).toEqual(["page-1.jpg"]);
    expect(attached[f.asked.findIndex(isFinal)]).toEqual([]);
    expect(run.pages.filter((p) => p.seen).map((p) => p.n)).toEqual([1]);
    expect(run.choices[0]).not.toHaveProperty("seen");
    expect(run).toMatchObject({ screen: true, screenNote: "shot" });
    expect(cam.counts).toEqual({ opened: 1, closed: 1 });
  });

  it("カメラを開けないとき（Chromium が無い）と、カメラが無いときも、文だけで最後まで読む", async () => {
    for (const camera of [fakeCamera({ refuse: true }).camera, undefined]) {
      const f = fake(looker);
      f.files.set("start", LOOK.join("\n"));
      seeing(f);
      const r = new PlaytestRunner(root, f.host);
      const run = await runOnce(r, { screen: true, ...(camera ? { camera } : {}) });
      expect(run.status).toBe("done");
      expect(run.final?.overall).toBe("背景がきれいだった");
      expect(run).toMatchObject({ screen: true, screenNote: "shot" });
      expect(run.pages.some((p) => p.seen)).toBe(false);
    }
  });

  it("画面を見せないときは、カメラを開かず、記録に画面の項目を残さない", async () => {
    const f = fake(looker);
    f.files.set("start", LOOK.join("\n"));
    seeing(f);
    const cam = fakeCamera();
    const r = new PlaytestRunner(root, f.host);
    const run = await runOnce(r, { camera: cam.camera });
    expect(attached.flat()).toEqual([]);
    expect(cam.counts.opened).toBe(0);
    expect(run).not.toHaveProperty("screen");
    expect(run).not.toHaveProperty("screenNote");
  });

  it("バッドエンドから同じ選択肢に何度戻っても、選択肢が出る直前の画面は、その選択肢がはじめに出たときの直前のページ", async () => {
    const rec: string[][] = [];
    const f = fake(async (prompt, n, signal, opts) => {
      rec.push((opts?.attachments ?? []).map((a) => a.name));
      return stubborn(prompt, n, signal, opts);
    });
    f.files.set("start", BAD.join("\n"));
    seeing(f);
    const cam = fakeCamera();
    const r = new PlaytestRunner(root, f.host);
    const run = await runOnce(r, { screen: true, camera: cam.camera });
    expect(run.status).toBe("done");
    expect(run.retries).toHaveLength(2);
    // はじめの選択肢と、森と海のバッドエンドから戻った二回。どれも、問いかけのページ（1）の画面
    expect(f.asked.flatMap((p, i) => (isChoice(p) ? [rec[i]] : []))).toEqual([["page-1.jpg"], ["page-1.jpg"], ["page-1.jpg"]]);
    expect(run.choices.map((c) => c.seen)).toEqual([true, true, true]);
  });

  it("添えるページは、舞台が変わったページを、はじめと終わりを含めて間を空けて上限まで選ぶ", () => {
    const pg = (n: number, scene?: number): ReadPage => ({ n, file: "start", line: n, speaker: null, text: "", ...(scene !== undefined ? { scene } : {}) });
    const pages = [pg(1, 0), pg(2, 0), pg(3, 1), pg(4, 1), pg(5, 2), pg(6, 0)];
    expect(lookPages(pages, null, 4).map((p) => p.n)).toEqual([1, 3, 5, 6]);
    expect(lookPages(pages, null, 3).map((p) => p.n)).toEqual([1, 5, 6]);
    // 前に見せた舞台と同じなら、はじめのページは変わっていない
    expect(lookPages(pages, 0, 3).map((p) => p.n)).toEqual([3, 5, 6]);
    expect(lookPages(pages, null, 1).map((p) => p.n)).toEqual([1]);
    expect(lookPages(pages, null, 0)).toEqual([]);
    // 舞台の控えの無いページは選ばない
    expect(lookPages([pg(1), pg(2, 3), pg(3)], null).map((p) => p.n)).toEqual([2]);
  });
});

describe("AI でテストプレイの記録", () => {
  it(".liminalia/playtests.json に残し、開き直しても読める。新しいものから決まった数だけ残す", async () => {
    const f = fake(reader);
    const r = new PlaytestRunner(root, f.host);
    const first = await runOnce(r);
    expect(existsSync(join(root, PLAYTESTS_FILE))).toBe(true);
    const again = new PlaytestRunner(root, f.host);
    expect(again.state().runs.map((x) => x.id)).toEqual([first.id]);
    expect((await again.view(first.id)).reactions).toEqual(first.reactions);
    for (let i = 0; i < PLAYTEST_RUNS_KEEP; i++) await runOnce(again);
    const ids = again.state().runs.map((x) => x.id);
    expect(ids).toHaveLength(PLAYTEST_RUNS_KEEP);
    expect(ids).not.toContain(first.id);
  });

  it("前の版の記録（上限で中止、上限の字数）も読める", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(root, ".liminalia"), { recursive: true });
    const old = { id: "old1", at: "2026-12-03T00:00:00Z", start: "start", entry: true, persona: "p", personaKind: "casual", agent: { id: "claude", name: "Claude Code" }, chars: 60000, status: "limit", ms: 10, upto: { scene: "night", next: "start#promise" }, pages: [{ n: 1, file: "start", line: 2, speaker: "ハル", text: "「今夜で、この灯台は最後だ」" }], reactions: [], choices: [], turns: [{ from: 1, to: 1, interest: 2 }], final: null, hashes: {} };
    writeFileSync(join(root, PLAYTESTS_FILE), JSON.stringify({ runs: [old], ignored: [] }));
    const r = new PlaytestRunner(root, fake(reader).host);
    const [summary] = r.state().runs;
    expect(summary).toMatchObject({ id: "old1", status: "limit", upto: { scene: "night", next: "start#promise" }, pages: 1 });
    expect(summary).not.toHaveProperty("chars");
    expect(await r.view("old1")).not.toHaveProperty("chars");
  });

  it("壊れた記録は読み飛ばす", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(root, ".liminalia"), { recursive: true });
    writeFileSync(join(root, PLAYTESTS_FILE), JSON.stringify({ runs: [{ id: "x" }, { id: "../bad", at: "2026-12-01T00:00:00Z", start: "start", status: "done", agent: { id: "claude" } }, null], ignored: ["ok", 3, "../no"] }));
    const r = new PlaytestRunner(root, fake(reader).host);
    expect(r.state()).toEqual({ runs: [], ignored: ["ok"], running: null });
    writeFileSync(join(root, PLAYTESTS_FILE), "{");
    expect(new PlaytestRunner(root, fake(reader).host).state().runs).toEqual([]);
  });

  it("無視した反応は指摘の数から外し、記録を消せる", async () => {
    const f = fake(reader);
    const r = new PlaytestRunner(root, f.host);
    const run = await runOnce(r);
    const odd = run.reactions.find((x) => x.kind === "odd")!;
    r.ignore(odd.id, true);
    expect(r.state().runs[0]!.findings).toBe(0);
    expect(r.state().ignored).toEqual([odd.id]);
    r.ignore(odd.id, false);
    expect(r.state().runs[0]!.findings).toBe(1);
    expect(() => r.ignore("../x", true)).toThrow();
    r.remove(run.id);
    expect(r.state().runs).toEqual([]);
    expect(() => r.remove(run.id)).toThrow(/記録はありません/);
    const saved = JSON.parse(readFileSync(join(root, PLAYTESTS_FILE), "utf8")) as { runs: unknown[] };
    expect(saved.runs).toEqual([]);
  });

  it("あとでシナリオを変えたら、変わったことと、中身の変わった反応と、行の動いた反応を見せる", async () => {
    const f = fake(reader);
    const r = new PlaytestRunner(root, f.host);
    const run = await runOnce(r);
    const odd = run.reactions.find((x) => x.kind === "odd")!;
    const moved = run.reactions.find((x) => x.kind === "moved")!;
    // 先頭に一行足し（反応の行は一つずつ下がる）、鐘の行を書き換える
    const next = ["// 書き足した行", ...START];
    next[3] = "鐘がふたつ鳴った。";
    f.files.set("start", next.join("\n"));
    const view = await r.view(run.id);
    expect(view.changed).toBe(true);
    expect(view.stale).toEqual([odd.id]);
    expect(view.moved[moved.id]).toBe(21);
    // 感想の場所も、行の動いたもの（良かった所）はいまの行へ。中身の変わったもの（良くなかった所）は元の行のまま
    expect(view.final?.best).toMatchObject({ page: 4, line: 20 });
    expect(view.finalMoved).toEqual({ best: 21 });
    // ファイルを消したら、そのファイルの反応はすべて中身が変わったもの
    f.files.clear();
    const gone = await r.view(run.id);
    expect(gone.stale.length).toBe(run.reactions.length);
  });

  it("記録のファイルが大きすぎるときは、収まるまで古い実行から落とす（最新は残す）", () => {
    expect(runsWithin([10, 10, 10], 5, 100)).toBe(3);
    expect(runsWithin([10, 10, 10], 5, 25)).toBe(2);
    expect(runsWithin([10, 10, 10], 5, 15)).toBe(1);
    expect(runsWithin([200, 10], 0, 100)).toBe(1);
    expect(runsWithin([], 0, 100)).toBe(0);
  });

  it("行の中身を、元の行の近くから探す", () => {
    const lines = ["a", "b", "c", "d"];
    expect(locateLine(lines, 2, "b")).toBe(2);
    expect(locateLine(lines, 1, "c")).toBe(3);
    expect(locateLine(lines, 4, "a")).toBe(1);
    expect(locateLine(lines, 2, "z")).toBeNull();
    expect(locateLine(lines, 2, "")).toBeNull();
  });

  it("matchesScreenExclude でファイル・ファイル#ラベル・#ラベルの除外を判定できる", () => {
    const labels = new Map([
      ["start", [{ name: "intro", line: 1 }, { name: "secret", line: 10 }, { name: "end", line: 20 }]],
      ["ep2", [{ name: "open", line: 1 }, { name: "secret", line: 8 }]],
    ]);
    expect(matchesScreenExclude({ file: "start", line: 5 }, ["start"], labels)).toBe(true);
    expect(matchesScreenExclude({ file: "start", line: 5 }, ["start.lim"], labels)).toBe(true);
    expect(matchesScreenExclude({ file: "ep2", line: 5 }, ["start"], labels)).toBe(false);
    expect(matchesScreenExclude({ file: "start", line: 12 }, ["start#secret"], labels)).toBe(true);
    expect(matchesScreenExclude({ file: "start", line: 5 }, ["start#secret"], labels)).toBe(false);
    expect(matchesScreenExclude({ file: "start", line: 21 }, ["start#secret"], labels)).toBe(false);
    expect(matchesScreenExclude({ file: "ep2", line: 10 }, ["start#secret"], labels)).toBe(false);
    expect(matchesScreenExclude({ file: "ep2", line: 10 }, ["#secret"], labels)).toBe(true);
    expect(matchesScreenExclude({ file: "ep2", line: 3 }, ["#secret"], labels)).toBe(false);
  });

  it("screenExclude に指定した箇所ではスクリーンショットを撮らず、他の箇所だけ画面写真を渡す", async () => {
    const seenAttachments: number[] = [];
    const script = [
      "# open",
      "@bg morning.png",
      "ハル「朝の光だ」",
      "@choice",
      "- 次へ -> #secret",
      "@end",
      "# secret",
      "@bg secret_cg.png",
      "ユイカ「ここは秘密の場面」",
      "@choice",
      "- 戻る -> #after",
      "@end",
      "# after",
      "@bg night.png",
      "ハル「夜になった」",
    ].join("\n");
    const f = fake(async (prompt, _n, _signal, opts) => {
      seenAttachments.push(opts?.attachments?.length ?? 0);
      if (isFinal(prompt)) return json({ reactions: [], interest: 2, overall: "よかった", best: null, worst: null, recommend: 3 });
      if (isChoice(prompt)) return json({ reactions: [], interest: 2, choice: { pick: 1, reason: "進む" } });
      return json({ reactions: [], interest: 2 });
    });
    f.files.set("start", script);
    seeing(f);
    const cam = fakeCamera();
    const r = new PlaytestRunner(root, f.host);
    const run = await runOnce(r, {
      screen: true,
      screenExclude: ["start#secret"],
      camera: cam.camera,
    });
    expect(run.status).toBe("done");
    expect(run.screenExclude).toEqual(["start#secret"]);
    // 秘密の場面（page 2 とその選択肢）は撮られず、open（page 1）と after（page 3）だけ撮られる
    const shotJson = cam.shots.map((s) => JSON.stringify(s));
    expect(shotJson.some((t) => t.includes("秘密の場面"))).toBe(false);
    expect(shotJson.some((t) => t.includes("朝の光だ"))).toBe(true);
    expect(shotJson.some((t) => t.includes("夜になった"))).toBe(true);
    expect(run.pages[0]?.seen).toBe(true);
    expect(run.pages[1]?.seen).toBeUndefined();
    expect(run.pages[2]?.seen).toBe(true);
    expect(run.choices[0]?.seen).toBe(true);
    expect(run.choices[1]?.seen).toBeUndefined();
    expect(seenAttachments).toEqual([1, 0, 1]);
  });

  it("実行中に一時停止して再開でき、一時停止中の時間は経過時間に含まれない", async () => {
    let clock = 1000;
    let calls = 0;
    let releaseFirst!: () => void;
    const firstAsked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let continueFirst!: () => void;
    const gateFirst = new Promise<void>((resolve) => {
      continueFirst = resolve;
    });
    const f = fake(async (prompt) => {
      calls++;
      if (calls === 1) {
        releaseFirst();
        await gateFirst;
      }
      if (isFinal(prompt)) return json({ reactions: [], interest: 2, overall: "完走", best: null, worst: null, recommend: 3 });
      if (isChoice(prompt)) return json({ reactions: [], interest: 2, choice: { pick: 1, reason: "進む" } });
      return json({ reactions: [], interest: 2 });
    }, { now: () => clock });
    const r = new PlaytestRunner(root, f.host);
    const res = await r.start(START_OPTIONS);
    expect(res.started).toBe(true);
    const id = res.started ? res.id : "";
    await firstAsked;
    clock += 500;
    // 一時停止を指示（進行中の 1 回目が終わったあと、2 回目の前で止まる）
    r.pause(id);
    expect(r.state().runs[0]?.status).toBe("paused");
    expect(r.state().running).toBe(id);
    continueFirst();
    // 1 回目の回答が終わっても、一時停止中なので 2 回目は呼ばれない
    await new Promise((done) => setTimeout(done, 40));
    expect(calls).toBe(1);
    // 一時停止中に 10 秒経過しても ms は増えない
    clock += 10_000;
    expect(r.state().runs[0]?.ms).toBe(500);
    // 再開すると最後まで完走する
    r.unpause(id);
    expect(r.state().runs[0]?.status).toBe("running");
    clock += 300;
    await r.settled();
    const done = await r.view(id);
    expect(done.status).toBe("done");
    expect(done.ms).toBe(800);
    expect(calls).toBeGreaterThan(1);
  });

  it("一時停止中でも中止でき、届いた分の反応を残して cancelled で終わる", async () => {
    let calls = 0;
    let releaseFirst!: () => void;
    const firstAsked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let continueFirst!: () => void;
    const gateFirst = new Promise<void>((resolve) => {
      continueFirst = resolve;
    });
    const f = fake(async (prompt) => {
      calls++;
      if (calls === 1) {
        releaseFirst();
        await gateFirst;
      }
      if (isFinal(prompt)) return json({ reactions: [], interest: 2, overall: "完走", best: null, worst: null, recommend: 3 });
      if (isChoice(prompt)) return json({ reactions: [{ page: 1, kind: "moved", text: "いい" }], interest: 3, choice: { pick: 1, reason: "進む" } });
      return json({ reactions: [], interest: 2 });
    });
    const r = new PlaytestRunner(root, f.host);
    const res = await r.start(START_OPTIONS);
    expect(res.started).toBe(true);
    const id = res.started ? res.id : "";
    await firstAsked;
    r.pause(id);
    continueFirst();
    await new Promise((done) => setTimeout(done, 40));
    expect(calls).toBe(1);
    expect(r.state().runs[0]?.status).toBe("paused");
    // 一時停止中に中止
    r.cancel(id);
    await r.settled();
    const cancelled = await r.view(id);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.reactions).toHaveLength(1);
    expect(calls).toBe(1);
  });
});

async function vi_waitFor(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((done) => setTimeout(done, 5));
  if (!ok()) throw new Error("待っても変わりませんでした");
}
