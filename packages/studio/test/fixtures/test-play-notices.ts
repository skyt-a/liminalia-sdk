/**
 * テストプレイの知らせの形の表（通すものと、捨てるもの）。ブラウザの中継（packages/cli の origin-split.ts）と、制作アプリの口
 * （packages/studio-desktop の shared/test-play.ts）のテストが、同じこの表を読む（片方だけ緩くならないように）。
 */

/** テストプレイ → 制作画面。通るものと、通ったあとの形（余計な項目は落ちる）。 */
export const FROM_PLAY_OK: readonly { raw: unknown; out: unknown }[] = [
  { raw: { type: "test-play-start", session: "s1" }, out: { type: "test-play-start", session: "s1" } },
  { raw: { type: "test-play-open", id: "a1", file: "start", line: 12, extra: "x" }, out: { type: "test-play-open", id: "a1", file: "start", line: 12 } },
  {
    raw: { type: "test-play-diagnostic", session: "s1", diagnostic: { severity: "warning", code: "missing-asset", message: "無い", file: "start", line: 3, stack: "…" } },
    out: { type: "test-play-diagnostic", session: "s1", diagnostic: { severity: "warning", code: "missing-asset", message: "無い", file: "start", line: 3 } },
  },
  {
    raw: { type: "test-play-comment", id: "c1", session: "s1", file: "start", line: 69, body: "「のぼらない」が唐突に聞こえる", shot: true, ai: false, author: "だれか", image: "data:image/png;base64,AAAA", text: "行の中身" },
    out: { type: "test-play-comment", id: "c1", session: "s1", file: "start", line: 69, body: "「のぼらない」が唐突に聞こえる", shot: true, ai: false },
  },
  { raw: { type: "test-play-reviews", id: "r1", file: "start" }, out: { type: "test-play-reviews", id: "r1" } },
];

/** 制作画面 → テストプレイ。 */
export const FROM_STUDIO_OK: readonly { raw: unknown; out: unknown }[] = [
  { raw: { type: "test-play-ack", id: "a1" }, out: { type: "test-play-ack", id: "a1" } },
  { raw: { type: "test-play-ack", id: "a1", ok: true }, out: { type: "test-play-ack", id: "a1" } },
  { raw: { type: "test-play-ack", id: "a1", ok: false, reason: "x" }, out: { type: "test-play-ack", id: "a1", ok: false } },
  { raw: { type: "test-play-comments", count: 2, ai: true, bodies: ["本文"], files: { start: 2 } }, out: { type: "test-play-comments", count: 2, ai: true } },
  { raw: { type: "test-play-comments", count: 0, ai: false }, out: { type: "test-play-comments", count: 0, ai: false } },
];

const comment = { type: "test-play-comment", id: "c1", session: "s1", file: "start", line: 69, body: "本文", shot: false, ai: false };

/** どちらの向きでも捨てるもの（知らない種類、形の違うもの、長すぎるもの）。 */
export const BAD: readonly unknown[] = [
  null,
  "test-play-open",
  [],
  { type: "studio:open" },
  { type: "test-play-write", file: "start", text: "…" },
  { type: "test-play-open", id: "a", file: "start", line: 1.5 },
  { type: "test-play-open", id: "a", file: 3, line: 1 },
  { type: "test-play-open", id: "a".repeat(65), file: "start", line: 1 },
  { type: "test-play-open", id: "a", file: "f".repeat(201), line: 1 },
  { type: "test-play-open", id: "", file: "start", line: 1 },
  { type: "test-play-start", session: "s".repeat(65) },
  { type: "test-play-diagnostic", session: "s", diagnostic: { severity: "fatal", code: "x", message: "m", file: "f", line: 1 } },
  { type: "test-play-diagnostic", session: "s", diagnostic: null },
  { type: "test-play-diagnostic", session: "s", diagnostic: { severity: "error", code: "x", message: "m".repeat(2001), file: "f", line: 1 } },
  // コメント: 本文が長すぎる、空、文字でない
  { ...comment, body: "あ".repeat(2001) },
  { ...comment, body: "   " },
  { ...comment, body: ["本文"] },
  // コメント: id と session は小文字の英数字だけ（ファイル名の一部になる）
  { ...comment, id: "../x" },
  { ...comment, id: "C1" },
  { ...comment, id: "a".repeat(33) },
  { ...comment, id: "" },
  { ...comment, session: "s 1" },
  { ...comment, session: undefined },
  // コメント: 行は 1 から。ファイルは文字
  { ...comment, line: 0 },
  { ...comment, line: -1 },
  { ...comment, line: "69" },
  { ...comment, line: 10_000_000 },
  { ...comment, file: "" },
  { ...comment, file: null },
  // コメント: 真偽は真偽だけ
  { ...comment, shot: "yes" },
  { ...comment, ai: 1 },
  { ...comment, shot: undefined },
  { type: "test-play-reviews" },
  { type: "test-play-ack", id: "a", ok: "no" },
  { type: "test-play-ack" },
  // 数は 0 から 9999 の整数と、真偽だけ
  { type: "test-play-comments", count: -1, ai: true },
  { type: "test-play-comments", count: 1.5, ai: true },
  { type: "test-play-comments", count: 10_000, ai: true },
  { type: "test-play-comments", count: "2", ai: true },
  { type: "test-play-comments", count: 2 },
];
