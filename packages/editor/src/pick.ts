/**
 * プレビューの要素を指す（docs/design/ai-mode.md 第 10 章 4、第 7 章）。プレイヤー（ゲームのオリジン）と制作画面のあいだの postMessage の形と、
 * 制作画面が受けるときの確かめ方（画面なし。pickReply）。
 *
 * 入力（マウスの動きと押す操作）は制作画面が受け持ち、座標（0 から 1。枠の中の割合）だけをプレイヤーへ送る。ゲームのページは入力を受けないので、
 * 指しても本文は進まず、一時停止中も指せる。プレイヤーは、開発サーバーのとき描いた要素に付ける data-lim-source（ファイル:行）で、座標の下の要素を答える。
 * 行へ飛んだあとの背景と立ち絵は、状態から組み立て直したもので、出した行の印が無い。その要素は、種類と名前（立ち絵のキャラクター、背景の絵）だけを答え、
 * それを出した行は、制作画面が自分の状態（シナリオの行の状態）から引く。届いた名前は使わず、自分の状態にある名前と合うものだけを通す。
 *
 * ゲームのページには作品のスクリプトが動くので、届いた知らせは信用しない。制作画面は、指す待ちのあいだだけ、その枠から、この関数が読める形のものだけを
 * 受ける（ファイルと行は、制作画面が知っているシナリオの中のものだけ。文字は受け取らない）。起きるのは対象のタグと入力欄が開くまでで、
 * 送信、書き込み、画面の移動は起こさない。この口は、開発サーバーのテストプレイの知らせの中継（origin-split.ts）とは別で、親と枠の直接の postMessage だけ。
 */

/** 指せる要素の種類。message: メッセージウィンドウ、background: 背景、sprite: 立ち絵、choice: 選択肢。 */
export const PICK_KINDS = ["message", "background", "sprite", "choice"] as const;
export type PickKind = (typeof PICK_KINDS)[number];

/**
 * 細かい DOM 要素の種類（コメントの画面指定で使う）。
 * message: メッセージウィンドウ、name: 名前欄、face: 顔グラフィック、background: 背景、sprite: 立ち絵、
 * choice: 選択肢（個別ボタンを含む）、menu: メニュー／クイックメニュー、image: 画像／演出、ui: プラグイン UI／画面パーツ。
 */
export const PICK_DETAIL_KINDS = ["message", "name", "face", "background", "sprite", "choice", "menu", "image", "ui"] as const;
export type PickDetailKind = (typeof PICK_DETAIL_KINDS)[number];

/** 細かい DOM 要素の検出結果（名前欄の文字、個別選択肢の文、メニューボタン名、プラグイン UI 要素名など）。 */
export interface PickDetail {
  kind: PickDetailKind;
  name?: string;
}

/** 画面上の矩形範囲（0 から 1 の割合）。 */
export interface PickBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 出した行の印のある要素（source は data-lim-source と同じ "ファイル:行"。ファイルは拡張子 .lim を除いた名前）。 */
export interface PickSourced {
  source: string;
  kind: PickKind;
}

/** 名前で答える要素の種類（状態から組み立て直した、出した行の印の無い背景と立ち絵）。 */
export const PICK_NAMED_KINDS = ["background", "sprite"] as const;

/** 出した行の印の無い要素。name は、立ち絵ならキャラクター（data-who）、背景なら絵（data-bg）。 */
export interface PickNamed {
  kind: (typeof PICK_NAMED_KINDS)[number];
  name: string;
}

/** 指せる要素。 */
export type PickElement = PickSourced | PickNamed;

/** 画面 → プレイヤー。プレイヤーは、親の画面（制作画面のオリジン）からだけ受ける。 */
export type PickMessage =
  /** 指すを始める。labels はプレイヤーが枠の名札に出す種類の名前（画面の言葉。textContent だけで出す）。detail が true なら細かい DOM 要素も検出する。 */
  | { type: "liminalia:pick-start"; labels: Record<PickKind, string>; detail?: boolean; detailLabels?: Partial<Record<PickDetailKind, string>> }
  /** 座標（0 から 1）の下の要素を枠で囲む。null なら囲みを外す。 */
  | { type: "liminalia:pick-hover"; at: { x: number; y: number } | null }
  /** 座標の下の要素を答えさせる（pick-result）。 */
  | { type: "liminalia:pick-at"; x: number; y: number }
  /** 矩形範囲（0 から 1）の中の要素を答えさせる（pick-result）。 */
  | { type: "liminalia:pick-box"; box: PickBox }
  /** 一覧で選んでいる要素を枠で囲む（null なら外す）。出した行の印の無い要素は、named で種類と名前を渡す。 */
  | { type: "liminalia:pick-mark"; source: string | null; named?: PickNamed | null }
  /** 指すをやめる（囲みを外す）。 */
  | { type: "liminalia:pick-stop" };

/** プレイヤー → 画面。 */
export type PickReply =
  /** 今出ている、指せる要素（見えているものだけ。PICK_MAX_ELEMENTS まで）。指すを始めたときと、画面が変わったときに送る。 */
  | { type: "liminalia:pick-elements"; elements: PickElement[] }
  /** 囲んでいる要素（pick-hover の答え。無ければ null）。detail は細かい DOM 要素モード時のみ。 */
  | { type: "liminalia:pick-hovered"; element: PickElement | null; detail?: PickDetail | null }
  /** pick-at / pick-box の答え（座標の下に指せる要素が無ければ null）。detail は細かい DOM 要素モード時のみ。 */
  | { type: "liminalia:pick-result"; element: PickElement | null; detail?: PickDetail | null }
  /** プレイヤーの側で指すを抜けた（Esc を押した）。 */
  | { type: "liminalia:pick-ended" };

/** 一覧に出す要素の数と、source の長さの上限。 */
export const PICK_MAX_ELEMENTS = 32;
export const PICK_SOURCE_MAX = 200;
/** 名札に出す種類の名前の長さの上限。 */
export const PICK_LABEL_MAX = 40;
/** 名前で答える要素の、名前の長さの上限。 */
export const PICK_NAME_MAX = 200;

/** "ファイル:行" を分ける（行は 1 から 6 桁まで）。読めなければ null。 */
export function parseSource(source: unknown): { file: string; line: number } | null {
  if (typeof source !== "string" || source.length > PICK_SOURCE_MAX) return null;
  const at = source.lastIndexOf(":");
  if (at <= 0) return null;
  const file = source.slice(0, at);
  const digits = source.slice(at + 1);
  if (!/^[1-9]\d{0,5}$/.test(digits)) return null;
  return { file, line: Number(digits) };
}

/** 種類と名前の要素を、決まった形にする（背景か立ち絵で、名前が空でなく、長すぎないもの）。違えば null。 */
export function pickNamed(v: unknown): PickNamed | null {
  if (!v || typeof v !== "object") return null;
  const e = v as { kind?: unknown; name?: unknown };
  const kind = PICK_NAMED_KINDS.find((k) => k === e.kind);
  if (!kind || typeof e.name !== "string" || e.name === "" || e.name.length > PICK_NAME_MAX) return null;
  return { kind, name: e.name };
}

const element = (v: unknown): PickElement | null => {
  if (!v || typeof v !== "object") return null;
  const e = v as { source?: unknown; kind?: unknown };
  // 出した行の印が無ければ、種類と名前の形だけを読む（両方あれば、行の印）
  if (e.source === undefined) return pickNamed(v);
  const kind = PICK_KINDS.find((k) => k === e.kind);
  if (!kind || !parseSource(e.source)) return null;
  return { source: e.source as string, kind };
};

/** 同じ要素かを見分ける鍵（一覧の重なりと、囲みに使う）。 */
export const pickKey = (e: PickElement): string => ("source" in e ? `${e.kind}|${e.source}` : `${e.kind}||${e.name}`);

/** 細かい DOM 要素の検出結果を、決まった形にする。違えば null。 */
export function pickDetail(v: unknown): PickDetail | null {
  if (!v || typeof v !== "object") return null;
  const e = v as { kind?: unknown; name?: unknown };
  const kind = PICK_DETAIL_KINDS.find((k) => k === e.kind);
  if (!kind) return null;
  if (e.name === undefined) return { kind };
  if (typeof e.name !== "string") return null;
  const name = e.name.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, PICK_NAME_MAX);
  return name ? { kind, name } : { kind };
}

/** 矩形（0 から 1、幅と高さが正）の形を整える。違えば null。 */
export function pickBox(v: unknown): PickBox | null {
  if (!v || typeof v !== "object") return null;
  const b = v as { x?: unknown; y?: unknown; width?: unknown; height?: unknown };
  if (!unit(b.x) || !unit(b.y) || !unit(b.width) || !unit(b.height)) return null;
  if (b.width <= 0 || b.height <= 0) return null;
  const round = (n: number) => Math.round(n * 10000) / 10000;
  const width = round(Math.min(b.width, 1 - b.x));
  const height = round(Math.min(b.height, 1 - b.y));
  if (width <= 0 || height <= 0) return null;
  return { x: round(b.x), y: round(b.y), width, height };
}

/**
 * プレイヤーから届いた知らせを、決まった形のものだけにする（形と長さと数だけを見る。ファイルと行が実在するかは、受けた制作画面が確かめる）。
 * 余計な項目は捨てる。決まった形でなければ null。
 */
export function pickReply(m: unknown): PickReply | null {
  if (!m || typeof m !== "object") return null;
  const v = m as Record<string, unknown>;
  if (v.type === "liminalia:pick-ended") return { type: v.type };
  if (v.type === "liminalia:pick-hovered" || v.type === "liminalia:pick-result") {
    const detail = v.detail === undefined ? undefined : v.detail === null ? null : pickDetail(v.detail);
    if (v.detail !== undefined && v.detail !== null && !detail) return null;
    const withDetail = detail === undefined ? {} : { detail };
    if (v.element === null) return { type: v.type, element: null, ...withDetail };
    const e = element(v.element);
    return e ? { type: v.type, element: e, ...withDetail } : null;
  }
  if (v.type === "liminalia:pick-elements") {
    if (!Array.isArray(v.elements)) return null;
    const out: PickElement[] = [];
    for (const item of v.elements.slice(0, PICK_MAX_ELEMENTS)) {
      const e = element(item);
      // 形の違う項目は、その項目だけ捨てる（一つで一覧ごと捨てない）
      if (e) out.push(e);
    }
    return { type: v.type, elements: out };
  }
  return null;
}

/** 座標として使える値（0 から 1）か。 */
export const unit = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;

/** 種類の名前を、長さを区切って整える（決まった種類の名前だけ。足りない種類は空）。プレイヤーが受けたときにも使う。 */
export function pickLabels(raw: unknown): Record<PickKind, string> {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const text = (k: PickKind) => (typeof r[k] === "string" ? (r[k] as string).slice(0, PICK_LABEL_MAX) : "");
  return { message: text("message"), background: text("background"), sprite: text("sprite"), choice: text("choice") };
}

/** 細かい DOM 要素の種類の名前を、長さを区切って整える。 */
export function pickDetailLabels(raw: unknown, base?: Record<PickKind, string>): Record<PickDetailKind, string> {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const fallback = base ?? pickLabels(raw);
  const text = (k: PickDetailKind) => (typeof r[k] === "string" ? (r[k] as string).slice(0, PICK_LABEL_MAX) : k in fallback ? fallback[k as PickKind] : "");
  return {
    message: text("message"),
    name: text("name"),
    face: text("face"),
    background: text("background"),
    sprite: text("sprite"),
    choice: text("choice"),
    menu: text("menu"),
    image: text("image"),
    ui: text("ui"),
  };
}

// ---- 案の比較で、枠に今出ている選択肢（プレイヤー → 画面）----

/**
 * プレイヤー（制作画面の中に並べた枠 ?play=1）が、今出している選択肢の文を知らせる（出ていなければ空の並び）。案の比較が、実際に出た選択肢から
 * 「いずれもこれを選ぶ」を選べるようにする。文は、一覧に出して、プレイヤーへ返す（PlayMessage の choose）ためだけに使い、頼みの文には入れない。
 */
export type PlayOffered = { type: "liminalia:play-offered"; options: string[] };

/** 知らせる選択肢の数と、一つの文の長さの上限。 */
export const PLAY_OFFER_MAX = 12;
export const PLAY_OFFER_TEXT_MAX = 120;

/**
 * 届いた選択肢の知らせを、文の並びにする（数と長さを区切る。文字でない項目と空の文は捨てる）。形の違うものは null。
 * 作品のスクリプトも送れるので、画面は送り元の枠とオリジンを確かめたうえで、この結果を一覧に出すだけにする。
 */
export function playOffered(m: unknown): string[] | null {
  if (!m || typeof m !== "object") return null;
  const v = m as { type?: unknown; options?: unknown };
  if (v.type !== "liminalia:play-offered" || !Array.isArray(v.options)) return null;
  return v.options
    .slice(0, PLAY_OFFER_MAX)
    .filter((x): x is string => typeof x === "string" && x.trim() !== "")
    .map((x) => x.trim().slice(0, PLAY_OFFER_TEXT_MAX));
}
