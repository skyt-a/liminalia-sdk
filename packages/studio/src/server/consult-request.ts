import { CONSULT_ACTIONS, CONSULT_NEEDS_INSTRUCTION, type ConsultActionId } from "@liminalia/editor/agent-types";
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
    blind: b.blind === true && b.agents.length > 1,
    agents: b.agents,
  };
}

/** 操作が選んだ行に求めるもの（磨くのは本文だけの行、膨らませる・校正するのは本文を含む行）。満たさなければ断る文、満たせば null。 */
export function selectionError(action: ConsultActionId, kinds: readonly LineKind[]): string | null {
  if (action === "polish" && !kinds.every((k) => isText(k) || k === "empty")) return "地の文か台詞だけの行を選んでください";
  if ((action === "expand" || action === "proofread") && !kinds.some(isText)) return "本文を含む行を選んでください";
  return null;
}
