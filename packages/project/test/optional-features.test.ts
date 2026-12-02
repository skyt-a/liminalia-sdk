import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { enabledFeaturesFromPlugins, OPTIONAL_STUDIO_VIEWS } from "../src/index.ts";

/**
 * プラグインで有効にする任意機能の表。AI エージェントモード（docs/design/ai-mode.md）は本体の機能なので、
 * 「プラグインを入れたときだけ出る画面」の表には載せない（featureProfile: "minimal" の作品でも AI は出る）。
 */

describe("プラグインで有効にする Studio の画面", () => {
  it("AI の画面（agents）は載せない。本体の機能で、プラグインの有無で出し分けない", () => {
    expect(Object.keys(OPTIONAL_STUDIO_VIEWS)).not.toContain("agents");
    expect(Object.values(OPTIONAL_STUDIO_VIEWS)).not.toContain("studio:ai");
  });

  it("ほかの任意の画面は、これまでどおり載っている", () => {
    expect(OPTIONAL_STUDIO_VIEWS).toEqual({
      timeline: "studio:timeline",
      voices: "studio:voices",
      reviews: "studio:reviews",
      screens: "studio:screens",
      variables: "studio:variables",
    });
  });
});

describe("機能トークンの集め方", () => {
  const dir = mkdtempSync(join(tmpdir(), "liminalia-optional-features-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const plugin = (name: string, pkg: object): string => {
    const path = join(dir, name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "package.json"), JSON.stringify(pkg));
    return path;
  };

  it("liminalia-ai プラグインは、互換の機能トークン studio:ai を出し続ける（本体の AI はこのトークンを読まない）", () => {
    expect(enabledFeaturesFromPlugins([plugin("ai", { name: "liminalia-ai" })])).toEqual(["studio:ai"]);
  });

  it("liminalia.enables の機能トークンを集め、重ねて並べる", () => {
    const a = plugin("a", { name: "a", liminalia: { enables: ["studio:timeline", " std:hud "] } });
    const b = plugin("b", { name: "b", liminalia: { enables: ["studio:timeline", ""] } });
    expect(enabledFeaturesFromPlugins([a, b, join(dir, "missing")])).toEqual(["std:hud", "studio:timeline"]);
  });
});
