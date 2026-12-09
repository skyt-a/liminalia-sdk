import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HeadMark } from "@liminalia/lang";
import type { Project } from "@liminalia/project";
import { AI_INSTRUCTIONS_MAX, CAST_NOTE_MAX, FAVORITES_MAX, STUDIO_SHARED_KEYS, type FaceCrop, type StoredBreakpoint, type StudioBookmark, type StudioFavorite, type StudioState } from "../protocol.ts";
import { cleanAgentPrefs, cleanCommentAsks, cleanNotify, cleanRecipes, cleanRules, cleanThingAsks } from "../model/ai-settings.ts";
import { cleanReferences } from "../model/ai-references.ts";
import { cleanRoutines } from "../model/ai-routines.ts";
import { cleanMarks } from "../model/scene-marks.ts";
import { StudioError, writeAtomic } from "./workspace.ts";

/** 制作画面のデータのうち、その人の手元だけのもの（開いていた所、ブックマークなど）の置き場（作品のフォルダからの相対パス）。Git に入れない。 */
export const STUDIO_STATE_FILE = join(".liminalia", "studio.json");
/**
 * 制作画面のデータのうち、プロジェクトと一緒に共有するもの（STUDIO_SHARED_KEYS。シーンのタグと状態、キャラクターのメモ、顔の切り出し、
 * 頭の印、フローチャートの配置）の置き場。Git に入れ（ひな形の .gitignore は .liminalia/ のうちこれだけを外さない）、共同作者とスマホ版に届ける。
 * どちらも .liminalia/ の下なので、ゲームの書き出しには入らない。
 */
export const STUDIO_SHARED_FILE = join(".liminalia", "shared.json");
/** 公式プラグイン「AI 相談」が覚えていた設定（接続先、モデル、正本の資料）。開いたときに一度だけ、本体の置き場へ移す（元は変えない）。 */
export const LEGACY_AI_SETTINGS = join(".liminalia", "plugins", "ai", "settings.json");

const SHARED: ReadonlySet<string> = new Set(STUDIO_SHARED_KEYS);

/** ファイルを JSON のオブジェクトとして読む（無い、読めないときは null）。 */
function readObject(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    // 制作画面のデータが読めなければ、無いものとして始める（壊れていても制作画面は止めない）
    return null;
  }
}

/** state を、共有するものと手元だけのものに分ける。 */
function split(state: StudioState): { shared: StudioState; personal: StudioState } {
  const shared: Record<string, unknown> = {};
  const personal: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(state)) (SHARED.has(k) ? shared : personal)[k] = v;
  return { shared: shared as StudioState, personal: personal as StudioState };
}

/** 前の版の studio.json にあった共有するもの（old）に、shared.json の分（now）を重ねる。項目の中の鍵（シーン、キャラクターなど）ごとに now を先にする。 */
function mergeShared(old: StudioState, now: StudioState): StudioState {
  const out: Record<string, unknown> = { ...old };
  for (const [k, v] of Object.entries(now)) {
    const was = out[k];
    // 並び（AI の資料の一覧）は混ぜず、shared.json の値にする
    const objects = was && typeof was === "object" && !Array.isArray(was) && v && typeof v === "object" && !Array.isArray(v);
    out[k] = objects ? { ...(was as object), ...(v as object) } : v;
  }
  return out as StudioState;
}

/**
 * 公式プラグイン「AI 相談」の設定（LEGACY_AI_SETTINGS）を、本体の置き場の形にする。
 * 正本の資料の一覧は共有する置き場（aiReferences）へ、接続先とモデルなどは手元だけの置き場（aiConsult）へ。
 * 読めない、形の違う、エンジンのエージェントではない接続先（プラグインが自前で起こす CLI）は移さない。
 */
function legacyAiSettings(project: Project): { references?: string[]; consult?: NonNullable<StudioState["aiConsult"]> } {
  const raw = readObject(join(project.root, LEGACY_AI_SETTINGS));
  if (!raw) return {};
  const references = cleanReferences(raw.references);
  const provider = typeof raw.provider === "string" ? raw.provider : "";
  const options: Record<string, string> = {};
  for (const key of ["model", "effort", "serviceTier"]) if (typeof raw[key] === "string" && raw[key] !== "") options[key] = raw[key] as string;
  const consult = provider.startsWith("engine:") ? cleanConsult({ agent: provider.slice("engine:".length), options }) : undefined;
  return { ...(references ? { references } : {}), ...(consult ? { consult } : {}) };
}

/**
 * 制作画面のデータを読む（studio.json と shared.json を合わせたもの）。無い、読めないときは空（壊れていても制作画面は止めない）。
 * 前の版の studio.json に共有するものがあれば、shared.json へ移す（開いたときに一度。shared.json にある値を先にする）。
 * 公式プラグイン「AI 相談」の設定は、本体にまだ無い項目だけ、一度に限って移す（本体に値があれば、空の並びも含めて上書きしない。元のファイルは変えない）。
 */
export function readStudioState(project: Project, { migrate = true }: { migrate?: boolean } = {}): StudioState {
  const personalPath = join(project.root, STUDIO_STATE_FILE);
  const sharedPath = join(project.root, STUDIO_SHARED_FILE);
  const rawPersonal = readObject(personalPath);
  const split0 = split(cleanState(rawPersonal ?? {}));
  let personal = split0.personal;
  let shared = split(cleanState(readObject(sharedPath) ?? {})).shared;
  const moveShared = !!rawPersonal && Object.keys(rawPersonal).some((k) => SHARED.has(k));
  if (moveShared) shared = mergeShared(split0.shared, shared);
  let writeSharedNow = moveShared;
  let writePersonalNow = moveShared;
  const old = migrate ? legacyAiSettings(project) : {};
  if (old.references && shared.aiReferences === undefined) {
    shared = { ...shared, aiReferences: old.references };
    writeSharedNow = true;
  }
  if (old.consult && personal.aiConsult === undefined) {
    personal = { ...personal, aiConsult: old.consult };
    writePersonalNow = true;
  }
  if (migrate && (writeSharedNow || writePersonalNow)) {
    try {
      if (writeSharedNow) writeShared(sharedPath, shared);
      if (writePersonalNow) writeAtomic(personalPath, `${JSON.stringify(personal, null, 2)}\n`);
    } catch {
      // 移せなければ（書き込めないフォルダなど）、合わせたものを返すだけにする。次に読んだときにまた移す
    }
  }
  return { ...personal, ...shared };
}

/**
 * 制作画面のデータを書く（形の誤りは 400）。共有するものは shared.json に（中身が変わったときだけ。何も無く、ファイルも無ければ作らない）、
 * 手元だけのものは studio.json に書く。開発サーバーの見張りは shared.json の変更だけを知らせる（共同作者の変更を Git で取り込んだときにも）。
 */
export function writeStudioState(project: Project, value: unknown): StudioState {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new StudioError(400, "state をオブジェクトで送ってください");
  const state = cleanState(value);
  const { shared, personal } = split(state);
  writeShared(join(project.root, STUDIO_SHARED_FILE), shared);
  writeAtomic(join(project.root, STUDIO_STATE_FILE), `${JSON.stringify(personal, null, 2)}\n`);
  return state;
}

/** 開発サーバーが最後に書いた共有するデータ（パス → 中身）。見張りが、自分の書き込みを外の変更として知らせないように。 */
const ownWrites = new Map<string, string>();

/** 共有するものを書く。今のファイルと中身（形を整えたもの）が同じなら、手元の書き方のまま残す（Git に差分を出さない）。 */
function writeShared(path: string, shared: StudioState): void {
  const now = readObject(path);
  if (now === null && !existsSync(path) && Object.keys(shared).length === 0) return;
  if (now !== null && Object.keys(now).every((k) => SHARED.has(k)) && JSON.stringify(cleanState(now)) === JSON.stringify(cleanState(shared))) return;
  const text = `${JSON.stringify(shared, null, 2)}\n`;
  ownWrites.set(path, text);
  writeAtomic(path, text);
}

/** 共有するデータのファイル（path）の今の中身が、開発サーバー自身が最後に書いたものか（見張りの知らせを画面に送らない）。 */
export function isOwnSharedWrite(path: string): boolean {
  const own = ownWrites.get(path);
  if (own === undefined) return false;
  try {
    return readFileSync(path, "utf8") === own;
  } catch {
    // 消えていれば外の変更
    return false;
  }
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
/** 日ごとの文字数を覚えておく日数（画面の model/text-progress.ts の DAILY_KEEP と同じ）。 */
const DAILY_DAYS = 400;

/** 相談で最後に使ったエージェントと設定。エージェントの名前が文字でなければ無し。設定は、名前も値も空でない文字の組だけを（20 組まで）残す。 */
function cleanConsult(raw: unknown): StudioState["aiConsult"] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { agent, options } = raw as { agent?: unknown; options?: unknown };
  if (typeof agent !== "string" || agent.trim() === "" || agent.length > 100) return undefined;
  const kept: Record<string, string> = {};
  if (options && typeof options === "object" && !Array.isArray(options))
    for (const [k, v] of Object.entries(options).slice(0, 20)) if (k !== "" && k.length <= 60 && typeof v === "string" && v !== "" && v.length <= 200) kept[k] = v;
  return { agent: agent.trim(), ...(Object.keys(kept).length > 0 ? { options: kept } : {}) };
}

/** 知っている項目の、形の合うものだけを残す。 */
function cleanState(raw: unknown): StudioState {
  const out: StudioState = {};
  if (!raw || typeof raw !== "object") return out;
  const { faces, heads, mapPositions, reviewer, lastOpen, favorites, textGoal, textDaily, bookmarks, breakpoints, castNotes, todoWords, sceneMarks, ai, aiInstructions, aiReferences, aiConsult, aiReferencesOff, aiRecipes, aiInstructionsInTasks, aiApprovalRules, aiAgents, aiNotify, aiApprovalDefault, aiCommentAsks, aiThingAsks } = raw as Record<string, unknown>;
  // 「AI を使う」は切のときだけ残す（無ければ入）
  if (ai && typeof ai === "object" && !Array.isArray(ai) && (ai as { enabled?: unknown }).enabled === false) out.ai = { enabled: false };
  if (typeof aiInstructions === "string" && aiInstructions.trim() !== "") out.aiInstructions = aiInstructions.trim().slice(0, AI_INSTRUCTIONS_MAX);
  // 資料の空の並びは「資料なし」の選びとして残す（無いのとは違う。移行を一度で終えるしるしにもなる）
  const references = cleanReferences(aiReferences);
  if (references) out.aiReferences = references;
  // 渡さない資料は、資料の一覧にあるものだけ（一覧が無ければ持たない）
  const off = (cleanReferences(aiReferencesOff) ?? []).filter((p) => references?.includes(p));
  if (off.length > 0) out.aiReferencesOff = off;
  const recipes = cleanRecipes(aiRecipes);
  if (recipes && recipes.length > 0) out.aiRecipes = recipes;
  // 手元だけのもの（真のとき、空でないときだけ書く）
  if (aiInstructionsInTasks === true) out.aiInstructionsInTasks = true;
  const rules = cleanRules(aiApprovalRules);
  if (rules && rules.length > 0) out.aiApprovalRules = rules;
  const prefs = cleanAgentPrefs(aiAgents);
  if (prefs) out.aiAgents = prefs;
  if (aiApprovalDefault === "ask" || aiApprovalDefault === "all") out.aiApprovalDefault = aiApprovalDefault;
  const notify = cleanNotify(aiNotify);
  if (notify) out.aiNotify = notify;
  const commentAsks = cleanCommentAsks(aiCommentAsks);
  if (commentAsks) out.aiCommentAsks = commentAsks;
  const thingAsks = cleanThingAsks(aiThingAsks);
  if (thingAsks) out.aiThingAsks = thingAsks;
  const consult = cleanConsult(aiConsult);
  if (consult) out.aiConsult = consult;
  const marks = cleanMarks(sceneMarks);
  if (Object.keys(marks).length > 0) out.sceneMarks = marks;
  if (bookmarks && typeof bookmarks === "object" && !Array.isArray(bookmarks)) {
    const kept: Record<string, StudioBookmark[]> = {};
    for (const [file, list] of Object.entries(bookmarks)) {
      if (file === "" || !Array.isArray(list)) continue;
      const marks = list
        .filter((b): b is StudioBookmark => finite(b?.line) && b.line >= 1 && typeof b.text === "string")
        .slice(0, FAVORITES_MAX)
        .map((b) => ({ line: Math.floor(b.line), text: b.text.slice(0, 200), ...(typeof b.hash === "string" && b.hash !== "" ? { hash: b.hash.slice(0, 64) } : {}) }));
      if (marks.length > 0) kept[file] = marks;
    }
    if (Object.keys(kept).length > 0) out.bookmarks = kept;
  }
  if (finite(textGoal) && textGoal > 0) out.textGoal = Math.floor(textGoal);
  if (textDaily && typeof textDaily === "object" && !Array.isArray(textDaily)) {
    const kept: Record<string, [number, number]> = {};
    for (const [date, v] of Object.entries(textDaily).sort(([a], [b]) => a.localeCompare(b)).slice(-DAILY_DAYS)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(date) && Array.isArray(v) && v.length === 2 && finite(v[0]) && finite(v[1]) && v[0] >= 0 && v[1] >= 0) kept[date] = [Math.floor(v[0]), Math.floor(v[1])];
    }
    if (Object.keys(kept).length > 0) out.textDaily = kept;
  }
  if (Array.isArray(favorites)) {
    const kept = favorites
      .filter((f): f is StudioFavorite => typeof f?.label === "string" && Array.isArray(f.lines) && f.lines.length > 0 && f.lines.every((l: unknown) => typeof l === "string"))
      .slice(0, FAVORITES_MAX)
      .map((f) => ({ label: f.label.slice(0, 100), lines: [...f.lines] }));
    if (kept.length > 0) out.favorites = kept;
  }
  if (faces && typeof faces === "object") {
    const kept: Record<string, FaceCrop> = {};
    for (const [who, f] of Object.entries(faces)) {
      const c = f as Partial<FaceCrop> | null;
      if (c && finite(c.x) && finite(c.y) && finite(c.size) && c.size > 0) kept[who] = { x: c.x, y: c.y, size: c.size };
    }
    if (Object.keys(kept).length > 0) out.faces = kept;
  }
  if (heads && typeof heads === "object") {
    const kept: Record<string, HeadMark> = {};
    for (const [image, m] of Object.entries(heads)) {
      const c = m as Partial<HeadMark> | null;
      // 絵の中身の印（imageHash。"sha256-" と 16 進 64 字）。印の無い前の形と、前の版の弱い印の測定点も読む（制作画面が確かめ直しにする）
      const hash = typeof c?.imageHash === "string" && c.imageHash !== "" && c.imageHash.length <= 128 ? { imageHash: c.imageHash } : {};
      if (c && finite(c.chinX) && finite(c.chinY) && finite(c.top) && finite(c.width) && finite(c.imageWidth) && finite(c.imageHeight)) kept[image] = { chinX: c.chinX, chinY: c.chinY, top: c.top, width: c.width, imageWidth: c.imageWidth, imageHeight: c.imageHeight, ...hash };
    }
    if (Object.keys(kept).length > 0) out.heads = kept;
  }
  if (mapPositions && typeof mapPositions === "object") {
    const kept: Record<string, { x: number; y: number }> = {};
    for (const [id, p] of Object.entries(mapPositions)) {
      const at = p as { x?: unknown; y?: unknown } | null;
      if (at && finite(at.x) && finite(at.y)) kept[id] = { x: at.x, y: at.y };
    }
    if (Object.keys(kept).length > 0) out.mapPositions = kept;
  }
  if (typeof reviewer === "string" && reviewer.trim() !== "") out.reviewer = reviewer.trim().slice(0, 100);
  if (lastOpen && typeof lastOpen === "object") {
    const { file, line } = lastOpen as { file?: unknown; line?: unknown };
    if (typeof file === "string" && file !== "" && finite(line) && line >= 1) out.lastOpen = { file, line: Math.floor(line) };
  }
  if (castNotes && typeof castNotes === "object" && !Array.isArray(castNotes)) {
    const kept: Record<string, string> = {};
    for (const [who, note] of Object.entries(castNotes)) if (who !== "" && typeof note === "string" && note.trim() !== "") kept[who] = note.slice(0, CAST_NOTE_MAX);
    if (Object.keys(kept).length > 0) out.castNotes = kept;
  }
  if (Array.isArray(todoWords)) {
    const kept = [...new Set(todoWords.filter((w): w is string => typeof w === "string").map((w) => w.trim().slice(0, 30)).filter((w) => w !== ""))].slice(0, 20);
    if (kept.length > 0) out.todoWords = kept;
  }
  if (Array.isArray(breakpoints)) {
    const kept: StoredBreakpoint[] = [];
    for (const b of breakpoints.slice(0, 1000)) {
      const { file, line, text, hash, cond } = (b ?? {}) as Record<string, unknown>;
      if (typeof file !== "string" || file === "" || !finite(line) || line < 1 || typeof text !== "string" || typeof hash !== "string") continue;
      kept.push({ file, line: Math.floor(line), text: text.slice(0, 2000), hash, ...(typeof cond === "string" && cond.trim() !== "" ? { cond: cond.trim().slice(0, 500) } : {}) });
    }
    if (kept.length > 0) out.breakpoints = kept;
  }
  // 定期実行（手元だけ。形の合う並びだけ残し、空なら持たない）。ほかの鍵と別の文で読む
  const routines = cleanRoutines((raw as { aiRoutines?: unknown }).aiRoutines);
  if (routines && routines.length > 0) out.aiRoutines = routines;
  return out;
}
