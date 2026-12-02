// 偽の CLI のエージェント（テスト用）。最後の引数を指示として受け、台本に一行足す。
import { appendFileSync } from "node:fs";
appendFileSync("scenario/start.lim", "\nCLI が足した行。\n");
console.log("指示の長さ", process.argv.at(-1).length);
