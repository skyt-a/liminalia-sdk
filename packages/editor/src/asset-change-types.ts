import type { AssetUse } from "./protocol.ts";

/**
 * 作業コピーで増えた、変わった素材（docs/design/ai-mode.md 第 10 章 3。画面案「素材の変更」）の、口の形。
 * 素材には変更履歴がないので、反映するときは、上書きの元の素材を制作画面のごみ箱（.liminalia/trash）へ退避する。
 * 持つ値は型だけ（見分け方は packages/agents/src/assets.ts、反映は packages/studio/src/server/agent-assets.ts）。
 * 理由は文でなく決まった語で返し、画面が自分の言葉にする。
 */

/** 素材の種類（画面がサムネイルをどう出すかを決める）。 */
export type AssetMedia = "image" | "audio" | "other";

/** 素材として書けない理由（name: 名前、type: 拡張子、folder: 種類のフォルダと中身の種類が合わない、empty: 空、large: 大きすぎる）。 */
export type AssetRefusal = "name" | "type" | "folder" | "empty" | "large";

/** 一つの変わった素材。path は素材のフォルダからの相対パス（"backgrounds/night/cape_dawn.png"）。 */
export interface AssetChange {
  path: string;
  /** 種類のフォルダ（backgrounds、sound など）。 */
  kind: string;
  name: string;
  /** added: 作業コピーを作った時点に無かった、modified: 作った時点の素材を書き換えた。 */
  status: "added" | "modified";
  media: AssetMedia;
  size: number;
  /** 作業コピーのファイルの更新の時刻（ミリ秒。サムネイルを読み直す目印）。 */
  stamp: number;
  /** 画像の大きさ（読めるときだけ）。 */
  width?: number;
  height?: number;
  /** 同じパスの素材が、いまのプロジェクトにある（反映すると、別の名前で足すか、上書きするかを選ぶ）。 */
  existing: { size: number } | null;
  /** 作業コピーを作ったあとに、作者も同じ素材を変えている。 */
  authorChanged: boolean;
  /** 作った時点の一覧が無い作業コピーで、大きさだけで比べた。 */
  unsure?: true;
  /** 使われている場所の最初の一つと、ほかの数。同じ名前がいまあるものは、いまのプロジェクトの使われ方。新しいものは、案のシナリオでの使われ方。 */
  uses: { first: AssetUse; more: number } | null;
  /** 案のシナリオでの使われ方（最初の場所と、ほかの数。案で使っていなければ null。調べていなければ無い）。 */
  draft?: { first: AssetUse; more: number } | null;
  /** 同じ置き場に別の名前で足すときの名前（cape_dusk_2.png。置き場の中の空いている名前）。 */
  alt: string;
  /** 置き場の選び（同じ種類のフォルダと、その中のフォルダ。"backgrounds"、"backgrounds/night"）。いまの置き場を含む。 */
  folders: string[];
  /** 反映できない理由（あれば、選べない）。 */
  refused?: AssetRefusal;
  /** 反映済み。to は反映した先（素材のフォルダからの相対パス）、overwrote は上書きしたときの、元の素材を入れたごみ箱の id（残さなかったときは null）。 */
  adopted?: { to: string; overwrote?: { trash: string | null } };
}

export interface AssetChangeList {
  /** 作業コピーが素材を作者の素材へのリンクにしていた（書いた素材はもう作者の素材に入っていて、反映は選べない）。 */
  linked: boolean;
  /** linked のとき、作業のあとに変わっていた素材（作品からの相対パス）。 */
  touched: string[];
  /** 作業コピーに無くなっていた素材の数（反映では消さない）。 */
  removed: number;
  items: AssetChange[];
  /**
   * 案のシナリオで、素材を使っている行の数（"種類/パス" → 数。素材の画面が、いまの数と違う素材に「案では N か所」を添える）。
   * 調べていなければ無い。
   */
  draftUses?: Record<string, number>;
}

/** 反映する素材一つ。dest は置き場（同じ種類のフォルダの中。"backgrounds/night"。省けばいまの置き場）、conflict は同じ名前があるときの扱い（省けば別の名前で追加）。 */
export interface AssetAdoptItem {
  path: string;
  dest?: string;
  /** replace-original は、元の場所で作者側が作業開始後に変更していない場合だけ上書きする。 */
  conflict?: "rename" | "overwrite" | "replace-original";
}

export interface AssetAdoptRequest {
  /** 仕事（案）の id。 */
  id: string;
  items: AssetAdoptItem[];
  /** 素材のあとに、案のシナリオなどの変更も反映する（別の名前や別の置き場にした素材の指定は、案で変えた行だけ、新しい名前に書き換える）。 */
  scenario?: boolean;
  /** 上書きした元の素材を、ごみ箱に残す（省けば残す。false なら、残さずに上書きする）。 */
  keepOriginals?: boolean;
}

/** 反映しなかった理由（unchanged: 変わった素材の中に無い、adopted: 反映済み、dest: 置き場として使えない、read: 作業コピーの素材を読めない、write: 書けなかった。AssetRefusal は書けない理由）。 */
export type AssetSkipReason = "changed" | "unchanged" | "adopted" | "dest" | "read" | "write" | AssetRefusal;

export interface AssetAdoptResult {
  /** 書いた素材（素材のフォルダからの相対パス）。 */
  written: string[];
  /** 別の名前や別の置き場にして足した素材。 */
  renamed: { from: string; to: string }[];
  /** 上書きした素材と、元の素材を入れたごみ箱の id（残さなかったときは null）。 */
  overwritten: { path: string; trash: string | null }[];
  /** 反映しなかった素材と、その理由。 */
  skipped: { path: string; reason: AssetSkipReason }[];
  /** scenario を頼んだとき、案のシナリオなどの反映の結果。 */
  scenario?: { written: string[]; conflicts: string[]; merged: string[] };
}
