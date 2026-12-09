import type { EndingRef } from "@liminalia/lang";
import { HeadlessHost, type ChoiceLook, type HeadlessOptions, type PresentEvent, type StageState, type Value } from "@liminalia/runtime";

/**
 * AI でテストプレイ（AI の読者が遊ぶ順に読み、選択肢を自分で選ぶ）の、画面なしの実行器の側。
 * 遊ぶ人が見る本文を、ページごとにファイルと行を付けて集め、一定の字数ごとと選択肢ごとに読者へ渡す。
 * 選択肢は読者の答えを待ってから先へ進む（Host.choose は答えを待てる）。
 */

/** 読者に渡す一ページ（遊ぶ人が見る本文と、そのページの前に変わった舞台）。 */
export interface ReadPage {
  /** はじめから 1 で数えたページの番号（プレイヤーの ?skip= と同じ数え方）。 */
  n: number;
  file: string;
  line: number;
  speaker: string | null;
  /** 名前欄の名前（話者と違うときだけ）。 */
  name?: string;
  text: string;
  /** このページの前に画面で起きたこと（背景、人物の登場と退場、表情、BGM、効果音）。 */
  stage?: string[];
  /** このページを出したときの舞台（ReaderHost.scenes の番号）。控えを取れなかったページには無い。 */
  scene?: number;
  /** AI に、このページの画面写真を渡した。 */
  seen?: true;
}

/** 読者に出す選択肢の一つ。 */
export interface ReadOption {
  text: string;
  /** 押せない状態で見せる選択肢（選べない）。 */
  locked?: boolean;
  /** バッドエンドのあと、同じ選択肢に戻ってやり直すとき、前に選んだもの（選べない）。 */
  tried?: true;
}

export interface ReaderHooks {
  /**
   * 区切りの始まり（まだ渡していないページが無いときの、次のページか選択肢の前）。true を返すと、その区切りから新しい会話で読ませる
   * （次のページには、そのときの舞台の全部を添える）。
   */
  begin?(): boolean;
  /** 区切りまでのページ（前に渡した分の続き）を読ませる。 */
  read(pages: ReadPage[]): Promise<void>;
  /**
   * 選択肢。続きのページと選択肢を渡し、選ぶ番号（0 始まり）を返す。null なら止める。
   * same は、どの選択肢も同じ所へ進むときの行き先（ファイル#ラベル。実行器が知らせる飛び先がすべて同じ。読者には知らせず、機械の指摘として残す）。違えば null。
   */
  choose(pages: ReadPage[], options: ReadOption[], at: { file: string; line: number } | null, same: string | null): Promise<number | null>;
}

export interface ReaderLimits {
  /** 一度に読ませる字数の目安（これを超えたら、次のページの前で区切る）。 */
  chunk: number;
  /** 新しい行（まだ読んでいないファイルと行）を読まないまま、続けて読んでよいページの数（超えたら、同じ所を繰り返しているとして止める）。省けば止めない。 */
  idle?: number;
  /** ページを出さないまま進めてよい命令の数（超えたら、同じ所を繰り返しているとして止める。step で数える）。省けば止めない。 */
  steps?: number;
}

/** 舞台の控えの大きさの上限（一回の実行の、控えの JSON の字数の合計）。超えたら、そのあとのページは控えない（プレビューは出せない）。 */
export const SCENES_MAX = 8 * 1024 * 1024;

/**
 * ページを出すときの舞台を、遊んでいる様子のプレビューと画面写真に使う形にする。本文の欄（noclickPage、nvlPages）と、
 * 次の台詞の声、場面の切れ目まで待たせている命令は外し、一時的に隠した枠は出す（ページの本文は、使う側が入れる）。
 */
export function sceneOf(stage: StageState): StageState {
  const s = structuredClone(stage);
  delete s.noclickPage;
  delete s.nvlPages;
  delete s.voice;
  delete s.sceneWait;
  delete s.windowSuppressed;
  if (!s.windowHidden) s.window = true;
  return s;
}

/** 名前の最後の部分（フォルダと拡張子を外す）。 */
function baseName(path: string): string {
  const last = path.split("/").pop() ?? path;
  return last.replace(/\.[^.]+$/, "");
}

/** 読者に知らせる舞台の写し（実行器は舞台の状態を同じオブジェクトのまま書き換えるので、命令ごとに写す）。 */
export interface StageLook {
  bg: string | null;
  /** 人物 → 差分（表情）。 */
  sprites: Record<string, string>;
  bgm: string | null;
}

export function lookOf(stage: StageState): StageLook {
  return {
    bg: stage.background ? baseName(stage.background) : stage.backgroundColor ? "単色" : null,
    sprites: Object.fromEntries(Object.entries(stage.sprites).map(([who, s]) => [who, s.variant] as const)),
    bgm: stage.bgm?.file ? baseName(stage.bgm.file) : null,
  };
}

/** 前のページから今のページまでに変わった舞台を、短い文の並びにする。 */
export function stageChanges(before: StageLook | null, after: StageLook | null): string[] {
  if (!after) return [];
  const out: string[] = [];
  if (after.bg !== (before?.bg ?? null)) out.push(after.bg ? `背景 ${after.bg}` : "背景なし");
  const was = before?.sprites ?? {};
  for (const [who, variant] of Object.entries(after.sprites)) {
    const prev = was[who];
    if (prev === undefined) out.push(`${who} 登場（${variant}）`);
    else if (prev !== variant) out.push(`${who} の表情 ${variant}`);
  }
  for (const who of Object.keys(was)) if (!(who in after.sprites)) out.push(`${who} 退場`);
  if (after.bgm !== (before?.bgm ?? null)) out.push(after.bgm ? `BGM ${after.bgm}` : "BGM 停止");
  return out;
}

/** まだページに添えていない舞台（区切りの始まりの舞台と、効果音）。 */
export interface Carry {
  look: StageLook | null;
  notes: string[];
}

/** 選択肢の所の、読み手の側の控え（バッドエンドのあと、この選択肢に戻るときに戻す）。lines は、そのときまでに読んだ行の数。 */
export interface HostMark extends Carry {
  lines: number;
}

/** 作品が終わった結末（プレイを終える命令の ending= と title=）と、その命令の場所。 */
export interface HostEnding {
  ref: EndingRef;
  at: { file: string; line: number } | null;
}

/** 本文の字数（区切りに数える）。 */
const charsOf = (p: ReadPage) => p.text.length + (p.speaker?.length ?? 0);

export class ReaderHost extends HeadlessHost {
  /** 読んだページのすべて（遊んだ順）。 */
  readonly readPages: ReadPage[] = [];
  /** まだ読者に渡していないページ。 */
  private pending: ReadPage[] = [];
  /** 最後のページを出した時点の舞台と、最後の命令のあとの舞台。 */
  private shown: StageLook | null = null;
  private latest: StageLook | null = null;
  /** 次のページの前に添える、状態に残らない出来事（単発の効果音）。 */
  private notes: string[] = [];
  /** 本文を挟まずに同じ選択肢へ戻った回数（選んでも本文の無い輪を止める）。 */
  private loops = new Map<string, { lines: number; repeats: number }>();
  /**
   * 読んだ行（ファイルと行）と、読んだ順の並び（選択肢に戻るとき、その所までに巻き戻す）と、新しい行を読まないまま続けて読んだページの数。
   */
  private readLines = new Set<string>();
  private readOrder: string[] = [];
  private idle = 0;
  /** 前のページから進めた命令の数。 */
  private quiet = 0;
  /** 舞台の控え（ページを出したときの舞台。同じものは一つにまとめる。ReadPage.scene はこの番号）。 */
  readonly scenes: StageState[] = [];
  private sceneKeys = new Map<string, number>();
  private sceneBytes = 0;
  /** 前のページから舞台を変える命令が来たか（来ていなければ、structuredClone と JSON.stringify を省いて直前の番号を使う）。 */
  private stageDirty = true;
  private lastScene: number | null = null;
  /** 今の舞台（実行器の state.stage。読み通しが置く）。無ければ舞台を控えない。 */
  stageNow?: () => StageState | null;
  /** 同じ所を繰り返していたので止めたか（新しい行が出ない、ページを出さない命令が続く、本文の無い選択肢の輪）。 */
  stoppedBy: "loop" | null = null;
  /** 繰り返しで止めた所（止めたときのページか、命令か、選択肢の行）。 */
  loopAt: { file: string; line: number } | null = null;
  /** プレイを終える命令なら、その結末（読み通しが置く。実行器の命令の表と、作品の結末の種類で引く）。そうでなければ null。 */
  endingOf?: (name: string, args: Record<string, unknown>) => EndingRef | null;
  /** 最後の出来事がプレイを終える命令だったときの結末（そのあとにページが出たら消す）。 */
  ending: HostEnding | null = null;
  /**
   * 記録をなぞって早送りしているあいだの、再開地点の判定（直前に読み終えたページが記録の最後のページと一致したら true）。
   * 一致した次のページを出す前に onCaughtUp を呼び、まだ渡していないページを捨てる。なぞっていなければ null。
   */
  replayDone: ((lastPage: ReadPage | undefined, count: number) => boolean) | null = null;
  onCaughtUp?: () => void;

  constructor(
    options: HeadlessOptions,
    private readonly hooks: ReaderHooks,
    private readonly limits: ReaderLimits,
  ) {
    super(options);
  }

  override async present(event: PresentEvent): Promise<Value | void> {
    switch (event.type) {
      case "page": {
        this.ending = null;
        // 記録をなぞり終えた（記録の最後のページの次を出す）。記録のページは答えが届いているので渡さない
        if (this.replayDone !== null && this.replayDone(this.readPages.at(-1), this.readPages.length)) {
          this.replayDone = null;
          this.pending = [];
          this.onCaughtUp?.();
        }
        // 区切りの字数を超えていれば、次のページを出す前に読ませる（前のページまでの本文はそろっている）
        if (this.pending.reduce((n, p) => n + charsOf(p), 0) >= this.limits.chunk) await this.flush();
        if (this.pending.length === 0 && this.hooks.begin?.()) this.shown = null;
        const stage = [...stageChanges(this.shown, this.latest), ...this.notes];
        this.notes = [];
        this.shown = this.latest;
        const scene = this.keepScene();
        const page: ReadPage = { n: this.readPages.length + 1, file: event.at.file, line: event.at.line, speaker: event.speaker, ...(event.label ? { name: event.label } : {}), text: "", ...(stage.length > 0 ? { stage } : {}), ...(scene !== null ? { scene } : {}) };
        this.readPages.push(page);
        this.pending.push(page);
        this.quiet = 0;
        this.see(page);
        break;
      }
      case "text": {
        const page = this.pending.at(-1);
        // 本文の中の画像（{img}）は読ませない
        if (page && event.text !== "￼") page.text += event.text;
        break;
      }
      case "br": {
        const page = this.pending.at(-1);
        if (page) page.text += "\n";
        break;
      }
      case "command": {
        this.stageDirty = true;
        this.latest = lookOf(event.stage);
        const ref = this.endingOf?.(event.name, event.args) ?? null;
        this.ending = ref ? { ref, at: this.where?.() ?? null } : null;
        if (event.name === "se") {
          const file = Object.values(event.args).find((v): v is string => typeof v === "string");
          if (file) this.notes.push(`効果音 ${baseName(file)}`);
        }
        break;
      }
    }
    const r = await super.present(event);
    if (event.type === "page" && this.limits.idle !== undefined && this.idle >= this.limits.idle) this.stopLoop(event.at);
    return r;
  }

  /** 今の舞台を控え、その番号を返す（前と同じ舞台なら、その番号）。控えられなければ（舞台が無い、大きさの上限を超えた）null。 */
  private keepScene(): number | null {
    const now = this.stageNow?.();
    if (!now) return null;
    if (!this.stageDirty && this.lastScene !== null) return this.lastScene;
    let scene: StageState;
    try {
      scene = sceneOf(now);
    } catch (e) {
      // 写せない値（プラグインの状態など）があれば、そのページは控えない（プレビューは前の舞台のまま）
      console.warn(e);
      return null;
    }
    const key = JSON.stringify(scene);
    const known = this.sceneKeys.get(key);
    if (known !== undefined) {
      this.stageDirty = false;
      this.lastScene = known;
      return known;
    }
    if (this.sceneBytes + key.length > SCENES_MAX) return null;
    this.sceneBytes += key.length;
    this.scenes.push(scene);
    const index = this.scenes.length - 1;
    this.sceneKeys.set(key, index);
    this.stageDirty = false;
    this.lastScene = index;
    return index;
  }

  /** 読んだ行を覚え、新しい行を読まないまま続けて読んだページを数える。 */
  private see(page: ReadPage): void {
    const key = `${page.file}\u0000${page.line}`;
    if (this.readLines.has(key)) this.idle++;
    else {
      this.readLines.add(key);
      this.readOrder.push(key);
      this.idle = 0;
    }
  }

  /** 選択肢の所の控え（まだページに添えていない舞台と、そのときまでに読んだ行の数）。 */
  mark(): HostMark {
    return { look: this.latest ? { ...this.latest, sprites: { ...this.latest.sprites } } : null, notes: [...this.notes], lines: this.readOrder.length };
  }

  /**
   * バッドエンドのあと、選択肢の所へ戻る（実行器はその選択肢のセーブを読み込む）。舞台と、読んだ行をその所までに戻す（別の枝で、前に読んだ所と
   * 同じ行を通っても、繰り返しとみなさない）。まだ渡していないページ（バッドエンドまでの残り）は、出直した選択肢と一緒に渡す。
   * 戻ったあとの最初のページには、舞台の全部を添える。
   */
  rewind(mark: HostMark): void {
    this.latest = mark.look ? { ...mark.look, sprites: { ...mark.look.sprites } } : null;
    this.notes = [...mark.notes];
    this.shown = null;
    this.stageDirty = true;
    this.lastScene = null;
    while (this.readOrder.length > mark.lines) this.readLines.delete(this.readOrder.pop()!);
    // 読んだ行を戻したので、選択肢の輪の数え方も始めからにする
    this.loops.clear();
    this.idle = 0;
    this.quiet = 0;
    this.ending = null;
  }

  /**
   * 記録をなぞり終えたとき、なぞったページを記録のページ（読者が読んだ本文と、そのときの舞台の控え）に置き換える。続きのページは、その次の番号と、
   * 記録の舞台の控えの続きになる。新しい会話のはじめなので、次のページには舞台の全部を添える。
   */
  rebase(pages: readonly ReadPage[], scenes: readonly StageState[]): void {
    this.pending = [];
    this.readPages.length = 0;
    for (const p of pages) this.readPages.push(p);
    this.scenes.length = 0;
    this.sceneKeys.clear();
    this.sceneBytes = 0;
    for (const scene of scenes) {
      const key = JSON.stringify(scene);
      this.sceneBytes += key.length;
      this.scenes.push(scene);
      if (!this.sceneKeys.has(key)) this.sceneKeys.set(key, this.scenes.length - 1);
    }
    this.shown = null;
    this.stageDirty = true;
    this.lastScene = null;
  }

  /** 命令を一つ進める前に呼ぶ（実行器の onStep から）。ページを出さないまま命令が続けば止める。 */
  step(at: { file: string; line: number }): void {
    if (this.limits.steps !== undefined && ++this.quiet > this.limits.steps) this.stopLoop(at);
  }

  /** 同じ所を繰り返しているとして止める（一度だけ）。 */
  private stopLoop(at: { file: string; line: number } | null): void {
    if (this.stoppedBy) return;
    this.stoppedBy = "loop";
    this.loopAt = at ? { file: at.file, line: at.line } : null;
    this.onLimit?.();
  }

  /** まだ渡していないページを読ませる（無ければ何もしない）。 */
  async flush(): Promise<void> {
    const pages = this.take();
    if (pages.length > 0) await this.hooks.read(pages);
  }

  /** まだ渡していないページを取り出す。 */
  take(): ReadPage[] {
    const pages = this.pending;
    this.pending = [];
    return pages;
  }

  override async choose(texts: string[], _signal?: AbortSignal, looks?: (ChoiceLook | null)[], targets?: (string | null)[]): Promise<number | null> {
    const options: ReadOption[] = texts.map((t, i) => ({ text: t || looks?.[i]?.image || `選択肢 ${i + 1}`, ...(looks?.[i]?.locked ? { locked: true } : {}) }));
    const at = this.where?.() ?? null;
    // 新しい行を読まずに同じ選択肢へ戻り続ける輪は、選び方を一巡しても抜けなければ止める（HeadlessHost と同じ考え）。
    // 誤答のたびに同じ台詞が出て問いへ戻る作りでも止まるように、ページの数ではなく、はじめて読んだ行の数で見る
    const key = `${at ? `${at.file}:${at.line}` : ""}\u0000${options.map((o) => o.text).join("\u0000")}`;
    const loop = this.loops.get(key);
    const repeats = loop && loop.lines === this.readOrder.length ? loop.repeats + 1 : 0;
    this.loops.set(key, { lines: this.readOrder.length, repeats });
    if (repeats > Math.max(2, options.length * 2)) {
      this.trace.push({ type: "choice", options: options.map((o) => o.text), selected: null });
      this.stopLoop(at);
      return null;
    }
    const first = targets?.[0] ?? null;
    const same = targets && targets.length > 1 && first !== null && targets.every((t) => t === first) ? first : null;
    if (this.pending.length === 0 && this.hooks.begin?.()) this.shown = null;
    this.stageDirty = true;
    const picked = await this.hooks.choose(this.take(), options, at, same);
    this.trace.push({ type: "choice", options: options.map((o) => o.text), selected: picked });
    if (picked === null) this.onLimit?.();
    return picked;
  }
}
