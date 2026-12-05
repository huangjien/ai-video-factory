import { defaultModel } from "@video/llm";
import { MiniMaxH3LiteVideoProvider } from "./minimax-h3-lite-video.js";
import type { VideoRequest, VideoResult } from "./video.js";

/** Cloudflare's unified /ai/run returns the completed MiniMax task. */
export class CloudflareH3LiteVideoProvider extends MiniMaxH3LiteVideoProvider {
  override readonly name = "cloudflare-h3-lite-video";
  protected override readonly label = "Cloudflare H3-Lite";

  constructor(
    private readonly gatewayModel = defaultModel("video", "cloudflare-h3-lite"),
  ) {
    super();
  }

  override get supportsLastFrame(): boolean {
    return true;
  }

  override async generate(
    req: VideoRequest,
    task: {
      id?: string;
      downloadUrl?: string;
      onSubmitted?: (id: string, downloadUrl?: string) => Promise<void>;
    } = {},
  ): Promise<VideoResult> {
    let url = task.downloadUrl;
    if (!url) {
      if (task.id)
        throw new Error("Cloudflare H3-Lite receipt has no download URL");
      const account = process.env["CLOUDFLARE_ACCOUNT_ID"];
      const token = process.env["CLOUDFLARE_API_TOKEN"];
      if (!account || !token) {
        throw new Error(
          "Cloudflare H3-Lite requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN",
        );
      }
      const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run`;
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this.gatewayModel,
          input: this.buildInput(req),
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        throw new Error(
          `Cloudflare H3-Lite API ${response.status}: ${(await response.text()).slice(0, 300)}`,
        );
      }
      type Task = { id?: string; status?: string; content?: { url?: string } };
      const body = (await response.json()) as {
        result?: { result?: { task?: Task }; task?: Task };
        task?: Task;
      };
      const completed =
        body.result?.result?.task ?? body.result?.task ?? body.task;
      url = completed?.content?.url;
      if (completed?.status !== "succeeded" || !completed.id || !url) {
        throw new Error(
          `Cloudflare H3-Lite did not return a completed video (status: ${completed?.status ?? "unknown"})`,
        );
      }
      await task.onSubmitted?.(completed.id, url);
    }
    const download = new URL(url);
    if (
      download.protocol !== "https:" ||
      download.hostname !== "video-product.cdn.minimax.io"
    ) {
      throw new Error("Unexpected Cloudflare H3-Lite download URL");
    }
    return { bytes: await this.download(url), contentType: "video/mp4" };
  }
}
