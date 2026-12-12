import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TaskRecord } from "@liminalia/agents";
import { loadProject } from "@liminalia/project";
import type { ViteDevServer } from "vite";
import { STUDIO_API } from "../src/protocol.ts";
import { studioServer } from "../src/server/index.ts";

const TEMPLATE = resolve(import.meta.dirname, "../../../templates/default");
const FAKE = resolve(import.meta.dirname, "../../agents/test/fixtures/fake-acp.mjs");

type Middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void;

describe("確認カードの「すべて反映」の口", () => {
  let work: string;
  let root: string;
  let http: Server;
  let base: string;
  let closePlugin: (() => Promise<void>) | null = null;
  const savedStore = process.env.LIMINALIA_AGENT_STORE;
  const savedPath = process.env.LIMINALIA_AGENT_PATH;

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), "liminalia-adopt-http-"));
    root = join(work, "game");
    cpSync(TEMPLATE, root, { recursive: true });
    mkdirSync(join(work, "bin"));
    writeFileSync(join(work, "agents.json"), JSON.stringify({ agents: [{ id: "local:alpha", name: "Alpha", protocol: "acp", command: process.execPath, args: [FAKE] }] }));
    process.env.LIMINALIA_AGENT_STORE = join(work, "store");
    process.env.LIMINALIA_AGENT_PATH = join(work, "bin");

    const middlewares: Middleware[] = [];
    const fake = {
      watcher: { add: () => undefined, on: () => undefined },
      middlewares: { use: (fn: Middleware) => middlewares.push(fn) },
      ws: { send: () => undefined },
      transformIndexHtml: async (_url: string, html: string) => html,
      config: { logger: { info: () => undefined, warn: () => undefined, error: () => undefined } },
      ssrLoadModule: async () => ({}),
    };
    const plugin = studioServer(loadProject(root), root);
    (plugin.configureServer as (s: ViteDevServer) => void)(fake as unknown as ViteDevServer);
    closePlugin = typeof plugin.closeBundle === "function" ? (plugin.closeBundle as unknown as () => Promise<void>) : null;

    const run = (i: number, req: IncomingMessage, res: ServerResponse): void => {
      const fn = middlewares[i];
      if (!fn) {
        res.statusCode = 404;
        res.end();
        return;
      }
      fn(req, res, () => run(i + 1, req, res));
    };
    http = createServer((req, res) => run(0, req, res));
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}${STUDIO_API}`;
  }, 60_000);

  afterAll(async () => {
    await closePlugin?.();
    await new Promise((r) => http.close(r));
    if (savedStore === undefined) delete process.env.LIMINALIA_AGENT_STORE;
    else process.env.LIMINALIA_AGENT_STORE = savedStore;
    if (savedPath === undefined) delete process.env.LIMINALIA_AGENT_PATH;
    else process.env.LIMINALIA_AGENT_PATH = savedPath;
    rmSync(work, { recursive: true, force: true });
  });

  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const r = await fetch(`${base}${path}`, { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    return { status: r.status, body: await r.json() };
  };

  const task = async (id: string): Promise<TaskRecord | null> => {
    const r = await call("GET", "/agents");
    return (r.body.tasks as TaskRecord[]).find((t) => t.id === id) ?? null;
  };

  const waitReady = async (id: string): Promise<TaskRecord> => {
    const end = Date.now() + 30_000;
    for (;;) {
      const t = await task(id);
      if (t?.status === "ready") return t;
      if (t && (t.status === "failed" || t.status === "cancelled")) throw new Error(`依頼が ${t.status} になりました: ${t.error ?? ""}`);
      if (Date.now() > end) throw new Error(`依頼が確認待ちになりません（今は ${t?.status ?? "記録なし"}）`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  it("台本といっしょに、作者が変えていない立ち絵の差し替えを同じパスへ反映し、元に戻せる", async () => {
    const started = await call("POST", "/agents/tasks", { prompt: "足す: すべて反映の確認。\n素材: characters/akari/normal.webp", agents: [{ id: "local:alpha" }] });
    expect(started.status).toBe(200);
    const id = started.body.tasks[0].id as string;
    const ready = await waitReady(id);
    expect(ready.changes.length).toBeGreaterThan(0);

    const projectFile = join(root, "assets", "characters", "akari", "normal.webp");
    const draftFile = join(ready.workcopy!.path, "assets", "characters", "akari", "normal.webp");
    const before = readFileSync(projectFile);
    const draft = readFileSync(draftFile);
    expect(draft.equals(before)).toBe(false);

    const done = await call("POST", "/agents/task", { id, action: "adopt" });
    expect(done.status).toBe(200);
    expect(done.body.task.status).toBe("adopted");
    expect(done.body.assets).toMatchObject({ written: ["characters/akari/normal.webp"], overwritten: [{ path: "characters/akari/normal.webp" }], skipped: [] });
    expect(readFileSync(projectFile)).toEqual(draft);
    expect(readFileSync(join(root, "scenario", "start.lim"), "utf8")).toContain("すべて反映の確認。");
    expect(typeof done.body.undo).toBe("string");

    const back = await call("POST", "/agents/adopt/undo", { id, undo: done.body.undo });
    expect(back.status).toBe(200);
    expect(back.body.task.status).toBe("ready");
    expect(back.body.assets).toEqual(["characters/akari/normal.webp"]);
    expect(readFileSync(projectFile)).toEqual(before);
    expect(readFileSync(join(root, "scenario", "start.lim"), "utf8")).not.toContain("すべて反映の確認。");
  });
});
