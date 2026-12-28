import { defaultModel } from "@video/llm";
import {
  ImageGenerationError,
  type ImageProvider,
  type ImageRequest,
  type ImageResult,
} from "./image.js";

const REQUEST_TIMEOUT_MS = 180_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;

/** Muse Image 2's pixel window (developers.cloudflare.com/ai/models/
 *  meta/muse-image-2.0): any aspect 1:4–4:1, 262,144–4,608,000 pixels.
 *  The pipeline's 1080x1920 (2.07 MP) sits inside; larger asks are
 *  clamped to the ceiling instead of failing the scene. */
const MIN_PIXELS = 262_144;
const MAX_PIXELS = 4_608_000;

/** Scale a requested size into Muse's pixel window, keeping the aspect
 *  ratio. Within the window it is the identity — the pipeline's sizes
 *  are never reshaped. */
export function clampMuseSize(
  width: number,
  height: number,
): { width: number; height: number } {
  const area = width * height;
  const scale =
    area > MAX_PIXELS
      ? Math.sqrt(MAX_PIXELS / area)
      : area < MIN_PIXELS
        ? Math.sqrt(MIN_PIXELS / area)
        : 1;
  if (scale === 1) return { width, height };
  // Rounding can push the area back over a bound (2148² = 4,613,904 >
  // 4,608,000), so walk the larger side until it fits — a step or two.
  let w = Math.max(1, Math.floor(width * scale));
  let h = Math.max(1, Math.floor(height * scale));
  while (w * h > MAX_PIXELS) {
    if (w >= h) w -= 1;
    else h -= 1;
  }
  while (w * h < MIN_PIXELS) {
    if (w <= h) w += 1;
    else h += 1;
  }
  return { width: w, height: h };
}

/**
 * Cloudflare-hosted Meta Muse Image 2 (`meta/muse-image-2.0` from
 * `models.image.cloudflare-muse` in `config/llm.yaml`). Reference-
 * capable — 1–10 images as `data:` URIs, named `@Image1`… in the prompt —
 * and billed flat per image ($0.01) through Cloudflare with
 * CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN, so it stays a real
 * fallback when the MiniMax plan key is dry. It sits LAST in the
 * scene_image chains (2026-12-28 rule): the MiniMax family is spent
 * first, muse absorbs only what the quota could not.
 *
 * The unified `/ai/run` API takes `{model, input}`; the schema returns
 * `{image, images}` where each entry is an https URL or a `data:` URI —
 * both are unwrapped here, so callers only ever see bytes.
 */
export class CloudflareMuseImageProvider implements ImageProvider {
  readonly name = "cloudflare-muse";
  readonly supportsReferences = true;
  readonly maxReferenceImages = 10;

  async generate(req: ImageRequest): Promise<ImageResult> {
    const account = process.env["CLOUDFLARE_ACCOUNT_ID"];
    const token = process.env["CLOUDFLARE_API_TOKEN"];
    if (!account || !token) {
      throw new ImageGenerationError(
        "Cloudflare Muse requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN",
        this.name,
      );
    }
    const size = clampMuseSize(req.width, req.height);
    const input: Record<string, unknown> = {
      prompt: req.prompt,
      size: `${size.width}x${size.height}`,
      n: 1,
      output_format: "jpeg",
    };
    if (req.referenceImages?.length) {
      // Edit/combine mode: references ride as data URIs and the prompt
      // names them. Muse applies its own prompt reasoning — there is no
      // enhancement flag to manage (unlike the H3 gateway route).
      input["images"] = req.referenceImages.map(
        (r) => `data:${r.contentType};base64,${r.base64}`,
      );
    }
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: defaultModel("image", this.name), input }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new ImageGenerationError(
        `Cloudflare Muse API ${response.status}`,
        this.name,
      );
    }
    // The completed task can sit at `result` (docs sample) or one v4
    // envelope deeper — unwrap both, like the H3-Image provider.
    type Task = { image?: string; images?: string[] };
    const body = (await response.json()) as {
      success?: boolean;
      result?: { result?: Task; image?: string; images?: string[] };
    };
    const inner = body.result?.result ?? body.result;
    const image = inner?.image ?? inner?.images?.[0];
    if (body.success === false || !image) {
      throw new ImageGenerationError(
        "Cloudflare Muse returned no image (withheld by the safety check, or task not completed)",
        this.name,
      );
    }
    if (image.startsWith("data:")) {
      const comma = image.indexOf(",");
      const header = image.slice(0, comma);
      const mime = /data:([^;]+)/.exec(header)?.[1];
      const contentType =
        mime === "image/png" ? ("image/png" as const) : ("image/jpeg" as const);
      const base64 = image.slice(comma + 1);
      const bytes = new Uint8Array(Buffer.from(base64, "base64"));
      if (bytes.length === 0) {
        throw new ImageGenerationError(
          "Cloudflare Muse returned an empty data URI",
          this.name,
        );
      }
      return { bytes, contentType };
    }
    if (!image.startsWith("https://")) {
      throw new ImageGenerationError(
        "Cloudflare Muse returned neither an https URL nor a data URI",
        this.name,
      );
    }
    const download = await fetch(image, {
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!download.ok) {
      throw new ImageGenerationError(
        `Cloudflare Muse image download ${download.status}`,
        this.name,
      );
    }
    const contentType = download.headers.get("content-type")?.split(";")[0];
    if (contentType !== "image/jpeg" && contentType !== "image/png") {
      throw new ImageGenerationError(
        `Cloudflare Muse image download has unsupported type ${contentType}`,
        this.name,
      );
    }
    const bytes = new Uint8Array(await download.arrayBuffer());
    if (bytes.length === 0) {
      throw new ImageGenerationError(
        "Cloudflare Muse image download was empty",
        this.name,
      );
    }
    return {
      bytes,
      contentType: contentType === "image/png" ? "image/png" : "image/jpeg",
    };
  }
}
