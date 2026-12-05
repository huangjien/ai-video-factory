import { ImageGenerationError } from "./image.js";
import type { VideoProvider, VideoRequest, VideoResult } from "./video.js";
import { defaultModel } from "@video/llm";

export interface MiniMaxH3LiteVideoProviderOptions {
  apiHost?: string | undefined;
  defaultModel?: string | undefined;
  /** How often to poll the task endpoint (default 5000 ms). Tests override to 1 ms. */
  pollIntervalMs?: number | undefined;
  /** Maximum total time to wait for a terminal task status (default 10 minutes). */
  timeoutMs?: number | undefined;
}

/** H3-Lite accepts 4-15s. Clamped, not rejected: the caller asks for a
 *  clip length, the model has one window. */
const MIN_DURATION_SEC = 4;
const MAX_DURATION_SEC = 15;

/** The prompt limit the v2 endpoint enforces per `text` item
 *  (platform.minimax.io/docs/api-reference/video-generation-v2-create,
 *  read 2026-11-29). Over-long text is a 400 we can avoid locally. */
const MAX_PROMPT_CHARS = 7000;

/** The concrete ratios the endpoint accepts. "adaptive" is not among them
 *  for text-to-video — the request needs a real ratio. */
const CONCRETE_RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;

/** Pick the concrete ratio closest to the requested frame shape. */
function pickRatio(width: number, height: number): string {
  const target = width / height;
  let best: string = CONCRETE_RATIOS[0];
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const ratio of CONCRETE_RATIOS) {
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

/** H3-Lite serves 480P and 768P only — 2K is not supported. */
function pickResolution(height: number): "480P" | "768P" {
  return height >= 720 ? "768P" : "480P";
}

function clampDuration(durationSec: number): number {
  const rounded = Math.round(durationSec);
  if (!Number.isFinite(rounded)) return MIN_DURATION_SEC;
  return Math.min(MAX_DURATION_SEC, Math.max(MIN_DURATION_SEC, rounded));
}

interface V2ContentItem {
  type: "text" | "image_url";
  text?: string;
  image_url?: { url: string };
  role?: string;
}

/**
 * MiniMax-H3-Lite video generation — the ONLY provider in this repo that
 * may spend the account balance.
 *
 * It reads `MINIMAX_VIDEO_API_KEY` (a pay-as-you-go key) and never
 * `MINIMAX_API_KEY` (the M Plan subscription key, which is what every
 * other MiniMax call — chat, image, speech, search — uses). Keeping the
 * balance-charging credential in its own variable is what confines the
 * recharged money to H3-Lite: no other code path can reach it.
 *
 * API flow (platform.minimax.io/docs/api-reference/video-generation-v2-create
 * + video-generation-v2-query, read 2026-11-29):
 *   1) POST /v2/video_generation            → { task_id }
 *   2) GET  /v2/query/video_generation/{id} → { task: { status, content.url } }
 *   3) GET  the signed content.url          → the mp4 bytes
 */
export class MiniMaxH3LiteVideoProvider implements VideoProvider {
  readonly name: string = "minimax-h3-lite-video";
  /** Model family label for error messages. `MiniMaxH3VideoProvider`
   *  (the flagship) subclasses this class and swaps the label, so every
   *  inherited error path names the right model. */
  protected readonly label: string = "MiniMax H3-Lite";
  private readonly apiHost: string;
  private readonly model: string;
  private readonly pollIntervalMs: number;
  protected readonly timeoutMs: number;

  get supportsLastFrame(): boolean {
    // Models documented for first/last-frame input on /v2/video_generation.
    return /^MiniMax-H3(?:-(?:Highspeed|Lite|Max|Max-Turbo|MG|NC))?$/.test(
      this.model,
    );
  }

  constructor(opts: MiniMaxH3LiteVideoProviderOptions = {}) {
    this.apiHost =
      opts.apiHost ??
      process.env["MINIMAX_API_HOST"] ??
      "https://api.minimax.io";
    this.model = opts.defaultModel ?? defaultModel("video", "minimax-h3-lite");
    this.pollIntervalMs = opts.pollIntervalMs ?? 5000;
    this.timeoutMs = opts.timeoutMs ?? 10 * 60 * 1000;
  }

  /** The balance-charging key. Deliberately NOT MINIMAX_API_KEY: the
   *  subscription key is the one every other MiniMax call uses, and
   *  letting video fall back to it would make a missing video key
   *  silently spend plan quota instead of failing loudly. */
  private get apiKey(): string {
    const key = process.env["MINIMAX_VIDEO_API_KEY"];
    if (!key) {
      throw new ImageGenerationError(
        `MINIMAX_VIDEO_API_KEY not set in environment — the pay-as-you-go key that pays for ${this.label} video`,
        this.name,
      );
    }
    return key;
  }

  private buildContent(req: VideoRequest): V2ContentItem[] {
    const content: V2ContentItem[] = [{ type: "text", text: req.prompt }];
    if (req.firstFrameImageUrl !== undefined) {
      content.push({
        type: "image_url",
        image_url: { url: req.firstFrameImageUrl },
        role: "first_frame",
      });
    }
    if (this.supportsLastFrame && req.lastFrameImageUrl !== undefined) {
      content.push({
        type: "image_url",
        image_url: { url: req.lastFrameImageUrl },
        role: "last_frame",
      });
    }
    if (req.referenceImageUrl !== undefined) {
      // H3's character-consistency role: the model keeps the referenced
      // people/set across the clip (2026-12-03 experiment).
      content.push({
        type: "image_url",
        image_url: { url: req.referenceImageUrl },
        role: "reference_image",
      });
    }
    return content;
  }

  protected buildInput(req: VideoRequest) {
    if (req.prompt.length > MAX_PROMPT_CHARS) {
      throw new ImageGenerationError(
        `prompt is ${req.prompt.length} characters; ${this.label} accepts at most ${MAX_PROMPT_CHARS}`,
        this.name,
      );
    }
    const content = this.buildContent(req);
    const hasEndpoint = content.some(
      ({ role }) => role === "first_frame" || role === "last_frame",
    );
    return {
      content,
      resolution: pickResolution(req.height),
      duration: clampDuration(req.durationSec),
      // With an endpoint frame the API derives the ratio from the image.
      // Text-to-video requires a concrete ratio.
      // A reference image alone does NOT pin the ratio either (the
      // 2026-12-03 reference probe used a concrete 16:9).
      ratio: hasEndpoint ? "adaptive" : pickRatio(req.width, req.height),
    };
  }

  private async createTask(req: VideoRequest): Promise<string> {
    const body = { model: this.model, ...this.buildInput(req) };
    const res = await fetch(`${this.apiHost}/v2/video_generation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      const excerpt = text.slice(0, 200);
      const err = new ImageGenerationError(
        `MiniMax ${this.label} video API ${res.status}: ${excerpt.slice(0, 120)}`,
        this.name,
      );
      (err as ImageGenerationError & { status: number }).status = res.status;
      (err as ImageGenerationError & { body_excerpt: string }).body_excerpt =
        excerpt;
      throw err;
    }
    const parsed = JSON.parse(text) as { task_id?: string };
    if (!parsed.task_id) {
      throw new ImageGenerationError(
        `MiniMax ${this.label} video API did not return task_id`,
        this.name,
      );
    }
    return parsed.task_id;
  }

  private async pollUntilDone(taskId: string): Promise<string> {
    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      const res = await fetch(
        `${this.apiHost}/v2/query/video_generation/${encodeURIComponent(taskId)}`,
        { headers: { Authorization: `Bearer ${this.apiKey}` } },
      );
      const text = await res.text();
      if (!res.ok) {
        throw new ImageGenerationError(
          `MiniMax ${this.label} video query ${res.status}: ${text.slice(0, 120)}`,
          this.name,
        );
      }
      const parsed = JSON.parse(text) as {
        task?: {
          status?: string;
          content?: { url?: string };
          error?: { code?: string; message?: string };
        };
      };
      const task = parsed.task;
      const status = task?.status;
      if (status === "succeeded") {
        const url = task?.content?.url;
        if (!url) {
          throw new ImageGenerationError(
            `MiniMax ${this.label} video task succeeded without a content url`,
            this.name,
          );
        }
        return url;
      }
      if (status === "failed" || status === "cancelled") {
        const reason = task?.error?.message ?? status;
        throw new ImageGenerationError(
          `MiniMax ${this.label} video generation ${status}: ${reason}`,
          this.name,
        );
      }
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
    }
    throw new ImageGenerationError(
      `MiniMax ${this.label} video generation timed out after ${this.timeoutMs}ms`,
      this.name,
    );
  }

  protected async download(url: string): Promise<Uint8Array> {
    // content.url is a signed CDN link — no Authorization header, and it
    // expires, so it is fetched immediately after the task succeeds.
    const res = await fetch(url);
    if (!res.ok) {
      throw new ImageGenerationError(
        `${this.label} video download ${res.status}`,
        this.name,
      );
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async generate(
    req: VideoRequest,
    task: { id?: string; onSubmitted?: (id: string) => Promise<void> } = {},
  ): Promise<VideoResult> {
    const taskId = task.id ?? (await this.createTask(req));
    if (!task.id) await task.onSubmitted?.(taskId);
    const url = await this.pollUntilDone(taskId);
    const bytes = await this.download(url);
    return { bytes, contentType: "video/mp4" };
  }
}
