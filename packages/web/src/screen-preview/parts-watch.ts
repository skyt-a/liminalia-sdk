import type { PartHit, PartRect, PartsMessage, PartsReply } from "@liminalia/studio/protocol";

/**
 * ゲームの画面のタブの「部品を選ぶ」の、見本（ゲームのオリジン）の側。制作画面は見本の DOM を読めない（オリジンが違う）ので、
 * 頼まれた部品の枠の位置をここで測って返し、押したところの部品を探して返す（PartsMessage・PartsReply）。
 * 制作画面の側は @liminalia/studio の client/screen-parts.tsx。
 */

const BOX_LIMIT = 40;

function rectOf(el: Element | null | undefined): PartRect | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

function matches(el: Element, selector: string): boolean {
  try {
    return el.matches(selector);
  } catch {
    // 読めないセレクタは合わない
    return false;
  }
}

function all(selector: string): Element[] {
  try {
    return [...document.querySelectorAll(selector)];
  } catch {
    // 書きかけのセレクタは読めない
    return [];
  }
}

/** 色が透けきっているか（transparent、アルファが 0）。 */
function clearColor(color: string): boolean {
  return color === "transparent" || /^rgba\(.*,\s*0\)$/.test(color) || /\/\s*0%?\)$/.test(color);
}

/**
 * 何も描いていない要素か（子の要素も文字も無く、背景、枠線、影、::before と ::after の中身も無い）。選択肢を出していないあいだの選択肢の層のように、
 * 画面を覆っていても見えない。押したところの部品を探すとき、下に見えている部品より先に選ばない。
 */
export function paintsNothing(el: Element): boolean {
  if (el.childElementCount > 0 || (el.textContent ?? "").trim() !== "") return false;
  if (/^(img|canvas|video|svg|input|textarea|select|iframe)$/i.test(el.tagName)) return false;
  const s = getComputedStyle(el);
  if (s.backgroundImage !== "none" || !clearColor(s.backgroundColor) || s.boxShadow !== "none") return false;
  if (["top", "right", "bottom", "left"].some((side) => parseFloat(s.getPropertyValue(`border-${side}-width`)) > 0 && s.getPropertyValue(`border-${side}-style`) !== "none")) return false;
  for (const pseudo of ["::before", "::after"]) {
    const content = getComputedStyle(el, pseudo).content;
    if (content !== "none" && content !== "normal") return false;
  }
  return true;
}

/**
 * 見本の (x, y) にある部品。重なった要素の上から、要素と祖先が部品に合うかを見る。何も描いていない要素（空の層）に合った部品は、
 * 選んでいる画面（候補の先頭の画面）の部品で、下に見えている部品が無いときだけ返す。
 */
export function partAt(x: number, y: number, candidates: readonly { screen: string; selector: string }[]): PartHit | null {
  if (!document.head) return null;
  // 押せない層（pointer-events: none の演出や字幕）も選べるように、測る間だけ押せるものとして扱う
  const style = document.createElement("style");
  style.textContent = "*{pointer-events:auto!important}";
  document.head.append(style);
  let stack: Element[];
  try {
    stack = document.elementsFromPoint(x, y);
  } finally {
    style.remove();
  }
  let unseen: PartHit | null = null;
  for (const top of stack) {
    for (let a: Element | null = top; a; a = a.parentElement) {
      for (const c of candidates) {
        if (!matches(a, c.selector)) continue;
        const hit: PartHit = { screen: c.screen, selector: c.selector, index: all(c.selector).indexOf(a), rect: rectOf(a) };
        if (!paintsNothing(a)) return hit;
        // 選んでいる画面（候補の先頭の画面）の部品だけ、見えなくても残す。ほかの画面の空の層は選ばない
        if (c.screen === candidates[0]?.screen) unseen ??= hit;
      }
    }
  }
  return unseen;
}

/** 制作画面（parentOrigin）からの頼みを受け、選んでいる間は毎フレーム枠の位置を返す。 */
export function installPartsWatch(parentOrigin: string): void {
  if (window.parent === window) return;
  let watch: Extract<PartsMessage, { type: "liminalia:parts-watch" }> | null = null;
  let raf = 0;
  const post = (m: PartsReply) => window.parent.postMessage(m, parentOrigin);
  const tick = () => {
    raf = 0;
    if (!watch) return;
    const w = watch;
    let hover: PartRect | null = null;
    if (w.hover) {
      const hit = partAt(w.hover.x, w.hover.y, w.candidates);
      hover = hit?.rect ?? null;
    }
    let picked: PartRect | null = null;
    if (w.picked) {
      const list = all(w.picked.selector);
      picked = rectOf(list[Math.min(w.picked.index, list.length - 1)]);
    }
    const related: PartRect[] = [];
    for (const s of w.related) for (const el of all(s)) if (related.length < BOX_LIMIT) related.push(rectOf(el)!);
    let css: PartRect[] = [];
    for (const s of w.css) {
      const list = all(s);
      if (list.length > 0) {
        css = list.slice(0, BOX_LIMIT).map((el) => rectOf(el)!);
        break;
      }
    }
    post({ type: "liminalia:parts-boxes", hover, picked, related, css });
    raf = requestAnimationFrame(tick);
  };
  window.addEventListener("message", (e: MessageEvent<PartsMessage>) => {
    if (e.source !== window.parent || e.origin !== parentOrigin) return;
    const m = e.data;
    if (m?.type === "liminalia:parts-watch") {
      watch = m;
      if (!raf) raf = requestAnimationFrame(tick);
    } else if (m?.type === "liminalia:parts-unwatch") {
      watch = null;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    } else if (m?.type === "liminalia:parts-hit") {
      post({ type: "liminalia:parts-hit", id: m.id, hit: partAt(m.x, m.y, m.candidates) });
    }
  });
}
