import { defaultModel } from "@video/llm";
import {
  ImageGenerationError,
  type ImageProvider,
  type ImageRequest,
  type ImageResult,
} from "./image.js";

export class CloudflareFluxSchnellImageProvider implements ImageProvider {
  readonly name = "cloudflare-flux-schnell";
  readonly supportsReferences = false;

  async generate(req: ImageRequest): Promise<ImageResult> {
    if (req.referenceImages?.length) {
      throw new ImageGenerationError(
        "Cloudflare FLUX.1 Schnell cannot use reference images",
        this.name,
      );
    }
    const account = process.env["CLOUDFLARE_ACCOUNT_ID"];
    const token = process.env["CLOUDFLARE_API_TOKEN"];
    if (!account || !token) {
      throw new ImageGenerationError(
        "Cloudflare FLUX.1 Schnell requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN",
        this.name,
      );
    }
    const model = defaultModel("image", this.name);
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${model}`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prompt: req.prompt, steps: 4 }),
      signal: AbortSignal.timeout(90_000),
    });
    if (!response.ok) {
      throw new ImageGenerationError(
        `Cloudflare FLUX.1 Schnell API ${response.status}`,
        this.name,
      );
    }
    const contentType = response.headers.get("content-type")?.split(";")[0];
    if (contentType === "image/jpeg" || contentType === "image/png") {
      return {
        bytes: new Uint8Array(await response.arrayBuffer()),
        contentType,
      };
    }
    const body = (await response.json()) as {
      success?: boolean;
      result?: { image?: string };
    };
    const image = body.result?.image;
    if (body.success === false || !image) {
      throw new ImageGenerationError(
        "Cloudflare FLUX.1 Schnell returned no image",
        this.name,
      );
    }
    const bytes = Buffer.from(image, "base64");
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) {
      throw new ImageGenerationError(
        "Cloudflare FLUX.1 Schnell returned an invalid JPEG",
        this.name,
      );
    }
    return { bytes, contentType: "image/jpeg" };
  }
}
