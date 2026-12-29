import { sleep } from "@video/llm";
import type { VideoProvider, VideoRequest, VideoResult } from "./video.js";

export interface MetaMuseVideoProviderOptions {
  apiKey?: string | undefined;
  /** Poll cadence for the async job (default 10 000 ms — docs: a render
   *  usually takes one to four minutes). */
  pollIntervalMs?: number | undefined;
  /** Wall-clock cap covering create + poll + download (default 15 min). */
  timeoutMs?: number | undefined;
  /** Optional end-user id for Meta's safety attribution (≤64 chars).
   *  Self-built clips like ours don't need one. */
  safetyIdentifier?: string | undefined;
}

const MODEL_ID = "muse-video-2.0";
const API_BASE = "https://api.meta.ai/v1";

/** The concrete ratios the endpoint accepts (dev.meta.ai/docs/muse-video,
 *  read 2026-12-28). 720p is the only resolution: 16:9 → 1280x720,
 *  9:16 → 720x1280. Output is H.264 24 fps + AAC. */
const RATIOS = ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9"] as const;

const MIN_DURATION_SEC = 4;
const MAX_DURATION_SEC = 30;

/** Pick the concrete ratio closest to the requested frame shape.
 *  Same shape logic as minimax-h3-lite-video.ts `pickRatio`. */
function pickRatio(width: number, height: number): string {
  const target = width / height;
  let best: string = RATIOS[0];
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const ratio of RATIOS) {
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

function clampDuration(durationSec: number): number {
  const rounded = Math.round(durationSec);
  if (!Number.isFinite(rounded)) return MIN_DURATION_SEC;
  return Math.min(MAX_DURATION_SEC, Math.max(MIN_DURATION_SEC, rounded));
}

function remainingMs(deadline: number): number {
  return Math.max(1_000, deadline - Date.now());
}

interface MuseJob {
  id?: string;
  status?: string;
  error?: { code?: string; message?: string; retryable?: boolean };
}

/**
 * Meta Muse Video 2 — text/image-to-video with sound, Meta Model API
 * exclusive (NOT in the Cloudflare catalog; docs read 2026-12-28:
 * dev.meta.ai/docs/muse-video + api-reference/videos).
 *
 * Flow: POST /v1/videos → poll GET /v1/videos/{id} until completed →
 * GET /v1/videos/{id}/content. Clips run 4–30 s (whole seconds, default
 * 10), ratio 16:9 … 21:9 at 720p. First-frame and character/style
 * conditioning go through `reference_images` (up to 20): each entry is
 * named `@Image1`, `@Image2` … in prompt order — the docs require the
 * prompt to say what each image is for. Continuations (`previous_video`)
 * and video edits (`reference_videos`) are documented but not wired here
 * yet; the pipeline needs receipt-resume support before those pay off.
 *
 * Auth: `MODEL_API_KEY` (dev.meta.ai). This is the only consumer of that
 * key — same isolation pattern as MINIMAX_VIDEO_API_KEY.
 */
export class MetaMuseVideoProvider implements VideoProvider {
  readonly name: string = "meta-muse-video";
  readonly acceptsInlineReferences: boolean = true;

  constructor(private readonly options: MetaMuseVideoProviderOptions = {}) {}

  /** Prompt assembly shared with the Cloudflare subclass: tag lines (@Image1…)
   *  must accompany the images in order, per dev.meta.ai/docs/muse-video. */
  protected buildPromptAndRefs(req: VideoRequest): {
    prompt: string;
    refs: string[];
  } {
    const refs: string[] = [];
    let prompt = req.prompt;
    if (req.firstFrameImageUrl) {
      refs.push(req.firstFrameImageUrl);
      prompt += "\n\nUse @Image1 as the exact first frame of the clip.";
    }
    if (req.referenceImageUrl) {
      refs.push(req.referenceImageUrl);
      const tag = `@Image${refs.length}`;
      prompt += `\n${tag} is the character and style reference — keep its exact design in every frame.`;
    }
    return { prompt, refs };
  }

  async generate(req: VideoRequest): Promise<VideoResult> {
    const apiKey = this.options.apiKey ?? process.env["MODEL_API_KEY"];
    if (!apiKey) {
      throw new Error(
        "Meta Muse Video requires MODEL_API_KEY — create an API key on dev.meta.ai and store it in ~/.config/secrets/ai.env",
      );
    }
    const pollIntervalMs = this.options.pollIntervalMs ?? 10_000;
    const timeoutMs = this.options.timeoutMs ?? 15 * 60_000;
    const deadline = Date.now() + timeoutMs;

    const { prompt, refs } = this.buildPromptAndRefs(req);
    const referenceImages = refs.map((image_url) => ({ image_url }));

    const body: Record<string, unknown> = {
      model: MODEL_ID,
      prompt,
      duration: clampDuration(req.durationSec),
      ratio: pickRatio(req.width, req.height),
    };
    if (referenceImages.length > 0) body["reference_images"] = referenceImages;
    if (this.options.safetyIdentifier)
      body["safety_identifier"] = this.options.safetyIdentifier;

    const headers = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    };

    const create = await fetch(`${API_BASE}/videos`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(remainingMs(deadline)),
    });
    if (!create.ok) {
      throw new Error(
        `Meta Muse API ${create.status}: ${(await create.text()).slice(0, 300)}`,
      );
    }
    const created = (await create.json()) as MuseJob;
    const jobId = created.id;
    if (!jobId) throw new Error("Meta Muse create returned no job id");

    let job = created;
    while (job.status === "queued" || job.status === "in_progress") {
      if (Date.now() >= deadline) {
        throw new Error(
          `Meta Muse video ${jobId} did not finish within ${timeoutMs} ms`,
        );
      }
      await sleep(pollIntervalMs);
      const poll = await fetch(
        `${API_BASE}/videos/${encodeURIComponent(jobId)}`,
        {
          headers,
          signal: AbortSignal.timeout(remainingMs(deadline)),
        },
      );
      if (!poll.ok) {
        throw new Error(
          `Meta Muse poll ${poll.status}: ${(await poll.text()).slice(0, 300)}`,
        );
      }
      job = (await poll.json()) as MuseJob;
    }

    if (job.status !== "completed") {
      const err = job.error;
      const notRetryable = err?.retryable === false ? " (not retryable)" : "";
      throw new Error(
        `Meta Muse video ${jobId} failed: ${err?.code ?? "unknown"} — ${err?.message ?? "no message"}${notRetryable}`,
      );
    }

    const content = await fetch(
      `${API_BASE}/videos/${encodeURIComponent(jobId)}/content`,
      { headers, signal: AbortSignal.timeout(remainingMs(deadline)) },
    );
    if (!content.ok) {
      throw new Error(
        `Meta Muse download ${content.status}: ${(await content.text()).slice(0, 300)}`,
      );
    }
    return {
      bytes: new Uint8Array(await content.arrayBuffer()),
      contentType: "video/mp4",
    };
  }
}
