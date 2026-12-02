/** 素材フォルダからの相対パスごとの版。空文字は変更パスが分からない場合の全体の版。 */
export type ImageRevisions = Record<string, number>;
let lastRevision = 0;

export function updateImageRevisions(revisions: ImageRevisions, paths?: readonly string[]): void {
  lastRevision = Math.max(Date.now(), lastRevision + 1);
  if (paths) {
    for (const path of paths) revisions[path] = lastRevision;
  } else {
    for (const key of Object.keys(revisions)) delete revisions[key];
    revisions[""] = lastRevision;
  }
}

export function imageRevision(revisions: ImageRevisions, path: string): number {
  return revisions[path] ?? revisions[""] ?? 0;
}

/** キャストに記録された版を、上書き通知の版や既存の問い合わせと併用する。 */
export function withCastImageVersion(url: string, key?: string): string {
  return key ? `${url}${url.includes("?") ? "&" : "?"}v=${encodeURIComponent(key)}` : url;
}
