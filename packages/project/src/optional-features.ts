import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * プラグインで追加・有効化する任意機能の定義表（単一正本）。
 * liminalia.json の featureProfile が "minimal" のプロジェクトでは、ここにある機能は既定で無効になり、
 * 対応する公式プラグインを導入する（package.json の liminalia.enables）ことで有効になる。
 */

/** 任意パックに分けた標準コマンド（機能トークン → コマンド名一覧）。 */
export const OPTIONAL_STD_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  "std:investigate": ["investigate", "investigate-reset"],
  "std:map-choice": ["map-choice"],
  "std:codex": ["codex", "codex-unlock"],
  "std:hud": ["hud-button", "hud-button-off", "hud-text", "hud-text-off"],
  "std:lighting": ["lighting", "light", "shadow", "reflection", "lighting-off"],
  "std:particles": ["particles", "particles-off"],
  "std:manga": ["speedlines", "burst"],
  "std:emote": ["emote", "emote-off"],
  "std:effect": ["effect", "effect-off"],
  "std:flipbook": ["flipbook", "flipbook-off"],
  "std:chat": ["chat-open", "chat", "chat-close"],
  "std:html": ["html", "html-hide"],
  "std:layer-text": ["layer-text", "motion-text"],
  "std:staff-roll": ["staff-roll"],
  "std:chapter": ["chapter-card", "chapter-end"],
  "std:keyframe": ["keyframe", "kanim", "stop-kanim"],
  "std:layer-camera": ["layer-camera", "reset-layer-camera", "wait-camera", "bg-place"],
  "std:chara-motion": ["chara-move", "chara-shake"],
};

/**
 * 任意プラグインで有効化する Studio の組み込み画面（画面 ID → 機能トークン）。
 * AI の画面と入口は本体の機能なので、ここには載せない（docs/design/ai-mode.md）。
 */
export const OPTIONAL_STUDIO_VIEWS: Readonly<Record<string, string>> = {
  timeline: "studio:timeline",
  voices: "studio:voices",
  reviews: "studio:reviews",
  screens: "studio:screens",
  variables: "studio:variables",
};

/** 任意プラグインで提供する CLI サブコマンド（コマンド名 → { plugin, feature }）。 */
export const OPTIONAL_CLI_COMMANDS: Readonly<Record<string, { plugin: string; feature: string }>> = {
  backport: { plugin: "tyrano-backport", feature: "cli:backport" },
  psd: { plugin: "psd-import", feature: "cli:psd" },
  "voice-script": { plugin: "voice-production", feature: "cli:voice-script" },
  "voice-lock": { plugin: "voice-production", feature: "cli:voice-lock" },
  prose: { plugin: "review-collab", feature: "cli:prose" },
  "script-export": { plugin: "review-collab", feature: "cli:script-export" },
  screens: { plugin: "screen-customizer", feature: "cli:screens" },
  i18n: { plugin: "i18n-toolkit", feature: "cli:i18n" },
  test: { plugin: "ci-testing", feature: "cli:test" },
  reach: { plugin: "ci-testing", feature: "cli:reach" },
  playtest: { plugin: "ci-testing", feature: "cli:playtest" },
  crash: { plugin: "ci-testing", feature: "cli:crash" },
  publish: { plugin: "publish-stores", feature: "cli:publish" },
  pack: { plugin: "publish-stores", feature: "cli:pack" },
  patch: { plugin: "publish-stores", feature: "cli:patch" },
  "update-manifest": { plugin: "publish-stores", feature: "cli:update-manifest" },
  "update-key": { plugin: "publish-stores", feature: "cli:update-key" },
};

/** 標準コマンド名 → 所属する任意機能トークン（コア標準は含まない）。 */
const COMMAND_TO_FEATURE = new Map<string, string>(
  Object.entries(OPTIONAL_STD_COMMANDS).flatMap(([feature, names]) => names.map((name) => [name, feature] as const)),
);

/** プロジェクトに入っているプラグイン群の package.json から liminalia.enables を集める。 */
export function enabledFeaturesFromPlugins(pluginDirs: readonly string[]): string[] {
  const out = new Set<string>();
  for (const dir of pluginDirs) {
    const pkgPath = join(dir, "package.json");
    if (!existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: unknown; liminalia?: { enables?: unknown } };
      // 既設の liminalia-ai プラグイン（enables 記載前の版を含む）の機能トークン。本体の AI はこのトークンを読まない（互換のため出し続ける）
      if (pkg.name === "liminalia-ai") out.add("studio:ai");
      if (!Array.isArray(pkg.liminalia?.enables)) continue;
      for (const item of pkg.liminalia.enables) {
        if (typeof item === "string" && item.trim() !== "") out.add(item.trim());
      }
    } catch {
      // 読めない package.json は既存のプラグイン検査に任せる
    }
  }
  return [...out].sort();
}

/** minimal 構成のプロジェクトで、その標準コマンドが有効か。 */
export function isStdCommandEnabled(commandName: string, featureProfile: "minimal" | "full" | undefined, enabled: ReadonlySet<string>): boolean {
  if (featureProfile !== "minimal") return true;
  const required = COMMAND_TO_FEATURE.get(commandName);
  return required === undefined || enabled.has(required);
}
