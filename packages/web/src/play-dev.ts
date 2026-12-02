import type { Diagnostic } from "@liminalia/lang";
import type { TestPlayDesktopApi, TestPlayDiagnostic, TestPlayMessage } from "@liminalia/studio/protocol";
import { devText } from "./dev-language.ts";
import type { SystemController } from "./plugin.ts";
import "./play-dev.css";

/**
 * テストプレイ（開発サーバーのプレイヤー。制作画面の舞台と設定の見本は除く）の開発用の道具。書き出しには入らない（main.ts が開発サーバーのときだけ読む）。
 * - シナリオが変わったら、舞台の上に「シナリオが変わりました」と「この場所から読み直す」を出す。読み直すと、今の状態を控え、台本を読み直してから
 *   同じ場所から続ける（SystemController.reloadHere。無いシステム画面は、今のページのセーブを loadSave で読み直し、それも無ければページを読み直す）。⇧R でも
 * - ⇧E とメニューの「このページをシナリオで開く」で、今のページ（選択肢ならその選択肢）の行を制作画面で開く
 * - 実行時の問題（無い素材、式の誤りなど）を右上に数で知らせ、押すとメニュー（コメントを追加、上の二つの操作、コメントの一覧を Studio で開く、
 *   問題の一覧。行を押すと制作画面で開く）を出す。制作画面のチェックにも「テストプレイ」の分類で送る
 * - M とメニューの「コメントを追加」で、今のページ（選択肢ならその選択肢）にコメントを付けるカードを出す（画面案「テストプレイのウィンドウ」）。
 *   ここから制作画面へ送るのは、場所（ファイルと行）、本文、スクリーンショットを添付するか、AI の入力欄に入れるかだけ。reviews/ に書くのは、
 *   知らせを受けた制作画面で、画像は開発サーバーがその行から再現して撮る（このページは、作品のファイルを読む口も書く口も持たない）。
 *   制作画面からは、未解決のコメントの数と、AI を使うかだけが届く（右上の「コメント N」と、「AI で修正」を出すかに使う）
 * 制作画面へは、制作アプリのテストプレイのウィンドウなら preload の口（window.liminaliaTestPlay）、ブラウザなら開発サーバーの WebSocket で渡す
 * （テストプレイはゲームのオリジンで動くので、制作画面へ BroadcastChannel が届かない。開発サーバーがつながっているページへ流す）。
 * キーは ⇧R、⇧E と M。⇧R と ⇧E は遊ぶ側の既定の割り当て（DEFAULT_KEYS）に無い。M は既定の割り当てでは「ミュート」だが、画面案に合わせて、
 * テストプレイではコメントが先に受ける（ミュートは、設定の画面と、作品が割り当てたほかのキーで切り替える）。作品がこれらのキーを割り当てていても、
 * テストプレイではこちらが先に受ける。
 */

/** @liminalia/studio の protocol.ts の TEST_PLAY_CHANNEL・TEST_PLAY_GLOBAL と同じ（遊ぶ側は制作画面のモジュールを読まない）。 */
const CHANNEL = "liminalia:test-play";
const GLOBAL = "liminaliaTestPlay";
/** 制作画面が「開く」を受けたかを待つ時間（ブラウザ）。 */
const ACK_TIMEOUT = 1000;
/** 制作画面がコメントを保存したかを待つ時間（行の中身を読み、reviews/ に書いてから返事が届く）。 */
const COMMENT_TIMEOUT = 6000;
/** 「保存しなかった」の返事のあと、ほかの制作画面（二つ目のタブ）の「保存した」を待つ時間。 */
const REJECT_GRACE = 700;
/** コメントの本文の長さの上限（@liminalia/studio の protocol.ts の TEST_PLAY_COMMENT_MAX と同じ）。 */
const COMMENT_MAX = 2000;
/** 隅と制作画面へ送らない実行時の知らせ（コンソールには出る）。 */
const IGNORED = new Set(["save-relocated"]);
/** 覚えておく問題の数（多すぎるときは古いものから捨てる）。 */
const PROBLEM_LIMIT = 200;

export interface PlayDevOptions {
  /** 道具を置く要素（舞台）。 */
  stage: HTMLElement;
  system: SystemController;
  /** 今のページの位置（選択肢ならその選択肢。まだ何も出していなければ null）。 */
  page(): { file: string; line: number } | null;
  /** 開発サーバーの知らせ（import.meta.hot）。 */
  hot: Pick<NonNullable<ImportMeta["hot"]>, "on" | "send">;
  /** 右上の道具の入口を出すか（撮影・自動確認の ?autostart=1 では出さない）。 */
  corner: boolean;
  /** 右上に開発時の位置表示を出しているか（その下に置く）。 */
  belowStatus: boolean;
  /**
   * コメントの道具（M、メニューの「コメントを追加」「コメントの一覧を Studio で開く」、カード、「コメント N」）を出すか。
   * AI の案で遊んでいるとき（台本が作業コピーのもので、行がプロジェクトの行と合わない）と、制作画面の中に並べた枠（案の比較）では出さない。
   */
  comment: boolean;
}

export interface PlayDev {
  /** 実行時の問題を受ける（main.ts の onDiagnostic から）。 */
  diagnostic(d: Diagnostic): void;
  /** この場所から読み直す。 */
  reloadHere(): Promise<void>;
  /** このページをシナリオで開く。制作画面が受けたら true。 */
  openHere(): Promise<boolean>;
  /** 今のページにコメントを付けるカードを出す（出せたら true。まだ何も出していなければ知らせて false）。 */
  commentHere(): boolean;
}

type Comment = Extract<TestPlayMessage, { type: "test-play-comment" }>;
type Asked = Extract<TestPlayMessage, { type: "test-play-open" | "test-play-reviews" }>;
/** コメントを送った結果。saved: 制作画面が保存した、rejected: 受けたが保存しなかった、closed: 制作画面が開いていない（返事が無い）。 */
type Sent = "saved" | "rejected" | "closed";

interface StudioLink {
  send(m: TestPlayMessage): void;
  /** 送って、制作画面が受けたかを返す（このページをシナリオで開く、コメントの一覧を開く）。 */
  open(m: Asked): Promise<boolean>;
  /** コメントを送って、保存されたかを返す。 */
  comment(m: Comment): Promise<Sent>;
}

/**
 * 制作画面への送り口。アプリのテストプレイのウィンドウはアプリの口、ほかは開発サーバーの WebSocket。
 * 制作画面からの返事（受けたこと、未解決のコメントの数）は onReply へ渡す。
 */
function studioLink(hot: PlayDevOptions["hot"], onReply: (m: TestPlayMessage) => void): StudioLink {
  /** 返事を待っている知らせ（id → 返事を受ける関数）。 */
  const waiting = new Map<string, (ok: boolean) => void>();
  const received = (m: TestPlayMessage) => {
    if (!m || typeof m !== "object") return;
    if (m.type === "test-play-ack") waiting.get(m.id)?.(m.ok !== false);
    else onReply(m);
  };
  /** 返事を待つ。ok の返事が来れば saved、保存しなかった返事だけなら rejected、何も来なければ closed。 */
  const answer = (id: string, timeout: number): Promise<Sent> =>
    new Promise<Sent>((resolve) => {
      let rejected: ReturnType<typeof setTimeout> | null = null;
      const done = (r: Sent) => {
        clearTimeout(timer);
        if (rejected) clearTimeout(rejected);
        waiting.delete(id);
        resolve(r);
      };
      const timer = setTimeout(() => done("closed"), timeout);
      waiting.set(id, (ok) => {
        if (ok) done("saved");
        // 制作画面のタブが二つあると、片方が書いて、もう片方は「保存済み」で断られることがある。保存したほうの返事を少し待つ
        else rejected ??= setTimeout(() => done("rejected"), REJECT_GRACE);
      });
    });
  const desktop = (window as unknown as Record<string, TestPlayDesktopApi | undefined>)[GLOBAL];
  if (desktop && typeof desktop.send === "function") {
    const replies = typeof desktop.onMessage === "function";
    if (replies) desktop.onMessage!(received);
    return {
      send: (m) => void desktop.send(m).catch(() => false),
      open: (m) => desktop.send(m).catch(() => false),
      comment: async (m) => {
        const wait = replies ? answer(m.id, COMMENT_TIMEOUT) : null;
        const delivered = await desktop.send(m).catch(() => {
          // アプリへ渡せなければ、制作画面が開いていないときと同じに扱う（カードに「Studio が開いていません」と出す）
          return false;
        });
        if (!delivered) {
          waiting.get(m.id)?.(false);
          return "closed";
        }
        // 返事を受ける口の無い前の版のアプリでは、制作画面へ渡せたことまでしか分からない
        return wait ?? "saved";
      },
    };
  }
  hot.on(CHANNEL, received);
  return {
    send: (m) => hot.send(CHANNEL, m),
    open: (m) => {
      const r = answer(m.id, ACK_TIMEOUT).then((x) => x === "saved");
      hot.send(CHANNEL, m);
      return r;
    },
    comment: (m) => {
      const r = answer(m.id, COMMENT_TIMEOUT);
      hot.send(CHANNEL, m);
      return r;
    },
  };
}

/** 知らせの id と session（小文字の英数字。コメントの id は、制作画面が reviews/ のファイル名の一部に使う）。 */
const id = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/** ⌘↩ の出し方（Mac のほかは Ctrl+↩）。 */
const SUBMIT_KEYS = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘↩" : "Ctrl+↩";

/** メニューの三つの点（16px）。 */
function dots(): SVGSVGElement {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", "M3 8h.01M8 8h.01M13 8h.01");
  svg.append(path);
  return svg;
}

export function installPlayDev(o: PlayDevOptions): PlayDev {
  /** 制作画面から届いた、未解決のコメントの数と、AI を使うか（届くまで null）。 */
  let comments: { count: number; ai: boolean } | null = null;
  const link = studioLink(o.hot, (m) => {
    if (!o.comment || m.type !== "test-play-comments" || !Number.isInteger(m.count) || m.count < 0) return;
    comments = { count: m.count, ai: m.ai === true };
    paintEntry();
    paintCard();
  });
  const session = id();
  link.send({ type: "test-play-start", session });

  const problems: TestPlayDiagnostic[] = [];
  const seen = new Set<string>();
  let banner: HTMLElement | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let menu: HTMLElement | null = null;
  /** コメントを付けるカード（開いていなければ null）。at は、開いたときのページ。 */
  let card: { el: HTMLElement; at: { file: string; line: number }; input: HTMLTextAreaElement; pin: HTMLElement; post: HTMLButtonElement; fix: HTMLButtonElement; note: HTMLElement; shot: boolean; busy: boolean } | null = null;

  /** 押したクリック・ホイール・指は本文の送りにしない。 */
  const shield = (el: HTMLElement) => {
    for (const type of ["click", "wheel", "pointerdown", "pointerup", "contextmenu"] as const) el.addEventListener(type, (e) => e.stopPropagation());
  };
  const button = (text: string, run: () => void, extra: Partial<HTMLButtonElement> & { keys?: string } = {}): HTMLButtonElement => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = text;
    if (extra.className) b.className = extra.className;
    if (extra.title) b.title = extra.title;
    if (extra.keys) b.setAttribute("aria-keyshortcuts", extra.keys);
    b.addEventListener("click", () => run());
    return b;
  };

  // ---- 右上の入口（コメントの数、問題の数）とメニュー ----

  const corner = document.createElement("div");
  corner.className = `lm-play-dev${o.belowStatus ? " is-below" : ""}`;
  shield(corner);
  const side = document.createElement("div");
  side.className = "lm-play-dev-side";
  const entry = button("", () => toggleMenu(), { className: "lm-play-dev-entry" });
  entry.setAttribute("aria-label", devText("テストプレイツール", "Test play tools"));
  entry.setAttribute("aria-haspopup", "true");
  entry.setAttribute("aria-expanded", "false");
  const entryText = document.createElement("span");
  entryText.className = "lm-play-dev-comments";
  const entryProblems = document.createElement("span");
  entryProblems.className = "lm-play-dev-count";
  entry.append(dots(), entryText, entryProblems);
  side.append(entry);
  corner.append(side);
  if (o.corner) o.stage.append(corner);

  const paintEntry = () => {
    const errors = problems.filter((p) => p.severity === "error").length;
    const warnings = problems.length - errors;
    entryProblems.classList.toggle("is-error", errors > 0);
    entryProblems.classList.toggle("is-warning", errors === 0 && warnings > 0);
    entryProblems.textContent = errors > 0 ? devText(`エラー ${errors}`, `${errors} ${errors === 1 ? "error" : "errors"}`) : warnings > 0 ? devText(`警告 ${warnings}`, `${warnings} ${warnings === 1 ? "warning" : "warnings"}`) : "";
    entryProblems.hidden = problems.length === 0;
    // 未解決のコメントの数（制作画面から届いたとき。0 と、届いていないときは、名前だけ）。コメントの道具を出さない所では、三つの点だけ
    const n = comments?.count ?? 0;
    entryText.textContent = !o.comment ? "" : n > 0 ? devText(`コメント ${n}`, `${n} ${n === 1 ? "comment" : "comments"}`) : devText("コメント", "Comments");
    entryText.hidden = !o.comment;
    if (menu) renderMenu();
  };

  function toggleMenu(): void {
    if (menu) closeMenu();
    else {
      menu = document.createElement("div");
      menu.className = "lm-play-dev-menu";
      menu.setAttribute("role", "menu");
      side.append(menu);
      entry.setAttribute("aria-expanded", "true");
      renderMenu();
      (menu.querySelector("button") as HTMLButtonElement | null)?.focus();
    }
  }

  function closeMenu(): void {
    menu?.remove();
    menu = null;
    entry.setAttribute("aria-expanded", "false");
  }

  /** メニューの一行（名前と、右にショートカット）。 */
  const item = (text: string, run: () => void, keys?: { label: string; aria: string }): HTMLButtonElement => {
    const b = button(text, run, keys ? { keys: keys.aria } : {});
    b.setAttribute("role", "menuitem");
    if (keys) {
      const k = document.createElement("span");
      k.className = "lm-play-dev-keys";
      k.textContent = keys.label;
      b.append(k);
    }
    return b;
  };

  function renderMenu(): void {
    if (!menu) return;
    const add = item(devText("コメントを追加", "Add a comment"), () => void api.commentHere(), { label: "M", aria: "M" });
    // カードを出しているあいだは、メニューの「コメントを追加」に印を付ける
    if (card) add.setAttribute("aria-current", "true");
    const items: HTMLElement[] = [
      ...(o.comment ? [add] : []),
      item(devText("この場所から読み直す", "Reload from here"), () => (closeMenu(), void api.reloadHere()), { label: "⇧R", aria: "Shift+R" }),
      item(devText("このページをシナリオで開く", "Open this page in the script"), () => (closeMenu(), void api.openHere()), { label: "⇧E", aria: "Shift+E" }),
      ...(o.comment ? [item(devText("コメントの一覧を Studio で開く", "Open the comment list in Studio"), () => (closeMenu(), void openReviews()))] : []),
    ];
    menu.replaceChildren(...items);
    if (problems.length === 0) return;
    const list = document.createElement("ul");
    list.className = "lm-play-dev-problems";
    for (const p of problems) {
      const li = document.createElement("li");
      const b = button("", () => (closeMenu(), void send(p.file, p.line)), { className: `is-${p.severity}` });
      b.setAttribute("role", "menuitem");
      const where = document.createElement("span");
      where.className = "lm-play-dev-where";
      where.textContent = `${p.file}.lim ${p.line}`;
      const text = document.createElement("span");
      text.textContent = p.message;
      b.append(where, text);
      li.append(b);
      list.append(li);
    }
    menu.append(list);
  }

  // ---- コメントを付けるカード（画面案「テストプレイのウィンドウ」） ----

  /** カードの、数と AI に頼る所を描き直す（番号、「AI で修正」を出すか、送っているあいだは押せない）。 */
  function paintCard(): void {
    if (!card) return;
    card.pin.textContent = String((comments?.count ?? 0) + 1);
    const empty = card.input.value.trim() === "";
    card.post.disabled = empty || card.busy;
    card.fix.disabled = empty || card.busy;
    // 「AI で修正」は、制作画面が AI を使うと知らせてきたときだけ
    card.fix.hidden = comments?.ai !== true;
  }

  function closeCard(): void {
    card?.el.remove();
    card = null;
    if (menu) renderMenu();
  }

  function openCard(at: { file: string; line: number }): void {
    if (card) {
      card.input.focus();
      return;
    }
    const el = document.createElement("div");
    el.className = "lm-play-dev-card";
    el.setAttribute("role", "group");
    el.setAttribute("aria-label", devText("コメントを追加", "Add a comment"));
    const pin = document.createElement("span");
    pin.className = "lm-play-dev-pin";
    const title = document.createElement("b");
    title.textContent = devText("この場面にコメント", "Comment on this scene");
    const where = document.createElement("span");
    where.textContent = devText(`${at.file}.lim ${at.line} 行、`, `${at.file}.lim line ${at.line}, `);
    // スクリーンショットを添付するか（撮るのは開発サーバー。ここからは真偽だけを送る）
    const shot = button(devText("スクリーンショットを添付", "attach a screenshot"), () => {
      if (!card) return;
      card.shot = !card.shot;
      shot.setAttribute("aria-checked", card.shot ? "true" : "false");
    }, { className: "lm-play-dev-shot" });
    shot.setAttribute("role", "checkbox");
    shot.setAttribute("aria-checked", "true");
    const sub = document.createElement("span");
    sub.className = "lm-play-dev-sub";
    sub.append(where, shot);
    const names = document.createElement("div");
    names.className = "lm-play-dev-card-names";
    names.append(title, sub);
    const head = document.createElement("div");
    head.className = "lm-play-dev-card-head";
    head.append(pin, names);
    const input = document.createElement("textarea");
    input.className = "lm-play-dev-input";
    input.rows = 2;
    input.maxLength = COMMENT_MAX;
    input.placeholder = devText("コメントを入力", "Write a comment");
    input.setAttribute("aria-label", input.placeholder);
    input.addEventListener("input", () => paintCard());
    const note = document.createElement("p");
    note.className = "lm-play-dev-note";
    note.setAttribute("role", "status");
    note.hidden = true;
    const post = button(devText("コメント", "Comment"), () => void submit(false), { className: "is-primary" });
    const kbd = document.createElement("kbd");
    kbd.textContent = SUBMIT_KEYS;
    post.append(kbd);
    const fix = button(devText("AI で修正", "Fix with AI"), () => void submit(true), { className: "lm-play-dev-fix" });
    const spacer = document.createElement("span");
    spacer.className = "lm-play-dev-spacer";
    const cancel = button(devText("キャンセル", "Cancel"), () => closeCard(), { className: "is-ghost" });
    const acts = document.createElement("div");
    acts.className = "lm-play-dev-card-acts";
    acts.append(post, fix, spacer, cancel);
    el.append(head, input, note, acts);
    corner.prepend(el);
    card = { el, at, input, pin, post, fix, note, shot: true, busy: false };
    paintCard();
    if (menu) renderMenu();
    input.focus();
  }

  /** コメントを制作画面へ送る（ai なら、保存したあと、制作画面の AI の入力欄の対象に入れてもらう。送信するのは作者）。失敗しても、書いた文は消さない。 */
  async function submit(ai: boolean): Promise<void> {
    const c = card;
    const body = c?.input.value.trim() ?? "";
    if (!c || body === "" || c.busy) return;
    c.busy = true;
    c.note.hidden = true;
    paintCard();
    const result = await link.comment({ type: "test-play-comment", id: id(), session, file: c.at.file, line: c.at.line, body: body.slice(0, COMMENT_MAX), shot: c.shot, ai: ai && comments?.ai === true });
    c.busy = false;
    if (card !== c) return;
    if (result === "saved") {
      closeCard();
      closeMenu();
      // 制作画面の AI の入力欄がどうなったか（対象に入った、一覧に足した、お知らせを出した）は、ここからは分からないので、渡したことだけを言う
      showBanner(ai ? devText("コメントを追加し、Studio の AI に渡しました", "Added the comment and passed it to Studio's AI") : devText("コメントを追加しました", "Added the comment"), [], 3000);
      return;
    }
    c.note.textContent = result === "closed" ? devText("Studio が開いていません", "Studio isn't open") : devText("コメントを追加できませんでした", "Couldn't add the comment");
    c.note.hidden = false;
    paintCard();
  }

  /** コメントの一覧を Studio で開く。 */
  async function openReviews(): Promise<void> {
    const ok = await link.open({ type: "test-play-reviews", id: id() });
    if (!ok) showBanner(devText("Studio が開いていません", "Studio isn't open"), [], 4000);
  }

  // ---- 舞台の上の知らせ（シナリオが変わった・制作画面が見つからない） ----

  function showBanner(text: string, actions: HTMLButtonElement[], until?: number): void {
    banner?.remove();
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = null;
    const b = document.createElement("div");
    b.className = "lm-play-dev-banner";
    b.setAttribute("role", "status");
    const span = document.createElement("span");
    span.textContent = text;
    b.append(span, ...actions, button(devText("閉じる", "Close"), () => hideBanner()));
    shield(b);
    o.stage.append(b);
    banner = b;
    if (until) toastTimer = setTimeout(() => hideBanner(), until);
  }

  function hideBanner(): void {
    banner?.remove();
    banner = null;
  }

  // シナリオが変わった（vite.config.ts の SCENARIO_CHANGED_EVENT）。遊んでいる最中だけ知らせる（タイトルから始めるプレイは新しい台本を読む）
  o.hot.on("liminalia:scenario-changed", () => {
    if (o.system.mode !== "game" || !o.system.runtime) return;
    showBanner(devText("シナリオが変わりました", "The script changed"), [button(devText("この場所から読み直す", "Reload from here"), () => void api.reloadHere(), { className: "is-primary", title: "⇧R", keys: "Shift+R" })]);
  });

  async function send(file: string, line: number): Promise<boolean> {
    const ok = await link.open({ type: "test-play-open", id: id(), file, line });
    if (!ok) showBanner(devText("Studio が開いていません", "Studio isn't open"), [], 4000);
    return ok;
  }

  const api: PlayDev = {
    diagnostic(d) {
      // セーブした位置がシナリオの変更でずれた（読み直したとき・前のセーブを読んだとき）のは、直すべき問題ではない
      if (IGNORED.has(d.code)) return;
      const key = `${d.file}:${d.line}:${d.code}:${d.message}`;
      if (seen.has(key)) return;
      seen.add(key);
      const p: TestPlayDiagnostic = { severity: d.severity, code: d.code, message: d.message, file: d.file, line: d.line };
      problems.push(p);
      if (problems.length > PROBLEM_LIMIT) problems.shift();
      link.send({ type: "test-play-diagnostic", session, diagnostic: p });
      paintEntry();
    },
    async reloadHere() {
      hideBanner();
      const system = o.system;
      if (system.reloadHere) {
        await system.reloadHere();
        return;
      }
      const rt = system.runtime;
      if (rt && system.loadSave) {
        await system.loadSave(rt.save());
        return;
      }
      location.reload();
    },
    async openHere() {
      const at = o.page();
      if (!at) return false;
      return send(at.file, at.line);
    },
    commentHere() {
      if (!o.comment) return false;
      const at = card?.at ?? o.page();
      if (!at) {
        showBanner(devText("コメントを追加できるページがありません", "There's no page to comment on"), [], 4000);
        return false;
      }
      openCard({ file: at.file, line: at.line });
      return true;
    },
  };
  paintEntry();

  // アプリのメニューの「この場所から読み直す」「このページをシナリオで開く」
  (window as unknown as Record<string, TestPlayDesktopApi | undefined>)[GLOBAL]?.onCommand?.((command) => {
    if (command === "reload") void api.reloadHere();
    else if (command === "open") void api.openHere();
  });

  // コメントのカードの中のキーは、ゲームへ渡さない（書いている文字で本文を送ったり、ゲームのショートカットが動いたりしないように）。
  // Esc でカードを閉じ、⌘↩ で送る。入力欄の文字の入力と、ボタンの Enter・Space は、ブラウザに任せる
  const inCard = (e: Event) => !!card && e.target instanceof Node && card.el.contains(e.target);
  for (const type of ["keyup", "keypress"] as const) {
    window.addEventListener(
      type,
      (e) => {
        if (inCard(e)) e.stopImmediatePropagation();
      },
      true,
    );
  }
  // ⇧R・⇧E・M（作品のキーより先に受ける。文字の入力欄では受けない）。M は、右上の道具とコメントの道具を出しているときだけ
  // （撮影・自動確認、AI の案で遊んでいるとき、制作画面の中に並べた枠では受けない。そこでは、M は今までどおりゲームのキー）
  window.addEventListener(
    "keydown",
    (e) => {
      if (inCard(e)) {
        e.stopImmediatePropagation();
        if (e.isComposing) return;
        if (e.key === "Escape") {
          e.preventDefault();
          closeCard();
        } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          void submit(false);
        }
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing || e.repeat) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || t instanceof HTMLTextAreaElement || (t instanceof HTMLInputElement && !["checkbox", "radio", "button", "range"].includes(t.type)))) return;
      const key = e.shiftKey ? (e.key === "R" || e.code === "KeyR" ? "R" : e.key === "E" || e.code === "KeyE" ? "E" : null) : o.corner && o.comment && (e.key === "m" || e.key === "M" || e.code === "KeyM") ? "M" : null;
      if (!key) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (key === "R") void api.reloadHere();
      else if (key === "E") void api.openHere();
      else api.commentHere();
    },
    true,
  );
  // メニューの外を押す・Esc で閉じる
  window.addEventListener(
    "pointerdown",
    (e) => {
      if (menu && !corner.contains(e.target as Node)) closeMenu();
    },
    true,
  );
  window.addEventListener(
    "keydown",
    (e) => {
      if (menu && e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeMenu();
        entry.focus();
      }
    },
    true,
  );

  return api;
}
