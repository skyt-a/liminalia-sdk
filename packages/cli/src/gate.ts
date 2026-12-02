import { listScenarioFiles, loadScenarioSource } from "@liminalia/project";
import { coverage, DEFAULT_COVERAGE_RUNS } from "@liminalia/runtime";
import type { GateResult } from "@liminalia/editor/agent-types";
import { projectCheck } from "./commands/check.ts";
import { runProjectTests } from "./commands/test.ts";
import { loadContext, runtimeOptionsOf } from "./context.ts";

/**
 * 取り込む前の関門（AI の作業コピーで流す）。lim check の誤りと警告、lim test の結果、変えた台本の行のうち届かない行。
 * 届かない行は、作業コピーで流した通り道（lim coverage と同じ）で、changed の行のうちどの道筋からも通らないもの。
 * 元から届かない行は数えない（before があれば、それと比べて新しく届かなくなった行だけ）。
 * どれも作品のファイルには書かない。
 */
export interface GateOptions {
  /** 変えた台本（ファイル名 → 変えた行の番号）。届かない行を確かめる行。 */
  changed?: Map<string, number[]>;
  /** 元の作品（届かない行を比べる）。 */
  before?: string;
  runs?: number;
}

export async function runGate(dir: string, o: GateOptions = {}): Promise<GateResult> {
  const result: GateResult = { ok: true, check: { errors: 0, warnings: 0, items: [] }, tests: { files: 0, passed: 0, failed: 0, items: [] }, unreachable: [] };
  try {
    const ctx = await loadContext(dir);
    const { diagnostics } = projectCheck(ctx);
    for (const d of diagnostics) {
      if (d.severity === "error") result.check.errors++;
      else if (d.severity === "warning") result.check.warnings++;
      else continue;
      if (result.check.items.length < 200) result.check.items.push({ file: d.file, line: d.line ?? 0, severity: d.severity, code: d.code, message: d.message });
    }
    const tests = await runProjectTests(dir);
    result.tests.files = tests.length;
    for (const f of tests) {
      for (const p of f.problems) result.tests.items.push({ file: f.file, name: "", ok: false, message: p.message });
      for (const t of f.tests) {
        if (t.ok) result.tests.passed++;
        else result.tests.failed++;
        result.tests.items.push({ file: f.file, name: t.name, ok: t.ok, ...(t.ok ? {} : { message: t.failures.map((x) => x.ja).join(" / ") }) });
      }
      if (f.problems.length > 0) result.tests.failed += f.problems.length;
    }
    if (o.changed && o.changed.size > 0) {
      const reached = await reachedLines(dir, o.runs);
      // 元の作品で届かなかった行の中身（同じ文の行は、元から届かなかったものとして数えない）
      const old = o.before ? await reachedLines(o.before, o.runs).catch(() => null) : null;
      for (const [file, lines] of o.changed) {
        const r = reached.get(file);
        if (!r) continue;
        const before = old?.get(file);
        const stale = new Set(before ? [...before.lines].filter((l) => !before.reached.has(l)).map((l) => before.text[l - 1] ?? "") : []);
        for (const line of lines) {
          if (!r.lines.has(line) || r.reached.has(line)) continue;
          if (stale.has(r.text[line - 1] ?? "")) continue;
          // 探索を上限で打ち切ったファイルは言い切れない（関門は止めず、印だけ付ける）
          result.unreachable.push({ file, line, ...(r.complete ? {} : { maybe: true }) });
        }
      }
    }
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e);
  }
  result.ok = !result.error && result.check.errors === 0 && result.tests.failed === 0 && result.unreachable.every((u) => u.maybe);
  return result;
}

/** 作品の通り道（本文の行と、通った行）。 */
async function reachedLines(dir: string, runs = DEFAULT_COVERAGE_RUNS): Promise<Map<string, { lines: Set<number>; reached: Set<number>; text: string[]; complete: boolean }>> {
  const ctx = await loadContext(dir);
  const scenario = ctx.project.paths.scenario;
  const files = listScenarioFiles(scenario).map((f) => f.name);
  const report = await coverage({ files, loadSource: async (f) => loadScenarioSource(scenario, f), runtime: runtimeOptionsOf(ctx), runs, seeds: [1] });
  return new Map(report.files.map((f) => [f.file, { lines: new Set(f.lines), reached: f.reached, text: loadScenarioSource(scenario, f.file).split("\n"), complete: f.complete }]));
}
