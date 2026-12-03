import { describe, expect, it } from "vitest";
import { openableUrl } from "../src/native.ts";

/**
 * @open-url と SDK の openExternal で開ける URL（src/native.ts の openableUrl）。
 * 命令の説明（@liminalia/lang の registry-play.ts）と、スマホのアプリの側（packages/cli の mobile/android.ts、ios.ts）と同じく、
 * 絶対の http、https、mailto だけ。相対の URL は、ブラウザ版では同じオリジンの別のページ（開発用のページなど）を開けてしまうので断る。
 */
describe("@open-url で開ける URL", () => {
  it("絶対の http、https、mailto は開ける", () => {
    for (const v of ["https://example.com/", "http://example.com/a?b=1#c", "HTTPS://EXAMPLE.COM/", "mailto:someone@example.com", " https://example.com/ "]) expect(openableUrl(v), JSON.stringify(v)).toBe(true);
  });

  it("ほかのスキーム、相対の URL、空は開かない", () => {
    for (const v of [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "\u0001javascript:alert(1)",
      "java\tscript:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<script>alert(1)</script>",
      "blob:https://example.com/0b6f",
      "file:///etc/passwd",
      "liminalia://game/index.html",
      "steam://run/1",
      "about:blank",
      "credits.html",
      "/__liminalia/studio/",
      "./index.html?studio=1",
      "//example.com/",
      "#top",
      "",
    ])
      expect(openableUrl(v), JSON.stringify(v)).toBe(false);
  });
});
