import type { EndingRef, StoryMap } from "@liminalia/lang";
import type { SaveData, Value } from "@liminalia/runtime";

/**
 * バッドエンドのあと、どの選択肢へ戻るかの手がかり（読み通しの run.ts が使う）。
 *
 * 地図から、避けるエンディングにしか行けない場面（罠）を割り出し、読み通しの歩みから、罠に入る直前にいた罠でない場面
 * （分かれ道）を覚えておく。バッドエンドになったら、分かれ道から罠へ入った移り方を見て、戻る選択肢を決める。
 * 1. 選択肢（飛び先を持つ命令の選択も）で罠へ入ったなら、分かれ道の場面にある選択肢へ戻る。
 * 2. 条件分岐で罠へ入ったなら、条件が読む変数をさかのぼる。隣り合う選択肢の所のセーブを比べて、その変数が変わった区間を探し、
 *    その区間で通った場面の条件が読む変数も足していく（旗を立てた選択のあとで、別の旗を見て分岐を決める作りのため）。
 *    戻る候補は、数えた変数のどれかを変えた区間の頭の選択肢で、その一番新しいものへ戻る。
 * どちらにも当たらなければ null（読み通しは、いままでどおり一番新しい選択肢へ戻る）。
 * 一度戻した選択肢より後に、同じ場所でできた選択肢（誤答で出直す問いなど）には戻らず、戻した選択肢の残りを先に選ぶ。
 */
export interface BackGuide {
  /** 実行器の一歩ごとに（罠でない場面にいれば、それを分かれ道として覚える）。 */
  step(at: { file: string; line: number }): void;
  /** いまの歩みの番号（選択肢の所の控えに付けておく）。 */
  stamp(): number;
  /**
   * 戻る選択肢（戻れるもの。古い順）から選ぶ。当たらなければ null。all は、戻れないものも含めた選択肢の所のすべて（古い順）、
   * now は、バッドエンドになった所のセーブ（取れなければ null）。
   */
  pick<M extends BackCandidate>(marks: readonly M[], all?: readonly M[], now?: SaveData | null): M | null;
  /** 選択肢の所へ戻った（それより後の歩みを忘れる）。 */
  back(to: BackCandidate): void;
}

/** 戻れる選択肢の所（選択肢の場所と、選ぶ前のセーブと、そのときの歩みの番号）。 */
export interface BackCandidate {
  at: { file: string; line: number } | null;
  save: SaveData;
  step?: number;
}

interface Span {
  id: string;
  line: number;
}

/** 避けるエンディングにしか行けない場面（lim playtest の endingTraps と同じ数え方）。 */
export function trapScenes(map: StoryMap, isBad: (ending: EndingRef | undefined, scene: string) => boolean): Set<string> {
  const into = new Map<string, string[]>();
  for (const e of map.edges) {
    if (e.missing) continue;
    (into.get(e.to) ?? into.set(e.to, []).get(e.to)!).push(e.from);
  }
  const back = (starts: string[]): Set<string> => {
    const seen = new Set<string>();
    const queue = [...starts];
    while (queue.length > 0) {
      const id = queue.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      for (const from of into.get(id) ?? []) if (!seen.has(from)) queue.push(from);
    }
    return seen;
  };
  const ends = map.nodes.filter((n) => n.ends === "exit" || n.ends === "end" || n.ends === "stop");
  const bad = back(ends.filter((n) => n.ends === "exit" && isBad(n.ending, n.id)).map((n) => n.id));
  const open = map.edges.filter((e) => e.missing).map((e) => e.from);
  const good = back([...ends.filter((n) => !(n.ends === "exit" && isBad(n.ending, n.id))).map((n) => n.id), ...open]);
  return new Set([...bad].filter((id) => !good.has(id)));
}

/** これより多くの区間で変わった変数は、旗とみなさない。 */
const CHURN = 3;

const WORDS = new Set(["true", "false", "null", "and", "or", "not", "else", "game", "system", "temp"]);

/** 条件の式が読む変数（game.x、system.x、temp.x と、ただの名前の一時変数）。 */
export function condVars(cond: string): string[] {
  const out: string[] = [];
  const text = cond.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, "");
  for (const m of text.matchAll(/(?<![\w.])(game|system|temp)\.([A-Za-z_]\w*)/g)) out.push(`${m[1]}.${m[2]}`);
  for (const m of text.matchAll(/(?<![\w.])([A-Za-z_]\w*)(?![\w.(])/g)) if (!WORDS.has(m[1]!)) out.push(m[1]!);
  return out;
}

/** シナリオの行から @set が書き換える変数名を抜く（無ければ null）。 */
export function setVar(line: string): string | null {
  const m = line.match(/^\s*@set\s+(?:(game|system|temp)\.)?([A-Za-z_]\w*)\b/);
  if (!m) return null;
  return m[1] ? `${m[1]}.${m[2]}` : m[2]!;
}

/** 地図の各場面が @set で書き換える変数の一覧（場面 ID → 変数名）。 */
export function sceneWrites(map: StoryMap, sources: ReadonlyMap<string, string>): Map<string, string[]> {
  const byFile = new Map<string, string[]>();
  const out = new Map<string, string[]>();
  for (const n of map.nodes) {
    let lines = byFile.get(n.file);
    if (!lines) {
      const text = sources.get(n.file);
      lines = text ? text.split(/\r?\n/) : [];
      byFile.set(n.file, lines);
    }
    if (lines.length === 0) continue;
    const vars = new Set<string>();
    const from = Math.max(1, n.line);
    const to = Math.min(lines.length, n.end);
    for (let ln = from; ln <= to; ln++) {
      const v = setVar(lines[ln - 1] ?? "");
      if (v) vars.add(v);
    }
    if (vars.size > 0) out.set(n.id, [...vars]);
  }
  return out;
}

/**
 * 地図と @set の静的依存から、罠を回避する条件に関わる変数と場面を逆算する。
 * 罠へ入る分かれ道の条件変数 → それを @set する場面 → その場面の条件変数…と辿る。
 */
export function staticRelevant(
  map: StoryMap,
  traps: ReadonlySet<string>,
  sources?: ReadonlyMap<string, string>,
): { vars: Set<string>; scenes: Set<string>; writers: Map<string, Set<string>> } {
  const out = new Map<string, StoryMap["edges"]>();
  const spans = new Map<string, Span[]>();
  for (const n of map.nodes) (spans.get(n.file) ?? spans.set(n.file, []).get(n.file)!).push({ id: n.id, line: n.line });
  for (const list of spans.values()) list.sort((a, b) => a.line - b.line);
  const ids = new Set(map.nodes.map((n) => n.id));
  const resolve = (to: string): string => (ids.has(to) ? to : (spans.get(to)?.[0]?.id ?? to));
  for (const e of map.edges) (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e);

  const reads = new Map<string, string[]>();
  const addRead = (scene: string, cond: string) => {
    const vars = new Set<string>(reads.get(scene) ?? []);
    for (const v of condVars(cond)) vars.add(v);
    if (vars.size > 0) reads.set(scene, [...vars]);
  };
  for (const [scene, edges] of out) {
    for (const e of edges) if (!e.missing && e.cond !== undefined && e.cond !== "else") addRead(scene, e.cond);
  }
  const writers = new Map<string, Set<string>>();
  if (sources) {
    const byFile = new Map<string, string[]>();
    for (const n of map.nodes) {
      let lines = byFile.get(n.file);
      if (!lines) {
        const text = sources.get(n.file);
        lines = text ? text.split(/\r?\n/) : [];
        byFile.set(n.file, lines);
      }
      const from = Math.max(1, n.line);
      const to = Math.min(lines.length, n.end);
      for (let ln = from; ln <= to; ln++) {
        const raw = (lines[ln - 1] ?? "").trim();
        if (raw.startsWith("@if ") || raw.startsWith("@elif ")) addRead(n.id, raw.replace(/^@(?:if|elif)\s+/, ""));
      }
    }
    for (const [scene, list] of sceneWrites(map, sources)) {
      for (const v of list) (writers.get(v) ?? writers.set(v, new Set()).get(v)!).add(scene);
    }
  }
  const vars = new Set<string>();
  const scenes = new Set<string>();
  const queue: string[] = [];
  for (const [scene, edges] of out) {
    if (traps.has(scene)) continue;
    if (!edges.some((e) => !e.missing && traps.has(resolve(e.to)))) continue;
    scenes.add(scene);
    for (const v of reads.get(scene) ?? []) {
      if (!vars.has(v)) {
        vars.add(v);
        queue.push(v);
      }
    }
  }
  while (queue.length > 0) {
    const v = queue.pop()!;
    for (const w of writers.get(v) ?? []) {
      if (scenes.has(w)) continue;
      scenes.add(w);
      for (const rv of reads.get(w) ?? []) {
        if (!vars.has(rv)) {
          vars.add(rv);
          queue.push(rv);
        }
      }
    }
  }
  return { vars, scenes, writers };
}

/** セーブの中の変数の値（無ければ undefined）。 */
function valueOf(save: SaveData, name: string): Value | undefined {
  const dot = name.indexOf(".");
  if (dot < 0) return save.locals[name];
  const scope = name.slice(0, dot);
  const table = scope === "game" ? save.game : scope === "system" ? save.system : save.temp;
  return table?.[name.slice(dot + 1)];
}

function same(a: Value | undefined, b: Value | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

export function backGuide(map: StoryMap, isBad: (ending: EndingRef | undefined, scene: string) => boolean, sources?: ReadonlyMap<string, string>): BackGuide | null {
  const traps = trapScenes(map, isBad);
  if (traps.size === 0) return null;
  const rel = sources ? staticRelevant(map, traps, sources) : null;
  // 逆辺（targetScenes から地図をさかのぼって到達元を引くのに使う）
  const into = new Map<string, string[]>();
  // 場面の範囲（ファイルごとに、始まりの行の順）。一歩の場所から、その場面を引く
  const spans = new Map<string, Span[]>();
  for (const n of map.nodes) (spans.get(n.file) ?? spans.set(n.file, []).get(n.file)!).push({ id: n.id, line: n.line });
  for (const list of spans.values()) list.sort((a, b) => a.line - b.line);
  const sceneAt = (file: string, line: number): string | null => {
    const list = spans.get(file);
    if (!list) return null;
    let found: string | null = list[0]?.id ?? null;
    for (const s of list) {
      if (s.line > line) break;
      found = s.id;
    }
    return found;
  };
  // 頭に文の無いファイルは、ファイルの名前の飛び先が最初のラベルの場面へ行く
  const ids = new Set(map.nodes.map((n) => n.id));
  const resolve = (to: string): string => (ids.has(to) ? to : (spans.get(to)?.[0]?.id ?? to));
  const out = new Map<string, StoryMap["edges"]>();
  for (const e of map.edges) {
    (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e);
    if (!e.missing) {
      const to = resolve(e.to);
      (into.get(to) ?? into.set(to, []).get(to)!).push(e.from);
    }
  }
  // 場面ごとの、条件分岐が読む変数
  const reads = new Map<string, string[]>();
  for (const [scene, edges] of out) {
    const vars = new Set<string>();
    for (const e of edges) if (!e.missing && e.cond !== undefined && e.cond !== "else") for (const v of condVars(e.cond)) vars.add(v);
    if (vars.size > 0) reads.set(scene, [...vars]);
  }

  let fork: string | null = null;
  let last: string | null = null;
  let steps = 0;
  /** 通った場面の移り変わり（歩みの番号と場面）。選択肢へ戻ったら、それより後を忘れる。 */
  const trail: { n: number; scene: string }[] = [];
  /** 場所（file:line）ごとの、前に戻した選択肢。 */
  const sent = new Map<string, BackCandidate>();
  /** 条件分岐のさかのぼりで前に戻した選択肢と、そのときの分かれ道と旗の値。 */
  let tried: { m: BackCandidate; from: string; flags: string[]; sig: string; layer: number } | null = null;
  /** 分かれ道の条件の変数をじかに変える所のうち、選び直しても効かなかった場所（分かれ道|file:line）。 */
  const useless = new Set<string>();
  /** 選び直しても旗の値が変わらなかった選択肢（これと、これより後の選択肢には戻らない）。 */
  const dead = new Set<BackCandidate>();
  const where = (m: BackCandidate): string | null => (m.at ? `${m.at.file}:${m.at.line}` : null);

  /** 歩みの番号 from 以上 to 未満のあいだにいた場面（区間の前から続いている場面も入れる）。 */
  const scenesIn = (from: number, to: number): string[] => {
    let lo = 0;
    let hi = trail.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (trail[mid]!.n < from) lo = mid + 1;
      else hi = mid;
    }
    const list: string[] = lo > 0 ? [trail[lo - 1]!.scene] : [];
    for (let i = lo; i < trail.length && trail[i]!.n < to; i++) list.push(trail[i]!.scene);
    return list;
  };

  return {
    step(at) {
      steps++;
      const scene = sceneAt(at.file, at.line);
      if (scene !== null && scene !== trail.at(-1)?.scene) trail.push({ n: steps, scene });
      last = scene;
      if (scene !== null && !traps.has(scene)) fork = scene;
    },
    stamp: () => steps,
    back(to) {
      if (to.step === undefined) return;
      while (trail.length > 0 && trail.at(-1)!.n > to.step) trail.pop();
    },
    pick(marks, all = marks, now = null) {
      if (fork === null || last === null || !traps.has(last)) return null;
      const from = fork;
      const edges = (out.get(from) ?? []).filter((e) => !e.missing && traps.has(resolve(e.to)));
      if (edges.length === 0) return null;
      // 前に戻した選択肢より後に、同じ場所でできた選択肢（戻した先で出直した問い）は飛ばす
      const order = new Map<BackCandidate, number>(all.map((m, i) => [m, i]));
      // 戻ったときに捨てた選択肢の覚えは消す（セーブを抱えたままにしない）
      for (const m of dead) if (!order.has(m)) dead.delete(m);
      for (const [key, m] of sent) if (!order.has(m)) sent.delete(key);
      const later = (m: BackCandidate): boolean => {
        const key = where(m);
        const before = key === null ? undefined : sent.get(key);
        if (!before || before === m) return false;
        const i = order.get(before);
        return i !== undefined && i < (order.get(m) ?? -1);
      };
      const take = <T extends BackCandidate>(m: T): T => {
        const key = where(m);
        if (key !== null) sent.set(key, m);
        return m;
      };
      // 1. 選択肢で罠へ入った: 分かれ道の場面の選択肢（一番新しいもの）へ戻る
      if (edges.some((e) => e.kind === "choice" || e.kind === "command")) {
        for (let i = marks.length - 1; i >= 0; i--) {
          const m = marks[i]!;
          if (m.at && sceneAt(m.at.file, m.at.line) === from && !later(m)) return take(m);
        }
      }
      // 2. 条件分岐で罠へ入った: 条件の変数をさかのぼって、それを変えた区間の頭の選択肢へ戻る
      const first = reads.get(from) ?? [];
      if (first.length === 0 || all.some((m) => m.step === undefined)) return null;
      // 区間 i は、選択肢の所 all[i] から、次の選択肢の所（最後は、バッドエンドの所）まで
      const spansOf = all.map((m, i) => ({ m, end: all[i + 1]?.save ?? now, to: all[i + 1]?.step ?? steps + 1 }));
      const moved = (i: number, v: string): boolean => {
        const { m, end } = spansOf[i]!;
        return end !== null && !same(valueOf(m.save, v), valueOf(end, v));
      };
      // 何度も書き換わる変数（推理の答えや調べる画面の作業用など）は、旗とみなさずにたどらない
      const churn = (v: string): boolean => {
        let n = 0;
        for (let i = 0; i < spansOf.length && n <= CHURN; i++) if (moved(i, v)) n++;
        return n > CHURN;
      };
      // 分かれ道の条件の変数を変えた区間を深さ 0、その区間で通った場面の条件の変数を変えた区間を深さ 1、…と数える
      const seen = new Set<string>(first);
      const layers: number[][] = [];
      const taken = new Set<number>();
      for (let vars = first; vars.length > 0; ) {
        const layer: number[] = [];
        for (let i = 0; i < spansOf.length; i++) if (!taken.has(i) && vars.some((v) => moved(i, v))) layer.push(i);
        if (layer.length === 0) break;
        layers.push(layer);
        const next: string[] = [];
        for (const i of layer) {
          taken.add(i);
          for (const scene of scenesIn(spansOf[i]!.m.step!, spansOf[i]!.to)) {
            for (const v of reads.get(scene) ?? []) {
              if (seen.has(v)) continue;
              seen.add(v);
              if (!churn(v)) next.push(v);
            }
          }
        }
        vars = next;
      }
      const flags = [...seen].filter((v) => first.includes(v) || !churn(v));
      const signature = (names: readonly string[]): string => JSON.stringify([from, names.map((v) => (now ? (valueOf(now, v) ?? null) : null))]);
      // 前に戻した選択肢で選び直したら同じ問いが出直し（誤答で聞き直す問い）、その出直した問いのあとで分かれ道の条件の変数が変わって、
      // 同じ旗の値で同じ分かれ道に着いた: どう答えても変わらない問いとみなし、その選択肢と、それより後の選択肢には戻らない
      // （分かれ道の条件の変数をじかに変える所だけ。ほかは、選択肢を使い切るまで試す）
      const prev = tried;
      const at = prev ? order.get(prev.m) : undefined;
      const reasked = prev !== null && at !== undefined && (layers[0] ?? []).some((i) => i > at && where(all[i]!) === where(prev.m));
      if (prev && reasked && prev.layer === 0 && prev.from === from && signature(prev.flags) === prev.sig) {
        dead.add(prev.m);
        // 同じ分かれ道では、その場所の選択肢にもう戻らない
        useless.add(`${from}|${where(prev.m)}`);
      }
      let cut = Infinity;
      for (const m of dead) cut = Math.min(cut, order.get(m) ?? Infinity);
      // 分かれ道の条件変数 first が罠の値に確定した区間より後ろの選択肢は、選び直しても覆せないため除外する
      let lockedAfter = Infinity;
      if (now) {
        let lastMoved = -1;
        for (let i = spansOf.length - 1; i >= 0; i--) {
          if (first.some((v) => moved(i, v))) {
            lastMoved = i;
            break;
          }
        }
        if (lastMoved >= 0) lockedAfter = lastMoved + 1;
      }
      const limit = Math.min(cut, lockedAfter);
      for (const [depth, layer] of layers.entries()) {
        for (let i = marks.length - 1; i >= 0; i--) {
          const m = marks[i]!;
          const k = order.get(m);
          if (k === undefined || k >= limit || !layer.includes(k) || (depth === 0 && useless.has(`${from}|${where(m)}`))) continue;
          tried = { m, from, flags, sig: signature(flags), layer: depth };
          return take(m);
        }
      }
      // 実行時差分で候補が見つからない場合（未設定の正解フラグ等）は、静的 @set 依存から関連場面へ繋がる最新の選択肢を返す
      if (rel && rel.scenes.size > 0) {
        const reach = new Set<string>(rel.scenes);
        const q = [...rel.scenes];
        while (q.length > 0) {
          const cur = q.pop()!;
          for (const prevScene of into.get(cur) ?? []) {
            if (!reach.has(prevScene) && !traps.has(prevScene)) {
              reach.add(prevScene);
              q.push(prevScene);
            }
          }
        }
        for (let i = marks.length - 1; i >= 0; i--) {
          const m = marks[i]!;
          const k = order.get(m);
          if (k === undefined || k >= limit || !m.at || later(m)) continue;
          const sc = sceneAt(m.at.file, m.at.line);
          if (sc && reach.has(sc) && !useless.has(`${from}|${where(m)}`)) {
            tried = { m, from, flags, sig: signature(flags), layer: layers.length };
            return take(m);
          }
        }
      }
      // 罠が確定した後の選択肢へフォールバックするのを防ぐ（確定前の最新マークを返す）
      if (lockedAfter < Infinity) {
        for (let i = marks.length - 1; i >= 0; i--) {
          const m = marks[i]!;
          const k = order.get(m);
          if (k !== undefined && k < limit && !later(m)) return take(m);
        }
      }
      return null;
    },
  };
}
