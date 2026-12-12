import { describe, expect, it } from "vitest";
import { checkExpansion, checkProofread, escapeText, extractLim, flowMarks, isText, lineKind, lintProposal, safeJson, speakerOf, withoutFence, withSaid } from "../src/model/lim-lines.ts";

/**
 * 相談の案を確かめる部品（行の見分け、校正と膨らませた案の確認、案のチェック）。
 * 書式は docs/design/format.md の「2. 行の種類」と「3. 本文の中の書き方」。サンプルは、ひな形（templates/default）の人物を使う。
 */
const SPEAKERS = ["アカリ", "ソウ", "Yui"];

describe("行の見分け", () => {
  it("行頭で種類が決まる", () => {
    const kind = (l: string) => lineKind(l, SPEAKERS);
    expect(kind("")).toBe("empty");
    expect(kind("  \t")).toBe("empty");
    expect(kind("@chara アカリ smile at=left time=300ms")).toBe("command");
    expect(kind("  @bg hill_dusk.webp")).toBe("command");
    expect(kind("# start")).toBe("label");
    expect(kind("// ここから回想")).toBe("comment");
    expect(kind("アカリ「着いた……っ」")).toBe("dialogue");
    expect(kind("ソウ（独り言）")).toBe("dialogue");
    expect(kind("  - 望遠鏡をのぞく -> #scope")).toBe("option");
    expect(kind("　坂をのぼりきった先に、小さな天文台がある。")).toBe("prose");
    // 行頭の \\ は、次の記号を本文として出す印
    expect(kind("\\# 見出しではない")).toBe("prose");
    // 行頭の ASCII の空白とタブは字下げ。全角の空白は本文
    expect(kind("\t@se chime.wav")).toBe("command");
  });

  it("台詞は、登録した話者名のすぐ後に括弧か引用符が来る行だけ（表示名の {name …} を挟んでもよい）", () => {
    const kind = (l: string) => lineKind(l, SPEAKERS);
    expect(kind("それは「愛」だった")).toBe("prose");
    expect(kind("アカリ 「空いている」")).toBe("prose");
    expect(kind("ミナ「登録していない名前」")).toBe("prose");
    expect(kind('Yui "Hello."')).toBe("dialogue");
    expect(kind("Yui“Wait for me!”")).toBe("dialogue");
    expect(kind('Yui  "半角の空白は一つだけ"')).toBe("prose");
    expect(kind('Yui{name ???} "Who are you?"')).toBe("dialogue");
    expect(kind("アカリ{name ？？？}「……あなた、誰？」")).toBe("dialogue");
    expect(kind("アカリ{name {= game.player}}「僕は——」")).toBe("dialogue");
    expect(kind("アカリ{name 閉じていない「…」")).toBe("prose");
    // 長い名前を先に当てる（アカリ と アカリ先生）
    expect(speakerOf("アカリ先生「ここまで」", ["アカリ", "アカリ先生"])).toBe("アカリ先生");
    expect(speakerOf("アカリ「ここまで」", SPEAKERS)).toBe("アカリ");
    expect(speakerOf("地の文です。", SPEAKERS)).toBeNull();
    expect(isText("dialogue") && isText("prose") && !isText("option") && !isText("command")).toBe(true);
  });

  it("流れにかかわる印（コマンド、クリック待ち、改行、値、画像、出し分け、表示名）を並びで取る。飾りと、書かれた印そのものの文字は取らない", () => {
    expect(flowMarks("アカリ「{click}{@chara アカリ sad}……{br}{= game.name}さん」{noclick}")).toEqual(["{click}", "{@chara アカリ sad}", "{br}", "{= game.name}", "{noclick}"]);
    expect(flowMarks("{img icons/heart.png 32}{seq 一度目|二度目}{once はじめまして|}{cycle 朝|夜}{shuffle 赤|青}{speed 600ms ……}")).toEqual(["{img icons/heart.png 32}", "{seq", "{once", "{cycle", "{shuffle", "{speed"]);
    // 飾り（ルビ、太字、色など）は直してよいので、印にしない
    expect(flowMarks("{r 漢字|かんじ}を{b 読む}{c #cc3333 赤}{dot 大事}")).toEqual([]);
    // 前に \\ を付けた {click} は、そのまま出る文字
    expect(flowMarks("\\{click} と {click}")).toEqual(["{click}"]);
  });
});

describe("案の取り出し", () => {
  it("```lim の囲みを取り、囲みを除いた説明も取れる。囲みが無ければ空", () => {
    const text = "意図の説明です。\n\n```lim\n@se chime.wav\nアカリ「あ」\n```\n以上";
    expect(extractLim(text)).toBe("@se chime.wav\nアカリ「あ」");
    expect(withoutFence(text)).toBe("意図の説明です。\n\n以上");
    expect(extractLim("```\n囲みだけ\n```")).toBe("囲みだけ");
    expect(extractLim("```\n囲みだけ\n```", { explicit: true })).toBe("");
    expect(withoutFence("説明\n\n```\n囲みだけ\n```", { explicit: true })).toBe("説明\n\n```\n囲みだけ\n```");
    expect(extractLim("```lim\nアカリ「あ」\n```", { explicit: true })).toBe("アカリ「あ」");
    expect(extractLim("答えだけで、囲みはありません")).toBe("");
    expect(extractLim("```lim\r\nA\r\n```")).toBe("A");
  });

  it("JSON は、囲みや、続けて出た複数の JSON があっても、最後の一つを読む", () => {
    expect(safeJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(safeJson('{"a":1}{"b":"}{"}')).toEqual({ b: "}{" });
    expect(safeJson("JSON ではない")).toBeNull();
  });
});

describe("校正の案の確認", () => {
  const original = ["@chara アカリ smile at=left", "窓の外では雨が上がりかけていた。", "アカリ「……もうすぐだね」{click}{@se chime.wav}", "", "// 注"].join("\n");

  it("本文だけを直した案は通る（ルビや飾りは直してよい）", () => {
    const revised = ["@chara アカリ smile at=left", "窓の外では、雨が{b 上がりかけて}いた。", "アカリ「……もうすぐ、だね」{click}{@se chime.wav}", "", "// 注"].join("\n");
    expect(checkProofread(original, revised, SPEAKERS)).toEqual([]);
  });

  it("行数、コマンドやコメントなどの行、話者、本文の中の印を変えた案は通さない", () => {
    expect(checkProofread(original, original.split("\n").slice(0, 4).join("\n"), SPEAKERS)).toEqual(["行数が 5 行から 4 行に変わっています"]);
    const lines = original.split("\n");
    const replace = (i: number, text: string) => lines.map((l, n) => (n === i ? text : l)).join("\n");
    expect(checkProofread(original, replace(0, "@chara アカリ sad at=left"), SPEAKERS)).toEqual(["1 行目（コマンドの行）が変わっています"]);
    expect(checkProofread(original, replace(4, "// 変えた注"), SPEAKERS)).toEqual(["5 行目（コメント）が変わっています"]);
    expect(checkProofread(original, replace(3, "　"), SPEAKERS)).toEqual(["4 行目（空行）が変わっています"]);
    expect(checkProofread(original, replace(2, "ソウ「……もうすぐだね」{click}{@se chime.wav}"), SPEAKERS)).toEqual(["3 行目の話者が変わっています"]);
    expect(checkProofread(original, replace(2, "アカリ「……もうすぐだね」{@se chime.wav}"), SPEAKERS)).toEqual(["3 行目の本文の中のコマンド、クリック待ちなどが変わっています"]);
    expect(checkProofread(original, replace(1, "@bg hill_dusk.webp"), SPEAKERS)).toEqual(["2 行目が本文でなくなっています"]);
    // 選択肢の行（ジャンプ先を持つ）も本文ではないので、一字も変えない
    const choice = "- 望遠鏡をのぞく -> #scope";
    expect(checkProofread(choice, "- 望遠鏡を覗く -> #scope", SPEAKERS)).toEqual(["1 行目（選択肢の行）が変わっています"]);
  });
});

describe("膨らませた案の確認", () => {
  it("もとのコマンドとラベルとコメントの行と、本文の中の印を、同じ順で残していれば通る（行は増やせる）", () => {
    const original = ["@bg hill_dusk.webp", "// 夕方", "アカリ「着いた」{click}{@se chime.wav}"].join("\n");
    const ok = ["@bg hill_dusk.webp", "// 夕方", "坂の上は、風が強かった。", "アカリ「着いた」{click}{@se chime.wav}", "アカリ「……ふう」"].join("\n");
    expect(checkExpansion(original, ok, SPEAKERS)).toEqual([]);
    expect(checkExpansion(original, "雨が上がる。\n窓の外。", SPEAKERS)).toEqual(["もとの行が残っていません: @bg hill_dusk.webp", "もとの行が残っていません: // 夕方", "本文の中の {click} が残っていません", "本文の中の {@se chime.wav} が残っていません"]);
    // 順を入れ替えたものは、後ろへ回った行を、残っていないものとして数える
    expect(checkExpansion(original, ["// 夕方", "@bg hill_dusk.webp", "アカリ「着いた」{click}{@se chime.wav}"].join("\n"), SPEAKERS)).toEqual(["もとの行が残っていません: // 夕方"]);
  });
});

describe("案のチェック（反映する前に見せる注意）", () => {
  const commands = new Set(["bg", "chara", "se"]);
  const assets = new Set(["backgrounds/hill_dusk.webp", "se/chime.wav"]);

  it("登録していない名前の台詞の形、プロジェクトにないコマンド、素材にないファイルを知らせる", () => {
    const lim = ["ミナ「あれ、誰もいない」", "@chara アカリ smile", "@flash color=white", "@bg hill_dusk.webp", "@se missing.wav", "{@bg night.webp}と書いた地の文。", "アカリ「通常の台詞」"].join("\n");
    expect(lintProposal(lim, SPEAKERS, commands, assets)).toEqual([
      { line: 1, message: "話者に登録していない名前の台詞の形です: ミナ" },
      { line: 3, message: "コマンドにありません: @flash" },
      { line: 5, message: "素材にないファイルです: missing.wav" },
      { line: 6, message: "素材にないファイルです: night.webp" },
    ]);
  });

  it("コマンドの一覧が空のとき（読めなかった）は、コマンドを調べない", () => {
    expect(lintProposal("@anything x", SPEAKERS, new Set(), assets)).toEqual([]);
  });

  it("地の文の中のファイル名らしい言葉は、素材として調べない", () => {
    expect(lintProposal("古い写真 old.png を見つけた。", SPEAKERS, commands, assets)).toEqual([]);
  });
});

describe("キャラクターの回答から作る台詞の行", () => {
  it("括弧の中だけを替える（字下げ、話者名、表示名、括弧の種類はそのまま）", () => {
    expect(withSaid("ソウ「待つのは得意なんだ」", SPEAKERS, "星はまだ早い", true)).toBe("ソウ「星はまだ早い」");
    expect(withSaid("  ソウ{name ソウさん}『ふうん』", SPEAKERS, "そうか", true)).toBe("  ソウ{name ソウさん}『そうか』");
    expect(withSaid("アカリ（小さく笑う）", SPEAKERS, "ふふ", true)).toBe("アカリ（ふふ）");
    expect(withSaid('Yui "Morning."', SPEAKERS, "Good night.", true)).toBe('Yui "Good night."');
    expect(withSaid("Yui“Hi”", SPEAKERS, "Bye", true)).toBe("Yui“Bye”");
  });

  it("行 ID は置き換えなら残し、後ろに足す行には写さない", () => {
    expect(withSaid("ソウ「遠い」 #line:a1b2", SPEAKERS, "近い", true)).toBe("ソウ「近い」 #line:a1b2");
    expect(withSaid("ソウ「遠い」\t#line:a1b2", SPEAKERS, "近い", true)).toBe("ソウ「近い」\t#line:a1b2");
    expect(withSaid("ソウ「遠い」 #line:a1b2", SPEAKERS, "近い", false)).toBe("ソウ「近い」");
  });

  it("回答の { と } と \\ は字のまま出る形にする（書式として読まない）", () => {
    expect(escapeText("a{click}b\\c}")).toBe("a\\{click\\}b\\\\c\\}");
    expect(withSaid("ソウ「遠い」", SPEAKERS, "近く見える{click}だけさ", false)).toBe("ソウ「近く見える\\{click\\}だけさ」");
  });

  it("台詞の行でないとき、括弧で閉じていない行、回答が空のときは作らない", () => {
    expect(withSaid("窓の外は雨だった。", SPEAKERS, "晴れ", true)).toBeNull();
    expect(withSaid("@chara ソウ normal", SPEAKERS, "晴れ", true)).toBeNull();
    expect(withSaid("ソウ「遠い」{noclick}", SPEAKERS, "近い", true)).toBeNull();
    expect(withSaid("ソウ（小声で）「遠い」", SPEAKERS, "近い", true)).toBeNull();
    expect(withSaid("ソウ「遠い」", SPEAKERS, "  ", true)).toBeNull();
  });
});
