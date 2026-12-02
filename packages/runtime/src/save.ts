import { FORBIDDEN_PROPERTIES } from "@liminalia/lang";
import { assertJson } from "./interaction.ts";
import type { Scope } from "./value.ts";
import type { SaveData } from "./state.ts";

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
}

export function readSaveMigrations(raw: unknown): readonly SaveMigration[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new SaveVersionError("broken", "saves.migrations は配列で指定します");
  const from = new Set<string>();
  for (const rule of raw as unknown[]) {
    if (!isRaw(rule) || typeof rule.from !== "string" || typeof rule.to !== "string" || !rule.to || rule.from === rule.to || from.has(rule.from)
      || Object.keys(rule).some((key) => !["from", "to", "rename", "defaults"].includes(key))) {
      throw new SaveVersionError("broken", "セーブ移行の版の指定が正しくありません");
    }
    from.add(rule.from);
    if (rule.rename !== undefined && (!isRaw(rule.rename) || Object.entries(rule.rename).some(([key, to]) => typeof to !== "string" || !validKey(key) || !validKey(to)))) {
      throw new SaveVersionError("broken", "saves.migrations の rename は変数名の対応表で指定します");
    }
    if (rule.defaults !== undefined && (!isRaw(rule.defaults) || Object.keys(rule.defaults).some((key) => !validKey(key)))) {
      throw new SaveVersionError("broken", "saves.migrations の defaults は変数の初期値で指定します");
    }
  }
  assertJson(raw);
  return structuredClone(raw) as unknown as SaveMigration[];
}

export function migrateProjectSave(save: SaveData, rules: readonly SaveMigration[], version: string): SaveData {
  if (!version || !rules.length || (save.gameVersion ?? "") === version) return save;
  const byVersion = new Map(rules.map((rule) => [rule.from, rule]));
  const chain: SaveMigration[] = [];
  const seen = new Set<string>();
  let from = save.gameVersion ?? "";
  while (from !== version) {
    const rule = byVersion.get(from);
    if (!rule) return save;
    if (seen.has(from)) throw new SaveVersionError("broken", "saves.migrations の版が循環しています");
    seen.add(from);
    chain.push(rule);
    from = rule.to;
  }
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
  return {
    ...save,
    game: migrateGame(save.game),
    gameVersion: version,
    ...(save.sleep ? { sleep: { ...save.sleep, game: migrateGame(save.sleep.game) } } : {}),
    ...(save.checkpoints ? { checkpoints: Object.fromEntries(Object.entries(save.checkpoints).map(([key, point]) => [key, { ...point, game: migrateGame(point.game) }])) } : {}),
  };
}

function validKey(key: string): boolean {
  return key !== "" && !FORBIDDEN_PROPERTIES.has(key);
}
