import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { PlaytestChoice, PlaytestHandoff, PlaytestReaction, PlaytestRun } from "@liminalia/editor/playtest-types";
import { writeAtomic } from "../versions.ts";

/**
 * AI でテストプレイの蓄積型読書ノート（.liminalia/playtest-notes/<id>.md）。
 *
 * 会話の引き継ぎのたびにプロンプトだけで再要約し続けると、長編では伝言ゲームのように序盤の記憶が失われる。
 * 引き継ぎごとの区間の記録、選択肢、主な反応、未解決の予想を Markdown ファイルへ時系列で蓄積しておくことで、
 * 1) 引き継ぎ時に序盤〜終盤の文脈を見失いにくくし、
 * 2) テストプレイ後の AI 読者とのチャットや多観点シナリオ評価に一貫した記憶を渡せるようにする。
 */

export const PLAYTEST_NOTES_DIR = join(".liminalia", "playtest-notes");

const REACTION_JA: Record<string, string> = {
  moved: "感動",
  funny: "笑い",
  surprised: "驚き",
  bored: "退屈",
  confused: "分かりにくい",
  odd: "違和感",
  guess: "予想",
  guessed: "答え合わせ",
};

/** 読書ノートファイルのパス（id は安全な文字だけ）。 */
export function playtestNotePath(root: string, id: string): string {
  const safe = id.replace(/[^\w-]/g, "_");
  return join(root, PLAYTEST_NOTES_DIR, `${safe}.md`);
}

/** 反応を短い一行にする。 */
function formatReaction(r: PlaytestReaction): string {
  const label = REACTION_JA[r.kind] ?? r.kind;
  const hit = r.kind === "guessed" && r.hit !== undefined ? (r.hit ? "・当たり" : "・外れ") : "";
  return `- [p.${r.page} ${label}${hit}] ${r.text}`;
}

/** 選択肢を短い一行にする。 */
function formatChoice(c: PlaytestChoice): string {
  const picked = c.options[c.picked] ?? `#${c.picked + 1}`;
  const reason = c.reason ? `（理由: ${c.reason}）` : "";
  return `- [p.${c.after} 選択] 「${picked}」${reason}`;
}

/**
 * 記録（PlaytestRun）から、区間ごとに蓄積された読書ノート（Markdown）を組み立てる。
 * 引き継ぎが無い短編や、ノートファイル導入前の既存記録からもそのまま生成できる。
 */
export function buildPlaytestNotes(run: Pick<PlaytestRun, "id" | "start" | "entry" | "persona" | "status" | "pages" | "reactions" | "choices" | "handoffs" | "retries" | "ending" | "final" | "memo">): string {
  const lines: string[] = [];
  const totalPages = run.pages.at(-1)?.n ?? run.pages.length;
  lines.push(`# AI テストプレイ読書ノート (${run.id})`);
  lines.push("");
  lines.push(`- 読者像: ${run.persona}`);
  lines.push(`- 開始位置: ${run.entry ? "はじめから" : run.start}`);
  lines.push(`- 読んだページ数: ${totalPages} ページ`);
  if (run.ending) lines.push(`- 結末: ${run.ending.title ? `${run.ending.title} (${run.ending.kind})` : run.ending.kind}`);
  lines.push("");

  const handoffs = run.handoffs ?? [];
  if (handoffs.length > 0) {
    lines.push("## 区間ごとの記録");
    lines.push("");
    let prevPage = 0;
    for (let i = 0; i < handoffs.length; i++) {
      const h = handoffs[i]!;
      lines.push(`### 第 ${i + 1} 区間（${prevPage + 1}〜${h.after} ページ）`);
      if (h.summary) lines.push(`あらすじ: ${h.summary}`);
      if (h.feeling) lines.push(`この時点の気持ち: ${h.feeling}`);
      const segChoices = run.choices.filter((c) => c.after > prevPage && c.after <= h.after);
      if (segChoices.length > 0) {
        lines.push("選んだ選択肢:");
        for (const c of segChoices.slice(-8)) lines.push(formatChoice(c));
      }
      const segReactions = run.reactions.filter((r) => r.page > prevPage && r.page <= h.after);
      if (segReactions.length > 0) {
        lines.push(`主な反応（全 ${segReactions.length} 件から抜粋）:`);
        // 指摘・感動・驚き・予想を優先して最大 8 件抜粋
        const picked = pickRepresentativeReactions(segReactions, 8);
        for (const r of picked) lines.push(formatReaction(r));
      }
      if (h.best) lines.push(`良かった所候補: [p.${h.best.page}] ${h.best.why}`);
      if (h.worst) lines.push(`気になった所候補: [p.${h.worst.page}] ${h.worst.why}`);
      lines.push("");
      prevPage = h.after;
    }
    // 最後の引き継ぎ以降の反応と選択肢
    const tailChoices = run.choices.filter((c) => c.after > prevPage);
    const tailReactions = run.reactions.filter((r) => r.page > prevPage);
    if (tailChoices.length > 0 || tailReactions.length > 0) {
      lines.push(`### 終盤区間（${prevPage + 1}〜${totalPages} ページ）`);
      if (tailChoices.length > 0) {
        lines.push("選んだ選択肢:");
        for (const c of tailChoices.slice(-10)) lines.push(formatChoice(c));
      }
      if (tailReactions.length > 0) {
        lines.push(`主な反応（全 ${tailReactions.length} 件から抜粋）:`);
        for (const r of pickRepresentativeReactions(tailReactions, 12)) lines.push(formatReaction(r));
      }
      lines.push("");
    }
    const lastGuesses = handoffs.at(-1)?.guesses ?? [];
    if (lastGuesses.length > 0) {
      lines.push("## 未解決の予想");
      for (const g of lastGuesses) lines.push(`- ${g}`);
      lines.push("");
    }
  } else {
    // 引き継ぎが無い短編・中編
    if (run.choices.length > 0) {
      lines.push("## 選んだ選択肢");
      for (const c of run.choices) lines.push(formatChoice(c));
      lines.push("");
    }
    if (run.reactions.length > 0) {
      lines.push(`## 読みながらの反応（全 ${run.reactions.length} 件）`);
      for (const r of pickRepresentativeReactions(run.reactions, 40)) lines.push(formatReaction(r));
      lines.push("");
    }
  }

  // 読者が書き足した読書メモ（手がかりや事実）
  if (run.memo && run.memo.length > 0) {
    lines.push(`## 読書メモ（全 ${run.memo.length} 件）`);
    for (const m of run.memo) lines.push(`- #${m.id} [p.${m.page}] ${m.text}`);
    lines.push("");
  }

  // 反応の集計
  if (run.reactions.length > 0) {
    const counts = new Map<string, number>();
    for (const r of run.reactions) counts.set(r.kind, (counts.get(r.kind) ?? 0) + 1);
    lines.push("## 反応の集計");
    lines.push([...counts.entries()].map(([k, n]) => `${REACTION_JA[k] ?? k}: ${n}件`).join(" / "));
    lines.push("");
  }

  if (run.final) {
    lines.push("## 読み終えた感想");
    if (run.final.overall) lines.push(run.final.overall);
    if (run.final.best) lines.push(`- いちばん良かった所: [p.${run.final.best.page}] ${run.final.best.why}`);
    if (run.final.worst) lines.push(`- いちばん気になった所: [p.${run.final.worst.page}] ${run.final.worst.why}`);
    if (run.final.recommend !== null) lines.push(`- おすすめ度: ${run.final.recommend} / 4`);
    lines.push("");
  }

  return lines.join("\n").trimEnd() + "\n";
}

/** 反応リストから種類バランスよく代表を抽出する（先頭・中盤・終盤が偏らないように均等サンプリング）。 */
function pickRepresentativeReactions(list: readonly PlaytestReaction[], max: number): PlaytestReaction[] {
  if (list.length <= max) return [...list];
  const out: PlaytestReaction[] = [];
  for (let i = 0; i < max; i++) {
    const idx = Math.round((i * (list.length - 1)) / (max - 1));
    const item = list[idx]!;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

/** 読書ノートを .liminalia/playtest-notes/<id>.md へ書き出す。 */
export function writePlaytestNotes(root: string, run: PlaytestRun): string {
  const path = playtestNotePath(root, run.id);
  mkdirSync(join(root, PLAYTEST_NOTES_DIR), { recursive: true });
  const content = buildPlaytestNotes(run);
  writeAtomic(path, content);
  return content;
}

/** 読書ノートを読む。無ければ run から組み立てて返す（既存記録への後方互換）。 */
export function readOrBuildPlaytestNotes(root: string, run: PlaytestRun, maxChars = 28_000): string {
  const path = playtestNotePath(root, run.id);
  let text: string;
  if (existsSync(path)) {
    try {
      text = readFileSync(path, "utf8");
    } catch {
      // 読めなければ記録から組み立て直す
      text = buildPlaytestNotes(run);
    }
  } else {
    text = buildPlaytestNotes(run);
  }
  if (text.length <= maxChars) return text;
  // 長すぎる場合は先頭（基本情報・序盤）と末尾（終盤・集計・感想）を残す
  const head = Math.floor(maxChars * 0.35);
  const tail = maxChars - head - 40;
  return `${text.slice(0, head)}\n\n...（中略）...\n\n${text.slice(-tail)}`;
}

/** 記録を消すときに読書ノートも消す。 */
export function removePlaytestNotes(root: string, id: string): void {
  const path = playtestNotePath(root, id);
  try {
    rmSync(path, { force: true });
  } catch {
    // 無ければ無視
  }
}

/**
 * 蓄積された引き継ぎ履歴から、新しい会話へ渡す引き継ぎ文を組み立てる。
 * 過去の全区間を時系列で残しつつ、直近の気持ち・未解決の予想・良かった/良くなかった所を添えることで、
 * 何十回引き継いでも序盤〜終盤の記憶が劣化しにくくする。
 */
export function buildAccumulatedHandoff(handoffs: readonly PlaytestHandoff[], after: number, maxChars = 10_000): string {
  if (handoffs.length === 0) return "";
  const latest = handoffs.at(-1)!;
  const lines: string[] = [
    `これまでの続きです。あなたはこのゲームを${after > 0 ? ` ${after} ページまで` : ""}読み、ここまでの読書ノートに以下を蓄積しています。`,
  ];
  if (handoffs.length === 1) {
    if (latest.summary) lines.push(`あらすじ: ${latest.summary}`);
  } else {
    lines.push("ここまでの時系列あらすじ:");
    let prev = 0;
    const entries = handoffs.map((h, i) => {
      const range = `${prev + 1}〜${h.after}ページ`;
      prev = h.after;
      return `${i + 1}. [${range}] ${h.summary}`;
    });
    // 上限に収まるように（収まらなければ古い区間の文字を短縮）
    let total = entries.reduce((n, s) => n + s.length, 0);
    if (total <= maxChars) {
      lines.push(...entries);
    } else {
      const budget = Math.max(120, Math.floor(maxChars / entries.length));
      for (const e of entries) lines.push(e.length > budget ? `${e.slice(0, budget)}…` : e);
    }
  }
  if (latest.feeling) lines.push(`現在の気持ち: ${latest.feeling}`);
  if (latest.guesses.length > 0) lines.push("まだ答えの出ていない予想:", ...latest.guesses.map((g) => `- ${g}`));
  if (latest.best) lines.push(`ここまでで良かったページ: ［${latest.best.page}］${latest.best.why}`);
  if (latest.worst) lines.push(`ここまでで良くなかったページ: ［${latest.worst.page}］${latest.worst.why}`);
  return lines.join("\n");
}
