import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { enabledFeaturesFromPlugins, loadCommandPlugins, loadProject } from "@liminalia/project";

const BIN = resolve(import.meta.dirname, "../bin/lim.mjs");
const TEMPLATE = resolve(import.meta.dirname, "../../../templates/default");
const OFFICIAL_PLUGINS_REPO = resolve(import.meta.dirname, "../../../../liminalia-plugin");

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("lim plugin コマンドと minimal 構成の切り分け", () => {
  it("lim plugin search で公式カタログをキーワード・分類・適用範囲で検索できる", () => {
    if (!existsSync(join(OFFICIAL_PLUGINS_REPO, "catalog.json"))) return;
    const res = spawnSync(process.execPath, [BIN, "plugin", "search", "探索", "--scope", "project", "--json"], {
      encoding: "utf8",
      env: { ...process.env, LIMINALIA_PLUGIN_CATALOG: OFFICIAL_PLUGINS_REPO },
    });
    expect(res.status, res.stderr).toBe(0);
    const items = JSON.parse(res.stdout) as { id: string; category?: string; scope?: string }[];
    expect(items.some((x) => x.id === "std-adventure" && x.scope === "project" && x.category === "gameplay")).toBe(true);
  }, 20_000);

  it("minimal 構成では標準の任意コマンドが隠れ、公式プラグイン導入で有効化される", async () => {
    if (!existsSync(join(OFFICIAL_PLUGINS_REPO, "catalog.json"))) return;
    const dir = mkdtempSync(join(tmpdir(), "lim-plugin-split-"));
    temps.push(dir);
    cpSync(TEMPLATE, dir, { recursive: true });
    const cfgPath = join(dir, "liminalia.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    cfg.featureProfile = "minimal";
    const { writeFileSync } = await import("node:fs");
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");

    const before = await loadCommandPlugins(loadProject(dir));
    const beforeNames = new Set(before.flatMap((p) => p.commands.map((c) => c.name)));
    expect(beforeNames.has("image")).toBe(true);
    expect(beforeNames.has("investigate")).toBe(false);
    expect(beforeNames.has("speedlines")).toBe(false);

    const inst = spawnSync(process.execPath, [BIN, "plugin", "install", dir, "std-adventure"], {
      encoding: "utf8",
      env: { ...process.env, LIMINALIA_PLUGIN_CATALOG: OFFICIAL_PLUGINS_REPO },
    });
    expect(inst.status, inst.stderr).toBe(0);

    const after = await loadCommandPlugins(loadProject(dir));
    const afterNames = new Set(after.flatMap((p) => p.commands.map((c) => c.name)));
    expect(afterNames.has("investigate")).toBe(true);
    expect(afterNames.has("codex")).toBe(true);
    expect(afterNames.has("speedlines")).toBe(false);
  }, 20_000);

  it("ai プラグインの有無で機能トークン studio:ai が出る（互換のため残す。本体の AI はこのトークンを読まない）", () => {
    if (!existsSync(join(OFFICIAL_PLUGINS_REPO, "catalog.json"))) return;
    const dir = mkdtempSync(join(tmpdir(), "lim-plugin-ai-"));
    temps.push(dir);
    cpSync(TEMPLATE, dir, { recursive: true });
    expect(enabledFeaturesFromPlugins(loadProject(dir).plugins)).not.toContain("studio:ai");

    const inst = spawnSync(process.execPath, [BIN, "plugin", "install", dir, "ai"], {
      encoding: "utf8",
      env: { ...process.env, LIMINALIA_PLUGIN_CATALOG: OFFICIAL_PLUGINS_REPO },
    });
    expect(inst.status, inst.stderr).toBe(0);
    expect(enabledFeaturesFromPlugins(loadProject(dir).plugins)).toContain("studio:ai");
  }, 20_000);
});
