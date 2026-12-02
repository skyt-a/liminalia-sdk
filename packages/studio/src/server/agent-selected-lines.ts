/**
 * 依頼に添える、作者が選んだ行の本文。相談は選んだ行の本文を頼みに添える。依頼も同じに、頼んだときの保存した台本から取り、記録の target.text に持つ
 * （作業コピーは保存した台本から作るので、エージェントが読む同じ行と同じ中身。画面は、頼む前に書きかけの分を保存する）。
 */

/** 添える行数と文字数の上限（長いときは、頭から切る）。 */
export const SELECTED_MAX_LINES = 400;
export const SELECTED_MAX_CHARS = 12_000;

/**
 * 保存した台本から、選んだ行（line から to まで。1 から数える）の本文を取る。台本を読めない、範囲が台本の外なら undefined。
 * read は、台本の名前から保存した本文を返す（読めなければ投げる）。
 */
export function selectedLines(read: (file: string) => string, target: { file: string; line?: number; to?: number }): string | undefined {
  const from = target.line;
  if (from === undefined || !Number.isInteger(from) || from < 1) return undefined;
  let text: string;
  try {
    text = read(target.file);
  } catch {
    // 台本が無い、名前が台本のものでない（添えない。頼みそのものは通す）
    return undefined;
  }
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (from > lines.length) return undefined;
  const end = Math.min(Math.max(from, target.to ?? from), lines.length, from + SELECTED_MAX_LINES - 1);
  const body = lines.slice(from - 1, end).join("\n");
  return body.length > SELECTED_MAX_CHARS ? `${body.slice(0, SELECTED_MAX_CHARS)}…` : body;
}
