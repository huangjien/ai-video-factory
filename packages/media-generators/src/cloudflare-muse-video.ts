import { defaultModel } from "@video/llm";
import { MetaMuseVideoProvider } from "./meta-muse-video.js";
import type { VideoRequest, VideoResult } from "./video.js";

/**
 * Cloudflare's unified /ai/run route for the same Muse Video 2 model
 * (`meta/muse-video-2.0` via `models.video.cloudflare-muse-video`) — the
 * route this account can actually bill with CLOUDFLARE_ACCOUNT_ID +
 * CLOUDFLARE_API_TOKEN (route probed 2026-12-28; the direct Meta API
 * would need a separate MODEL_API_KEY nobody holds yet).
 *
 * Live shape (6 s audition, 2026-12-28, 39.5 s wall clock — single
 * synchronous POST, no polling job):
 *   POST /ai/run  {model, input: {prompt, duration, ratio, resolution,
 *                                 reference_images?, reference_audios?,
 *                                 safety_identifier?}}
 *   → {result: {state: "Completed", result: {video: <R2 presigned URL>}}}
 * Differences vs the direct Meta API: `reference_images` is a plain
 * string array named @Image1… in the prompt — and on the CF route the
 * strings must be **fetchable https URLs** (R2 presigned links work);
 * inline `data:` URIs fail with "could not be persisted" (2026-12-28
 * probe) unlike the muse IMAGE route which takes data URIs. A footage
 * lane that starts from local stills therefore needs to host the frame
 * first. There is no reference_videos / previous_video (t2v and
 * image-conditioned t2v only), and the output URL is an R2 presigned
 * link (24 h expiry — download immediately).
 *
 * First-frame conditioning verdict (6 s probe with an impressionist
 * still): frame 0.1 s reproduces the reference exactly, painterly style
 * holds through ~3 s, faces decay toward photoreal by ~5.8 s (same
 * decay law documented for MiniMax H3 in VideoRequest). Prefer ≤4–6 s
 * clips, or cut before the decay reads.
 */
export class CloudflareMuseVideoProvider extends MetaMuseVideoProvider {
  override readonly name = "cloudflare-muse-video";

  /** The route drops inline data: references (see buildPromptAndRefs) —
   *  prompt-only clips must not be palette-judged against the still. */
  override readonly acceptsInlineReferences = false;

  constructor(
    private readonly gatewayModel = defaultModel(
      "video",
      "cloudflare-muse-video",
    ),
  ) {
    super();
  }

  /** The CF route only fetches https reference URLs — an inline data:
   *  URI fails with "could not be persisted" (2026-12-28 probe), and no
   *  public host for local stills exists yet. So until one does, any
   *  data: URI reference drops the clip to prompt-only generation: the
   *  prompt carries the visual, the style block and the motion beats,
   *  the likeness anchor waits for a host. */
  protected override buildPromptAndRefs(req: VideoRequest): {
    prompt: string;
    refs: string[];
  } {
    const { prompt, refs } = super.buildPromptAndRefs(req);
    if (refs.every((r) => r.startsWith("https://"))) {
      return { prompt, refs };
    }
    return { prompt: req.prompt, refs: [] };
  }

  override async generate(req: VideoRequest): Promise<VideoResult> {
    const account = process.env["CLOUDFLARE_ACCOUNT_ID"];
    const token = process.env["CLOUDFLARE_API_TOKEN"];
    if (!account || !token) {
      throw new Error(
        "Cloudflare Muse Video requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN",
      );
    }
    const timeoutMs = 10 * 60_000;
    const { prompt, refs } = this.buildPromptAndRefs(req);
    const input: Record<string, unknown> = {
      prompt,
      duration: clampMuseDuration(req.durationSec),
      ratio: pickMuseRatio(req.width, req.height),
      resolution: "720p",
    };
    if (refs.length > 0) input["reference_images"] = refs;

    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: this.gatewayModel, input }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(
        `Cloudflare Muse Video API ${response.status}: ${(await response.text()).slice(0, 300)}`,
      );
    }
    const body = (await response.json()) as {
      success?: boolean;
      errors?: { message?: string }[];
      result?: {
        state?: string;
        video?: string;
        error?: unknown;
        result?: { state?: string; video?: string; error?: unknown };
      };
    };
    const inner = body.result?.result ?? body.result;
    const url = inner?.video;
    if (
      body.success === false ||
      (inner?.state && inner.state !== "Completed") ||
      !url
    ) {
      const detail =
        body.errors?.[0]?.message ??
        (inner?.error ? JSON.stringify(inner.error) : "no video URL");
      throw new Error(
        `Cloudflare Muse Video did not complete (state: ${inner?.state ?? "unknown"}): ${detail}`,
      );
    }
    const download = new URL(url);
    if (
      download.protocol !== "https:" ||
      !download.hostname.endsWith(".r2.cloudflarestorage.com")
    ) {
      throw new Error("Unexpected Cloudflare Muse Video download URL");
    }
    const content = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!content.ok) {
      throw new Error(
        `Cloudflare Muse Video download ${content.status}: ${(await content.text()).slice(0, 300)}`,
      );
    }
    return {
      bytes: new Uint8Array(await content.arrayBuffer()),
      contentType: "video/mp4",
    };
  }
}

/** Same 4–30 s whole-second window as the direct API (CF route probed:
 *  duration 3 → ">=4", 31 → "<=30"). */
function clampMuseDuration(durationSec: number): number {
  const rounded = Math.round(durationSec);
  if (!Number.isFinite(rounded)) return 4;
  return Math.min(30, Math.max(4, rounded));
}

/** The concrete ratios the CF route accepts (probe: 7003 named all six). */
const MUSE_RATIOS = ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9"] as const;

function pickMuseRatio(width: number, height: number): string {
  const target = width / height;
  let best: string = MUSE_RATIOS[0];
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const ratio of MUSE_RATIOS) {
    const [w, h] = ratio.split(":").map(Number);
    if (w === undefined || h === undefined || h === 0) continue;
    const delta = Math.abs(target - w / h);
    if (delta < bestDelta) {
      bestDelta = delta;
      best = ratio;
    }
  }
  return best;
}
