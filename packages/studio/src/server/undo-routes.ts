/**
 * 開発サーバーの、作品を書き換える口（GET でないもの。./index.ts の switch の case）と、その書き換えを制作画面の ⌘Z でどう戻すかの一覧。
 * 口を足したら、ここにも書く（test/file-undo.test.ts が、書いていない口と、journal なのに戻して確かめていない口を落とす）。
 *
 * - journal: 返事の undo（./file-undo.ts の控え）で、素材のファイルも設定も前と同じに戻す
 * - config: 画面が liminalia.json と訳の前後を読んで覚える（client/api.ts の tracked と undoGroup）
 * - editor: 台本の書き込み。シナリオの ⌘Z（CodeMirror の履歴）と、画面が覚えた台本の前後
 * - output: 作品のファイルは変えない（書き出し、確かめ、記録、開く）
 * - none: ⌘Z では戻さない（行の後ろに理由を書く）
 */
export type UndoKind = "journal" | "config" | "editor" | "output" | "none";

export const WRITE_ROUTES: Readonly<Record<string, UndoKind>> = {
  // ---- ⌘Z で素材も設定も戻す ----
  "POST /asset": "journal",
  "POST /assets/rename": "journal",
  "POST /assets/replace": "journal",
  "POST /assets/trash": "journal",
  "POST /assets/trash-many": "journal",
  "POST /ui/theme": "journal",
  "POST /ui/css-rule": "journal",
  "PUT /ui/css": "journal",
  "POST /cast/rename": "journal",
  "POST /screens/copy": "journal",
  "POST /screens/script": "journal",
  "PUT /screens/file": "journal",
  "POST /screens/reset": "journal",
  "POST /agents/lore-harvest/apply": "journal",
  "POST /undo/apply": "output",

  // ---- 画面が設定のファイルの前後を覚える ----
  "POST /settings": "config",
  "POST /extra": "config",
  "PUT /i18n/file": "config",
  "POST /i18n/languages": "config",
  "POST /plugins": "config",
  "POST /ui": "config",
  "POST /command-defaults": "config",
  "POST /variables/set": "config",
  "PUT /part-file": "config",

  // ---- 台本 ----
  "PUT /file": "editor",

  // ---- 作品のファイルは変えない ----
  "POST /shot": "output",
  "POST /shot/play": "output",
  "POST /profile": "output",
  "POST /search": "output",
  "POST /check": "output",
  "POST /sweep/draft": "output",
  "POST /coverage/stream": "output",
  "POST /coverage": "output",
  "POST /assets/requests": "output",
  "POST /assets/compress-audio": "output",
  "POST /assets/reveal": "output",
  "POST /assets/reveal-file": "output",
  "POST /files/reveal": "output",
  "POST /i18n/export": "output",
  "POST /voice-script": "output",
  "POST /script-export": "output",
  "POST /plugins/reveal": "output",
  "POST /plugins/guide/reveal": "output",
  "POST /reload": "output",
  "POST /regress": "output",
  "POST /agents/lore-harvest/run": "output",
  "POST /agents/lore-harvest/ignore": "output",

  // ---- ⌘Z では戻さない ----
  "POST /voice-lock": "none", // ボイスの番号の固定は、収録の台帳として残すもの（外すのは voice-lock.json を直す）
  "POST /stats/ignore": "none", // 表記の揺れの除外は、同じ一覧の「除外を取り消す」で戻す
  "POST /stats/unignore": "none", // 表記の揺れの除外は、同じ一覧でもう一度除外する
  "POST /check/severity": "none", // チェックの画面の「この種類を出さない」は、その画面の設定から外す
  "POST /scenes": "none", // シーンの情報は、同じ欄でいつでも書き直せる
  "PUT /data": "none", // 作品のデータの欄は、変更履歴（.liminalia/history/@data）から戻す
  "POST /assets/restore": "none", // ごみ箱から戻すこと自体が元に戻す操作
  "POST /assets/folder": "none", // 空のフォルダを作るだけ（ごみ箱へ入れれば消える）
  "POST /assets/samples": "none", // サンプル素材は、素材の画面でまとめてごみ箱へ入れられる
  "POST /files/create": "none", // シナリオのファイルは、シーンの一覧でごみ箱へ入れられる
  "POST /files/duplicate": "none", // シナリオのファイルは、シーンの一覧でごみ箱へ入れられる
  "POST /files/rename": "none", // シナリオの名前は、同じ操作で戻せる（参照も書き換える）
  "POST /labels/rename": "none", // シーンの名前は、同じ操作で戻せる（参照も書き換える）
  "POST /scenes/move": "none", // シーンの移動は、同じ操作で戻せる
  "POST /files/trash": "none", // ごみ箱から戻す
  "POST /i18n/import": "none", // 訳の取り込みは、訳の変更履歴から戻す
  "POST /plugins/create": "none", // 作ったプラグインのフォルダは、ファイルの画面で消す
  "POST /plugins/update": "none", // プラグインの名前と説明は、同じ欄で書き直せる
  "POST /plugins/install": "none", // 入れた公式のプラグインは、プラグインの画面で外す
  "POST /plugins/guide/step": "none", // はじめにの完了の印は、同じ段の「完了にする」で外せる（手元だけの記録）
  "POST /ui/theme/save": "none", // 保存したテーマは、テーマの一覧でごみ箱へ入れられる
  "POST /ui/theme/trash": "none", // ごみ箱から戻す
  "POST /macros/rename": "none", // マクロの名前は、同じ操作で戻せる（参照も書き換える）
  "POST /variables/rename": "none", // 変数の名前は、同じ操作で戻せる（参照も書き換える）
  "PUT /studio-state": "none", // 制作画面だけの覚え書き（顔の切り出し、メモ）
  "POST /reviews": "none", // レビューのコメントは、その画面で消す
  "POST /agents/attachments": "none", // プロジェクト外の添付一時置き場へ保存（作品は書かない）
  "POST /agents/tasks": "none", // AI に頼むのは作業コピー（作品は書かない）。取り込みは台本の変更履歴に前の版が残る
  "POST /agents/consult": "none", // 相談は読み取りだけ（作品は書かない）。案を入れるのは画面が台本を書く（ScriptWriter。変更履歴に残り、お知らせの「元に戻す」で戻す）
  "POST /agents/task": "editor", // 取り込みは台本を制作画面の書き込みで書く（変更履歴に前の版が残る）。反映のお知らせの「元に戻す」は、POST /agents/adopt/undo（反映の直前の中身を .liminalia/adopt-undo に控えている）
  "POST /agents/adopt/undo": "none", // 反映を元に戻す操作そのもの（反映が書いたファイルを、反映の直前の中身へ戻す。⌘Z の並びには入れない。戻したあとは、同じ案をもう一度反映できる）
  "POST /agents/phone/answer": "none", // つないだスマホの承認への答えは、作業コピーのエージェントへ返すだけ（作品は書かない）
  "POST /agents/phone/cancel": "none", // つないだスマホから止めるのは、作業コピーのエージェント（作品は書かない）
  "POST /agents/phone/adopt": "none", // つないだスマホの反映は、シナリオを制作画面の書き込みで書く。変えた台本の前の版は変更履歴に残り、PC の変更履歴から戻す（追加した台本は、シーンの一覧でごみ箱へ入れる）。開いている画面は外の変更として取り込み、取り消しの履歴に入れないので、⌘Z では戻らない
  "POST /agents/phone/discard": "none", // つないだスマホの案の破棄は、作業コピーを消すだけ（作品は書かない。反映した台本は残る）
  "POST /agents/local": "none", // 足したエージェントは作品の外の設定
  "POST /agents/local/remove": "none", // 外したエージェントは作品の外の設定
  "POST /agents/routines/run": "output", // 定期実行は読み取りだけ（作品は書かない。結果は .liminalia の記録）
  "POST /agents/routines/ignore": "output", // 無視した指摘は .liminalia の記録
  "POST /agents/playtests/start": "output", // AI でテストプレイは読み取りだけ（作品は書かない。結果は .liminalia の記録）
  "POST /agents/character-knowledge": "output", // 読み取りだけ。結果は制作画面のキャッシュ
  "POST /agents/playtests/resume": "output", // 失敗か中止のテストプレイを記録の続きから再開する（読み取りだけ。作品は書かない。結果は .liminalia の記録）
  "POST /agents/playtests/pause": "output", // 動いているテストプレイを一時停止するだけ（作品は書かない）
  "POST /agents/playtests/unpause": "output", // 一時停止中のテストプレイを再開するだけ（作品は書かない）
  "POST /agents/playtests/cancel": "output", // 動いているテストプレイを止めるだけ（作品は書かない）
  "POST /agents/playtests/ignore": "output", // 無視した反応は .liminalia の記録
  "POST /agents/playtests/remove": "output", // テストプレイの記録を消す（.liminalia の記録。作品は書かない）
  "POST /agents/playtests/evaluate": "output", // テストプレイの多観点シナリオ評価（.liminalia の記録。作品は書かない）
  "POST /agents/playtests/chat": "output", // テストプレイ後の AI 読者とのチャット（.liminalia の記録。作品は書かない）
  "POST /agents/playtests/chat/reset": "output", // チャット履歴のリセット（.liminalia の記録。作品は書かない）
  "POST /agents/character/reach": "output", // キャラクターに聞くの話の範囲の行に、はじめから届くかを確かめるだけ（作品は書かない）
  "POST /agents/assets/adopt": "none", // 案の素材を作者の素材へ書く。上書きの元の素材はごみ箱に入れ、案の画面の「元に戻す」で戻す。反映のお知らせの「元に戻す」は、POST /agents/adopt/undo（足した素材はごみ箱へ、上書きした素材は元へ）
  "POST /agents/assets/restore": "none", // 上書きした素材を元に戻す操作そのもの（新しい素材も、ごみ箱から戻せる）
  "POST /agents/reveal": "output", // 作業コピーのフォルダを開くだけ（作品は書かない）
  "POST /agents/play": "output", // 案の作業コピーでテストプレイ用のセーブを作るだけ（作品は書かない）
  "POST /agents/plan": "none", // 親が子の仕事に分けるのは読み取りだけ（作品は書かない。記録は作品の外）
  "POST /agents/plan/update": "none", // 計画の記録を直す（作品は書かない）
  "POST /agents/plan/start": "none", // 子が作業コピーで動く（作品は書かない。取り込みは「反映」の口で、台本の変更履歴に前の版が残る）
  "POST /agents/plan/stop": "none", // 動いている子を止める（作品は書かない）
  "POST /agents/plan/retry": "none", // 失敗または中止した子を別の作業コピーで動かし直す（作品は書かない）
  "POST /reviews/replay": "none", // 独立したプレイヤーで記録を再生する
  "POST /reviews/shot": "none", // コメントに付けたスクリーンショットは、コメントと一緒に、その画面で消す
  "POST /reviews/import": "none", // 取り込んだ指摘は、レビューの画面で消す
};
