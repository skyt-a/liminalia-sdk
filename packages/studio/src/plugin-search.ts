import type { CatalogPluginInfo, PluginCategory, PluginScope } from "./protocol.ts";

/** 公式プラグインの検索・絞り込み条件。 */
export interface PluginSearchFilter {
  /** キーワード（空白区切りで AND 検索）。 */
  query?: string;
  /** 分類（空や "all" はすべて）。 */
  category?: PluginCategory | "all" | "";
  /** 適用範囲（空や "all" はすべて）。 */
  scope?: PluginScope | "all" | "";
}

/** 分類の並び順（UI の絞り込みボタンや一覧で揃える）。 */
export const PLUGIN_CATEGORIES: readonly PluginCategory[] = [
  "effects",
  "gameplay",
  "studio",
  "import",
  "publishing",
  "ai",
  "motion",
];

/** 検索対象の文字列（ID・日英の名前と説明・タグ・提供コマンド・入口）を小文字にしてまとめる。 */
function searchableText(item: Pick<CatalogPluginInfo, "id" | "name" | "nameEn" | "description" | "descriptionEn" | "tags" | "commands" | "entries">): string {
  return [
    item.id,
    item.name,
    item.nameEn,
    item.description,
    item.descriptionEn,
    ...(item.tags ?? []),
    ...(item.commands ?? []),
    ...(item.entries ?? []),
  ]
    .join(" ")
    .toLowerCase();
}

/** 公式プラグインの一覧を検索語・分類・適用範囲で絞り込む。 */
export function filterCatalogPlugins<T extends Pick<CatalogPluginInfo, "id" | "name" | "nameEn" | "description" | "descriptionEn" | "category" | "scope" | "tags" | "commands" | "entries">>(
  items: readonly T[],
  filter: PluginSearchFilter,
): T[] {
  const terms = (filter.query ?? "")
    .trim()
    .toLowerCase()
    .split(/[\s\u3000]+/)
    .filter(Boolean);
  const category = filter.category && filter.category !== "all" ? filter.category : null;
  const scope = filter.scope && filter.scope !== "all" ? filter.scope : null;

  return items.filter((item) => {
    if (category && item.category !== category) return false;
    if (scope && item.scope !== scope) return false;
    if (terms.length === 0) return true;
    const hay = searchableText(item);
    return terms.every((term) => hay.includes(term));
  });
}
