/**
 * CLI・MCP ツールをプラグインから追加するための約束（@liminalia/sdk/cli）。
 * プラグインの package.json の exports に "./cli" を置くと、lim の拡張コマンドや MCP ツールとして登録できる。
 * 書き出すゲームには入らない。
 */

export interface CliFlagSpec {
  /** 旗の名前（-- を除く）。 */
  name: string;
  /** 説明（日本語）。 */
  doc: string;
  /** 説明（英語）。 */
  docEn?: string;
  /** 値を取らない真偽の旗か。 */
  boolean?: boolean;
}

export interface CliCommandContext {
  /** プロジェクトのフォルダ（プロジェクトを取らないコマンドでは null）。 */
  projectDir: string | null;
  /** 出力言語。 */
  lang: "ja" | "en";
  /** 位置引数。 */
  positional: readonly string[];
  /** 旗（名前 → 値または true）。 */
  flags: ReadonlyMap<string, string | true>;
}

export interface CliCommandDefinition {
  /** サブコマンド名（`lim <name>`。英小文字・数字・-）。 */
  name: string;
  /** 使い方の一行説明（日本語）。 */
  summary: string;
  /** 使い方の一行説明（英語）。 */
  summaryEn?: string;
  /** 書式の例（`lim psd [プロジェクト] <ファイル.psd> <キャラクター>` など）。 */
  usage?: readonly string[];
  /** 受け付ける旗の仕様。 */
  flags?: readonly CliFlagSpec[];
  /** プロジェクトフォルダを必要とするか（既定 true）。 */
  requiresProject?: boolean;
  /** 実行処理。終了コード（0 が成功）または void を返す。 */
  run(ctx: CliCommandContext): Promise<number | void> | number | void;
}

export interface McpToolDefinition {
  /** MCP ツール名（スネークケース）。 */
  name: string;
  /** ツールの説明（日本語）。 */
  description: string;
  /** ツールの説明（英語）。 */
  descriptionEn?: string;
  /** JSON Schema（type: "object"）。 */
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: readonly string[];
  };
  /** 実行処理。テキストまたは画像の結果を返す。 */
  run(args: Record<string, unknown>, ctx: { projectDir: string }): Promise<{
    content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
    isError?: boolean;
  }>;
}

export interface CliPlugin {
  /** プラグイン名（英小文字・数字・-）。 */
  name: string;
  /** このプラグインが有効化する組み込み CLI コマンド名の一覧（移行用）。 */
  enables?: readonly string[];
  /** 追加する CLI サブコマンド。 */
  commands?: readonly CliCommandDefinition[];
  /** 追加する MCP ツール。 */
  mcpTools?: readonly McpToolDefinition[];
}

/** CLI / MCP プラグインを定義する（型を付けるだけ）。 */
export function defineCliPlugin(plugin: CliPlugin): CliPlugin {
  return plugin;
}
