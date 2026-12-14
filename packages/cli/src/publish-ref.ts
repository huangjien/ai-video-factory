/**
 * The platform's own video id for a published link — the key that
 * joins an idea to a row in `videos`.
 *
 * Two kinds of link exist in the store (measured on the live data):
 *
 *  - youtube: `https://youtu.be/<11 chars>` or
 *    `https://www.youtube.com/watch?v=<11 chars>` → the 11-char id.
 *  - bilibili: `https://www.bilibili.com/video/<BV…>` → the BV id.
 *  - wechat: `https://weixin.qq.com/sph/<code>` → a SHORT share code.
 *    It is NOT the platform's video id: `videos` keys wechat rows by
 *    `export/<id>`, which the link never carries. The id comes from
 *    the publish receipt instead.
 *  - douyin: `https://www.douyin.com/video/<digits>` → the item id,
 *    or a `v.douyin.com/…` share link, which carries none.
 *
 * Pure and total: no I/O, no throwing, one shape in / one shape out.
 * A link that matches nothing yields `null` — an unknown host is not
 * a platform we can key on.
 */

/** The platforms a link can be published to. `videos` holds rows for
 *  the first three; douyin is published but not analysed. */
export type PublishPlatform = "youtube" | "bilibili" | "wechat" | "douyin";

export interface PublishRef {
  platform: PublishPlatform;
  /** The platform's own video id, or `null` when the link does not
   *  carry one (wechat short links, douyin share links). */
  videoId: string | null;
}

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
const BILIBILI_ID = /^BV[A-Za-z0-9]{10}$/;
const DOUYIN_ID = /^\d+$/;

/** The host part of a URL, lowercased. Returns `null` when the string
 *  is not a URL at all. */
function hostOf(url: string): string | null {
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(url.trim());
  if (match === null) return null;
  return (match[1] ?? "").toLowerCase();
}

/** The path part of a URL, without the leading slash. */
function pathOf(url: string): string {
  const match = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*(\/[^?#]*)?/i.exec(
    url.trim(),
  );
  return (match?.[1] ?? "").replace(/^\/+/, "");
}

/** The `v` query parameter — youtube's own link form carries the id
 *  there rather than in the path. */
function queryParam(url: string, name: string): string | null {
  const match = /[?&]([A-Za-z0-9_]+)=([^&#]*)/.exec(url);
  if (match === null || match[1] !== name) return null;
  const value = (match[2] ?? "").trim();
  return value === "" ? null : value;
}

/**
 * Resolve a published link to the platform's own video id.
 *
 * Returns `null` when the URL is not a link this repo publishes to.
 * A wechat short link resolves to `{ platform: "wechat", videoId:
 * null }` — the platform is known, the id is not, and pretending
 * otherwise would put a share code into the video key space.
 */
export function publishRefOf(url: string): PublishRef | null {
  const host = hostOf(url);
  if (host === null) return null;

  if (host === "youtu.be" || host === "www.youtu.be") {
    const id = pathOf(url).split("/")[0] ?? "";
    return { platform: "youtube", videoId: YOUTUBE_ID.test(id) ? id : null };
  }
  if (
    host === "youtube.com" ||
    host === "www.youtube.com" ||
    host === "m.youtube.com"
  ) {
    const id = queryParam(url, "v") ?? "";
    return { platform: "youtube", videoId: YOUTUBE_ID.test(id) ? id : null };
  }
  if (host === "www.bilibili.com" || host === "bilibili.com") {
    const id = pathOf(url).split("/")[1] ?? "";
    return { platform: "bilibili", videoId: BILIBILI_ID.test(id) ? id : null };
  }
  if (host === "weixin.qq.com" || host === "mp.weixin.qq.com") {
    // The share code is not the platform's video id. That id is in the
    // publish receipt, in the same key space as `videos`.
    return { platform: "wechat", videoId: null };
  }
  if (host === "www.douyin.com" || host === "douyin.com") {
    const id = pathOf(url).split("/")[1] ?? "";
    return { platform: "douyin", videoId: DOUYIN_ID.test(id) ? id : null };
  }
  if (host === "v.douyin.com") {
    // A share link: the platform is known, the item id is not.
    return { platform: "douyin", videoId: null };
  }
  return null;
}

/** The platform a link was published to, when the link says so. */
export function platformOf(url: string): PublishPlatform | null {
  return publishRefOf(url)?.platform ?? null;
}
