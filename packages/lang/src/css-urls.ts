/**
 * CSS の中で外を読むもの（@import、url()、image-set() の文字の URL）と、古いブラウザで動くもの（expression()、-moz-binding）を、
 * ブラウザが字を切るときと同じ読み方で探す（CSS Syntax の字句の切り方に沿う。DOM を使わない）。
 * 画面のテンプレートの掃除（@liminalia/web の system/template.ts の safeCss）、lim check の template-unsafe（screen-templates.ts）、
 * @html の style 属性（@liminalia/std の web/html.ts と、このパッケージの html.ts の html-external-url）が使う。
 *
 * 正規表現で字面を拾うと、次のような書き方が抜ける。ここではブラウザと同じに読むので拾える。
 * - CSS のエスケープ（\75rl( は url(、@\69mport は @import、url(\2f\2f host) は //host）
 * - url() を使わない書き方（image-set("…" 1x)、-webkit-image-set）
 * - 引用の中の ) や別の引用符（url("…a).png")）
 * - 外したあとに字がつながって出来るもの（@im@import x;port "…"）。これは cleanCss が、変わらなくなるまで繰り返して防ぐ
 */

/** 見つけたもの。start から end の手前までを replace に置き換えると外れる。 */
export interface CssHazard {
  start: number;
  end: number;
  /** 知らせる文に使う名前（@import、url(…)、image-set()、expression()、-moz-binding）。 */
  what: string;
  replace: string;
}

/** 文字の URL を、文字列を受け取る関数（image-set など）の中で URL として読む関数の名前。中で var() などを使ったものも外す。image() は対応するブラウザに備えて入れる。 */
const STRING_URL_FUNCTIONS = new Set(["image-set", "-webkit-image-set", "image", "src"]);

const isHex = (c: string) => /^[0-9a-fA-F]$/.test(c);
const isNewline = (c: string | undefined) => c === "\n" || c === "\r" || c === "\f";
const isSpace = (c: string | undefined) => c === " " || c === "\t" || isNewline(c);
/** 名前に使える字（英数字、-、_、ASCII でない字）。 */
const isNameChar = (c: string | undefined) => c !== undefined && (/^[A-Za-z0-9_-]$/.test(c) || c.charCodeAt(0) >= 0x80);
/** i の \ がエスケープを始めるか（後ろが改行でない）。 */
const escapeAt = (css: string, i: number) => css[i] === "\\" && !isNewline(css[i + 1]);

/** i の \ から始まるエスケープを解く（16 進は 6 桁までと、その後の空白一つ）。 */
function readEscape(css: string, i: number): { ch: string; end: number } {
  let j = i + 1;
  if (j >= css.length) return { ch: "�", end: j };
  if (!isHex(css[j]!)) return { ch: String.fromCodePoint(css.codePointAt(j)!), end: j + (css.codePointAt(j)! > 0xffff ? 2 : 1) };
  let hex = "";
  while (j < css.length && hex.length < 6 && isHex(css[j]!)) hex += css[j++];
  if (css[j] === "\r" && css[j + 1] === "\n") j += 2;
  else if (isSpace(css[j])) j++;
  const n = Number.parseInt(hex, 16);
  return { ch: n === 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff) ? "�" : String.fromCodePoint(n), end: j };
}

/** i から続く名前（エスケープを解いたもの）と、その終わり。 */
function readName(css: string, i: number): { name: string; end: number } {
  let name = "";
  let j = i;
  for (;;) {
    if (escapeAt(css, j)) {
      const e = readEscape(css, j);
      name += e.ch;
      j = e.end;
    } else if (isNameChar(css[j])) name += css[j++];
    else return { name, end: j };
  }
}

/** i の引用符から始まる文字列（解いた中身）と、その終わり。閉じずに改行が来たら、改行の手前で終わる（ブラウザと同じ）。 */
function readString(css: string, i: number): { value: string; end: number } {
  const quote = css[i];
  let value = "";
  let j = i + 1;
  while (j < css.length) {
    const c = css[j]!;
    if (c === quote) return { value, end: j + 1 };
    if (isNewline(c)) return { value, end: j };
    if (c === "\\") {
      // 文字列の中の \ と改行は、行を続けるだけ
      if (isNewline(css[j + 1])) {
        j += css[j + 1] === "\r" && css[j + 2] === "\n" ? 3 : 2;
        continue;
      }
      const e = readEscape(css, j);
      value += e.ch;
      j = e.end;
      continue;
    }
    value += c;
    j++;
  }
  return { value, end: j };
}

/** i から先で、深さ 0 の閉じ括弧 ) の次（無ければ終わり）。中の文字列とコメントは飛ばす。strings に中の文字列を集める。 */
function closeParen(css: string, i: number, strings?: string[]): number {
  let depth = 0;
  let j = i;
  while (j < css.length) {
    const c = css[j]!;
    if (c === "/" && css[j + 1] === "*") {
      const close = css.indexOf("*/", j + 2);
      j = close < 0 ? css.length : close + 2;
    } else if (c === '"' || c === "'") {
      const s = readString(css, j);
      strings?.push(s.value);
      j = s.end;
    } else if (c === "\\") j = escapeAt(css, j) ? readEscape(css, j).end : j + 1;
    else if (c === "(" || c === "[" || c === "{") {
      depth++;
      j++;
    } else if (c === ")" || c === "]" || c === "}") {
      j++;
      if (depth === 0) return c === ")" ? j : j - 1;
      depth--;
    } else j++;
  }
  return j;
}

/** url( の中身（i は ( の次）。引用の無い URL は、ブラウザが読めない形（引用符、括弧、途中の空白）なら bad。 */
function readUrl(css: string, i: number): { url: string; end: number; bad: boolean } {
  let j = i;
  while (isSpace(css[j])) j++;
  if (css[j] === '"' || css[j] === "'") {
    const s = readString(css, j);
    return { url: s.value, end: closeParen(css, s.end), bad: false };
  }
  let url = "";
  while (j < css.length) {
    const c = css[j]!;
    if (c === ")") return { url, end: j + 1, bad: false };
    if (isSpace(c)) {
      let k = j;
      while (isSpace(css[k])) k++;
      if (k >= css.length || css[k] === ")") return { url, end: Math.min(k + 1, css.length), bad: false };
      return { url, end: closeParen(css, k), bad: true };
    }
    if (c === '"' || c === "'" || c === "(" || c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f) return { url, end: closeParen(css, j), bad: true };
    if (c === "\\") {
      if (!escapeAt(css, j)) return { url, end: closeParen(css, j + 1), bad: true };
      const e = readEscape(css, j);
      url += e.ch;
      j = e.end;
      continue;
    }
    url += c;
    j++;
  }
  return { url, end: j, bad: false };
}

/** @import の終わり（深さ 0 の ; の次。; の前に { か } が来たらその手前、無ければ終わり）。 */
function atRuleEnd(css: string, i: number): number {
  let j = i;
  while (j < css.length) {
    const c = css[j]!;
    if (c === ";") return j + 1;
    if (c === "{" || c === "}") return j;
    if (c === "/" && css[j + 1] === "*") {
      const close = css.indexOf("*/", j + 2);
      j = close < 0 ? css.length : close + 2;
    } else if (c === '"' || c === "'") j = readString(css, j).end;
    else if (c === "(" || c === "[") j = closeParen(css, j + 1);
    else if (c === "\\") j = escapeAt(css, j) ? readEscape(css, j).end : j + 1;
    else j++;
  }
  return j;
}

/** 値を後から入れる関数（var()、env()、attr()）。 */
const LATE_VALUE_FUNCTIONS = new Set(["var", "env", "attr"]);

/** from から to の手前までに、値を後から入れる関数を呼んでいるか（文字列とコメントの中は見ない）。 */
function callsLateValue(css: string, from: number, to: number): boolean {
  let j = from;
  while (j < to) {
    const c = css[j]!;
    if (c === "/" && css[j + 1] === "*") {
      const close = css.indexOf("*/", j + 2);
      j = close < 0 ? css.length : close + 2;
    } else if (c === '"' || c === "'") j = readString(css, j).end;
    else if (isNameChar(c) || escapeAt(css, j)) {
      const { name, end } = readName(css, j);
      if (css[end] === "(" && LATE_VALUE_FUNCTIONS.has(name.toLowerCase())) return true;
      j = end;
    } else j++;
  }
  return false;
}

/**
 * CSS の中の、外を読むものと動くもの（一度読んだ分。外したあとに出来るものは cleanCss が繰り返して拾う）。
 * allowUrl は残してよい URL か（エスケープを解いた URL を渡す）。
 */
export function cssHazards(css: string, allowUrl: (url: string) => boolean): CssHazard[] {
  const out: CssHazard[] = [];
  let i = 0;
  while (i < css.length) {
    const c = css[i]!;
    if (c === "/" && css[i + 1] === "*") {
      const close = css.indexOf("*/", i + 2);
      i = close < 0 ? css.length : close + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      i = readString(css, i).end;
      continue;
    }
    if (c === "@" && (isNameChar(css[i + 1]) || escapeAt(css, i + 1))) {
      const { name, end } = readName(css, i + 1);
      if (name.toLowerCase() === "import") {
        const stop = atRuleEnd(css, end);
        out.push({ start: i, end: stop, what: "@import", replace: "" });
        i = stop;
      } else i = end;
      continue;
    }
    if (isNameChar(c) || escapeAt(css, i)) {
      const { name, end } = readName(css, i);
      const lower = name.toLowerCase();
      if (lower === "-moz-binding") {
        out.push({ start: i, end, what: "-moz-binding", replace: "" });
        i = end;
        continue;
      }
      if (css[end] !== "(") {
        i = end;
        continue;
      }
      if (lower === "url") {
        const u = readUrl(css, end + 1);
        if (u.bad || !allowUrl(u.url.trim())) out.push({ start: i, end: u.end, what: `url(${u.url.trim()})`, replace: "none" });
        i = u.end;
        continue;
      }
      if (lower === "expression") {
        const stop = closeParen(css, end + 1);
        out.push({ start: i, end: stop, what: "expression()", replace: "" });
        i = stop;
        continue;
      }
      if (STRING_URL_FUNCTIONS.has(lower)) {
        const strings: string[] = [];
        const stop = closeParen(css, end + 1, strings);
        // var() などで中の URL を後から入れるものは、前もって確かめられないので外す
        if (strings.some((s) => !allowUrl(s.trim())) || callsLateValue(css, end + 1, stop)) {
          out.push({ start: i, end: stop, what: `${lower}()`, replace: "none" });
          i = stop;
          continue;
        }
      }
      // 中の url() なども見るので、( の次から読み続ける
      i = end + 1;
      continue;
    }
    i++;
  }
  return out;
}

/** 見つけたものを置き換える。 */
function applyHazards(css: string, hazards: readonly CssHazard[]): string {
  let out = "";
  let at = 0;
  for (const h of hazards) {
    out += css.slice(at, h.start) + h.replace;
    at = h.end;
  }
  return out + css.slice(at);
}

/**
 * 外を読むものと動くものを外した CSS と、外したもの（行は 0 始まり。二度目からの行は、前に外したあとの CSS での行）。
 * 外したあとに字がつながって新しく出来たもの（@im@import x;port "…"）も、変わらなくなるまで繰り返して外す。
 * 置き換えるたびに短くなるので、繰り返しは必ず止まる。
 */
export function cleanCss(css: string, allowUrl: (url: string) => boolean): { css: string; removed: { what: string; line: number }[] } {
  const removed: { what: string; line: number }[] = [];
  let now = css;
  for (;;) {
    const hazards = cssHazards(now, allowUrl);
    if (hazards.length === 0) return { css: now, removed };
    for (const h of hazards) removed.push({ what: h.what, line: (now.slice(0, h.start).match(/\n/g) ?? []).length });
    now = applyHazards(now, hazards);
  }
}

/** style 属性の値が外を読むか（@html の style。url() は相対のパスも読めないので、どの URL も外を読むものとして数える）。 */
export function styleLoadsUrl(style: string): boolean {
  return /url\s*\(|expression\s*\(|@import/i.test(style) || cssHazards(style, () => false).length > 0;
}
