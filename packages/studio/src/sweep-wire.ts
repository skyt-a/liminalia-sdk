import type { SaveData, StageState } from "@liminalia/runtime";
import type { AfterState, LineState, Sweep, SweepReach } from "./protocol.ts";

type Resume = Omit<SaveData, "stage" | "game">;
type CompactPosition = { position: Resume["position"]; common: number };
type Variables = Pick<LineState, "assigned" | "temp"> & { game: SaveData["game"] };
type CompactLine = Omit<LineState, "save" | keyof Variables> & { save: CompactPosition; vars: number; stage: number };
type CompactAfter = Omit<AfterState, "next" | "before" | keyof Variables> & {
  vars: number;
  next?: CompactPosition;
  before?: Omit<NonNullable<AfterState["before"]>, "save"> & { save: CompactPosition; game: SaveData["game"] };
};
export type CompactSweep = Omit<Sweep, "lines" | "after"> & {
  common: Omit<Resume, "position">[];
  pageStages: StageState[];
  variables: Variables[];
  lines: Record<number, CompactLine>;
  after: Record<number, CompactAfter>;
};
export type WireReach = Extract<SweepReach, { sweep: null }> | { sweep: Sweep | CompactSweep };

function table<T>() {
  const values: T[] = [];
  const index = new Map<string, number>();
  function put(value: T): number {
    const key = JSON.stringify(value);
    const known = index.get(key);
    if (known !== undefined) return known;
    index.set(key, values.length);
    return values.push(value) - 1;
  }
  return { values, put };
}

/** 何百行も同じプロフィールや既読記録を持つ。通常のセーブ形式は保ち、転送時だけ一つにまとめる。 */
export function packSweep(sweep: Sweep): CompactSweep {
  const common = table<Omit<Resume, "position">>();
  const stages = table<StageState>();
  const variables = table<Variables>();
  const pack = ({ position, ...rest }: Resume): CompactPosition => ({ position, common: common.put(rest) });
  const lines: CompactSweep["lines"] = {};
  for (const [key, { save, temp, assigned, ...row }] of Object.entries(sweep.lines)) {
    const { stage, game, ...resume } = save;
    lines[+key] = { ...row, save: pack(resume), vars: variables.put({ game, assigned, temp }), stage: stages.put(stage) };
  }
  const after: CompactSweep["after"] = {};
  for (const [key, { before, next, game, assigned, temp, ...row }] of Object.entries(sweep.after)) {
    const out: CompactAfter = { ...row, vars: variables.put({ game, assigned, temp }) };
    if (next) out.next = pack(next);
    if (before) {
      const { game, ...resume } = before.save;
      out.before = { ...before, save: pack(resume), game };
    }
    after[+key] = out;
  }
  return { ...sweep, common: common.values, variables: variables.values, pageStages: stages.values, lines, after };
}

/** 旧サーバーとブラウザ版の通常形式も扱う。 */
export function unpackSweep(data: CompactSweep | Sweep): Sweep {
  if (!("common" in data)) return data;
  const { common, pageStages, variables, lines: packedLines, after: packedAfter, ...base } = data;
  const expand = (saved: CompactPosition): Resume => ({ ...common[saved.common]!, position: saved.position });
  const lines: Sweep["lines"] = {};
  for (const [key, { stage, vars, save, ...row }] of Object.entries(packedLines)) {
    const { game, assigned, temp } = variables[vars]!;
    lines[+key] = { ...row, assigned, temp, save: { ...expand(save), game, stage: pageStages[stage]! } };
  }
  const after: Sweep["after"] = {};
  for (const [key, { next, before, vars, ...row }] of Object.entries(packedAfter)) {
    const out: AfterState = { ...row, ...variables[vars]! };
    if (next) out.next = expand(next);
    if (before) {
      const { save, game, ...rest } = before;
      out.before = { ...rest, save: { ...expand(save), game } };
    }
    after[+key] = out;
  }
  return { ...base, lines, after };
}
