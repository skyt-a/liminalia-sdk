import { classifyLines } from "@liminalia/editor/lines";
import { loadContext } from "../context.ts";
import { findReach, readProjectScripts, reachPlace, type ReachResult } from "./reach.ts";

/**
 * lim context [プロジェクト] <ファイル:行|ファイル#ラベル> [--before 40] [--after 40] [--json]
 *
 * AI に台本の一か所を直してもらうときに渡す前提をまとめる。今あるもの（台本の行、lim reach の道筋）だけを使い、推測は入れない。
 * - scene: その行のシーン（前のラベルから次のラベルまで。長ければ before・after の行で切る）
 * - route: その行へ届く代表の道筋（選んだ選択肢）と、届いた時点の条件の変数の値（lim reach と同じ。届かなければ理由）
 * - speakers: そのシーンで話す人と、登場（@chara）する人（cast.json の名前）
 * キャラクターが何を知っているか（知識の境界）は、台本の実行だけでは決められないので出さない（設定の資料は作者が渡す）。
 */
export interface SceneContext {
  file: string;
  line: number;
  label: string | null;
  scene: { from: number; to: number; text: string };
  route: Pick<ReachResult, "found" | "reason" | "choices" | "variables"> | null;
  speakers: string[];
  appearing: string[];
}

const REACH_BUDGET_MS = 15_000;

export async function sceneContext(dir: string, place: string, o: { before?: number; after?: number } = {}): Promise<SceneContext> {
  const ctx = await loadContext(dir);
  const p = readProjectScripts(ctx);
  const at = reachPlace(place, p);
  if ("problem" in at) throw new Error(at.problem === "missing" ? `${place} が見つかりません` : at.problem === "outside" ? `${at.file}.lim は ${at.lines} 行までです` : `${at.file}.lim の ${at.line} 行目より後に文がありません`);
  const { file, line } = at;
  const text = p.texts.get(file) ?? "";
  const lines = text.split("\n");
  const table = classifyLines(lines, ctx.cast.speakers);
  let from = 1;
  let label: string | null = null;
  for (let l = Math.min(line, table.length); l >= 1; l--) {
    const info = table[l - 1]!;
    if (info.kind === "label" && info.name && !info.inDefine) {
      from = l;
      label = info.name;
      break;
    }
  }
  let to = lines.length;
  for (let l = line + 1; l <= table.length; l++) {
    const info = table[l - 1]!;
    if (info.kind === "label" && info.name && !info.inDefine) {
      to = l - 1;
      break;
    }
  }
  from = Math.max(from, line - (o.before ?? 40));
  to = Math.min(to, line + (o.after ?? 40));
  const speakers = new Set<string>();
  const appearing = new Set<string>();
  for (let l = from; l <= to; l++) {
    const info = table[l - 1];
    if (info?.kind === "say" && info.name) speakers.add(info.name);
    const m = /^\s*@chara\s+(\S+)/.exec(lines[l - 1] ?? "");
    if (m) appearing.add(m[1]!);
  }
  // 道筋が探せなくても（時間切れなど）、シーンは返す
  const r = await findReach(ctx, p, `${file}:${line}`, REACH_BUDGET_MS).catch(() => null);
  return {
    file,
    line,
    label,
    scene: { from, to, text: lines.slice(from - 1, to).join("\n") },
    route: r ? { found: r.found, ...(r.reason ? { reason: r.reason } : {}), choices: r.choices, variables: r.variables } : null,
    speakers: [...speakers],
    appearing: [...appearing],
  };
}

/** 人が読む形（Markdown）。AI に貼る。 */
export function contextMarkdown(c: SceneContext): string {
  const out = [`# ${c.file}.lim:${c.line}${c.label ? `（#${c.label}）` : ""}`, ""];
  out.push(`## シーン（${c.scene.from}〜${c.scene.to} 行）`, "", "```lim", c.scene.text, "```", "");
  if (c.speakers.length > 0 || c.appearing.length > 0) out.push(`話す人: ${c.speakers.join("、") || "なし"}`, `登場する人: ${c.appearing.join("、") || "なし"}`, "");
  out.push("## 届く道筋", "");
  if (!c.route) out.push("探せませんでした。");
  else if (!c.route.found) out.push(c.route.reason === "unreachable" ? "どの道筋からも届きません。" : "時間内に道筋が見つかりませんでした。");
  else {
    if (c.route.choices.length === 0) out.push("選択肢を選ばずに届きます。");
    for (const ch of c.route.choices) out.push(`- ${ch.file}.lim:${ch.line} で「${ch.text}」を選ぶ（${ch.picked + 1}/${ch.count}）`);
    if (c.route.variables.length > 0) {
      out.push("", "届いた時点の変数:");
      for (const v of c.route.variables) out.push(`- ${v.path} = ${JSON.stringify(v.value)}${v.file ? `（${v.file}.lim:${v.line} で決まる）` : ""}`);
    }
  }
  return out.join("\n");
}

export async function runContext(dir: string, place: string | undefined, o: { json: boolean; before?: number; after?: number }): Promise<boolean> {
  if (!place) throw new Error("場所（ファイル:行 か ファイル#ラベル）を指定してください");
  const c = await sceneContext(dir, place, o);
  console.log(o.json ? JSON.stringify(c, null, 2) : contextMarkdown(c));
  return true;
}
