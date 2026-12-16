import { defaultModel } from "@video/llm";
import {
  ImageGenerationError,
  type ImageProvider,
  type ImageRequest,
  type ImageResult,
} from "./image.js";

const REQUEST_TIMEOUT_MS = 180_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;

/**
 * Cloudflare-hosted MiniMax H3-Image (`minimax/h3-image`, read from
 * `models.image.cloudflare-minimax-h3` in `config/llm.yaml`). Reference-
 * capable — 1–16 images as https or `data:` URIs — so unlike the retired
 * flux-schnell it may serve scenes that carry character references
 * without identity drift (2026-12-07 rule). Billed through Cloudflare
 * with CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN, so it stays a real
 * fallback when the MiniMax plan key is dry.
 *
 * The unified `/ai/run` API takes `{model, input}`; the completed task
 * returns URLs of images hosted by MiniMax, which this provider
 * downloads — callers only ever see bytes.
 */

/** True when both gateway credentials are set, i.e. this provider can
 *  actually serve. */
export function hasCloudflareImageCredentials(): boolean {
  return (
    Boolean(process.env["CLOUDFLARE_ACCOUNT_ID"]) &&
    Boolean(process.env["CLOUDFLARE_API_TOKEN"])
  );
}
export class CloudflareMinimaxH3ImageProvider implements ImageProvider {
  readonly name = "cloudflare-minimax-h3";
  readonly supportsReferences = true;
  readonly maxReferenceImages = 16;

  async generate(req: ImageRequest): Promise<ImageResult> {
    const account = process.env["CLOUDFLARE_ACCOUNT_ID"];
    const token = process.env["CLOUDFLARE_API_TOKEN"];
    if (!account || !token) {
      throw new ImageGenerationError(
        "Cloudflare H3-Image requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN",
        this.name,
      );
    }
    const input: Record<string, unknown> = {
      prompt: req.prompt,
      size: `${req.width}x${req.height}`,
      n: 1,
      output_format: "jpeg",
    };
    if (req.referenceImages?.length) {
      // Edit mode: the gateway route enforces prompt enhancement on every
      // edit call — sending the flag there is a hard 400
      // ("image edits always use prompt enhancement", 2026-12-12), which
      // silently killed every cast-scene fallback.
      input["images"] = req.referenceImages.map(
        (r) => `data:${r.contentType};base64,${r.base64}`,
      );
    } else {
      // Plain t2i keeps policy parity with the direct H3 provider: the
      // brief is deliberately composed (palette lock, reserved overlay
      // zone) and must reach the model as written.
      input["disable_prompt_enhanced"] = true;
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
        `Cloudflare H3-Image API ${response.status}`,
        this.name,
      );
    }
    // The completed task can sit at `result` (docs sample) or one v4
    // envelope deeper — unwrap both, like the H3-Lite video provider.
    type Task = { image?: string; images?: string[] };
    const body = (await response.json()) as {
      success?: boolean;
      result?: { result?: Task; image?: string; images?: string[] };
    };
    const inner = body.result?.result ?? body.result;
    const url = inner?.image ?? inner?.images?.[0];
    if (body.success === false || !url) {
      throw new ImageGenerationError(
        "Cloudflare H3-Image returned no image (withheld by the content safety check, or task not completed)",
        this.name,
      );
    }
    const hosted = new URL(url);
    if (hosted.protocol !== "https:") {
      throw new ImageGenerationError(
        "Cloudflare H3-Image returned a non-https image URL",
        this.name,
      );
    }
    const download = await fetch(hosted.toString(), {
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!download.ok) {
      throw new ImageGenerationError(
        `Cloudflare H3-Image image download ${download.status}`,
        this.name,
      );
    }
    const contentType = download.headers.get("content-type")?.split(";")[0];
    if (contentType !== "image/jpeg" && contentType !== "image/png") {
      throw new ImageGenerationError(
        `Cloudflare H3-Image returned an unexpected content type: ${contentType ?? "none"}`,
        this.name,
      );
    }
    const bytes = new Uint8Array(await download.arrayBuffer());
    if (bytes.length === 0) {
      throw new ImageGenerationError(
        "Cloudflare H3-Image returned an empty image",
        this.name,
      );
    }
    return {
      bytes,
      contentType: contentType === "image/png" ? "image/png" : "image/jpeg",
    };
  }
}
