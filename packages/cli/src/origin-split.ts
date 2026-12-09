import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Plugin, ViteDevServer } from "vite";
import { GAME_BASE_HEADER, GAME_ORIGIN_ALLOWED, LAN_PROXY_HEADER, ORIGINS_META, STUDIO_PAGE, TEST_PLAY_HOT_EVENT, isAgentsPath, phoneAgentsAllowed, testPlayNotice, type DevOrigins, type TestPlayMessage } from "@liminalia/studio/protocol";

/**
 * 制作画面とゲームのオリジンを分ける（2026-11-22 の点検の M-1）。
 *
 * 開発サーバー（Vite）は今までの番号で制作画面を、もう一つの番号でゲームのページ（舞台、画面の見本、テストプレイ、撮影）を出す。
 * 二つの待ち受けは同じ Vite の middlewares と WebSocket を使い、どちらで受けたかは受けたソケットの番号で決める（見出しは偽れるので見ない）。
 * - ゲームの番号: 制作画面の口（/__liminalia/…、/__lan/…）は、ゲームが読む口（GAME_ORIGIN_ALLOWED）のほかはすべて断る。
 *   作品のスクリプト（プラグイン、画面の JS、SVG）はこのオリジンで動くので、作品のファイルを開いたり書き換えたりする口や、プラグインを登録する口には届かない。
 * - 制作画面の番号: ゲームのページ（/）は出さずにゲームの番号へ移す。制作画面の口へのよそのオリジンからの要求は断る。
 *   制作画面のページと立ち絵の位置調整のほかの文書には sandbox の CSP を付け、作品の HTML を開かれても制作画面のオリジンでスクリプトが動かない。
 * ブラウザのテストプレイと制作画面の知らせ（TestPlayMessage）は、オリジンが違うと BroadcastChannel が届かないので、開発サーバーの
 * WebSocket で受けて、つながっているページすべてへ流す（決まった形のものだけ）。
 * - この中継は、ゲームのオリジンに口を足さない（GAME_ORIGIN_ALLOWED はそのまま）。流すのは知らせだけで、開発サーバーは中身で何もしない。
 *   書く（テストプレイで付けたコメントを reviews/ に置く）のは、知らせを受けた制作画面のページが、制作画面のオリジンの口で行う
 * - 作品のスクリプトも、同じ WebSocket から同じ形の知らせを送れ、流れる知らせをすべて読める。だから、制作画面からテストプレイへ返すのは、
 *   受けたことの返事と、未解決のコメントの数、AI を使うかの真偽だけ（本文、名前、ファイルの内訳は流さない）。画像も流さない
 * - テストプレイのコメント（test-play-comment）は自由な文を運ぶ。長さの上限をここで見て、知っているファイルか、行が範囲の内か、
 *   同じ id の繰り返し、件数の上限は、受けた制作画面と開発サーバーが確かめる（docs/design/ai-mode.md 第 22 章）
 * LAN 共有（studio-desktop の lan.ts が中継する要求）は今までどおり一つのオリジンで出す（分けられていない。残課題）。
 */

export interface OriginSplit {
  plugin: Plugin;
  /** ゲームの待ち受けを立てる（Vite の待ち受けを立てたあと）。port 0 なら空いている番号。 */
  listen(server: ViteDevServer, port: number): Promise<number>;
  close(): Promise<void>;
  readonly gamePort: number;
}

/** 制作画面のオリジンで、sandbox を付けずに出す文書。 */
const STUDIO_DOCUMENTS = new Set([STUDIO_PAGE, `${STUDIO_PAGE}/`, "/__liminalia/cast"]);
/** ゲームのページ（制作画面の番号では出さず、ゲームの番号へ移す）。 */
const GAME_DOCUMENTS = new Set(["/", "/index.html"]);

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])$/;

function pathOf(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? "/", "http://localhost").pathname;
  } catch {
    // 読めない URL は先頭（ゲームのページ）として扱う。口には当たらない
    return "/";
  }
}

/**
 * 流してよいテストプレイの知らせか（形だけ見る。中身は受けた制作画面が確かめる）。検査は、制作アプリの口（studio-desktop の
 * shared/test-play.ts）と同じ関数（@liminalia/studio/protocol の testPlayNotice）。WebSocket には向きが無いので、どちら向きの種類も流す。
 */
export function testPlayMessage(m: unknown): TestPlayMessage | null {
  return testPlayNotice(m);
}

/** 制作画面の口（制作画面のオリジンからだけ使う）。 */
export function studioOnlyPath(path: string): boolean {
  return path.startsWith("/__liminalia/") || path === "/__liminalia" || path.startsWith("/__lan/");
}

/** ゲームのオリジンでも使える口か。 */
export function allowedOnGame(method: string, path: string): boolean {
  return GAME_ORIGIN_ALLOWED.some((a) => (a.method === method || (method === "HEAD" && a.method === "GET")) && (a.prefix ? path.startsWith(a.path) && !path.includes("..") : path === a.path));
}

/** よそのオリジンからの要求か（Origin が違う、Sec-Fetch-Site が same-site・cross-site）。Origin の無い要求は同じオリジンとみなす。 */
export function crossOrigin(req: IncomingMessage): boolean {
  const site = req.headers["sec-fetch-site"];
  if (site === "cross-site" || site === "same-site") return true;
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    return new URL(origin).host !== req.headers.host;
  } catch {
    // 読めない Origin はよそのオリジンとみなす（断る側に倒す）
    return true;
  }
}

export function originSplit(): OriginSplit {
  let game: Server | null = null;
  let gamePort = 0;
  let studioPort = 0;
  let vite: ViteDevServer | null = null;

  const deny = (res: ServerResponse) => {
    res.statusCode = 403;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("Forbidden");
  };

  const plugin: Plugin = {
    name: "liminalia-origin-split",
    apply: "serve",
    enforce: "pre",
    configureServer(server) {
      vite = server;
      server.ws.on(TEST_PLAY_HOT_EVENT, (data: unknown) => {
        const m = testPlayMessage(data);
        if (m) server.ws.send({ type: "custom", event: TEST_PLAY_HOT_EVENT, data: m });
      });
      server.middlewares.use((req, res, next) => {
        // 127.0.0.1 の別ポート（複数の Studio ウィンドウやゲーム iframe）を別プロセスに分離させる
        res.setHeader("Origin-Agent-Cluster", "?1");
        // 外から送られた控えの見出しは使わない（この下の口が読む）
        delete req.headers[GAME_BASE_HEADER];
        if (gamePort === 0) return next();
        const path = pathOf(req);
        const method = req.method ?? "GET";
        const local = req.socket.localPort;
        if (local === gamePort) {
          if (studioOnlyPath(path) && !allowedOnGame(method, path)) return deny(res);
          return next();
        }
        // LAN 共有の中継（studio-desktop の lan.ts。スマホから制作画面の番号へ。中継が印を付ける）は一つのオリジンのまま。
        // ブラウザのページは、よそのオリジンへこの見出しを付けて送れない（cors: false で事前の確かめが通らない）。念のため、
        // よそのオリジンからの要求（ゲームのページからの fetch）は中継とみなさない（中継は Origin を制作画面の番号に書き直す）
        if (req.headers[LAN_PROXY_HEADER] === "1" && /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(req.socket.remoteAddress ?? "") && !crossOrigin(req)) {
          // スマホから頼まれた撮影・計測も、この機械の中でゲームの番号を開く
          req.headers[GAME_BASE_HEADER] = `http://127.0.0.1:${gamePort}`;
          // AI に任せる口（手元のコマンドを起動する）は、この機械の制作画面からだけ。スマホには、許可表（studio の phone-agents.ts）にある
          // 承認への答え、変更の確認、反映、案の破棄、止めるの狭い口（/agents/phone/…）だけを、method と path の完全一致で通す。
          // 頼みを始める、相談、続けて頼む、チェックのし直し、エージェントの追加は通さない。表に書いていない口は、通さない
          if (isAgentsPath(path) && !phoneAgentsAllowed(method, path)) return deny(res);
          return next();
        }
        if (studioOnlyPath(path) && crossOrigin(req)) return deny(res);
        const host = (req.headers.host ?? "").replace(/:\d+$/, "");
        const url = new URL(req.url ?? "/", "http://localhost");
        // スマホのページ（?lan=1）も、中継を通っていなければ分ける（ゲームの枠の中から制作画面の番号の /?lan=1 を開かれても、
        // 作品のスクリプトを制作画面のオリジンで動かさない）
        if (GAME_DOCUMENTS.has(path) && (method === "GET" || method === "HEAD") && LOOPBACK.test(host)) {
          res.statusCode = 307;
          res.setHeader("Location", `http://${host}:${gamePort}${url.pathname}${url.search}`);
          res.setHeader("Cache-Control", "no-store");
          return res.end();
        }
        // 制作画面のページは、ほかのオリジンの枠に入れさせない
        res.setHeader("Content-Security-Policy", STUDIO_DOCUMENTS.has(path) ? "frame-ancestors 'self'" : "sandbox");
        // 撮影・計測が開くゲームのページの置き場（studio の serverBase）
        req.headers[GAME_BASE_HEADER] = `http://${LOOPBACK.test(host) ? host : "127.0.0.1"}:${gamePort}`;
        next();
      });
    },
    transformIndexHtml() {
      if (gamePort === 0) return [];
      const origins: DevOrigins = { studio: studioPort, game: gamePort };
      return [{ tag: "meta", attrs: { name: ORIGINS_META, content: JSON.stringify(origins) }, injectTo: "head-prepend" }];
    },
    async closeServer(this: unknown, ...args: unknown[]) {
      const reason = (args[0] as { reason?: string } | undefined)?.reason;
      if (reason !== "restart") await close();
    },
  } as Plugin;

  async function close(): Promise<void> {
    const s = game;
    game = null;
    if (!s) return;
    s.closeAllConnections();
    await new Promise<void>((done) => s.close(() => done()));
  }

  async function listen(server: ViteDevServer, port: number): Promise<number> {
    vite = server;
    const address = server.httpServer?.address() as AddressInfo | null;
    if (!address) return 0;
    studioPort = address.port;
    const s = createServer((req, res) => (vite ?? server).middlewares(req, res));
    // HMR の WebSocket は Vite の待ち受けへ渡す（立ち上げ直したあとも、そのときの待ち受けへ）
    s.on("upgrade", (req, socket, head) => {
      const target = (vite ?? server).httpServer;
      if (target) target.emit("upgrade", req, socket, head);
      else socket.destroy();
    });
    const tryListen = (p: number) =>
      new Promise<void>((done, fail) => {
        const failed = (e: Error) => {
          s.off("listening", ok);
          fail(e);
        };
        const ok = () => {
          s.off("error", failed);
          done();
        };
        s.once("error", failed);
        s.once("listening", ok);
        s.listen(p, address.address);
      });
    try {
      await tryListen(port);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE" || port === 0) throw e;
      await tryListen(0);
    }
    game = s;
    gamePort = (s.address() as AddressInfo).port;
    return gamePort;
  }

  return {
    plugin,
    listen,
    close,
    get gamePort() {
      return gamePort;
    },
  };
}
