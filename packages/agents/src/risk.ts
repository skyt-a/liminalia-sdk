import { posix } from "node:path";
import { isProjectMcpRead, normalizeToolName, PROJECT_MCP_SERVER, READ_ONLY_REASON, UNKNOWN_KEY, WORKCOPY_KEY, type ApprovalSubject } from "@liminalia/editor/approval-rules";
import type { ApprovalKind, ApprovalRisk, ApprovalRiskLevel } from "./types.ts";

/**
 * 承認で求められた操作の見立て（作業コピーの中だけで済むか、外に出るか、ネットワークに出るか）。読める範囲だけで判断し、
 * 意味を読めない所は unknown にする（読めないものに「中」の札を付けない）。
 *
 * - inside: すべての区切り（パイプ、&&、;）の先頭が、作業コピーの中だけで済む既知のコマンドで、パスとリダイレクトがすべて作業コピーの中で、
 *   コマンド置換も変数も無いときだけ。読み取りと編集は、触れるパスがすべて作業コピーの中のとき
 * - network: 既知のネットワークのコマンド（curl、git clone、npm install、npx など）か URL がはっきりあるとき
 * - outside: 作業コピーの外の絶対パス、~、.. で出るパス、sudo などがはっきりあるとき
 * 作業コピーの場所は、文字の上のパスで比べる（realpath だけで比べると、macOS の /var と /private/var やリンクで外に見える）。
 * 呼ぶ側は、実の場所も roots に添える。
 */

/** 見立てに渡す承認の出来事の中身。 */
export interface ApprovalInput {
  title: string;
  detail?: string;
  kind?: ApprovalKind;
  command?: string;
  paths?: readonly string[];
  tool?: string;
}

/** 作業コピーの中だけで済む既知のコマンド（パスとリダイレクトが中なら inside）。 */
const INSIDE_COMMANDS = new Set(["lim", "cd", "cat", "ls", "head", "tail", "wc", "grep", "rg", "sort", "uniq", "diff", "echo", "pwd", "find", "sed", "true", "test", "file", "stat", "du", "tree", "basename", "dirname", "cmp", "nl", "cut", "tr"]);
/**
 * 読み取りだけのコマンド（INSIDE_COMMANDS のうち、ファイルを書かず、ほかのコマンドも動かさないもの）。作業コピーの中だけで済み、リダイレクトも無いとき、
 * 読み取りと同じに扱う（既定では尋ねない）。lim は、チェックで作業コピーのプラグインのコードが動くので入れない。uniq（出力のファイルを書ける）、
 * tree（-o）、file（-C）も入れない。
 */
const READ_ONLY_COMMANDS = new Set(["cd", "cat", "ls", "head", "tail", "wc", "grep", "rg", "sort", "diff", "echo", "pwd", "find", "sed", "true", "test", "stat", "du", "basename", "dirname", "cmp", "nl", "cut", "tr"]);
/** 引数がパスではない（文を出すだけの）コマンド。 */
const TEXT_ARGS = new Set(["echo", "pwd", "true"]);
/** 最初の引数が型（パターン、スクリプト）のコマンド。 */
const PATTERN_FIRST = new Set(["grep", "rg", "sed", "tr", "cut"]);
/** 先頭だけでネットワークに出るコマンド。 */
const NETWORK_COMMANDS = new Set(["curl", "wget", "nc", "ncat", "netcat", "ssh", "scp", "sftp", "telnet", "ftp", "npx", "bunx", "pnpx", "http", "https"]);
/** 副コマンドでネットワークに出るもの。 */
const NETWORK_SUB: Readonly<Record<string, readonly string[]>> = {
  git: ["clone", "fetch", "pull", "push", "ls-remote"],
  npm: ["install", "i", "add", "publish", "ci", "update", "exec", "create", "init"],
  pnpm: ["install", "i", "add", "publish", "update", "dlx", "create"],
  yarn: ["install", "add", "publish", "upgrade", "dlx", "create"],
  bun: ["install", "i", "add", "publish", "update", "x", "create"],
  pip: ["install", "download"],
  pip3: ["install", "download"],
  uv: ["add", "pip", "sync", "tool"],
  brew: ["install", "upgrade", "update", "tap"],
  apt: ["install", "update", "upgrade"],
  "apt-get": ["install", "update", "upgrade"],
  gem: ["install", "update"],
  cargo: ["install", "add", "update", "publish"],
  go: ["get", "install", "mod"],
  deno: ["install", "add"],
};
/** 権限を上げる、ほかの人として動くコマンド（作業コピーの外に出るものとして扱う）。 */
const ESCALATE = new Set(["sudo", "su", "doas", "pkexec"]);
/** 副コマンドを鍵に含めるコマンド（lim check、git status など）。 */
const SUBCOMMAND_TOOLS = new Set(["lim", "git", "npm", "pnpm", "yarn", "bun", "cargo", "pip", "pip3", "uv", "brew", "apt", "apt-get", "gem", "go", "deno", "docker", "gh", "kubectl"]);
/**
 * 規則に当てないコマンド（シェルと言語の実行器、ほかのコマンドを動かす包み）。引数の中の文はここで読めないので（sh -c "…" の中のコマンドなど）、
 * 鍵で通すと、一度許可した sh や python が、ほかの文まで通してしまう。鍵を持たないので、毎回尋ねる。
 */
const OPAQUE_COMMANDS = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "csh", "tcsh", "fish", "python", "python2", "python3", "node", "ruby", "perl", "php", "lua", "osascript",
  "awk", "gawk", "xargs", "env", "eval", "exec", "nohup", "timeout", "time", "watch", "command", "builtin", "source", ".", "nice", "stdbuf", "script", "expect",
]);
/** 副コマンドのあとに、実行するスクリプトの名前が続くもの（鍵にスクリプトの名前まで含める）。 */
const SCRIPT_RUNNERS: Readonly<Record<string, readonly string[]>> = {
  npm: ["run", "run-script", "exec", "x"],
  pnpm: ["run", "exec", "dlx"],
  yarn: ["run", "exec", "dlx"],
  bun: ["run", "x"],
  deno: ["run", "task"],
};
/** 作業コピーの外で、読んだり書いたりしてよい場所（捨てる先と出力）。 */
const HARMLESS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"]);
const URL = /\bhttps?:\/\/\S/i;

type Where = "inside" | "outside" | "unknown";

/** パスが作業コピーの中か（文字の上で見る。変数の入ったものは unknown）。 */
export function classifyPath(path: string, roots: readonly string[]): Where {
  const p = path.trim();
  if (p === "") return "inside";
  if (HARMLESS.has(p)) return "inside";
  if (p.startsWith("~") || /\$\{?HOME\b/.test(p)) return "outside";
  if (p.includes("$")) return "unknown";
  const slashed = p.replace(/\\/g, "/");
  if (/^[A-Za-z]:\//.test(slashed) || slashed.startsWith("/")) {
    const abs = posix.normalize(slashed).replace(/\/+$/, "");
    for (const r of roots) {
      const root = posix.normalize(r.replace(/\\/g, "/")).replace(/\/+$/, "");
      if (abs === root || abs.startsWith(`${root}/`)) return "inside";
    }
    return "outside";
  }
  const rel = posix.normalize(slashed);
  return rel === ".." || rel.startsWith("../") ? "outside" : "inside";
}

interface Segment {
  words: string[];
  redirects: { op: string; target: string }[];
}

interface Parsed {
  segments: Segment[];
  /** コマンド置換（$(…)、`…`、<(…)）がある。 */
  substitution: boolean;
  /** 変数（$NAME）を使っている。 */
  variables: boolean;
  /** 読めない書き方（閉じていない引用、サブシェル、ヒアドキュメント）がある。 */
  broken: boolean;
  /** 引用の外に glob の文字（*、?、[）がある語。シェルがファイルの名前に展開する（引用の中の *.lim は、find の -name のように、そのまま渡る）。 */
  globWords: Set<string>;
}

/** シェルのコマンドを、区切り（パイプ、&&、||、;、&、改行）ごとの語とリダイレクトに分ける（読める範囲だけ）。 */
export function parseCommand(src: string): Parsed {
  const out: Parsed = { segments: [], substitution: false, variables: false, broken: false, globWords: new Set() };
  let seg: Segment = { words: [], redirects: [] };
  let word: string | null = null;
  /** いま作っている語に、引用の外の glob の文字があるか。 */
  let globbed = false;
  let redirect: string | null = null;
  const flush = () => {
    if (word === null) return;
    if (globbed) out.globWords.add(word);
    globbed = false;
    if (redirect !== null) {
      if (!redirect.endsWith("&")) seg.redirects.push({ op: redirect, target: word });
      redirect = null;
    } else seg.words.push(word);
    word = null;
  };
  const end = () => {
    flush();
    if (redirect !== null) out.broken = true;
    redirect = null;
    if (seg.words.length > 0 || seg.redirects.length > 0) out.segments.push(seg);
    seg = { words: [], redirects: [] };
  };
  const dollar = (s: string, i: number) => {
    const n = s[i + 1];
    if (n === "(") out.substitution = true;
    else if (n !== undefined && /[\w{@*#?!$-]/.test(n)) out.variables = true;
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (c === "\\") {
      word = (word ?? "") + (src[i + 1] ?? "");
      i++;
    } else if (c === "'") {
      const close = src.indexOf("'", i + 1);
      if (close < 0) {
        out.broken = true;
        break;
      }
      word = (word ?? "") + src.slice(i + 1, close);
      i = close;
    } else if (c === '"') {
      let j = i + 1;
      let text = "";
      for (; j < src.length && src[j] !== '"'; j++) {
        if (src[j] === "\\" && j + 1 < src.length) {
          text += src[j + 1];
          j++;
          continue;
        }
        if (src[j] === "`") out.substitution = true;
        if (src[j] === "$") dollar(src, j);
        text += src[j];
      }
      if (j >= src.length) {
        out.broken = true;
        break;
      }
      word = (word ?? "") + text;
      i = j;
    } else if (c === "`") {
      out.substitution = true;
      word = (word ?? "") + c;
    } else if (c === "$") {
      dollar(src, i);
      word = (word ?? "") + c;
    } else if (c === " " || c === "\t") flush();
    else if (c === ";" || c === "\n") end();
    else if (c === "&") {
      if (src[i + 1] === "&") {
        end();
        i++;
      } else if (src[i + 1] === ">") {
        flush();
        redirect = src[i + 2] === ">" ? "&>>" : "&>";
        i += redirect.length - 1;
      } else end();
    } else if (c === "|") {
      if (src[i + 1] === "|" || src[i + 1] === "&") i++;
      end();
    } else if (c === "(" || c === ")" || c === "{" || c === "}") {
      // サブシェルと中かっこのまとまりは読まない（語の中の中かっこ、たとえば {a,b} の展開も、読めないものにする）
      out.broken = true;
      word = (word ?? "") + c;
    } else if (c === ">" || c === "<") {
      // 直前の数字だけの語は、ファイル記述子（2> など）
      const fd = word !== null && /^\d+$/.test(word) && src[i - 1] === word.at(-1);
      if (fd) {
        word = null;
        globbed = false;
      } else flush();
      let op = c;
      if (src[i + 1] === c) {
        op += c;
        i++;
      }
      if (op === "<<") out.broken = true;
      if (src[i + 1] === "&") {
        op += "&";
        i++;
      } else if (src[i + 1] === "(") out.substitution = true;
      if (src[i + 1] === "|") i++;
      redirect = op;
    } else {
      if (c === "*" || c === "?" || c === "[") globbed = true;
      word = (word ?? "") + c;
    }
  }
  end();
  return out;
}

const base = (head: string) => head.split("/").at(-1) ?? head;
const isAssign = (w: string) => /^[A-Za-z_][\w]*=/.test(w);

/** 区切り一つの鍵（lim check、git status、cat など）。 */
function segmentKey(words: readonly string[]): string {
  const head = base(words[0]!);
  const sub = words[1];
  const key = SUBCOMMAND_TOOLS.has(head) && sub !== undefined && /^[a-z][\w:-]*$/.test(sub) ? `${head} ${sub}` : head;
  // npm run build のように、スクリプトを動かすものは、スクリプトの名前まで鍵に含める（npm run だけで、どのスクリプトも通してしまわない）
  if (sub !== undefined && SCRIPT_RUNNERS[head]?.includes(sub)) {
    const script = words.slice(2).find((w) => !w.startsWith("-"));
    if (script !== undefined && /^[\w:@./-]+$/.test(script)) return `${key} ${script}`;
  }
  return key;
}

/** コマンドの文の見立てと、照合する鍵（区切りごと。コマンド置換、変数、読めない書き方があれば鍵は空）。 */
export function assessCommand(command: string, roots: readonly string[]): { keys: string[]; risk: ApprovalRisk } {
  const parsed = parseCommand(command);
  // for NAME in 語…; do …; done（一重だけ）は、語ごとに書き下して見る。書き下せたら、残った変数だけが変数
  const unrolled = parsed.segments.some((s) => s.words[0] === "for") ? unrollLoops(parsed.segments, roots) : null;
  const p: Parsed = unrolled ? { ...parsed, segments: unrolled, variables: unrolled.some((s) => [...s.words, ...s.redirects.map((r) => r.target)].some((w) => /\$[\w{@*#?!$-]/.test(w))) } : parsed;
  const network: string[] = [];
  const outside: string[] = [];
  const unknown: string[] = [];
  if (p.substitution) unknown.push("substitution");
  if (p.variables) unknown.push("variables");
  if (p.broken) unknown.push("unparsed");
  if (URL.test(command)) network.push("url");
  const keys: string[] = [];
  /** すべての区切りが、読み取りだけのコマンドで、リダイレクトも無いか。 */
  let readOnly = true;
  /** 規則に当てない書き方（先頭がパスのコマンド、環境変数の前置き。鍵の名前と違うものを動かせる）。 */
  let unruleable = false;
  for (const s of p.segments) {
    const words = [...s.words];
    let env = false;
    while (words.length > 0 && isAssign(words[0]!)) {
      env = true;
      unruleable = true;
      // 前置きの値のパスも見る（NODE_OPTIONS=--require=/外/x.js など）
      const value = words[0]!.slice(words[0]!.indexOf("=") + 1);
      for (const part of value.split(/[=\s]/)) {
        if (!/[/~]/.test(part) || URL.test(part)) continue;
        const w = classifyPath(part, roots);
        if (w === "outside") outside.push(part);
      }
      words.shift();
    }
    if (words[0]?.includes("/") || OPAQUE_COMMANDS.has(base(words[0] ?? ""))) unruleable = true;
    if (s.redirects.length > 0) readOnly = false;
    for (const r of s.redirects) {
      const w = classifyPath(r.target, roots);
      if (w === "outside") outside.push(r.target);
      else if (w === "unknown") unknown.push(`redirect:${r.target}`);
    }
    if (words.length === 0) continue;
    const head = base(words[0]!);
    const sub = words.slice(1).find((w) => !w.startsWith("-"));
    if (env) unknown.push("env");
    if (ESCALATE.has(head)) outside.push(head);
    if (NETWORK_COMMANDS.has(head)) network.push(head);
    else if (NETWORK_SUB[head] && (sub === undefined ? head === "yarn" : NETWORK_SUB[head]!.includes(sub))) network.push(`${head} ${sub ?? ""}`.trim());
    keys.push(segmentKey(words));
    // パス（語のうち、パターンと文を除いたもの。--name=値 は値を見る）
    const args = words.slice(1);
    const patternAt = PATTERN_FIRST.has(head) && !args.some((a) => a === "-e" || a === "-f" || a.startsWith("--regexp") || a.startsWith("--expression") || a.startsWith("--file")) ? args.findIndex((a) => !a.startsWith("-")) : -1;
    let afterValueOption = false;
    args.forEach((a, i) => {
      if (TEXT_ARGS.has(head) || i === patternAt) return;
      // -e の次の語はパターン
      if (afterValueOption) {
        afterValueOption = false;
        if (PATTERN_FIRST.has(head)) return;
      }
      if ((a === "-e" || a === "--regexp" || a === "--expression") && PATTERN_FIRST.has(head)) {
        afterValueOption = true;
        return;
      }
      const value = a.startsWith("-") ? (a.includes("=") ? a.slice(a.indexOf("=") + 1) : null) : a;
      if (value === null || URL.test(value)) return;
      // 引用の外の glob で、先頭にディレクトリが付かない語（*.lim）は、- で始まる名前のファイルがあると、オプションとして渡る。読み取りだけとは言わない
      if (parsed.globWords.has(a)) {
        const glob = value.search(/[*?[]/);
        if (glob >= 0 && !value.slice(0, glob).includes("/")) readOnly = false;
      }
      const w = classifyPath(value, roots);
      if (w === "outside") outside.push(value);
      else if (w === "unknown") unknown.push(value);
    });
    if (words[0]!.includes("/") || !READ_ONLY_COMMANDS.has(head)) readOnly = false;
    // 作業コピーの中だけで済むと言える区切りか
    if (words[0]!.includes("/") || !INSIDE_COMMANDS.has(head)) unknown.push(`command:${head}`);
    else if (head === "find" && args.some((a) => /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/.test(a))) unknown.push("find");
    else if (head === "sed" && !sedReadOnly(args) && !sedSubstituteOnly(args)) unknown.push("sed");
    else if (head === "sort" && args.some((a) => a === "-o" || a.startsWith("--output") || a.startsWith("--compress-program"))) unknown.push("sort");
    // rg の --pre は、検索の前にほかのコマンドを動かす
    else if (head === "rg" && args.some((a) => a === "--pre" || a.startsWith("--pre=") || a.startsWith("--hostname-bin"))) unknown.push("rg");
    // cd は、行き先が一つで、中のときだけ（行き先が無い、- は、ホームや前の場所へ出る）
    else if (head === "cd" && args.filter((a) => !a.startsWith("-")).length !== 1) unknown.push("cd");
  }
  const ruleable = !p.substitution && !p.variables && !p.broken && !unruleable;
  const risk = riskOf(network, outside, unknown, p.segments.length > 0);
  if (risk.level === "inside" && readOnly) risk.reasons.push(READ_ONLY_REASON);
  // 書き下した繰り返しは、同じ鍵が何度も並ぶ
  return { keys: ruleable ? (unrolled ? [...new Set(keys)] : keys) : [], risk };
}

/** 繰り返しの語の数の上限（これを超えたら、書き下さない）。 */
const LOOP_MAX = 200;
/** 繰り返しの語に使える文字（空白、引用、$、かっこ、~ は使わない。- で始まる語も使わない）。 */
const LOOP_ITEM = /^(?!-)[\w@%+=:,./*?-]+$/;

/**
 * for NAME in 語…; do …; done（一重だけ。あいだは普通のコマンド）を、語ごとに $NAME を置き換えて書き下す。書き下せなければ null
 * （入れ子、in の無い for、語に変数や空白や作業コピーの外のパスがある、done の無い for は読まない）。
 * 書き下したものは、普通のコマンドとして見るので、パスもリダイレクトもコマンドも、一つずつ確かめる。
 */
function unrollLoops(segments: readonly Segment[], roots: readonly string[]): Segment[] | null {
  const out: Segment[] = [];
  let loop: { name: string; items: string[]; body: Segment[]; doing: boolean } | null = null;
  const replace = (text: string, name: string, item: string) => text.replace(new RegExp(`\\$\\{${name}\\}|\\$${name}(?!\\w)`, "g"), () => item);
  for (const s of segments) {
    const head = s.words[0];
    if (head === "for") {
      const [, name, inWord, ...items] = s.words;
      if (loop || name === undefined || !/^[A-Za-z_]\w*$/.test(name) || inWord !== "in" || s.redirects.length > 0) return null;
      if (items.length === 0 || items.length > LOOP_MAX || items.some((x) => !LOOP_ITEM.test(x) || classifyPath(x, roots) !== "inside" || (/[*?]/.test(x) && !x.slice(0, x.search(/[*?]/)).includes("/")))) return null;
      loop = { name, items, body: [], doing: false };
    } else if (loop && head === "do" && !loop.doing) {
      loop.doing = true;
      const rest = s.words.slice(1);
      if (rest.length > 0 || s.redirects.length > 0) loop.body.push({ words: rest, redirects: s.redirects });
    } else if (loop && head === "done") {
      if (!loop.doing || s.words.length !== 1 || s.redirects.length > 0) return null;
      for (const item of loop.items) {
        for (const b of loop.body) out.push({ words: b.words.map((w) => replace(w, loop!.name, item)), redirects: b.redirects.map((r) => ({ op: r.op, target: replace(r.target, loop!.name, item) })) });
      }
      loop = null;
    } else if (loop) {
      if (!loop.doing) return null;
      loop.body.push(s);
    } else out.push(s);
  }
  return loop ? null : out;
}

/** sed が表示だけ（-n で、p だけの台本、-i/-f 等なし）か。 */
function sedReadOnly(args: readonly string[]): boolean {
  let quiet = false;
  const scripts: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-n" || a === "--quiet" || a === "--silent") {
      quiet = true;
    } else if (a === "-E" || a === "-r" || a === "--regexp-extended") {
      continue;
    } else if (a === "-e" || a === "--expression") {
      const next = args[++i];
      if (next === undefined) return false;
      scripts.push(next);
    } else if (a.startsWith("--expression=")) {
      scripts.push(a.slice("--expression=".length));
    } else if (a === "--") {
      break;
    } else if (a.startsWith("-")) {
      if (!/^-[nEr]+$/.test(a)) return false;
      if (a.includes("n")) quiet = true;
    } else if (scripts.length === 0) {
      scripts.push(a);
    }
  }
  return quiet && scripts.length > 0 && scripts.every((script) => /^((\d+|\$)(,(\d+|\$))?|\/[^/]*\/(,\/[^/]*\/)?)p$/.test(script));
}

/**
 * sed が、文を直して出すだけ（置き換えの台本が一つで、-i なし、ファイルへの書き出し（w）も、コマンドの実行（e）もしない）か。
 * 使ってよい引数は、-E、-r、-n と、台本だけ（-f、-s、--follow-symlinks などは読まない）。
 */
function sedSubstituteOnly(args: readonly string[]): boolean {
  const flags = args.filter((a) => a.startsWith("-"));
  if (flags.some((a) => !["-E", "-r", "-n", "--regexp-extended", "--quiet", "--silent"].includes(a))) return false;
  const script = args.find((a) => !a.startsWith("-"));
  if (script === undefined) return false;
  const delimiter = /^s(.)/s.exec(script)?.[1];
  // 区切りには、ふつうの記号だけを使う（英数字、空白、バックスラッシュ、; { } は使わない）
  if (delimiter === undefined || /[\w\s\\;{}]/.test(delimiter)) return false;
  const d = delimiter.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
  const part = `(?:\\\\.|[^\\\\${d}])*`;
  // s、区切り、探す文、区切り、入れる文、区切り、旗（g、p、I、i、数字だけ。w と e は使わない）
  return new RegExp(`^s${d}${part}${d}${part}${d}[gpIi0-9]*$`, "s").test(script);
}

function riskOf(network: string[], outside: string[], unknown: string[], any: boolean): ApprovalRisk {
  const level: ApprovalRiskLevel = network.length > 0 ? "network" : outside.length > 0 ? "outside" : unknown.length > 0 || !any ? "unknown" : "inside";
  const reasons = [...network.map((r) => `network:${r}`), ...outside.map((r) => `outside:${r}`), ...(level === "unknown" ? unknown : [])].map((r) => r.slice(0, 200)).slice(0, 8);
  return { level, reasons };
}

/** ツールの名前（題の頭の語。題が「mcp_liminalia_check(…)」や「Run liminalia: scene_context」のような形でも読む）。 */
function toolKey(e: ApprovalInput): string {
  const name = e.tool ?? e.title;
  const whole = normalizeToolName(name);
  if (isProjectMcpRead(whole)) return whole;
  const head = /^\s*([\w.:/-]+(?:\s*:\s*[\w-]+)?)/.exec(name)?.[1];
  const first = head ? normalizeToolName(head) : whole;
  if (isProjectMcpRead(first)) return first;
  const embedded = new RegExp(`(?:mcp__${PROJECT_MCP_SERVER}__|mcp_${PROJECT_MCP_SERVER}_|\\b${PROJECT_MCP_SERVER}\\s*[:/.]\\s*)([\\w-]+)`, "i").exec(name);
  if (embedded) {
    const candidate = `${PROJECT_MCP_SERVER}.${embedded[1]!.toLowerCase()}`;
    if (isProjectMcpRead(candidate)) return candidate;
  }
  return whole;
}

const WEB_TOOLS = /^(webfetch|websearch|web_fetch|web_search|fetch|google_web_search|web\.fetch|web\.search)$/;

/**
 * 承認の出来事から、見直した種類、照合する鍵、見立てを作る。roots は作業コピーの場所（文字の上のものと、実の場所）。
 * 種類を名前で変えるのは、ツール（tool）をプロジェクトの MCP の読み取りだけのツールとして読み取り（read）にするときだけ
 * （アダプタが編集やコマンドと言ったものを、名前で読み取りにしない）。
 */
export function assessApproval(e: ApprovalInput, roots: string | readonly string[]): ApprovalSubject {
  const where = typeof roots === "string" ? [roots] : roots;
  const kind: ApprovalKind = e.kind ?? "tool";
  const text = [e.title, e.detail ?? ""].join("\n");
  if (kind === "command") {
    if (!e.command?.trim()) return { kind, keys: [], risk: URL.test(text) ? { level: "network", reasons: ["network:url"] } : { level: "unknown", reasons: ["no-command"] } };
    const r = assessCommand(e.command, where);
    return { kind, keys: r.keys, risk: r.risk };
  }
  const paths = (e.paths ?? []).map((p) => classifyPath(p, where));
  const outside = (e.paths ?? []).filter((_, i) => paths[i] === "outside");
  if (kind === "read" || kind === "edit") {
    if (URL.test(text)) return { kind, keys: [], risk: { level: "network", reasons: ["network:url"] } };
    if (outside.length > 0) return { kind, keys: [], risk: { level: "outside", reasons: outside.map((p) => `outside:${p}`).slice(0, 8) } };
    // アダプタがプロジェクト MCP の読み取りツール（scene_context など）を kind: "read" で送ってきた場合も、パス有無にかかわらず読み取りとして通す
    if (kind === "read") {
      const key = toolKey(e);
      if (isProjectMcpRead(key)) return { kind: "read", keys: [key], risk: { level: "inside", reasons: ["project-mcp-read"] } };
    }
    const inside = paths.length > 0 && paths.every((w) => w === "inside");
    return { kind, keys: [inside ? WORKCOPY_KEY : UNKNOWN_KEY], risk: inside ? { level: "inside", reasons: ["paths"] } : { level: "unknown", reasons: [paths.length === 0 ? "no-paths" : "paths"] } };
  }
  // ツール
  const key = toolKey(e);
  if (WEB_TOOLS.test(key) || URL.test(text)) return { kind, keys: [key], risk: { level: "network", reasons: [`network:${key}`] } };
  if (isProjectMcpRead(key) && outside.length === 0) return { kind: "read", keys: [key], risk: { level: "inside", reasons: ["project-mcp-read"] } };
  if (outside.length > 0) return { kind, keys: [key], risk: { level: "outside", reasons: outside.map((p) => `outside:${p}`).slice(0, 8) } };
  return { kind, keys: key ? [key] : [], risk: { level: "unknown", reasons: ["tool"] } };
}
