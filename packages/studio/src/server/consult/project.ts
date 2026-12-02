import { COMMAND_META } from "@liminalia/lang";
import type { Project } from "@liminalia/project";
import type { StudioWorkspace } from "../workspace.ts";
import type { CastFileLike, CommandInfo } from "./prompt.ts";

/** 相談が、読み込み済みのプロジェクトから受け取るもの（本文、話者、キャラクター、素材、コマンド、チェック）。 */
export interface ConsultProject {
  root: string;
  scenarioDir: string;
  /** 対象のシナリオの、いまの本文（保存したもの。改行は LF にそろえる）。無ければ StudioError（404）を投げる。 */
  read(file: string): string;
  /** すべてのシナリオの本文（プロジェクトで使っているコマンドを拾う）。 */
  texts(): string[];
  speakers: readonly string[];
  cast: CastFileLike;
  /** 種類 → ファイルの並び。 */
  assets: Readonly<Record<string, readonly string[]>>;
  commands: readonly CommandInfo[];
  /** まだ書いていない本文を、ほかのファイルと合わせてチェックし、そのシナリオの診断を返す。 */
  check(file: string, text: string): { severity: string; line: number; message: string; hint?: string }[];
}

/** 読み込み済みの作品（StudioWorkspace）から、相談が使う形を作る。 */
export function consultProject(project: Project, ws: StudioWorkspace): ConsultProject {
  const cast = ws.castFile;
  // 話者は、cast.json の speakers と、キャラクターに書いた speaker（プラグインの ctx.speakers() と同じ）
  const own = Object.values(cast.cast).flatMap((e) => (e && typeof e === "object" && typeof (e as { speaker?: unknown }).speaker === "string" ? [(e as { speaker: string }).speaker] : []));
  return {
    root: project.root,
    scenarioDir: project.paths.scenario,
    read: (file) => ws.fileText(file).text.replace(/\r\n?/g, "\n"),
    texts: () => ws.files().map((f) => ws.fileText(f).text),
    speakers: [...new Set([...cast.speakers, ...own])],
    cast: cast as CastFileLike,
    assets: ws.assets(),
    // 手引きに載せる言葉（keywords）は、コマンドが持たなければ、組み込みの表のものを使う（プラグインの ctx.commands() と同じ）
    commands: [...ws.commands.values()].map((c) => {
      const keywords = c.keywords ?? COMMAND_META[c.name]?.keywords;
      return keywords ? { ...c, keywords } : c;
    }),
    check: (file, text) => ws.checkText(file, text),
  };
}
