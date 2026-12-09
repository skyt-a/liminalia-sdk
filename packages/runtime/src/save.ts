import { FORBIDDEN_PROPERTIES } from "@liminalia/lang";
import { assertJson } from "./interaction.ts";
import type { Scope } from "./value.ts";
import type { CallFrame, Position, PresentedDialogue, SaveData, Snapshot } from "./state.ts";

/**
 * セーブデータの版。セーブの形（SaveData や舞台の状態）を、古いセーブがそのまま読めない形に変えたら一つ上げ、
 * MIGRATIONS の末尾に「一つ前の版 → この版」の変換を足す。変換は消さない（どれだけ古いセーブも順にたどって今の版にする）。
 * 項目を足すだけで、無ければ既定で補える変更（読み込み時に補う）は版を上げない。
 */
export const SAVE_VERSION = 1;

type Raw = Record<string, unknown>;

/** MIGRATIONS[i] は版 i + 1 のセーブを版 i + 2 にする。 */
const MIGRATIONS: readonly ((save: Raw) => Raw)[] = [];

/** 読めないセーブの理由。newer: この版のゲームより新しいゲームで作られた。broken: セーブの形をしていない・変換の途中で壊れた。 */
export type SaveProblem = "newer" | "broken";

export class SaveVersionError extends Error {
  constructor(
    readonly problem: SaveProblem,
    message: string,
  ) {
    super(message);
  }
}

/** セーブを今の版にする。読めなければ SaveVersionError。元の値は変えない。 */
export function migrateSave(raw: unknown): SaveData {
  const save = migrateWith(raw, MIGRATIONS, SAVE_VERSION);
  if (!isRaw(save.game) || !isRaw(save.stage) || !isRaw(save.locals) || !Array.isArray(save.callStack) || !Number.isInteger(save.seed)) {
    throw new SaveVersionError("broken", "セーブデータの形をしていません");
  }
  for (const name of ["system", "temp", "plugins", "clock"] as const) {
    if (save[name] !== undefined && !isRaw(save[name])) throw new SaveVersionError("broken", `セーブの ${name} が壊れています`);
  }
  for (const name of ["choice", "dialogue", "interaction"] as const) {
    const pending = save[name];
    if (pending === null || pending === undefined) continue;
    if (!isRaw(pending) || !isRaw(pending.position) || typeof pending.position.unit !== "string" || !Number.isInteger(pending.position.index)) {
      throw new SaveVersionError("broken", `セーブの ${name} が壊れています`);
    }
    if (name === "choice" && (!Array.isArray(pending.options) || (pending.timeout !== null && !Number.isFinite(pending.timeout)))) {
      throw new SaveVersionError("broken", "セーブの選択肢が壊れています");
    }
    if (name === "dialogue" && (!isRaw(pending.page) || !Array.isArray(pending.page.parts) || !isRaw(pending.header) || pending.header.type !== "page")) {
      throw new SaveVersionError("broken", "セーブの本文が壊れています");
    }
    assertJson(pending);
  }
  if (save.plugins !== undefined) assertJson(save.plugins);
  return save as unknown as SaveData;
}

/** 読めないセーブなら理由、読めるなら null（ロードの前に知らせるため）。 */
export function saveProblem(raw: unknown): SaveProblem | null {
  try {
    migrateSave(raw);
    return null;
  } catch (e) {
    return e instanceof SaveVersionError ? e.problem : "broken";
  }
}

/** 変換の連なりをたどる（テストのため変換と今の版を渡せる）。 */
export function migrateWith(raw: unknown, migrations: readonly ((save: Raw) => Raw)[], current: number): Raw {
  if (!isRaw(raw) || !isRaw(raw.position) || typeof raw.position.unit !== "string") throw new SaveVersionError("broken", "セーブデータの形をしていません");
  const version = raw.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) throw new SaveVersionError("broken", `セーブデータのバージョン（${String(version)}）を読み込めません`);
  if (version > current) throw new SaveVersionError("newer", `新しいバージョンのゲームで作られたセーブデータです（セーブデータのバージョン ${version}、このゲームは ${current} まで対応）`);
  let save: Raw = structuredClone(raw);
  for (let v = version; v < current; v++) {
    const step = migrations[v - 1];
    if (!step) throw new SaveVersionError("broken", `バージョン ${v} のセーブデータを ${v + 1} に変換する処理がありません`);
    save = step(save);
    save.version = v + 1;
  }
  return save;
}

function isRaw(v: unknown): v is Raw {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 作品の版を一つ進めるための宣言。変数の名前は game スコープ直下の鍵。 */
export interface SaveMigration {
  from: string;
  to: string;
  rename?: Record<string, string>;
  defaults?: Scope;
  /** ファイルの分割・改名、ラベルの改名によるシーンの対応表（"ファイル" または "ファイル#ラベル"）。 */
  scenes?: Record<string, string>;
}

function validSceneRef(ref: string): boolean {
  if (!ref || ref.includes("::") || /[\r\n\t\0]/.test(ref)) return false;
  const parts = ref.split("#");
  if (parts.length > 2) return false;
  const [file = "", label] = parts;
  if (!file || file.trim() !== file) return false;
  if (label !== undefined && (!label || label.trim() !== label)) return false;
  return true;
}

function splitSceneRef(ref: string): { file: string; label?: string } {
  const i = ref.indexOf("#");
  return i < 0 ? { file: ref } : { file: ref.slice(0, i), label: ref.slice(i + 1) };
}

export function readSaveMigrations(raw: unknown): readonly SaveMigration[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new SaveVersionError("broken", "saves.migrations は配列で指定します");
  const from = new Set<string>();
  for (const rule of raw as unknown[]) {
    if (!isRaw(rule) || typeof rule.from !== "string" || typeof rule.to !== "string" || !rule.to || rule.from === rule.to || from.has(rule.from)
      || Object.keys(rule).some((key) => !["from", "to", "rename", "defaults", "scenes"].includes(key))) {
      throw new SaveVersionError("broken", "セーブ移行の版の指定が正しくありません");
    }
    from.add(rule.from);
    if (rule.rename !== undefined && (!isRaw(rule.rename) || Object.entries(rule.rename).some(([key, to]) => typeof to !== "string" || !validKey(key) || !validKey(to)))) {
      throw new SaveVersionError("broken", "saves.migrations の rename は変数名の対応表で指定します");
    }
    if (rule.defaults !== undefined && (!isRaw(rule.defaults) || Object.keys(rule.defaults).some((key) => !validKey(key)))) {
      throw new SaveVersionError("broken", "saves.migrations の defaults は変数の初期値で指定します");
    }
    if (rule.scenes !== undefined && (!isRaw(rule.scenes) || Object.entries(rule.scenes).some(([key, to]) => typeof to !== "string" || !validSceneRef(key) || !validSceneRef(to)))) {
      throw new SaveVersionError("broken", 'saves.migrations の scenes は "ファイル" か "ファイル#ラベル" の対応表で指定します');
    }
  }
  assertJson(raw);
  return structuredClone(raw) as unknown as SaveMigration[];
}

function migrationChain(rules: readonly SaveMigration[], fromVersion: string, currentVersion: string): SaveMigration[] {
  if (!currentVersion || !rules.length || fromVersion === currentVersion) return [];
  const byVersion = new Map(rules.map((rule) => [rule.from, rule]));
  const chain: SaveMigration[] = [];
  const seen = new Set<string>();
  let from = fromVersion;
  while (from !== currentVersion) {
    const rule = byVersion.get(from);
    if (!rule) return [];
    if (seen.has(from)) throw new SaveVersionError("broken", "saves.migrations の版が循環しています");
    seen.add(from);
    chain.push(rule);
    from = rule.to;
  }
  return chain;
}

/**
 * ラベル情報を持たない旧セーブ向けに、ファイル分割（"旧ファイル#旧ラベル" → "新ファイル#新ラベル"）の移動先候補を集める。
 */
export function splitTargetsFromMigrations(
  rules: readonly SaveMigration[],
  fromVersion: string,
  currentVersion: string,
): Map<string, string[]> {
  const chain = migrationChain(rules, fromVersion, currentVersion);
  const out = new Map<string, string[]>();
  if (chain.length === 0) return out;
  const stepForward = (ref: string, startStep: number): string => {
    let cur = ref;
    for (let j = startStep; j < chain.length; j++) {
      const scenes = chain[j]?.scenes;
      if (!scenes) continue;
      if (Object.hasOwn(scenes, cur)) {
        cur = scenes[cur]!;
        continue;
      }
      const parsed = splitSceneRef(cur);
      if (parsed.label !== undefined && Object.hasOwn(scenes, parsed.file)) {
        const fileDest = splitSceneRef(scenes[parsed.file]!);
        const candidate = `${fileDest.file}#${parsed.label}`;
        cur = Object.hasOwn(scenes, candidate) ? scenes[candidate]! : candidate;
      }
    }
    return cur;
  };
  for (let i = 0; i < chain.length; i++) {
    const scenes = chain[i]?.scenes;
    if (!scenes) continue;
    const reverseFile = new Map<string, string[]>();
    for (const [k, t] of Object.entries(scenes)) {
      const sk = splitSceneRef(k);
      const st = splitSceneRef(t);
      if (sk.label === undefined && st.label === undefined && sk.file !== st.file) {
        const prev = reverseFile.get(st.file) ?? [];
        prev.push(sk.file);
        reverseFile.set(st.file, prev);
      }
    }
    for (const [key, target] of Object.entries(scenes)) {
      const src = splitSceneRef(key);
      if (src.label === undefined) continue;
      const finalTarget = stepForward(target, i + 1);
      for (const originFile of [src.file, ...(reverseFile.get(src.file) ?? [])]) {
        const list = out.get(originFile) ?? [];
        if (!list.includes(finalTarget)) list.push(finalTarget);
        out.set(originFile, list);
      }
    }
  }
  return out;
}

function migratePositionWithScenes(pos: Position, scenes: Readonly<Record<string, string>>): Position {
  const sep = pos.unit.indexOf("::");
  const file = sep < 0 ? pos.unit : pos.unit.slice(0, sep);
  const suffix = sep < 0 ? "" : pos.unit.slice(sep);
  const label = !suffix ? pos.anchor?.label : undefined;
  if (!suffix && label && Object.hasOwn(scenes, `${file}#${label}`)) {
    const dest = splitSceneRef(scenes[`${file}#${label}`]!);
    return {
      ...pos,
      unit: dest.file,
      anchor: {
        line: pos.anchor?.line ?? 0,
        key: pos.anchor?.key ?? "",
        ...(pos.anchor?.after ? { after: true } : {}),
        ...(pos.anchor?.id ? { id: pos.anchor.id } : {}),
        label: dest.label ?? "",
        migrated: true,
      },
    };
  }
  if (Object.hasOwn(scenes, file)) {
    let dest = splitSceneRef(scenes[file]!);
    if (suffix) return { ...pos, unit: `${dest.file}${suffix}` };
    let nextLabel = label ? label : dest.label;
    if (label && dest.label === undefined && Object.hasOwn(scenes, `${dest.file}#${label}`)) {
      dest = splitSceneRef(scenes[`${dest.file}#${label}`]!);
      nextLabel = dest.label ?? "";
    }
    return {
      ...pos,
      unit: dest.file,
      ...(pos.anchor || nextLabel !== undefined
        ? {
            anchor: {
              line: pos.anchor?.line ?? 0,
              key: pos.anchor?.key ?? "",
              ...(pos.anchor?.after ? { after: true } : {}),
              ...(pos.anchor?.id ? { id: pos.anchor.id } : {}),
              ...(nextLabel !== undefined ? { label: nextLabel } : {}),
              migrated: true,
            },
          }
        : {}),
    };
  }
  return pos;
}

function migrateVisitsWithScenes(visits: Record<string, number>, scenes: Readonly<Record<string, string>>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, count] of Object.entries(visits)) {
    let nextKey = key;
    if (Object.hasOwn(scenes, key)) {
      nextKey = scenes[key]!;
    } else if (key.includes("#")) {
      const parsed = splitSceneRef(key);
      if (Object.hasOwn(scenes, parsed.file)) {
        const dest = splitSceneRef(scenes[parsed.file]!);
        const candidate = `${dest.file}#${parsed.label}`;
        nextKey = Object.hasOwn(scenes, candidate) ? scenes[candidate]! : candidate;
      }
    }
    out[nextKey] = (out[nextKey] ?? 0) + count;
  }
  return out;
}

function migrateVariantsWithScenes(variants: Record<string, number[]>, scenes: Readonly<Record<string, string>>): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const [key, val] of Object.entries(variants)) {
    let nextKey = key;
    const hashIdx = key.indexOf("#");
    if (hashIdx > 0) {
      const file = key.slice(0, hashIdx);
      if (Object.hasOwn(scenes, file)) {
        const dest = splitSceneRef(scenes[file]!);
        nextKey = `${dest.file}${key.slice(hashIdx)}`;
      }
    }
    out[nextKey] = structuredClone(val);
  }
  return out;
}

function migrateDialogueWithScenes(d: PresentedDialogue, scenes: Readonly<Record<string, string>>): PresentedDialogue {
  const position = migratePositionWithScenes(d.position, scenes);
  const sep = position.unit.indexOf("::");
  const nextFile = sep < 0 ? position.unit : position.unit.slice(0, sep);
  const prevFile = d.position.unit.includes("::") ? d.position.unit.slice(0, d.position.unit.indexOf("::")) : d.position.unit;
  const fileChanged = nextFile !== prevFile;
  return {
    ...d,
    position,
    ...(fileChanged && d.header.at ? { header: { ...d.header, at: { ...d.header.at, file: nextFile } } } : {}),
    ...(fileChanged && d.page.origin ? { page: { ...d.page, origin: { ...d.page.origin, file: nextFile } } } : {}),
  };
}

function migrateFrameWithScenes(frame: CallFrame, scenes: Readonly<Record<string, string>>): CallFrame {
  let content = frame.content;
  if (content) {
    const sep = content.indexOf("::");
    const cFile = sep < 0 ? content : content.slice(0, sep);
    if (Object.hasOwn(scenes, cFile)) {
      const dest = splitSceneRef(scenes[cFile]!);
      content = sep < 0 ? dest.file : `${dest.file}${content.slice(sep)}`;
    }
  }
  return {
    ...frame,
    return: migratePositionWithScenes(frame.return, scenes),
    ...(content !== undefined ? { content } : {}),
    ...(frame.choice ? { choice: { ...frame.choice, position: migratePositionWithScenes(frame.choice.position, scenes) } } : {}),
    ...(frame.dialogue ? { dialogue: migrateDialogueWithScenes(frame.dialogue, scenes) } : {}),
  };
}

export function migrateProjectSave(save: SaveData, rules: readonly SaveMigration[], version: string): SaveData {
  const chain = migrationChain(rules, save.gameVersion ?? "", version);
  if (chain.length === 0) return save;
  const migrateGame = (input: Scope): Scope => {
    let game = { ...input };
    for (const { rename, defaults } of chain) {
      const before = game;
      game = { ...before };
      for (const old of Object.keys(rename ?? {})) delete game[old];
      for (const [old, key] of Object.entries(rename ?? {})) {
        if (Object.hasOwn(before, old) && !Object.hasOwn(game, key)) game[key] = before[old]!;
      }
      for (const [key, value] of Object.entries(defaults ?? {})) {
        if (!Object.hasOwn(game, key)) game[key] = structuredClone(value);
      }
    }
    return game;
  };
  const migrateSnap = <T extends Snapshot>(snap: T): T => {
    let position = snap.position;
    let callStack = snap.callStack;
    let visits = snap.visits;
    let variants = snap.variants;
    for (const { scenes } of chain) {
      if (!scenes || Object.keys(scenes).length === 0) continue;
      position = migratePositionWithScenes(position, scenes);
      callStack = callStack.map((f) => migrateFrameWithScenes(f, scenes));
      if (visits) visits = migrateVisitsWithScenes(visits, scenes);
      if (variants) variants = migrateVariantsWithScenes(variants, scenes);
    }
    return {
      ...snap,
      position,
      callStack,
      game: migrateGame(snap.game),
      ...(visits ? { visits } : {}),
      ...(variants ? { variants } : {}),
    };
  };
  let choice = save.choice;
  let dialogue = save.dialogue;
  let interaction = save.interaction;
  for (const { scenes } of chain) {
    if (!scenes || Object.keys(scenes).length === 0) continue;
    if (choice) choice = { ...choice, position: migratePositionWithScenes(choice.position, scenes) };
    if (dialogue) dialogue = migrateDialogueWithScenes(dialogue, scenes);
    if (interaction) interaction = { ...interaction, position: migratePositionWithScenes(interaction.position, scenes) };
  }
  const base = migrateSnap(save);
  return {
    ...base,
    gameVersion: version,
    ...(choice !== undefined ? { choice } : {}),
    ...(dialogue !== undefined ? { dialogue } : {}),
    ...(interaction !== undefined ? { interaction } : {}),
    ...(save.sleep ? { sleep: migrateSnap(save.sleep) } : {}),
    ...(save.checkpoints ? { checkpoints: Object.fromEntries(Object.entries(save.checkpoints).map(([key, point]) => [key, migrateSnap(point)])) } : {}),
  };
}

function validKey(key: string): boolean {
  return key !== "" && !FORBIDDEN_PROPERTIES.has(key);
}
