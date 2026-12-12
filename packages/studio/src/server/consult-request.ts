import { CONSULT_ACTIONS, CONSULT_NEEDS_INSTRUCTION, REHEARSAL_CAST_MAX, REHEARSAL_SEPARATE_MAX, type CharacterAsk, type ConsultActionId, type RehearsalMode } from "@liminalia/editor/agent-types";
import { cleanReferences } from "../model/ai-references.ts";
import { isText, type LineKind } from "../model/lim-lines.ts";
import { isFileName, StudioError } from "./workspace.ts";

/**
 * 相談の頼み（POST STUDIO_API/agents/consult）の読み取りと、頼んだ選びの確かめ。
 * 要求を断る文（{ error } で返り、英語の表示では errors-en.ts の表で英語になる）はここに置く。開発サーバーの断りの文の英語は、
 * src/server の直下のファイルを test/errors-en.test.ts が確かめるので、相談の断りは、consult/ の中でなくここで持つ。
 */

export interface ConsultInput {
  mode: "chat" | "action";
  action?: ConsultActionId;
  message?: string;
  instruction?: string;
  /**
   * 選んだ行のあるシナリオと、選んだ行（1 から。両端を含む）。三つとも無ければ、行の範囲なしの相談
   * （素材、画面パーツなど、シナリオの行でないものについての自由な相談。読み取りだけで答え、置き換えや追加の案は作らない）。
   */
  file?: string;
  from?: number;
  to?: number;
  /** 選んだ行の前後に渡す行数（0 は周りを渡さない。送っていなければ、文字数で区切った広い周り）。 */
  around?: number;
  /** 渡す正本の資料（設定の資料のうち、この相談に渡すもの。空なら資料を渡さない。送っていなければ、渡す設定の資料すべて）。 */
  references?: string[];
  /**
   * 対象の並び（./agent-targets.ts の形。ここでは形を見ない。呼ぶ側が parseTaskTargets で確かめる）。行の範囲かシーンが二つ以上あるときは、
   * file、from、to を送らず、ここに行の範囲として並べる（答えは文だけ。置き換えや追加の案は、行の範囲が一つのときだけ）。
   */
  targets?: unknown;
  /** 添付ファイルの id の並び（POST /agents/attachments。ここでは形を見ない。呼ぶ側が agents.attachments.resolve で確かめる）。 */
  attachments?: unknown;
  /** 続けて頼むときの、依頼（会話）の id。操作も、同じ依頼に積める（操作は一回きりで、会話は置かない）。 */
  thread?: string;
  blind: boolean;
  /** 頼むエージェント（名前か { id, options }）。agents.resolvePicks が確かめる。 */
  agents: unknown[];
  /** キャラクターに聞く（自由な相談だけ。file、from、to は聞いた行）。 */
  character?: CharacterAsk;
  rehearsal?: string[];
  rehearsalMode?: RehearsalMode;
  /** キャラ別 AI モードでのキャラクター ID ごとの担当エージェント（検証前の生データ）。 */
  rehearsalAgents?: Record<string, unknown>;
  /** 通信リトライ時の重複起動を防ぐクライアント要求 ID（任意）。 */
  requestId?: string;
}

/** 相談の文と添える指示の長さの上限（文字）。 */
export const CONSULT_TEXT_MAX = 20_000;

/** 周りの行数の上限。 */
export const CONSULT_AROUND_MAX = 200;

/** 同じ依頼の前の返事がまだ終わっていないとき（409）。 */
export const CONSULT_BUSY = "同じ相談の前の返事が終わるまでお待ちください";

/** 行の範囲を file、from、to で送ったうえに、対象の並びにも行の範囲かシーンを二つ以上並べたとき（400）。 */
export const CONSULT_ONE_RANGE = "行の範囲が二つ以上あるときは、file、from、to を送らず、targets に並べてください";

/** 決まった操作を、行の範囲なしで頼んだとき（400）。操作は、選んだ行に当てる。 */
export const CONSULT_NEEDS_LINES = "操作には、シナリオの行（file と from、to）を送ってください";

/** キャラクターに聞くを、操作で頼んだとき、問いが無いとき（400）。 */
export const CHARACTER_NEEDS_QUESTION = "キャラクターに聞くには、問いを書いてください";

/** キャラクターに聞くの、キャラクターの名前と話の範囲の形の誤り（400）。 */
export const CHARACTER_BAD_ID = "character.id（キャラクターの名前）を送ってください";
export const CHARACTER_BAD_UNTIL = "character.until（話の範囲の行）を送ってください";

/** 聞いたキャラクターが cast.json に無いとき（400）。 */
export const characterMissing = (id: string) => `キャラクター ${id} が見つかりません`;

/** 話の範囲の行に、はじめから届く道筋が無かったとき（記録の失敗の理由。画面は自分の言葉で出す）。 */
export const CHARACTER_UNREACHABLE = "この行に届くルートが見つかりません";
export const CHARACTER_SLOW_ROUTE = "この行までの話を集めるのに時間がかかりすぎたので中止しました";

/** キャラクターの答えに、台詞が一つも無かったとき（記録の失敗の理由）。 */
export const CHARACTER_EMPTY_ANSWER = "回答に台詞がありませんでした";
export const REHEARSAL_REQUEST = "読み合わせにはシナリオの一行と、異なるキャラクターを2人以上指定してください";
export const REHEARSAL_THREAD = "この会話では同じ参加者とエージェントで読み合わせを続けてください";
export const REHEARSAL_SPEAKERS = "読み合わせには異なる話者名を持つキャラクターを選んでください";
export const REHEARSAL_SEPARATE_LIMIT = `キャラ別 AI の読み合わせは ${REHEARSAL_SEPARATE_MAX} 人まで選べます`;

/** 話の範囲の確かめ（POST STUDIO_API/agents/character/reach）の形の誤り（400）。 */
export const CHARACTER_BAD_REACH = "file と line を送ってください";

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

/** 要求の本体を読む。形の誤りは 400。エージェントの確かめは呼ぶ側（agents.resolvePicks）。 */
export function parseConsultRequest(body: unknown): ConsultInput {
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  if (b.mode !== "chat" && b.mode !== "action") throw new StudioError(400, "mode（chat か action）を送ってください");
  const action = typeof b.action === "string" ? (CONSULT_ACTIONS as readonly string[]).find((a) => a === b.action) : undefined;
  if (b.mode === "action" && !action) throw new StudioError(400, "action（操作の名前）を送ってください");
  const message = text(b.message);
  const instruction = text(b.instruction);
  if (b.mode === "chat" && !message) throw new StudioError(400, "相談の内容を書いてください");
  if (b.mode === "action" && CONSULT_NEEDS_INSTRUCTION.includes(action as ConsultActionId) && !instruction) throw new StudioError(400, "やりたいことを書いてください（例: 画面を揺らしてから暗転）");
  if ((message?.length ?? 0) > CONSULT_TEXT_MAX || (instruction?.length ?? 0) > CONSULT_TEXT_MAX) throw new StudioError(400, "相談の内容が長すぎます");
  // 行の範囲なし（file、from、to を三つとも送らない）は、自由な相談だけ。決まった操作は、選んだ行に当てるので、行が要る
  const absent = (v: unknown) => v === undefined || v === null;
  const ranged = !(absent(b.file) && absent(b.from) && absent(b.to));
  if (!ranged && b.mode === "action") throw new StudioError(400, CONSULT_NEEDS_LINES);
  if (ranged && (typeof b.file !== "string" || !isFileName(b.file))) throw new StudioError(400, "file を送ってください");
  if (ranged && (!Number.isInteger(b.from) || !Number.isInteger(b.to))) throw new StudioError(400, "from と to（行番号）を送ってください");
  if (!Array.isArray(b.agents) || b.agents.length === 0 || b.agents.length > 6) throw new StudioError(400, "agents（1〜6 件）を送ってください");
  const thread = typeof b.thread === "string" && /^[\w-]{1,64}$/.test(b.thread) ? b.thread : undefined;
  const around = Number.isInteger(b.around) && (b.around as number) >= 0 && (b.around as number) <= CONSULT_AROUND_MAX ? (b.around as number) : undefined;
  const references = Array.isArray(b.references) ? cleanReferences(b.references) : undefined;
  const character = b.character !== undefined && b.character !== null ? parseCharacter(b.character, b.mode) : undefined;
  const rehearsal = b.rehearsal === undefined ? undefined : parseRehearsal(b.rehearsal);
  const rehearsalMode = parseRehearsalMode(b.rehearsalMode, rehearsal);
  const rehearsalAgents = parseRehearsalAgents(b.rehearsalAgents, rehearsal, rehearsalMode);
  const requestId = typeof b.requestId === "string" && /^[\w:-]{1,96}$/.test(b.requestId) ? b.requestId : undefined;
  if (rehearsal && (b.mode !== "chat" || character || !ranged || !Number.isInteger(b.from) || !Number.isInteger(b.to) || (b.from as number) < 1 || (b.from as number) > (b.to as number) || b.agents.length !== 1)) {
    throw new StudioError(400, REHEARSAL_REQUEST);
  }
  return {
    mode: b.mode,
    ...(b.mode === "action" ? { action: action as ConsultActionId } : {}),
    ...(message ? { message } : {}),
    ...(instruction ? { instruction } : {}),
    ...(ranged ? { file: b.file as string, from: b.from as number, to: b.to as number } : {}),
    ...(around !== undefined ? { around } : {}),
    ...(references ? { references } : {}),
    ...(thread ? { thread } : {}),
    ...(b.targets !== undefined && b.targets !== null ? { targets: b.targets } : {}),
    ...(b.attachments !== undefined && b.attachments !== null ? { attachments: b.attachments } : {}),
    blind: b.blind === true && b.agents.length > 1 && !character,
    agents: b.agents,
    ...(character ? { character } : {}),
    ...(rehearsal ? { rehearsal } : {}),
    ...(rehearsalMode ? { rehearsalMode } : {}),
    ...(rehearsalAgents ? { rehearsalAgents } : {}),
    ...(requestId ? { requestId } : {}),
  };
}

function parseRehearsalAgents(value: unknown, rehearsal: string[] | undefined, mode: RehearsalMode | undefined): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!rehearsal || mode !== "separate" || typeof value !== "object" || Array.isArray(value)) {
    throw new StudioError(400, REHEARSAL_REQUEST);
  }
  const out: Record<string, unknown> = {};
  for (const [id, pick] of Object.entries(value as Record<string, unknown>)) {
    if (!rehearsal.includes(id)) throw new StudioError(400, REHEARSAL_REQUEST);
    if (pick === undefined || pick === null || pick === "") continue;
    if (typeof pick !== "string" && !(typeof pick === "object" && !Array.isArray(pick) && typeof (pick as { id?: unknown }).id === "string")) {
      throw new StudioError(400, REHEARSAL_REQUEST);
    }
    out[id] = pick;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseRehearsalMode(value: unknown, rehearsal: string[] | undefined): RehearsalMode | undefined {
  if (value === undefined || value === null) return undefined;
  if (!rehearsal || (value !== "single" && value !== "separate")) throw new StudioError(400, REHEARSAL_REQUEST);
  if (value === "separate" && rehearsal.length > REHEARSAL_SEPARATE_MAX) throw new StudioError(400, REHEARSAL_SEPARATE_LIMIT);
  return value;
}

function parseRehearsal(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > REHEARSAL_CAST_MAX ||
      value.some((id) => typeof id !== "string" || !id.trim() || id.length > 200) || new Set(value).size !== value.length) {
    throw new StudioError(400, REHEARSAL_REQUEST);
  }
  return value;
}

/** キャラクターの項目を読む（話者名は 8 つまで、話の範囲はシナリオの行）。相談と依頼の両方で使う。 */
export function parseCharacterAsk(v: unknown): CharacterAsk {
  const c = (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as { id?: unknown; speakers?: unknown; until?: unknown };
  if (typeof c.id !== "string" || c.id === "" || c.id.length > 200) throw new StudioError(400, CHARACTER_BAD_ID);
  const speakers = Array.isArray(c.speakers) ? [...new Set(c.speakers.filter((s): s is string => typeof s === "string" && s !== "" && s.length <= 200))].slice(0, 8) : [];
  if (c.until === undefined || c.until === null) return { id: c.id, speakers };
  const u = c.until as { file?: unknown; line?: unknown };
  if (typeof u !== "object" || typeof u.file !== "string" || !isFileName(u.file) || !Number.isInteger(u.line) || (u.line as number) < 1) throw new StudioError(400, CHARACTER_BAD_UNTIL);
  return { id: c.id, speakers, until: { file: u.file, line: u.line as number } };
}

/** キャラクターに聞くの項目を読む（自由な相談だけ。話者名は 8 つまで、話の範囲はシナリオの行）。 */
function parseCharacter(v: unknown, mode: unknown): CharacterAsk {
  if (mode !== "chat") throw new StudioError(400, CHARACTER_NEEDS_QUESTION);
  return parseCharacterAsk(v);
}

/** 話の範囲の確かめ（POST STUDIO_API/agents/character/reach）の本体を読む。形の誤りは 400。 */
export function parseCharacterReach(body: unknown): { file: string; line: number } {
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as { file?: unknown; line?: unknown };
  if (typeof b.file !== "string" || !isFileName(b.file) || !Number.isInteger(b.line) || (b.line as number) < 1) throw new StudioError(400, CHARACTER_BAD_REACH);
  return { file: b.file, line: b.line as number };
}

/** 操作が選んだ行に求めるもの（磨くのは本文だけの行、膨らませる・校正するのは本文を含む行、演出メモ展開はコメントを含む行）。満たさなければ断る文、満たせば null。 */
export function selectionError(action: ConsultActionId, kinds: readonly LineKind[]): string | null {
  if (action === "polish" && !kinds.every((k) => isText(k) || k === "empty")) return "地の文か台詞だけの行を選んでください";
  if ((action === "expand" || action === "proofread") && !kinds.some(isText)) return "本文を含む行を選んでください";
  if (action === "expandMemo" && !kinds.includes("comment")) return "演出メモのコメント行を選んでください";
  return null;
}
