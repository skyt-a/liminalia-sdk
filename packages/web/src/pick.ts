import { PICK_MAX_ELEMENTS, PICK_NAME_MAX, PICK_SOURCE_MAX, parseSource, pickBox, pickDetailLabels, pickKey, pickLabels, pickNamed, unit, type PickBox, type PickDetail, type PickDetailKind, type PickElement, type PickKind, type PickReply } from "@liminalia/editor/pick";

/**
 * 制作画面の「プレビューの要素を指す」（docs/design/ai-mode.md 第 10 章 4）の、プレイヤーの側。開発サーバーのときだけ main.ts が読み込む（指すを始めるまで読まない）。
 * 開発サーバーのプレイヤーが描いた要素に付ける data-lim-source（"ファイル:行"。dom-host.ts の markSource）を使い、制作画面が頼んだ座標の下の要素を答える。
 * 行へ飛んだあとの背景と立ち絵は、セーブの状態から組み立て直したもの（dom-host.ts の restore）で、そのあいだ実行中の行が無いので、印が付かない。
 * その要素は、種類と名前（立ち絵は data-who のキャラクター、背景は data-bg の絵）だけを答える。それを出した行は、制作画面が自分の状態から引く。
 *
 * 入力は制作画面が受け持つ（マウスの動きと押す操作は制作画面の枠で受け、座標だけがここへ届く）ので、ここは入力を止めない。ゲームは入力を受けないから、
 * 指しても本文は進まず、舞台を止めていても指せる。ここが描くのは、指せる要素の囲み（点線）と、囲んでいる要素の枠と名札だけ（pointer-events を持たない）。
 * 親の画面（制作画面のオリジン）からの知らせだけを受ける（main.ts の installPick が、送り元の窓とオリジンを確かめてから渡す）。
 */

export interface Picker {
  /** 指す知らせなら扱って true（形の違うものは扱わない）。 */
  handle(m: unknown): boolean;
}

/** 指せる要素の候補。出した行の印のある要素と、印の無い立ち絵（data-who）、背景の絵（data-bg）。 */
const TARGETS = "[data-lim-source], .sprite[data-who], .background > [data-bg]";
const ORDER: Record<PickKind, number> = { message: 0, background: 1, sprite: 2, choice: 3 };
/** 囲みの再計算を、画面が変わり続けるあいだ、この間隔より近く行わない（ミリ秒）。 */
const REDRAW_MS = 120;
const Z = "2147483000";

type Found = PickElement & { el: HTMLElement };

/** 細かい DOM 要素の検出結果（コメント指定・別ウィンドウコメントで使う）。 */
export interface DetailedHit {
  el: HTMLElement;
  detail: PickDetail;
  element: PickElement | null;
}

const cleanText = (raw: string | null | undefined, max = 60): string =>
  (raw ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

function srcBase(el: Element | null): string {
  if (!(el instanceof HTMLImageElement)) return "";
  const raw = el.getAttribute("src") || el.currentSrc || "";
  if (!raw || raw.startsWith("data:")) return "";
  const clean = raw.split(/[?#]/)[0] ?? "";
  const seg = clean.split("/").pop() ?? "";
  try {
    return decodeURIComponent(seg);
  } catch {
    // 不正なパーセントエンコードの URL はそのまま返す
    return seg;
  }
}

function uiLabel(el: HTMLElement): string {
  const direct =
    cleanText(el.dataset.name) ||
    cleanText(el.getAttribute("aria-label")) ||
    cleanText(el.getAttribute("title")) ||
    cleanText(el.getAttribute("alt")) ||
    cleanText(el.textContent, 40) ||
    cleanText(el.dataset.lmScreen);
  if (direct) return direct;
  const img = srcBase(el.querySelector("img") ?? el);
  if (img) return cleanText(img, 40);
  if (el.id) return cleanText(el.id, 40);
  const cls = [...el.classList].find((c) => c && c !== "layer" && c !== "visible" && c !== "shown" && !c.startsWith("is-"));
  return cleanText(cls?.replace(/^lm-/, ""), 40);
}

/** 開発用オーバーレイ（ピッカー枠・コメント UI・テストプレイ道具）を検出対象から外す。 */
function ignored(el: Element): boolean {
  return !!el.closest("#lm-pick, .lm-stage-comment, .lm-play-dev");
}

/** 座標計算の基準となる舞台の矩形（別ウィンドウで黒帯が出ていても舞台に合わせる）。 */
export function stageBounds(): { left: number; top: number; width: number; height: number } {
  const stage = document.querySelector<HTMLElement>(".stage");
  if (stage) {
    const r = stage.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return { left: r.left, top: r.top, width: r.width, height: r.height };
  }
  return { left: 0, top: 0, width: window.innerWidth || 1, height: window.innerHeight || 1 };
}

/** 描いた要素から、指せる要素の種類。付けた印のある要素のうち、種類が決まるものだけ。 */
function kindOf(el: Element): PickKind | null {
  if (el.classList.contains("message")) return "message";
  if (el.classList.contains("choices")) return "choice";
  if (el.classList.contains("sprite")) return "sprite";
  if (el.closest(".background")) return "background";
  return null;
}

/** 見えているか（大きさがあり、透明でない）。 */
function shown(el: HTMLElement): boolean {
  if (el.getClientRects().length === 0) return false;
  const cs = getComputedStyle(el);
  return cs.visibility !== "hidden" && cs.display !== "none" && Number(cs.opacity) > 0.05;
}

function elementOf(el: HTMLElement): Found | null {
  const kind = kindOf(el);
  if (!kind) return null;
  const source = el.dataset.limSource;
  if (typeof source === "string") return source.length <= PICK_SOURCE_MAX && parseSource(source) ? { source, kind, el } : null;
  // 出した行の印が無い（状態から組み立て直した）背景と立ち絵は、種類と名前で答える
  const name = kind === "sprite" ? el.dataset.who : kind === "background" ? el.dataset.bg : undefined;
  const named = typeof name === "string" && name.length <= PICK_NAME_MAX ? pickNamed({ kind, name }) : null;
  return named ? { ...named, el } : null;
}

/** 今出ている、指せる要素（見えているものだけ。メッセージウィンドウ、背景、立ち絵、選択肢の順）。 */
function listing(): Found[] {
  const seen = new Set<string>();
  const out: Found[] = [];
  for (const node of document.querySelectorAll<HTMLElement>(TARGETS)) {
    const e = elementOf(node);
    if (!e || !shown(node)) continue;
    const key = pickKey(e);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out.sort((a, b) => ORDER[a.kind] - ORDER[b.kind]).slice(0, PICK_MAX_ELEMENTS);
}

/** 座標（0 から 1）の下で、いちばん手前の、指せる要素。 */
function under(x: number, y: number): Found | null {
  const b = stageBounds();
  for (const el of document.elementsFromPoint(b.left + x * b.width, b.top + y * b.height)) {
    if (ignored(el)) continue;
    const host = el.closest<HTMLElement>(TARGETS);
    const e = host ? elementOf(host) : null;
    if (e && shown(e.el)) return e;
  }
  return null;
}

/** 1つの DOM 要素を細かい要素種別（名前欄、個別選択肢、メニューボタン、プラグイン UI など）へ分類する。 */
function classifyDetail(el: Element): DetailedHit | null {
  if (ignored(el)) return null;
  // 1. メニュー・システム操作ボタン／バー
  const menu = el.closest<HTMLElement>(".lm-menubar-button, .lm-menu-button, .lm-menu-resume, .lm-screen button, .lm-dialog button, .lm-menubar, .lm-indicator");
  if (menu && shown(menu)) {
    const name = uiLabel(menu);
    return { el: menu, detail: { kind: "menu", ...(name ? { name } : {}) }, element: null };
  }
  // 2. 個別の選択肢ボタン
  const choiceBtn = el.closest<HTMLElement>(".choices button, .choices [role='button'], .choice-inline button, .choice-inline [role='button']");
  if (choiceBtn && shown(choiceBtn)) {
    const parent = choiceBtn.closest<HTMLElement>(".choices, [data-lim-source]");
    const found = parent ? elementOf(parent) : null;
    const name = uiLabel(choiceBtn);
    return { el: choiceBtn, detail: { kind: "choice", ...(name ? { name } : {}) }, element: found ? plain(found) : null };
  }
  // 3. 名前欄
  const nameEl = el.closest<HTMLElement>(".message .name, .nvl-name");
  if (nameEl && shown(nameEl) && cleanText(nameEl.textContent) !== "") {
    const msg = nameEl.closest<HTMLElement>(".message");
    const found = msg ? elementOf(msg) : null;
    const name = cleanText(nameEl.textContent, 60);
    return { el: nameEl, detail: { kind: "name", ...(name ? { name } : {}) }, element: found ? plain(found) : null };
  }
  // 4. 顔グラフィック
  const faceEl = el.closest<HTMLElement>(".message .face");
  if (faceEl && shown(faceEl) && (!(faceEl instanceof HTMLImageElement) || !!faceEl.getAttribute("src"))) {
    const msg = faceEl.closest<HTMLElement>(".message");
    const found = msg ? elementOf(msg) : null;
    const name = cleanText(faceEl.getAttribute("alt") || srcBase(faceEl), 60);
    return { el: faceEl, detail: { kind: "face", ...(name ? { name } : {}) }, element: found ? plain(found) : null };
  }
  // 5. プラグイン UI・HUD・オーバーレイ・システム画面パーツ
  const uiEl = el.closest<HTMLElement>(
    ".hud button, .hud [role='button'], .hud a, .hud input, .hud [data-name], .hud > *, .overlay button, .overlay [role='button'], .overlay [data-name], .overlay > *, .lm-sys [data-lm-screen] [data-name], .lm-panel, .lm-toast, .lm-captions .lm-caption, .lm-sys [data-lm-screen]",
  );
  if (uiEl && shown(uiEl) && !uiEl.classList.contains("lm-sys") && !uiEl.classList.contains("stage")) {
    const name = uiLabel(uiEl);
    return { el: uiEl, detail: { kind: "ui", ...(name ? { name } : {}) }, element: null };
  }
  // 6. メッセージウィンドウ
  const msg = el.closest<HTMLElement>(".message");
  if (msg && shown(msg)) {
    const found = elementOf(msg);
    return { el: msg, detail: { kind: "message" }, element: found ? plain(found) : null };
  }
  // 7. 選択肢の枠
  const choices = el.closest<HTMLElement>(".choices");
  if (choices && shown(choices)) {
    const found = elementOf(choices);
    return { el: choices, detail: { kind: "choice" }, element: found ? plain(found) : null };
  }
  // 8. 前景画像・演出レイヤー
  const imgEl = el.closest<HTMLElement>(".images > *, .fx > *");
  if (imgEl && shown(imgEl)) {
    const name = cleanText(imgEl.dataset.name || imgEl.dataset.plane || imgEl.getAttribute("alt") || srcBase(imgEl.querySelector("img") ?? imgEl), 60);
    const found = elementOf(imgEl);
    return { el: imgEl, detail: { kind: "image", ...(name ? { name } : {}) }, element: found ? plain(found) : null };
  }
  // 9. 立ち絵
  const sprite = el.closest<HTMLElement>(".sprite");
  if (sprite && shown(sprite)) {
    const found = elementOf(sprite);
    const name = cleanText(sprite.dataset.who, 60);
    return { el: sprite, detail: { kind: "sprite", ...(name ? { name } : {}) }, element: found ? plain(found) : null };
  }
  // 10. 背景
  const bg = el.closest<HTMLElement>(".background > [data-bg], .background > .lm-bg-color, .background [data-lim-source]");
  if (bg && shown(bg)) {
    const found = elementOf(bg);
    const name = cleanText(bg.dataset.bg || bg.dataset.bgColor, 60);
    return { el: bg, detail: { kind: "background", ...(name ? { name } : {}) }, element: found ? plain(found) : null };
  }
  return null;
}

/** 座標（舞台内の割合 0 から 1）の下で、いちばん手前の細かい DOM 要素を検出する。 */
export function detectDetailAt(x: number, y: number): DetailedHit | null {
  const b = stageBounds();
  for (const el of document.elementsFromPoint(b.left + x * b.width, b.top + y * b.height)) {
    const hit = classifyDetail(el);
    if (hit) return hit;
  }
  return null;
}

const DETAIL_CANDIDATES = [
  ".lm-menubar-button",
  ".lm-menu-button",
  ".lm-menu-resume",
  ".lm-screen button",
  ".lm-dialog button",
  ".lm-indicator",
  ".choices button",
  ".choices [role='button']",
  ".choice-inline button",
  ".choice-inline [role='button']",
  ".message .name",
  ".nvl-name",
  ".message .face",
  ".hud button",
  ".hud [role='button']",
  ".hud [data-name]",
  ".hud > *",
  ".overlay button",
  ".overlay [role='button']",
  ".overlay [data-name]",
  ".overlay > *",
  ".lm-panel",
  ".lm-toast",
  ".lm-captions .lm-caption",
  ".message",
  ".images > *",
  ".fx > *",
  ".sprite",
  ".background > [data-bg]",
  ".background > .lm-bg-color",
].join(", ");

const DETAIL_PRIORITY: Record<PickDetailKind, number> = {
  menu: 9,
  choice: 8,
  name: 8,
  face: 7,
  ui: 7,
  image: 5,
  sprite: 4,
  message: 3,
  background: 1,
};

/** 矩形範囲（舞台内の割合 0 から 1）に最も合う細かい DOM 要素を検出する。 */
export function detectDetailInBox(box: PickBox): DetailedHit | null {
  const b = stageBounds();
  const rx1 = b.left + box.x * b.width;
  const ry1 = b.top + box.y * b.height;
  const rx2 = rx1 + box.width * b.width;
  const ry2 = ry1 + box.height * b.height;
  const boxArea = Math.max(1, (rx2 - rx1) * (ry2 - ry1));
  let best: { hit: DetailedHit; score: number } | null = null;
  const seen = new Set<HTMLElement>();
  for (const node of document.querySelectorAll<HTMLElement>(DETAIL_CANDIDATES)) {
    if (seen.has(node) || ignored(node) || !shown(node)) continue;
    const hit = classifyDetail(node);
    if (!hit || seen.has(hit.el)) continue;
    seen.add(hit.el);
    const r = hit.el.getBoundingClientRect();
    const ix = Math.max(0, Math.min(rx2, r.right) - Math.max(rx1, r.left));
    const iy = Math.max(0, Math.min(ry2, r.bottom) - Math.max(ry1, r.top));
    const inter = ix * iy;
    if (inter <= 0) continue;
    const elArea = Math.max(1, r.width * r.height);
    // 矩形と要素の一致度（要素に対する被覆率と矩形に対する占有率の調和）＋細かい要素の優先度
    const coverEl = inter / elArea;
    const coverBox = inter / boxArea;
    const fit = (coverEl * 0.6 + coverBox * 0.4) * (1 + DETAIL_PRIORITY[hit.detail.kind] * 0.15);
    if (!best || fit > best.score) best = { hit, score: fit };
  }
  return best?.hit ?? detectDetailAt(box.x + box.width / 2, box.y + box.height / 2);
}

/** 囲みと名札のほかの項目（el）を除いた、知らせに載せる形。 */
const plain = (e: Found): PickElement => ("source" in e ? { source: e.source, kind: e.kind } : { kind: e.kind, name: e.name });

export function createPicker(o: { reply(m: PickReply): void }): Picker {
  let active = false;
  let detailMode = false;
  let labels = pickLabels(null);
  let detailLabels = pickDetailLabels(null);
  let hover: PickElement | null = null;
  let hoverDetail: DetailedHit | null = null;
  /** 囲んでおく要素。行の印（"ファイル:行"。その行のどの種類の要素も囲む）か、種類と名前の要素の鍵（pickKey）。 */
  let markedSource: string | null = null;
  let marked: string | null = null;
  let layer: HTMLElement | null = null;
  let observer: MutationObserver | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let last = "";

  const box = (parent: HTMLElement, r: DOMRect, solid: boolean) => {
    const b = document.createElement("div");
    b.style.cssText = `position:fixed;box-sizing:border-box;pointer-events:none;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;border:${solid ? "2px solid #7c5cff" : "1.5px dashed rgba(124,92,255,.85)"};outline:1px solid rgba(255,255,255,.4);${solid ? "background:rgba(124,92,255,.12);" : ""}`;
    parent.append(b);
    return b;
  };

  /** 囲みを描き直す（指せる要素の点線と、囲んでいる要素の枠と名札）。 */
  const draw = () => {
    if (!layer) return;
    layer.replaceChildren();
    const all = listing();
    const hovered = hover ? pickKey(hover) : null;
    for (const e of all) {
      const key = pickKey(e);
      const solid = !detailMode && key === hovered;
      const marks = solid || key === marked || ("source" in e && e.source === markedSource);
      const b = box(layer, e.el.getBoundingClientRect(), marks);
      if (!marks) continue;
      const at = "source" in e ? parseSource(e.source)! : null;
      const tag = document.createElement("div");
      // 出した行の印が無い要素の名札は、種類と名前（行は、制作画面が自分の状態から引く）
      tag.textContent = (at ? `${at.file}.lim:${at.line}  ${labels[e.kind]}` : `${labels[e.kind]}  ${"name" in e ? e.name : ""}`).trim();
      tag.style.cssText = "position:absolute;left:-2px;bottom:100%;margin-bottom:2px;padding:2px 6px;background:#5b3fd0;color:#fff;font:12px/1.5 ui-monospace,monospace;white-space:nowrap;pointer-events:none;";
      b.append(tag);
    }
    if (detailMode && hoverDetail && hoverDetail.el.isConnected && shown(hoverDetail.el)) {
      const r = hoverDetail.el.getBoundingClientRect();
      const b = box(layer, r, true);
      const tag = document.createElement("div");
      const kindLabel = detailLabels[hoverDetail.detail.kind] || hoverDetail.detail.kind;
      tag.textContent = hoverDetail.detail.name ? `${kindLabel}  ${hoverDetail.detail.name}` : kindLabel;
      const below = r.top < 26;
      tag.style.cssText = `position:absolute;left:-2px;${below ? "top:100%;margin-top:2px" : "bottom:100%;margin-bottom:2px"};padding:2px 6px;background:#5b3fd0;color:#fff;font:12px/1.5 ui-monospace,monospace;white-space:nowrap;pointer-events:none;`;
      b.append(tag);
    }
    // 一覧は、変わったときだけ送る
    const elements: PickElement[] = all.map(plain);
    const key = JSON.stringify(elements);
    if (key !== last) {
      last = key;
      o.reply({ type: "liminalia:pick-elements", elements });
    }
  };

  const redraw = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      if (active) draw();
    }, REDRAW_MS);
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    o.reply({ type: "liminalia:pick-ended" });
    stop();
  };

  function start(): void {
    if (active) return;
    active = true;
    last = "";
    layer = document.createElement("div");
    layer.id = "lm-pick";
    layer.style.cssText = `position:fixed;inset:0;pointer-events:none;z-index:${Z};`;
    document.body.append(layer);
    // 画面が変わり続けても（文字送り、演出）重くならないよう、間隔を空けて測り直す
    observer = new MutationObserver(redraw);
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-lim-source", "class", "style"] });
    window.addEventListener("resize", redraw);
    window.addEventListener("keydown", onKey, true);
    draw();
  }

  function stop(): void {
    if (!active) return;
    active = false;
    observer?.disconnect();
    observer = null;
    if (timer) clearTimeout(timer);
    timer = null;
    window.removeEventListener("resize", redraw);
    window.removeEventListener("keydown", onKey, true);
    layer?.remove();
    layer = null;
    hover = null;
    hoverDetail = null;
    detailMode = false;
    marked = null;
    markedSource = null;
  }

  return {
    handle(m) {
      const v = m as { type?: unknown; labels?: unknown; detail?: unknown; detailLabels?: unknown; at?: unknown; x?: unknown; y?: unknown; box?: unknown; source?: unknown; named?: unknown } | null;
      switch (v?.type) {
        case "liminalia:pick-start":
          labels = pickLabels(v.labels);
          detailMode = v.detail === true;
          detailLabels = pickDetailLabels(v.detailLabels, labels);
          start();
          return true;
        case "liminalia:pick-stop":
          stop();
          return true;
        case "liminalia:pick-hover": {
          if (!active) return true;
          const at = v.at as { x?: unknown; y?: unknown } | null;
          if (detailMode) {
            const hit = at && unit(at.x) && unit(at.y) ? detectDetailAt(at.x, at.y) : null;
            hoverDetail = hit;
            hover = hit?.element ?? null;
            draw();
            o.reply({ type: "liminalia:pick-hovered", element: hover, detail: hit?.detail ?? null });
          } else {
            const e = at && unit(at.x) && unit(at.y) ? under(at.x, at.y) : null;
            hover = e ? plain(e) : null;
            draw();
            o.reply({ type: "liminalia:pick-hovered", element: hover });
          }
          return true;
        }
        case "liminalia:pick-at": {
          // 座標が 0 から 1 の数でなければ、答えない
          if (!active || !unit(v.x) || !unit(v.y)) return true;
          if (detailMode) {
            const hit = detectDetailAt(v.x, v.y);
            o.reply({ type: "liminalia:pick-result", element: hit?.element ?? null, detail: hit?.detail ?? null });
          } else {
            const e = under(v.x, v.y);
            o.reply({ type: "liminalia:pick-result", element: e ? plain(e) : null });
          }
          return true;
        }
        case "liminalia:pick-box": {
          if (!active) return true;
          const b = pickBox(v.box);
          if (!b) return true;
          if (detailMode) {
            const hit = detectDetailInBox(b);
            o.reply({ type: "liminalia:pick-result", element: hit?.element ?? null, detail: hit?.detail ?? null });
          } else {
            const e = under(b.x + b.width / 2, b.y + b.height / 2);
            o.reply({ type: "liminalia:pick-result", element: e ? plain(e) : null });
          }
          return true;
        }
        case "liminalia:pick-mark":
          if (!active) return true;
          // 囲むのは、行の印（source）の要素か、種類と名前（named）の要素。行の印は、同じ行のどの種類の要素も囲む
          marked = null;
          markedSource = typeof v.source === "string" && v.source.length <= PICK_SOURCE_MAX && parseSource(v.source) ? v.source : null;
          if (!markedSource) {
            const named = pickNamed(v.named);
            marked = named ? pickKey(named) : null;
          }
          draw();
          return true;
        default:
          return false;
      }
    },
  };
}
