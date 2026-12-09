/**
 * プラグインの「はじめに」と詳細ページの形（プラグインのフォルダの guide/guide.json）。
 * 公式のプラグインは liminalia-plugin のリポジトリの plugins/<id>/guide/ に置き、配布ファイル（.limplugin.json）にも入れる。
 * 自作のプラグインも guide/guide.json を置けば、同じ「はじめに」を出す。
 *
 * 中身は信頼しないデータとして読む。段の種類と自動の確認は決まった語彙だけ、文は文字として描き、パスはプロジェクトの中、
 * リンクは https だけ。画像は guide/ の中のファイルだけ（制作画面には data: の URL にして渡す）。
 * 最初の段「再起動して読み込む」は、制作画面がいつも先頭に足す（guide.json には書かない）。
 */

/** 日本語と英語の文。 */
export interface GuideText {
  ja: string;
  en: string;
}

/**
 * 段の種類。
 * - view: 制作画面の画面を開く（「開く」と「場所を表示」）。view は画面の id
 * - command: シナリオに行を足す（「シナリオに追加」と「コピー」）。足した行のコマンドをシナリオで使っていれば完了
 * - file: ファイルを置く（「フォルダを開く」と「もう一度確認」）。path にファイルがあれば完了
 * - cli: ターミナルでコマンドを実行する（「コピー」）
 * - link: 外部のページを開く（https だけ）
 * - task: 書き手が自分で行うこと（「完了にする」だけ）
 */
export type GuideStepKind = "view" | "command" | "file" | "cli" | "link" | "task";

export const GUIDE_STEP_KINDS: readonly GuideStepKind[] = ["view", "command", "file", "cli", "link", "task"];

export interface GuideStep {
  /** 段の id（完了の印に使う。英小文字で始め、英小文字、数字、- だけ）。 */
  id: string;
  kind: GuideStepKind;
  title: GuideText;
  body?: GuideText;
  /** command: シナリオに足す行（改行で複数行）。cli: ターミナルで実行するコマンド。 */
  code?: string;
  /** command: シナリオで使っていれば完了にするコマンドの名前（@ を付けない。省けば code の最初のコマンド）。 */
  uses?: string;
  /** view: 開く画面の id（timeline、voices など）。 */
  view?: string;
  /** file: 置き場所（プロジェクトのフォルダからのパス。* でフォルダやファイルの名前の一部を表せる）。 */
  path?: string;
  /** file: 「フォルダを開く」で開くフォルダ（省けば path の * を含まない上のフォルダ）。 */
  folder?: string;
  /** file: 置くものの名前（一覧に「Cubism Core が見つかりません」と出す。省けば出さない）。 */
  label?: GuideText;
  /** link: 開くページ（https）。 */
  url?: string;
  /** cli: コマンドに埋める欄（code の {名前} に、入れた値を埋める。空のあいだは <欄の名前> を出す）。 */
  inputs?: GuideInput[];
}

/** cli の段の入力欄。text は文字を入れる欄、character はプロジェクトのキャラクターを選ぶ欄。 */
export interface GuideInput {
  name: string;
  kind: "text" | "character";
  label: GuideText;
  /** 入れる値の例（text の欄に薄く出す）。 */
  placeholder?: string;
}

/** 詳細ページの画像の一枚。file は guide/ からのパス。 */
export interface GuideImage {
  file: string;
  caption: GuideText;
}

/** 「できること」の一つ。image は guide/ からのパス。 */
export interface GuideFeature {
  title: GuideText;
  body: GuideText;
  image?: string;
}

/**
 * コマンドの表の一行。@ で始まる名前は、説明と例を省くと本体の定義から埋める（無ければ表に出さない）。
 * lim のコマンドなど、本体の定義に無いものは説明を書く。
 */
export interface GuideCommand {
  name: string;
  summary?: GuideText;
  example?: string;
  exampleEn?: string;
}

/** 制作画面に渡すコマンドの表の一行（説明を埋めたもの）。 */
export interface ShownCommand {
  name: string;
  summary: GuideText;
  example?: string;
  exampleEn?: string;
}

export interface PluginGuide {
  schemaVersion: 1;
  /** プラグインの名前（左の欄と見出し。公式のプラグインは一覧の name・nameEn と同じ。省けば package.json の name）。 */
  title?: GuideText;
  /** 一覧のカードに出す、一枚目の画像の説明。 */
  caption?: GuideText;
  images?: GuideImage[];
  features?: GuideFeature[];
  steps: GuideStep[];
  /** 入手先（https）。 */
  links?: { title: GuideText; url: string }[];
  /** 知っておくこと（配布するときの条件など）。 */
  notes?: { title: GuideText; body: GuideText }[];
  commands?: GuideCommand[];
  /** 使うデータ（プロジェクトのフォルダからのパス）。 */
  data?: string[];
}

/** 制作画面に渡す形（画像を data: の URL にし、コマンドの表を埋めたもの）。 */
export interface ShownGuide extends Omit<PluginGuide, "images" | "features" | "commands"> {
  images: { src: string; caption: GuideText }[];
  features: { title: GuideText; body: GuideText; image?: string }[];
  commands: ShownCommand[];
}

/** 段の今の状態。auto は自動の確認で決まったもの（書き手が外せない）。status は自動の確認の結果。 */
export interface GuideStepState {
  id: string;
  done: boolean;
  auto?: boolean;
  status?: GuideStatus;
}

/** 自動の確認の結果（文言は制作画面の strings が持つ）。 */
export type GuideStatus =
  | { kind: "loaded"; ok: boolean }
  | { kind: "used"; ok: boolean }
  | { kind: "file"; count: number; glob: boolean };

/** GET /plugins/guide の結果。 */
export interface PluginGuideResult {
  spec: string;
  guide: ShownGuide;
  steps: GuideStepState[];
}

/** GET /plugins/guides の一つ（左の欄と一覧のボタンに出す進み具合）。 */
export interface PluginGuideSummary {
  spec: string;
  /** はじめにの名前（無ければ package.json の name）。 */
  title?: GuideText;
  name: string;
  /** package.json の version。 */
  version: string;
  done: number;
  total: number;
  /** 置くものが見つからない段の、置くものの名前（label を書いた段だけ）。 */
  missing: GuideText[];
}

/** 制作画面が先頭に足す段の id。 */
export const RESTART_STEP = "restart";

const ID = /^[a-z][a-z0-9-]*$/;
const TEXT_MAX = 800;
const CODE_MAX = 2000;
const STEPS_MAX = 12;
/** guide/ の中の画像のパス（images/… など）。 */
const IMAGE_PATH = /^(?:[a-z0-9][a-z0-9._-]*\/)*[a-z0-9][a-z0-9._-]*\.(?:webp|png|jpg|jpeg)$/;
/** プロジェクトのフォルダからのパス（* を名前の一部に使える。.. や絶対パス、隠しフォルダは使えない）。 */
const PROJECT_PATH = /^(?:[A-Za-z0-9_*][A-Za-z0-9._*-]*\/)*[A-Za-z0-9_*][A-Za-z0-9._*-]*$/;

function fail(where: string, what: string): never {
  throw new Error(`guide.json の ${where}: ${what}`);
}

function obj(v: unknown, where: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) fail(where, "オブジェクトで書いてください");
  return v as Record<string, unknown>;
}

function list(v: unknown, where: string, max: number): unknown[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) fail(where, "配列で書いてください");
  if (v.length > max) fail(where, `${max} 個までです`);
  return v;
}

function str(v: unknown, where: string, max = TEXT_MAX): string {
  if (typeof v !== "string" || v.trim() === "") fail(where, "文字で書いてください");
  if (v.length > max) fail(where, `${max} 文字までです`);
  return v;
}

function text(v: unknown, where: string): GuideText {
  const o = obj(v, where);
  return { ja: str(o.ja, `${where}.ja`), en: str(o.en, `${where}.en`) };
}

function https(v: unknown, where: string): string {
  const s = str(v, where);
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    fail(where, "URL として読めません");
  }
  if (url.protocol !== "https:") fail(where, "https の URL だけ使えます");
  return url.href;
}

function projectPath(v: unknown, where: string): string {
  const s = str(v, where, 300);
  if (!PROJECT_PATH.test(s) || s.split("/").some((seg) => seg === "." || seg === ".." || seg.startsWith("."))) fail(where, "プロジェクトのフォルダからのパスで書いてください");
  return s;
}

function imagePath(v: unknown, where: string): string {
  const s = str(v, where, 200);
  if (!IMAGE_PATH.test(s) || s.split("/").some((seg) => seg === "..")) fail(where, "guide/ の中の画像（webp、png、jpg）のパスで書いてください");
  return s;
}

/** command の段の、完了を確かめるコマンドの名前（uses か、code の最初のコマンド）。 */
export function guideCommandName(step: Pick<GuideStep, "uses" | "code">): string | null {
  if (step.uses) return step.uses;
  for (const line of (step.code ?? "").split("\n")) {
    const m = /^\s*@([A-Za-z][\w-]*)/.exec(line);
    if (m) return m[1]!;
  }
  return null;
}

/** guide.json を読んで形を確かめる（誤っていれば投げる）。知らない項目は捨てる。 */
export function parseGuide(raw: unknown): PluginGuide {
  const o = obj(raw, "全体");
  if (o.schemaVersion !== 1) fail("schemaVersion", "1 にしてください");
  const ids = new Set<string>();
  const steps = list(o.steps, "steps", STEPS_MAX).map((v, i): GuideStep => {
    const where = `steps[${i}]`;
    const s = obj(v, where);
    const id = str(s.id, `${where}.id`, 40);
    if (!ID.test(id) || id === "restart") fail(`${where}.id`, "英小文字で始め、英小文字、数字、- だけで書いてください（restart は使えません）");
    if (ids.has(id)) fail(`${where}.id`, `${id} が二つあります`);
    ids.add(id);
    const kind = s.kind as GuideStepKind;
    if (!GUIDE_STEP_KINDS.includes(kind)) fail(`${where}.kind`, `${GUIDE_STEP_KINDS.join("、")} のどれかにしてください`);
    const step: GuideStep = { id, kind, title: text(s.title, `${where}.title`), ...(s.body !== undefined ? { body: text(s.body, `${where}.body`) } : {}) };
    if (kind === "command" || kind === "cli") step.code = str(s.code, `${where}.code`, CODE_MAX);
    // ターミナルに写させるのは lim のコマンドの一行だけ（つなぐ記号や置き換えの記号は使えない）
    if (kind === "cli" && !/^lim [^\n;&|`$\\]*$/.test(step.code!)) fail(`${where}.code`, "lim で始まる一行のコマンドで書いてください（; & | ` $ \\ は使えません）");
    if (kind === "command") {
      if (s.uses !== undefined) {
        const uses = str(s.uses, `${where}.uses`, 60);
        if (!/^[A-Za-z][\w-]*$/.test(uses)) fail(`${where}.uses`, "@ を付けないコマンドの名前で書いてください");
        step.uses = uses;
      }
      if (!guideCommandName(step)) fail(`${where}.code`, "@ で始まるコマンドの行を含めてください");
    }
    if (kind === "view") {
      const view = str(s.view, `${where}.view`, 40);
      if (!ID.test(view)) fail(`${where}.view`, "画面の id で書いてください");
      step.view = view;
    }
    if (kind === "file") {
      step.path = projectPath(s.path, `${where}.path`);
      if (s.folder !== undefined) step.folder = projectPath(s.folder, `${where}.folder`);
      if (step.folder?.includes("*")) fail(`${where}.folder`, "* は使えません");
      if (s.label !== undefined) step.label = text(s.label, `${where}.label`);
    }
    if (kind === "link") step.url = https(s.url, `${where}.url`);
    if (kind === "cli" && s.inputs !== undefined) {
      const names = new Set<string>();
      step.inputs = list(s.inputs, `${where}.inputs`, 4).map((v, j): GuideInput => {
        const at = `${where}.inputs[${j}]`;
        const o = obj(v, at);
        const name = str(o.name, `${at}.name`, 30);
        if (!ID.test(name) || names.has(name)) fail(`${at}.name`, "英小文字で始め、英小文字、数字、- だけで、ほかの欄と重ならない名前にしてください");
        names.add(name);
        if (o.kind !== "text" && o.kind !== "character") fail(`${at}.kind`, "text か character にしてください");
        return { name, kind: o.kind, label: text(o.label, `${at}.label`), ...(o.placeholder !== undefined ? { placeholder: str(o.placeholder, `${at}.placeholder`, 120) } : {}) };
      });
      const used = new Set([...step.code!.matchAll(/\{([a-z][a-z0-9-]*)\}/g)].map((m) => m[1]!));
      if ([...used].some((n) => !names.has(n)) || [...names].some((n) => !used.has(n))) fail(`${where}.inputs`, "code の {名前} と inputs の name をそろえてください");
    }
    return step;
  });
  if (steps.length === 0) fail("steps", "段を一つ以上書いてください");
  const guide: PluginGuide = { schemaVersion: 1, steps };
  if (o.title !== undefined) guide.title = text(o.title, "title");
  if (o.caption !== undefined) guide.caption = text(o.caption, "caption");
  const images = list(o.images, "images", 8).map((v, i) => {
    const im = obj(v, `images[${i}]`);
    return { file: imagePath(im.file, `images[${i}].file`), caption: text(im.caption, `images[${i}].caption`) };
  });
  if (images.length > 0) guide.images = images;
  const features = list(o.features, "features", 6).map((v, i) => {
    const f = obj(v, `features[${i}]`);
    return { title: text(f.title, `features[${i}].title`), body: text(f.body, `features[${i}].body`), ...(f.image !== undefined ? { image: imagePath(f.image, `features[${i}].image`) } : {}) };
  });
  if (features.length > 0) guide.features = features;
  const links = list(o.links, "links", 6).map((v, i) => {
    const l = obj(v, `links[${i}]`);
    return { title: text(l.title, `links[${i}].title`), url: https(l.url, `links[${i}].url`) };
  });
  if (links.length > 0) guide.links = links;
  const notes = list(o.notes, "notes", 4).map((v, i) => {
    const n = obj(v, `notes[${i}]`);
    return { title: text(n.title, `notes[${i}].title`), body: text(n.body, `notes[${i}].body`) };
  });
  if (notes.length > 0) guide.notes = notes;
  const commands = list(o.commands, "commands", 40).map((v, i): GuideCommand => {
    const where = `commands[${i}]`;
    const c = obj(v, where);
    const name = str(c.name, `${where}.name`, 120);
    if (c.summary === undefined && !/^@[A-Za-z][\w-]*$/.test(name)) fail(`${where}.summary`, "本体のコマンド（@名前）でなければ説明を書いてください");
    return {
      name,
      ...(c.summary !== undefined ? { summary: text(c.summary, `${where}.summary`) } : {}),
      ...(c.example !== undefined ? { example: str(c.example, `${where}.example`, 300) } : {}),
      ...(c.exampleEn !== undefined ? { exampleEn: str(c.exampleEn, `${where}.exampleEn`, 300) } : {}),
    };
  });
  if (commands.length > 0) guide.commands = commands;
  const data = list(o.data, "data", 10).map((v, i) => projectPath(v, `data[${i}]`));
  if (data.length > 0) guide.data = data;
  return guide;
}

/** シェルにそのまま渡せる値はそのまま、ほかは ' で囲む（~ で始まるパスは展開させるため、そのまま渡せる側に入れる）。 */
export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_\-./~:@%+=,]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** cli の段のコマンド。入れた値（values）を {名前} に埋め、空の欄は <欄の名前> にする。 */
export function cliCode(step: Pick<GuideStep, "code" | "inputs">, values: Readonly<Record<string, string>> | null, en: boolean): string {
  const inputs = new Map((step.inputs ?? []).map((i) => [i.name, i]));
  return (step.code ?? "").replace(/\{([a-z][a-z0-9-]*)\}/g, (all, name: string) => {
    const value = values?.[name]?.trim();
    if (value) return shellQuote(value);
    const input = inputs.get(name);
    return input ? `<${en ? input.label.en : input.label.ja}>` : all;
  });
}

/** guide.json に書いた画像のパス（重ねずに、出てきた順）。 */
export function guideImageFiles(guide: PluginGuide): string[] {
  const files = [...(guide.images ?? []).map((im) => im.file), ...(guide.features ?? []).flatMap((f) => (f.image ? [f.image] : []))];
  return [...new Set(files)];
}

/** 進み具合（先頭の「再起動して読み込む」を含めた段の数と、終えた数）。 */
export function guideProgress(steps: readonly GuideStepState[]): { done: number; total: number } {
  return { done: steps.filter((s) => s.done).length, total: steps.length };
}
