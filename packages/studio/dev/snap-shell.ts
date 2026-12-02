/**
 * 制作画面の外枠（上の帯・机・欄の見出しと跡・下の帯・知らせ・上に出す帯・スマホ版の帯）の DOM の写しを取る
 * （app.ts の外枠を Solid に移す前後で比べる）。欄の中身（シーン一覧・プレビュー・台本・ブロック表示の一覧・タブの画面など）は「…」にし、
 * その中に外枠が差し込んだもの（欄の見出し・跡・たたむ見出し・プレビューの言語）だけを残す。属性と class の語は名前順に並べる。
 *   npx tsx packages/studio/dev/snap-shell.ts <出力ファイル> [ポート]
 * スマホ版の場面は、開発サーバーの ?lan=1（指で使う組み立て）で取る。SKIP_DESKTOP=1・SKIP_MOBILE=1 でそれぞれ飛ばす。
 */
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");
const out = resolve(process.argv[2]!);
const port = Number(process.argv[3] ?? 5940);
const { chromium } = await import(join(root, "node_modules/playwright-core/index.mjs"));
const { findChromium } = await import(join(root, "packages/cli/src/chromium.ts"));
const STUDIO_PAGE = "/__liminalia/studio";

/** 写しを取る式（ページの中で動かす）。sel を渡すとその要素だけ（無ければ html の属性と body）。 */
const serializeOf = (sel?: string) => String.raw`((sel) => {
  const STUB = [".toc", ".stage", ".split-pane", ".file-tabs", ".pane.flow", ".pane.facts", ".pane.inspector", ".filmstrip", ".overlay", ".check-surface", ".view-surface", ".cm-editor", ".blk-list", ".blk-palette-list", ".ed-status-popover", ".review-pane", ".bp-panel", ".ctx-menu", ".plugin-pane-body"];
  const KEEP = ".panel-head, .panel-rail, .pane-head, .stage-lang, .mb-stage-close, .mb-parts-close";
  const value = (el, a) => {
    let v = a.value;
    if (a.name === "class") v = v.split(/\s+/).filter(Boolean).sort().join(" ");
    if (a.name === "style") v = v.replace(/url\("?([^")?]*)[^)]*\)/g, "url($1)").replace(/(-?\d+\.\d+)px/g, (_, n) => Math.round(Number(n)) + "px");
    if (a.name === "src" || a.name === "href") v = v.replace(/[?#].*/, "");
    return a.name + "=" + JSON.stringify(v);
  };
  const attrs = (el) => {
    const list = [...el.attributes].map((a) => value(el, a));
    if (el.tagName === "SELECT") list.push(".value=" + JSON.stringify(el.value));
    return list.sort().join(" ");
  };
  const lines = [];
  const walk = (n, d, top) => {
    const pad = "  ".repeat(d);
    if (n.nodeType === 3) {
      const t = n.textContent.replace(/\s+/g, " ").trim();
      if (t) lines.push(pad + JSON.stringify(t));
      return;
    }
    if (n.nodeType !== 1) return;
    const el = n;
    const a = attrs(el);
    lines.push(pad + "<" + el.tagName.toLowerCase() + (a ? " " + a : "") + ">");
    if (!top && STUB.some((s) => el.matches(s))) {
      lines.push(pad + "  …");
      for (const k of el.querySelectorAll(KEEP)) if (!k.parentElement.closest(KEEP) || !el.contains(k.parentElement.closest(KEEP))) walk(k, d + 1);
      return;
    }
    for (const c of el.childNodes) walk(c, d + 1);
  };
  if (sel) {
    const el = document.querySelector(sel);
    // 渡した要素そのものは「…」にしない（吹き出しなど、ふだんは中身を省くものを見るため）
    if (el) walk(el, 0, true);
    else lines.push("（" + sel + " が無い）");
    return lines.join("\n");
  }
  lines.push("html " + attrs(document.documentElement));
  walk(document.body, 0);
  return lines.join("\n");
})(${JSON.stringify(sel ?? null)})`;
const SERIALIZE = serializeOf();

async function start(project: string, p: number) {
  const server = spawn(process.execPath, [join(root, "packages/cli/bin/lim.mjs"), "studio", project, "--port", String(p)], { stdio: "ignore", env: { ...process.env, LIMINALIA_EXIT_WITH_PARENT: "1" } });
  const url = `http://localhost:${p}${STUDIO_PAGE}`;
  for (let i = 0; ; i++) {
    if (await fetch(url).then((r) => r.ok).catch(() => false)) break;
    if (i > 120) throw new Error("起動しません");
    await new Promise((r) => setTimeout(r, 500));
  }
  return { server, url };
}

type Page = {
  evaluate<T>(code: string): Promise<T>;
  waitForTimeout(ms: number): Promise<void>;
  setViewportSize(s: { width: number; height: number }): Promise<void>;
  locator(sel: string): { first(): { click(): Promise<void>; waitFor(o?: unknown): Promise<void> }; count(): Promise<number> };
  keyboard: { press(key: string): Promise<void> };
};

const sections: string[] = [];
const errors: string[] = [];
const snap = async (page: Page, name: string, wait = 350) => {
  await page.waitForTimeout(wait);
  sections.push(`== ${name}`, await page.evaluate<string>(SERIALIZE));
};
/** 制作画面の中で動かす（s は Studio、ed は台本の欄）。 */
const run = (page: Page, code: string) => page.evaluate(`(async () => { const s = window.__liminaliaStudioApp; ${code} })()`);
const watch = (page: { on(e: string, f: (x: never) => void): void }, where: string) => {
  page.on("pageerror", (e: Error) => errors.push(`${where}: ${e.message}`));
  page.on("console", (m: { type(): string; text(): string }) => m.type() === "error" && !/favicon|404|409|autoplay/i.test(m.text()) && errors.push(`${where}: ${m.text()}`));
};

const DIAG = (severity: string) => `[{ file: "start", line: 3, column: 1, severity: ${JSON.stringify(severity)}, code: "snap-test", message: "写しの確かめ" }]`;

/** 広い画面の場面（PC の制作画面）。 */
async function desktopScenes(page: Page) {
  await snap(page, "開いたところ", 2500);
  // 保存の状態
  for (const st of ["dirty", "saving", "error", "conflict", "readonly", "saved"]) {
    await run(page, `s.setStatus(${JSON.stringify(st)});`);
    sections.push(`== 保存 ${st}`, await page.evaluate<string>(serializeOf(".ed-status")));
  }
  await run(page, `s.saveFailed(new TypeError("offline"));`);
  await snap(page, "保存の失敗の帯");
  await run(page, `s.saveFailed(null);`);
  // 診断の丸（チェックのタブ）と、台本の見出しの問題の数
  for (const sev of ["error", "warning"]) {
    await run(page, `s.checkResult = { diagnostics: ${DIAG(sev)} }; s.diagnosticsChanged(1, ${DIAG(sev)});`);
    await snap(page, `診断 ${sev}`);
  }
  // 見出しの問題の数と字数の吹き出し（押して開き、Esc で閉じる）
  for (const [name, sel] of [["問題", ".ed-problems"], ["字数", ".ed-chars"]] as const) {
    // 字数のボタンは幅によって隠れるので、狭いときと同じく見出しの「…」から開く
    if (sel === ".ed-chars") await run(page, `s.charsPopover.showFrom(document.querySelector(".ed-more"));`);
    else await page.locator(sel).first().click();
    await page.waitForTimeout(200);
    sections.push(`== ${name}の吹き出し`, await page.evaluate<string>(serializeOf(".ed-status-popover:not([hidden])")));
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
  }
  await run(page, `s.checkResult = { diagnostics: [] }; s.coverageResult = null; s.overflowFound = null; s.testPlayProblems = []; s.diagnosticsChanged(0, []);`);
  await snap(page, "診断 無し");
  // 知らせ（元に戻す付きを積む）
  await run(page, `s.notify("一つ目の知らせ");`);
  await snap(page, "知らせ", 100);
  await run(page, `s.notify("戻せる知らせ", { label: "元に戻す", run() {} }); s.notify("次の知らせ");`);
  await snap(page, "知らせを積んだ", 100);
  await run(page, `s.clearUndoNotices();`);
  await snap(page, "積んだ知らせを片付けた", 100);
  // 知らせが消えるまで待つ（6 秒。このあとの場面で出たり消えたりして揺れないように）
  await page.waitForTimeout(6500);
  // 前に出ている画面
  for (const id of ["check", "map", "project", "timeline", "assets", "desk"]) {
    await run(page, `s.setSurface(${JSON.stringify(id)});`);
    await snap(page, `画面 ${id}`, 600);
  }
  await run(page, `await s.navigate(-1);`);
  await snap(page, "戻った", 600);
  await run(page, `s.setSurface("desk");`);
  // ズームと配色
  await run(page, `s.setZoom(1.25);`);
  await snap(page, "ズーム 125%");
  await run(page, `s.setZoom(1);`);
  for (let i = 0; i < 3; i++) {
    await run(page, `s.cycleTheme();`);
    await snap(page, `配色 ${i + 1}`, 150);
  }
  // 欄の開閉・表示の切り替え・たたむ
  for (const id of ["toc", "right", "filmstrip", "parts", "flow"]) {
    await run(page, `s.togglePanel(${JSON.stringify(id)});`);
    await snap(page, `欄 ${id} を切り替えた`, 200);
  }
  for (const id of ["toc", "right", "filmstrip", "parts", "flow"]) await run(page, `s.togglePanel(${JSON.stringify(id)});`);
  await run(page, `s.setBlockMode(false);`);
  await snap(page, "コード表示");
  await run(page, `s.setFold(true);`);
  await snap(page, "たたむ");
  await run(page, `s.setFold(false); s.setBlockMode(true);`);
  // 道筋の説明
  if ((await page.locator(".route-help-btn").count()) > 0) {
    await page.locator(".route-help-btn").first().click();
    await snap(page, "道筋の説明を開いた", 200);
    await page.locator(".route-help-btn").first().click();
  }
  // プレビューの言語
  // 覚えた言語（en）で選びを作る。選び直す（zh）、あふれるページから開く（原文）
  await run(page, `localStorage.setItem("liminalia.studio.previewLanguage." + s.project.id, "en"); s.api.translationStatus = async () => ({ languages: ["ja", "en", "zh"] }); await s.loadPreviewLanguages();`);
  await snap(page, "プレビューの言語");
  await run(page, `const sel = document.querySelector(".stage-lang"); sel.value = "zh"; sel.dispatchEvent(new Event("change"));`);
  sections.push("== プレビューの言語を選び直した", await page.evaluate<string>(serializeOf(".stage-lang")), await page.evaluate<string>(`localStorage.getItem("liminalia.studio.previewLanguage." + window.__liminaliaStudioApp.project.id)`));
  await run(page, `await s.openOverflow({ previewLanguage: "", file: "start", line: 3 });`);
  sections.push("== あふれるページから開いた", await page.evaluate<string>(serializeOf(".stage-lang")));
  await run(page, `const sel = document.querySelector(".stage-lang"); sel.value = "en"; sel.dispatchEvent(new Event("change"));`);
  await page.waitForTimeout(300);
  // プラグインの帯・取り込み直しの帯と結果
  await run(page, `s.project = { ...s.project, pluginErrors: [{ spec: "./plugins/x", message: "読めない" }] }; await s.debug.settled();`);
  await snap(page, "プラグインの帯");
  await run(page, `s.project = { ...s.project, pluginErrors: [] }; await s.debug.settled();`);
  await run(page, `s.project.importManaged = true; s.api.reimport = async () => ({ matched: 3, files: 2, problems: Array.from({ length: 12 }, (_, i) => "問題 " + i), reportPath: "import-report.txt" }); await s.open("epilogue"); await s.reimport();`);
  await snap(page, "取り込み直しの結果", 600);
  await run(page, `s.api.reimport = async () => { throw new Error("だめ"); }; await s.reimport();`);
  await snap(page, "取り込み直しの失敗", 300);
  await run(page, `s.unlock();`);
  await snap(page, "取り込みの鍵を外した", 300);
  await run(page, `s.project.importManaged = false; await s.open("start");`);
  await snap(page, "start に戻った", 800);
  // 上の帯が折り返す幅
  for (const width of [1100, 900, 700]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(500);
    sections.push(`== 幅 ${width} の上の帯`, (await page.evaluate<string>(serializeOf(".topbar"))).replace(/min-width: [0-9.]+px/, "min-width: …"));
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

const browser = await chromium.launch({ executablePath: findChromium(), args: ["--mute-audio"] });
// 1. PC の制作画面（ひな形の作品）
if (!process.env.SKIP_DESKTOP) {
  const dir = mkdtempSync(join(tmpdir(), "shell-snap-"));
  cpSync(join(root, "templates/default"), dir, { recursive: true });
  const { server, url } = await start(dir, port);
  try {
    const page = await browser.newPage({ locale: "ja-JP", viewport: { width: 1440, height: 900 } });
    await page.addInitScript(() => {
      localStorage.setItem("liminalia.studio.tourDone", "1");
      localStorage.setItem("liminalia.studio.blocks", "1");
      localStorage.setItem("liminalia.studio.closedPanels", '["flow","parts"]');
    });
    watch(page, "PC");
    await page.goto(url);
    await page.locator(".blk-line-row").first().waitFor();
    await desktopScenes(page);
  } finally {
    server.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}
// 2. スマホ版の組み立て（開発サーバーの ?lan=1 は指で使う組み立て。wide はその HTML の layout を書き換えて、ブラウザだけの版の 3 列にする）。
// スマホ版のフォルダを開く流れ（studio-mobile の openTestFolder）は main でも通らないので使わない
if (!process.env.SKIP_MOBILE) {
  const dir = mkdtempSync(join(tmpdir(), "shell-snap-m-"));
  cpSync(join(root, "templates/default"), dir, { recursive: true });
  const { server, url } = await start(dir, port + 1);
  try {
    for (const kind of ["touch", "wide"] as const) {
      const context = await browser.newContext(
        kind === "touch"
          ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "ja-JP" }
          : { viewport: { width: 1440, height: 900 }, locale: "ja-JP" },
      );
      const page = await context.newPage();
      watch(page, kind);
      // スマホは LAN 共有の中継を通る。中継が付ける印をまねる（制作画面とゲームのオリジンを分けない）
      await page.setExtraHTTPHeaders({ "x-liminalia-lan-proxy": "1" });
      await page.addInitScript(() => {
        localStorage.setItem("liminalia.studio.tourDone", "1");
        localStorage.setItem("liminalia.studio.blocks", "1");
      });
      if (kind === "wide")
        await page.route("**/__liminalia/studio?lan=1", async (route: { fetch(): Promise<{ text(): Promise<string> }>; fulfill(o: unknown): Promise<void> }) => {
          const body = (await (await route.fetch()).text()).replace('layout: "touch"', 'layout: "wide"');
          await route.fulfill({ body, contentType: "text/html" });
        });
      await page.goto(`${url}?lan=1`);
      await page.locator(".blk-line-row").first().waitFor({ timeout: 60_000 });
      await snap(page, `${kind} 開いたところ`, 2500);
      if (kind === "touch") {
        for (const pane of ["toc", "right", "check", "more", "script"]) {
          await run(page, `s.mobile.show(${JSON.stringify(pane)});`);
          await snap(page, `touch 欄 ${pane}`, 300);
        }
        await run(page, `s.togglePanel("parts");`);
        await snap(page, "touch パーツの欄", 300);
        await run(page, `s.togglePanel("parts");`);
        await run(page, `s.setSurface("map");`);
        await snap(page, "touch 画面 map", 500);
        await run(page, `s.setSurface("desk");`);
      }
      await run(page, `s.notify("戻せる知らせ", { label: "元に戻す", run() {} }); s.notify("次の知らせ");`);
      await snap(page, `${kind} 知らせを積んだ`, 100);
      await run(page, `s.setStatus("saving");`);
      await snap(page, `${kind} 保存中`, 100);
      await context.close();
    }
  } finally {
    server.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}
await browser.close();
// 画面のエラーは、ポートと呼び出しの経路を外して並べる（取るたびに変わるため）
sections.push("== 画面のエラー", [...new Set(errors.map((e) => e.split("\n").filter((l) => !/^\s+at |<--\[/.test(l)).join("\n").replace(/localhost:\d+/g, "localhost").replace(/token=[\w-]+/g, "token=…")))].sort().join("\n"));
writeFileSync(out, sections.join("\n\n"));
console.log("done", out);
