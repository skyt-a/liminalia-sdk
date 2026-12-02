import type { ApprovalKind, ApprovalRule } from "@liminalia/editor/agent-types";
import { AI_AGENT_PREFS_MAX, AI_AGENT_VARIANTS_MAX, AI_RECIPE_AGENTS_MAX, AI_RECIPE_NAME_MAX, AI_RECIPE_PROMPT_MAX, AI_RECIPES_MAX, AI_RULES_MAX, type AiAgentPref, type AiRecipe, type StudioState } from "../protocol.ts";

/**
 * AI の設定のうち、保存する値（保存した依頼、承認の規則、エージェントごとの初めの選び、知らせ）を整える。
 * 共同作者が Git で届ける値（共有のもの）と、設定の画面が書く値の両方に使う。形の合わないものは黙って外し、長さと数を区切る。
 * 出力の鍵の並びは固定する（共有の置き場は、中身が同じなら書き直さないため、文字にして比べる）。
 */

const ID = /^[\w-]{1,64}$/;
const KINDS: readonly ApprovalKind[] = ["edit", "command", "tool", "read"];
const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, max) : null);

/** 項目の名前と値（どちらも空でない文字）を 20 組まで。一つも残らなければ undefined。 */
export function cleanOptions(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const kept: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw).slice(0, 20)) if (k !== "" && k.length <= 60 && typeof v === "string" && v !== "" && v.length <= 200) kept[k] = v;
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/** 保存した依頼に付けるエージェント（同じ設定の二つ目は外す。同じエージェントの別の設定は残す）。 */
function cleanRecipeAgents(raw: unknown): AiRecipe["agents"] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const kept: NonNullable<AiRecipe["agents"]> = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const id = text((item as { id?: unknown }).id, 100);
    if (!id) continue;
    const options = cleanOptions((item as { options?: unknown }).options);
    const key = `${id}\0${JSON.stringify(options ?? {})}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push({ id, ...(options ? { options } : {}) });
    if (kept.length >= AI_RECIPE_AGENTS_MAX) break;
  }
  return kept.length > 0 ? kept : undefined;
}

/** 保存した依頼の並びを整える（名前か本文が空、id の形が合わない、同じ id の二つ目は外す。AI_RECIPES_MAX 件まで）。並びでなければ undefined。 */
export function cleanRecipes(raw: unknown): AiRecipe[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const kept: AiRecipe[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const id = typeof r.id === "string" && ID.test(r.id) ? r.id : null;
    const name = text(r.name, AI_RECIPE_NAME_MAX);
    const prompt = text(r.prompt, AI_RECIPE_PROMPT_MAX);
    if (!id || !name || !prompt || kept.some((k) => k.id === id)) continue;
    const kind = r.kind === "consult" ? "consult" : "task";
    const target = r.target === "scene" || r.target === "project" ? r.target : "selection";
    // 承認の設定は依頼のときだけ。空（編集は任せる）も残す（プロジェクトの初めの段階が「毎回尋ねる」でも、この依頼は「編集は任せる」で頼むため）
    const approval = kind === "task" && (r.approval === "" || r.approval === "ask" || r.approval === "all") ? r.approval : undefined;
    const agents = cleanRecipeAgents(r.agents);
    kept.push({ id, name, prompt, kind, target, ...(approval !== undefined ? { approval } : {}), ...(agents ? { agents } : {}) });
    if (kept.length >= AI_RECIPES_MAX) break;
  }
  return kept;
}

/** エージェントごとの承認の規則（origin が agent のものだけ。形の合わないもの、同じ id の二つ目は外す。AI_RULES_MAX 件まで）。並びでなければ undefined。 */
export function cleanRules(raw: unknown): ApprovalRule[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const kept: ApprovalRule[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const id = typeof r.id === "string" && ID.test(r.id) ? r.id : null;
    const key = text(r.key, 200);
    const agent = text(r.agent, 100);
    const created = text(r.created, 40);
    if (!id || !key || !agent || !created || r.origin !== "agent" || !KINDS.includes(r.kind as ApprovalKind) || (r.action !== "allow" && r.action !== "ask") || kept.some((k) => k.id === id)) continue;
    kept.push({ id, kind: r.kind as ApprovalKind, key, label: text(r.label, 120) ?? key, action: r.action, origin: "agent", agent, created });
    if (kept.length >= AI_RULES_MAX) break;
  }
  return kept;
}

/**
 * エージェントごとの初めの選び（pick は真のときだけ、項目は文字の組だけ。別の設定は、5 つまで（項目をどれも決めていない設定も一つの設定）。何も決めていないエージェントは持たない）。
 * 一つも残らなければ undefined。
 */
export function cleanAgentPrefs(raw: unknown): Record<string, AiAgentPref> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const kept: Record<string, AiAgentPref> = {};
  for (const [id, v] of Object.entries(raw)) {
    if (id === "" || id.length > 100 || !v || typeof v !== "object" || Array.isArray(v)) continue;
    const options = cleanOptions((v as { options?: unknown }).options);
    // 別の設定は、項目をどれも決めていない（すべて既定の）ものも一つの設定。オブジェクトでないものだけを外す
    const variants = Array.isArray((v as { variants?: unknown }).variants)
      ? (v as { variants: unknown[] }).variants.flatMap((x) => (x && typeof x === "object" && !Array.isArray(x) ? [cleanOptions(x) ?? {}] : [])).slice(0, AI_AGENT_VARIANTS_MAX)
      : [];
    const pick = (v as { pick?: unknown }).pick === true;
    if (!pick && !options && variants.length === 0) continue;
    kept[id] = { ...(pick ? { pick: true as const } : {}), ...(options ? { options } : {}), ...(variants.length > 0 ? { variants } : {}) };
    if (Object.keys(kept).length >= AI_AGENT_PREFS_MAX) break;
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/** 知らせの切り替え（切ったものだけを false で残す）。何も切っていなければ undefined。 */
export function cleanNotify(raw: unknown): StudioState["aiNotify"] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const out: NonNullable<StudioState["aiNotify"]> = {};
  if (r.approval === false) out.approval = false;
  if (r.done === false) out.done = false;
  if (r.failed === false) out.failed = false;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 覚えておくコメントからの依頼の数（多すぎるときは、古いものから捨てる）と、一つの依頼のコメントの数。 */
const COMMENT_ASKS_MAX = 200;
const COMMENT_ASK_IDS_MAX = 100;

/** コメントからの依頼（形の合うものだけ）。一つも無ければ undefined。 */
export function cleanCommentAsks(raw: unknown): StudioState["aiCommentAsks"] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const id = (x: unknown): x is string => typeof x === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(x);
  const out: NonNullable<StudioState["aiCommentAsks"]> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>).slice(-COMMENT_ASKS_MAX)) {
    if (!id(key) || !value || typeof value !== "object") continue;
    const v = value as { ids?: unknown; resolve?: unknown; resolved?: unknown };
    const ids = Array.isArray(v.ids) ? [...new Set(v.ids.filter(id))].slice(0, COMMENT_ASK_IDS_MAX) : [];
    if (ids.length === 0) continue;
    out[key] = { ids, ...(v.resolve === true ? { resolve: true as const } : {}), ...(v.resolved === true ? { resolved: true as const } : {}) };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 覚えておく、行のほかの対象（素材、キャラクター、画面パーツ）からの依頼の数（多すぎるときは、古いものから捨てる）と、名前の長さ。 */
const THING_ASKS_MAX = 200;
const THING_LABEL_MAX = 200;

/** 素材、キャラクター、画面パーツを対象にした依頼の、対象の名前（形の合うものだけ）。一つも無ければ undefined。 */
export function cleanThingAsks(raw: unknown): StudioState["aiThingAsks"] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: NonNullable<StudioState["aiThingAsks"]> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>).slice(-THING_ASKS_MAX)) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(key) || !value || typeof value !== "object") continue;
    const v = value as { kind?: unknown; label?: unknown; face?: unknown; image?: unknown };
    if (v.kind !== "asset" && v.kind !== "character" && v.kind !== "part") continue;
    const label = typeof v.label === "string" ? v.label.trim().slice(0, THING_LABEL_MAX) : "";
    if (label === "") continue;
    // 素材の画像の場所は「種類/パス」の形だけ（上へ出る道筋、先頭の /、制御文字は持たない）
    const image = v.kind === "asset" && typeof v.image === "string" && /^[^/\\\u0000-\u001f]+\/[^\\\u0000-\u001f]+$/.test(v.image) && !v.image.split("/").includes("..") && v.image.length <= 400 ? v.image : "";
    out[key] = { kind: v.kind, label, ...(v.kind === "character" && typeof v.face === "string" && v.face !== "" ? { face: v.face.slice(0, THING_LABEL_MAX) } : {}), ...(image ? { image } : {}) };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 相談に渡す設定（プロジェクトの指示と、渡す正本の資料。設定の「渡す」を外した資料は除く）。 */
export function consultSettings(state: Pick<StudioState, "aiInstructions" | "aiReferences" | "aiReferencesOff">): { instructions: string; references: string[] } {
  const off = new Set(state.aiReferencesOff ?? []);
  return { instructions: state.aiInstructions ?? "", references: (state.aiReferences ?? []).filter((p) => !off.has(p)) };
}

