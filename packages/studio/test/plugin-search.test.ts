import { describe, expect, it } from "vitest";
import { filterCatalogPlugins } from "../src/plugin-search.ts";
import type { CatalogPluginInfo } from "../src/protocol.ts";

const SAMPLES: CatalogPluginInfo[] = [
  {
    id: "std-adventure",
    name: "探索・図鑑・HUD パック",
    nameEn: "Adventure, Archive and HUD Pack",
    description: "探索パートと図鑑を追加します",
    descriptionEn: "Adds investigation and archive",
    category: "gameplay",
    scope: "project",
    tags: ["探索", "図鑑", "推理", "investigate"],
    commands: ["@investigate", "@archive"],
    version: "0.1.0",
    entries: ["commands", "web"],
    installed: null,
    added: false,
    update: false,
  },
  {
    id: "psd-import",
    name: "PSD 立ち絵パーツ取り込み",
    nameEn: "PSD Sprite Layer Import",
    description: "PSD のレイヤーから立ち絵を取り込みます",
    descriptionEn: "Imports PSD layers into sprites",
    category: "import",
    scope: "tool",
    tags: ["PSD", "Photoshop", "立ち絵"],
    commands: ["lim psd"],
    version: "0.1.0",
    entries: ["cli"],
    installed: null,
    added: false,
    update: false,
  },
  {
    id: "ai",
    name: "AI 相談",
    nameEn: "AI consultation",
    description: "AI に執筆を相談します",
    descriptionEn: "Ask AI about your script",
    category: "ai",
    scope: "tool",
    tags: ["AI", "推敲", "Claude"],
    version: "0.1.0",
    entries: ["studio", "studio-server"],
    installed: "0.1.0",
    added: true,
    update: false,
  },
];

describe("公式プラグインの検索と絞り込み", () => {
  it("コマンド名・タグ・日本語名・英語名で横断検索できる", () => {
    expect(filterCatalogPlugins(SAMPLES, { query: "@investigate" }).map((x) => x.id)).toEqual(["std-adventure"]);
    expect(filterCatalogPlugins(SAMPLES, { query: "Photoshop" }).map((x) => x.id)).toEqual(["psd-import"]);
    expect(filterCatalogPlugins(SAMPLES, { query: "AI 推敲" }).map((x) => x.id)).toEqual(["ai"]);
    expect(filterCatalogPlugins(SAMPLES, { query: "lim psd" }).map((x) => x.id)).toEqual(["psd-import"]);
  });

  it("分類と適用範囲で絞り込める", () => {
    expect(filterCatalogPlugins(SAMPLES, { category: "import" }).map((x) => x.id)).toEqual(["psd-import"]);
    expect(filterCatalogPlugins(SAMPLES, { scope: "project" }).map((x) => x.id)).toEqual(["std-adventure"]);
    expect(filterCatalogPlugins(SAMPLES, { scope: "tool" }).map((x) => x.id)).toEqual(["psd-import", "ai"]);
    expect(filterCatalogPlugins(SAMPLES, { scope: "tool", category: "ai" }).map((x) => x.id)).toEqual(["ai"]);
    expect(filterCatalogPlugins(SAMPLES, { scope: "project", category: "ai" })).toEqual([]);
  });
});
