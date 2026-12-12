import type { ScreenTemplates } from "./template.ts";

/** タイトル画面の項目の働き（null は今は使えない項目で、型に書いてあっても外す）。resume はロード画面を開かずにいちばん新しいセーブから再開する。 */
export type TitleRoles = Record<"start" | "load" | "resume" | "extra" | "flowchart" | "config" | "help" | "exit", (() => void) | null>;

export interface TitleOptions {
  /** 作品の題（遊んでいる言語の訳）。 */
  name: string;
  /** ロゴの絵の URL（ui.title.logo。無ければ空）。 */
  logo: string;
  /** 題を文字で出すか（ui.title.showName が false なら出さない。ロゴがあれば出さない）。 */
  showName: boolean;
  roles: TitleRoles;
  /** 「つづきから」を押せるか（セーブがあるか）。 */
  canLoad: boolean;
  /**
   * data-role="jump:<ファイル>#<ラベル>"（ファイルは entry から始めるときは省ける）のボタン: 新しいプレイをその位置から始める。
   * 章ボタンなど。型に書かなければ何もしない。
   */
  jump?: (target: string) => void;
  /** data-if と data-field に渡す追加の値（system.<名前> に全セーブ共通の変数を入れておくと、章ボタンの開放などに使える）。 */
  fields?: Readonly<Record<string, string | number | undefined>>;
}

/**
 * 標準のタイトル画面（題名かロゴと、ボタンの並び）を、型（標準か、作品が写して直した ui.templates.title。screens/title.ts）から作る。
 * 並びと出す項目は型に書いた順と項目。書いた項目でも今は使えないもの（roles が null）は外す。開いたときはどこも選ばない。
 * 作品の画面の JS（ui/screens/title/title.js）があれば呼ぶ。タイトルを外すとき（作り直すときも）に dispose を呼ぶ。
 */
export function createTitle(templates: ScreenTemplates, o: TitleOptions): { el: HTMLElement; dispose(): void } {
  const view = templates.screen("title", {
    fields: { name: o.name, logo: o.logo, ...o.fields },
    show: { heading: !o.logo && o.showName },
    roles: o.roles,
    disabled: { load: !o.canLoad, resume: !o.canLoad },
  });
  // 章ボタンなど: data-role="jump:<ファイル>#<ラベル>" は新しいプレイをその位置から始める。
  // 型の仕組みが知らない役割をボタンに整えておくので、ここで押したときの働きだけを足す
  if (o.jump) {
    const jump = o.jump;
    for (const b of view.el.querySelectorAll<HTMLElement>('[data-role^="jump:"]')) {
      const target = b.dataset.role!.slice("jump:".length);
      if (!target) continue;
      b.addEventListener("click", () => jump(target));
    }
  }
  return { el: view.el, dispose: view.dispose };
}
