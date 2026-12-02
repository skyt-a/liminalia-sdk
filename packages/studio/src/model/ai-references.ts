import { AI_REFERENCE_MAX, AI_REFERENCES_MAX } from "../protocol.ts";

/**
 * AI に添える正本の資料のパス（プロジェクトからの相対）を整える。制作画面のデータ（共同作者が Git で届ける値も）と、
 * 設定の画面で足す値の両方に使う。区切りは / にそろえ、頭の ./ と終わりの / を外す。
 * プロジェクトの外（絶対パス、ドライブ名、..）、隠しフォルダやファイル（. で始まる名前。.git、.liminalia など）、
 * 長すぎるもの、文字でないものは null。
 */
export function cleanReference(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const slashed = raw.trim().replace(/\\/g, "/");
  if (slashed === "" || slashed.includes("\0") || slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) return null;
  const parts = slashed.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.some((part) => part.startsWith("."))) return null;
  const path = parts.join("/");
  return path.length > AI_REFERENCE_MAX ? null : path;
}

/** 資料の並びを整える（使えないものを外し、同じものを一つにし、AI_REFERENCES_MAX 件まで）。並びでなければ undefined。 */
export function cleanReferences(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const kept: string[] = [];
  for (const item of raw) {
    const path = cleanReference(item);
    if (path !== null && !kept.includes(path)) kept.push(path);
    if (kept.length >= AI_REFERENCES_MAX) break;
  }
  return kept;
}
