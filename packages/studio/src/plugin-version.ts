/**
 * 制作画面のプラグインの口の版。口を足したら上げる（プラグインは ctx.apiVersion がこれ以上かを見て、新しい口を使うかを決める）。
 * 画面（./studio）と開発サーバー（./studio-server）の両方の ctx.apiVersion がこの値になる。
 * - 1: はじめの口（ctx.apiVersion は無い）
 * - 2: 画面の dataDocument・assetField・askConfirm・askText、開発サーバーの cast・speakers・assets・scripts・parse
 * - 3: 画面の ctx.language（表示の言語）と、画面・欄・操作の titleEn（英語の表示のときの名前）
 * - 4: 画面の suggestAssets（台本の補完に、書いている場面に合う素材を足す）
 * - 5: 画面の Splitter（クラス）を関数 splitter に替えた（`new Splitter(…)` は 従来どおり mount の外でも使える）。
 *   splitter と assetField は、制作画面の root の中（画面・欄の持ち主の下）に作る（mount の外で作るなら ctx を渡す）
 * - 6: 開発サーバーの agents（作者が入れている AI のエージェント）
 * - 7: プラグインの assetActions（素材の画面とキャラクターの画面に並べる操作）と、画面の ctx.openView（プラグインの画面を開く）
 */
// 正本はプラグインとの約束（@liminalia/sdk/studio）
export { STUDIO_PLUGIN_API_VERSION } from "@liminalia/sdk/studio";
