// 起動が遅い偽の ACP エージェント（初めの返事が遅い）。ふつうの偽のエージェント（fake-acp.mjs）と同じに動くが、起動して最初の返事まで
// LIMINALIA_FAKE_START_MS（既定 5 秒）待つ。標準入力に届いた求めは、読み込みが終わるまで溜まり、終わってから処理される。
const ms = Number(process.env.LIMINALIA_FAKE_START_MS ?? 5000);
await new Promise((resolve) => setTimeout(resolve, ms));
await import("./fake-acp.mjs");
