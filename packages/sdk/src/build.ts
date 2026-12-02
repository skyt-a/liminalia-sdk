/**
 * 書き出しターゲットやストア配信先をプラグインから追加するための約束（@liminalia/sdk/build）。
 * プラグインの package.json の exports に "./build" を置くと、モバイル書き出しやストア公開の拡張として扱える。
 * 書き出すゲームには入らない。
 */

export interface BuildTargetContext {
  /** プロジェクトのフォルダ。 */
  projectDir: string;
  /** 出力言語。 */
  lang: "ja" | "en";
  /** CLI から渡された旗。 */
  flags: ReadonlyMap<string, string | true>;
}

export interface BuildTargetProvider {
  /** ターゲット名（android、ios など）。 */
  target: string;
  /** 説明（日本語）。 */
  summary: string;
  /** 説明（英語）。 */
  summaryEn?: string;
  /** 書き出し処理。 */
  build(ctx: BuildTargetContext): Promise<void>;
}

export interface PublishProvider {
  /** 配信先名（steam、itch など）。 */
  provider: string;
  /** 説明（日本語）。 */
  summary: string;
  /** 説明（英語）。 */
  summaryEn?: string;
  /** 公開処理。 */
  publish(ctx: BuildTargetContext): Promise<void>;
}

export interface BuildPlugin {
  /** プラグイン名（英小文字・数字・-）。 */
  name: string;
  /** このプラグインが有効化する書き出し・配信機能名。 */
  enables?: readonly string[];
  /** 追加する書き出しターゲット。 */
  targets?: readonly BuildTargetProvider[];
  /** 追加するストア配信先。 */
  publishers?: readonly PublishProvider[];
}

/** 書き出し・配信プラグインを定義する（型を付けるだけ）。 */
export function defineBuildPlugin(plugin: BuildPlugin): BuildPlugin {
  return plugin;
}
