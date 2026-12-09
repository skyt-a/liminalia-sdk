import type { StudioContext } from "../plugin.ts";

/**
 * 作品のプラグインに公開している画面の部品の口（`@liminalia/studio/plugin` の splitter・Splitter・assetField・askConfirm・askText）。
 * 中身は制作画面の Solid の部品（src/client の .tsx。非公開）にあり、制作画面が組み立てるときに registerPluginUi で渡す（main.ts）。
 * この口と型を .ts に置くのは、プラグインの型の確かめ（tsc）が .tsx を読まずに済むようにするため（作者に JSX の設定を求めない）。
 */

export interface SplitterOptions {
  /** つまみを置く欄の入れ物（position: relative）。 */
  host: HTMLElement;
  /** 幅を持つ欄が入れ物の左端か右端か（つまみはその欄の内側の境目に置く）。 */
  side: "left" | "right";
  /** 幅を入れる CSS の変数（その時に効いているもの。「拡大」で替わる欄のため関数）。 */
  variable: () => string;
  min: number;
  /** 入れ物の幅から、欄に使ってよい最大の幅。 */
  max: (hostWidth: number) => number;
  /** 幅を覚えるキー（変数ごと）。 */
  storageKey: (variable: string) => string;
  /** 幅が変わったとき（台本の測り直しなど）。 */
  onChange?: () => void;
}

/** splitter が返すもの（つまみの要素と、覚えた幅を入れ直す口）。 */
export interface SplitterHandle {
  /** つまみの要素（.splitter。host の終わりに足してある）。 */
  readonly el: HTMLElement;
  /** 覚えている幅を入れる（「拡大」で変数が替わったときにも呼ぶ）。 */
  restore(): void;
}

/**
 * 素材を選ぶ欄（制作画面のプラグインの画面が使う）。作品の素材の一覧（ctx.project.assets）から候補を出し、
 * 画像の素材なら小さな見本を添える。一覧に無いパスを入れると data-missing を付けて知らせる（入れた値はそのまま残す）。
 * 見た目は制作画面の入力欄と同じで、.plugin-asset-field・.plugin-asset-field-preview で変えられる。
 */
export interface AssetFieldOptions {
  /** 素材のフォルダ（backgrounds・characters・image・bgm・sound・video・others など）。 */
  kind: string;
  value?: string;
  /** 値を確かめたとき（候補から選んだ・入れ終えた）。 */
  onChange?(value: string): void;
  placeholder?: string;
  /** 空にできるか（既定 true）。 */
  allowEmpty?: boolean;
  /** 見本を出すか（既定は画像のフォルダなら出す）。 */
  preview?: boolean;
  /** 読み上げの名前。 */
  label?: string;
}

export interface AssetField {
  readonly el: HTMLElement;
  readonly value: string;
  set(value: string): void;
  /** 素材の一覧を読み直す（作品が変わったとき。onProjectChanged で自動で呼ぶ）。 */
  refresh(): void;
  dispose(): void;
}

/** 制作画面が渡す中身。 */
export interface PluginUi {
  splitter(options: SplitterOptions, ctx?: StudioContext): SplitterHandle;
  assetField(ctx: Pick<StudioContext, "project" | "assetUrl" | "onProjectChanged">, o: AssetFieldOptions): AssetField;
  askConfirm(message: string, o?: { ok?: string }): Promise<boolean>;
  askText(title: string, o: { ok: string; placeholder?: string; value?: string }): Promise<string | null>;
}

let ui: PluginUi | null = null;

/** 制作画面が組み立てるときに一度だけ呼ぶ。 */
export function registerPluginUi(impl: PluginUi): void {
  ui = impl;
}

function use(): PluginUi {
  if (!ui) throw new Error("制作画面のパーツはまだ使えません（プラグインの画面や欄の mount の中で使ってください）");
  return ui;
}

/**
 * 欄の境目をドラッグして幅を変えるつまみ（口の版 5 から）。幅は入れ物の CSS の変数（px）に入れ、localStorage に覚える。ダブルクリックで既定の幅に戻す。
 * mount の中なら ctx は要らない。mount のあと（await のあと・押したとき）に作るなら ctx を渡す。
 */
export function splitter(options: SplitterOptions, ctx?: StudioContext): SplitterHandle {
  return use().splitter(options, ctx);
}

/** 旧プラグインは mount の外でもこのクラスを作れる。 */
export { Splitter } from "./splitter.ts";

/** 素材を選ぶ欄を作る（ctx を渡した画面・欄の持ち主の下に作る）。 */
export function assetField(ctx: Pick<StudioContext, "project" | "assetUrl" | "onProjectChanged">, o: AssetFieldOptions): AssetField {
  return use().assetField(ctx, o);
}

/** 確かめの窓（はい・キャンセル）。制作画面のダイアログと同じ見た目で、画面の言語の文言を出す。 */
export function askConfirm(message: string, o: { ok?: string } = {}): Promise<boolean> {
  return use().askConfirm(message, o);
}

/** 文字を尋ねる窓。 */
export function askText(title: string, o: { ok: string; placeholder?: string; value?: string }): Promise<string | null> {
  return use().askText(title, o);
}
