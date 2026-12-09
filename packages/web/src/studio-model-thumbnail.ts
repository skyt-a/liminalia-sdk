import "./sdk-host.ts";
import type { DevOrigins, ModelThumbnail, ModelThumbnailAsset, ModelThumbnailReply, ModelThumbnailRequest } from "@liminalia/studio/protocol";
import { project, webPlugins } from "virtual:liminalia/project";
import { withActiveTheme } from "./plugin.ts";
import type { SpritePartContext, SpritePartFactory } from "./sprite-face.ts";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** プラグインのキャンバスから、立ち絵の枠内だけを切り出す。動きではみ出す分の余白は画面の位置から求める。 */
function snapshot(el: HTMLElement): string | null {
  const source = el.querySelector("canvas");
  if (!source?.width || !source.height) return null;
  const frame = el.getBoundingClientRect();
  const rect = source.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const dx = source.width / rect.width;
  const dy = source.height / rect.height;
  const image = document.createElement("canvas");
  image.width = Math.round(frame.width);
  image.height = Math.round(frame.height);
  const ctx = image.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(source, (frame.x - rect.x) * dx, (frame.y - rect.y) * dy, frame.width * dx, frame.height * dy, 0, 0, image.width, image.height);
  const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
  return pixels.some((alpha, i) => i % 4 === 3 && alpha > 0) ? image.toDataURL("image/png") : null;
}

async function render(target: ModelThumbnailRequest, factory: SpritePartFactory, asset: SpritePartContext["asset"]): Promise<ModelThumbnail | null> {
  const { who, appearance, name, variant } = target;
  const assets = new Map<string, ModelThumbnailAsset>();
  const el = document.createElement("div");
  const frame = variant.frame;
  let width = frame?.width ?? 0;
  let height = frame?.height ?? 0;
  // 枠を省いた差分は、ゲームと同じく静止画の寸法を使う。
  if (!(width > 0 && height > 0)) {
    const image = new Image();
    if (variant.image) {
      assets.set(`characters/${variant.image}`, { kind: "characters", path: variant.image });
      image.src = asset("characters", variant.image);
      await Promise.race([image.decode().catch(() => {
        // 静止画の大きさが取れなければ、比率 1:1 の枠でモデルを描く。
      }), wait(2000)]);
    }
    width = image.naturalWidth || 1;
    height = image.naturalHeight || 1;
  }
  const scale = target.size / Math.max(width, height);
  Object.assign(el.style, { position: "absolute", width: `${Math.max(1, Math.round(width * scale))}px`, height: `${Math.max(1, Math.round(height * scale))}px` });
  document.body.append(el);
  let holding = false;
  let part: ReturnType<SpritePartFactory> | undefined;
  try {
    part = factory({
      who, appearance, name, variant, el,
      asset(kind, path) {
        assets.set(`${kind}/${path}`, { kind, path });
        return asset(kind, path);
      },
      skipping: () => true,
      holdShot() {
        holding = true;
        return () => (holding = false);
      },
    });
    const deadline = performance.now() + 6500;
    let readyAt: number | undefined;
    do {
      const now = performance.now();
      part.tick?.(now, 0);
      if (!holding && (part.coversImage || el.classList.contains("sprite-covered"))) {
        readyAt ??= now;
        // 非同期に読み込むモーションと、表情の切り替えを数フレーム進めてから採る。
        if (now - readyAt >= 320) {
          const png = snapshot(el);
          if (png) return { png, assets: [...assets.values()] };
        }
      } else if (!holding) return null;
      await wait(32);
    } while (performance.now() < deadline);
    return null;
  } finally {
    part?.dispose();
    el.remove();
  }
}

/** ゲームと同じ素材を読む。システム画面の起動、作品の画面の JS、セーブの読み込みと書き込みは行わない。 */
function connectModelThumbnails(origin: string): void {
  const parent = window.parent;
  if (parent === window || origin === location.origin) return;
  const parts: Record<string, SpritePartFactory> = Object.assign(
    {}, ...webPlugins.map((p) => withActiveTheme(p, project.ui?.system?.preset).extensions?.spriteParts ?? {}),
  );
  const asset: SpritePartContext["asset"] = (kind, path) => `/assets/${kind}/${path.split("/").map(encodeURIComponent).join("/")}`;
  const reply = (message: ModelThumbnailReply) => parent.postMessage(message, origin);
  let busy = false;
  window.addEventListener("message", (event: MessageEvent<ModelThumbnailRequest>) => {
    const request = event.data;
    if (event.source !== parent || event.origin !== origin || request?.type !== "liminalia:model-thumbnail" || busy) return;
    const type = request.variant?.model?.type;
    const factory = type && Object.hasOwn(parts, type) ? parts[type] : undefined;
    if (!factory || !Number.isInteger(request.size) || request.size < 1 || request.size > 512) return reply({ type: "liminalia:model-thumbnail-result", id: request.id, thumbnail: null });
    busy = true;
    void render(request, factory, asset).catch(() => {
      // WebGL や読み込みに失敗した差分は、制作画面で静止画に戻す。
      return null;
    }).then((thumbnail) => {
      busy = false;
      reply({ type: "liminalia:model-thumbnail-result", id: request.id, thumbnail });
    });
  });
  reply({ type: "liminalia:model-thumbnail-ready" });
}

const origins = JSON.parse(document.querySelector<HTMLMetaElement>('meta[name="liminalia-origins"]')?.content ?? "null") as DevOrigins | null;
if (origins && location.port === String(origins.game) && Number.isInteger(origins.studio)) {
  connectModelThumbnails(`${location.protocol}//${location.hostname}:${origins.studio}`);
}
