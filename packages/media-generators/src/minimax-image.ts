import { defaultModel } from "@video/llm";
import { retry, sleep } from "@video/shared";
import {
  ImageGenerationError,
  type ImageProvider,
  type ImageRequest,
  type ImageResult,
} from "./image.js";

export interface MiniMaxImageProviderOptions {
  apiHost?: string | undefined;
  defaultModel?: string | undefined;
  /** Override the default retry sleeps (default: [1000, 2000, 4000]). Tests use [1,1,1]. */
  retrySleeps?: number[] | undefined;
  /**
   * Backoff waits for envelope code 1002 (rate limit / RPM). The code
   * rides inside an HTTP 200 via `base_resp`, where the withRetry
   * classifier never sees it — the provider waits these out and re-sends
   * the same request within one retry attempt instead of failing the
   * scene. A rolling per-minute window clears in seconds; three 20 s
   * waits cover it. Tests use [1,1,1]. */
  rateLimitSleeps?: number[] | undefined;
  /**
   * Hard ceiling on a single in-flight HTTP request to the image
   * endpoint. The remote API has its own timeout semantics that
   * `fetch` does not enforce — without this, a hung TCP connection
   * stalls `video make` indefinitely (observed: a 12-minute hang on
   * a network blip). Default 120 s: tight enough that a dropped
   * connection is reported quickly, generous enough that a slow
   * generation finishes normally. A timed-out request is reported as
   * `ImageGenerationError` with `timeoutMs` on the error. */
  requestTimeoutMs?: number | undefined;
  /**
   * Let the server rewrite the prompt before generating (default false).
   *
   * Our prompt is a hand-specified six-part brief whose palette lock and
   * reserved overlay zone are the whole reason a video holds together, so
   * the default is false. The flag exists so the two modes can be compared
   * on the same scene instead of argued about — see `video prompts show
   * draft-image-prompt`.
   */
  promptOptimizer?: boolean | undefined;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

/** HTTP-200 envelope shape per the platform.minimax.io image-generation
 *  docs: quota/auth/rate-limit failures come back as `base_resp`
 *  (1004 auth, 2038 verification, 2056 quota, 1002 rate limit) with a
 *  200 status, so they are invisible to HTTP-level retry classifiers. */
type MiniMaxImageResponse = {
  data?: { image_base64?: string[] } | null;
  metadata?: { success_count?: number; failed_count?: number };
  base_resp?: { status_code?: number; status_msg?: string };
};

/** `prompt` is documented as max 1500 characters
 *  (platform.minimax.io/docs/api-reference/image-generation-t2i, read
 *  2026-10-17). Longest real prompt today is MAX_BRIEF_CHARS (700) plus the
 *  longest style suffix (333) = 1033, so this is headroom, not a live cap —
 *  but the cap is the API's, so the check is ours to make before the spend. */
const MAX_PROMPT_CHARS = 1500;

/** Width/height pairs the MiniMax image API supports via aspect_ratio.
 *  Values verified verbatim against the official `ImageGenerationReq`
 *  OpenAPI (platform.minimax.io/docs/api-reference/image-generation-t2i,
 *  read 2026-10-17) — the enum and every pixel pair match. Re-verify if
 *  MiniMax adds a ratio; `minimax-image.test.ts` pins the table. */
const ASPECT_RATIOS: { ratio: string; w: number; h: number }[] = [
  { ratio: "1:1", w: 1024, h: 1024 },
  { ratio: "16:9", w: 1280, h: 720 },
  { ratio: "4:3", w: 1152, h: 864 },
  { ratio: "3:2", w: 1248, h: 832 },
  { ratio: "2:3", w: 832, h: 1248 },
  { ratio: "3:4", w: 864, h: 1152 },
  { ratio: "9:16", w: 720, h: 1280 },
  { ratio: "21:9", w: 1344, h: 576 },
];

function closestAspectRatio(width: number, height: number): string {
  const target = width / height;
  let best = ASPECT_RATIOS[0] ?? { ratio: "1:1", w: 1024, h: 1024 };
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const ar of ASPECT_RATIOS) {
    const diff = Math.abs(ar.w / ar.h - target);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = ar;
    }
  }
  return best.ratio;
}

/** MiniMax image generation (platform.minimax.io context7-verified).
 * POST `${apiHost}/v1/image_generation` with `{model, prompt, aspect_ratio,
 * response_format: "base64"}`. Bearer `MINIMAX_API_KEY`. Response carries
 * base64-encoded JPEGs in `data.image_base64[]`. Bounded retry via @video/llm
 * (no 4xx retry). Credentials never persisted or logged. */
export class MiniMaxImageProvider implements ImageProvider {
  readonly name = "minimax-image";
  readonly supportsReferences = true;
  readonly maxReferenceImages = 1;
  private readonly apiHost: string;
  private readonly defaultModel: string;
  private readonly retrySleeps: number[];
  private readonly rateLimitSleeps: number[];
  private readonly requestTimeoutMs: number;
  private readonly promptOptimizer: boolean;

  constructor(opts: MiniMaxImageProviderOptions = {}) {
    this.apiHost =
      opts.apiHost ??
      process.env["MINIMAX_API_HOST"] ??
      "https://api.minimax.io";
    this.defaultModel = opts.defaultModel ?? defaultModel("image", "minimax");
    if (this.defaultModel !== "image-01")
      throw new Error("Only MiniMax image-01 is enabled for image generation");
    this.retrySleeps = opts.retrySleeps ?? [1000, 2000, 4000];
    this.rateLimitSleeps = opts.rateLimitSleeps ?? [20000, 20000, 20000];
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.promptOptimizer = opts.promptOptimizer ?? false;
  }

  async generate(req: ImageRequest): Promise<ImageResult> {
    const key = process.env["MINIMAX_API_KEY"];
    if (!key) {
      const err = new ImageGenerationError(
        "MINIMAX_API_KEY not set in environment",
        this.name,
      );
      throw err;
    }
    // Reject locally: the limit is documented, and a 400 from a paid
    // endpoint is a worse way to learn it than a local throw.
    if (req.prompt.length > MAX_PROMPT_CHARS) {
      throw new ImageGenerationError(
        `prompt is ${req.prompt.length} characters; the MiniMax image API accepts at most ${MAX_PROMPT_CHARS}`,
        this.name,
      );
    }
    const references = req.referenceImages ?? [];
    if (references.length > this.maxReferenceImages) {
      throw new ImageGenerationError(
        "MiniMax image-01 accepts only one character reference",
        this.name,
      );
    }
    const reference = references[0];
    const callApi = async (): Promise<MiniMaxImageResponse> => {
      // The remote API times out at the network's whim, and `fetch`
      // does not honour any default — the documented observed behavior
      // is a TCP-level hang that stalls the whole pipeline until a
      // parent process kills it. Race a deadline against the fetch
      // and abort the request if the API hasn't answered by then.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
      let res: Response;
      try {
        res = await fetch(`${this.apiHost}/v1/image_generation`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${key}`,
          },
          body: JSON.stringify({
            model: this.defaultModel,
            prompt: req.prompt,
            aspect_ratio: closestAspectRatio(req.width, req.height),
            response_format: "base64",
            n: 1,
            // Sent explicitly rather than omitted. The API default is
            // false today, but a brief this carefully composed must not
            // be silently rewritten because a server default moved.
            prompt_optimizer: this.promptOptimizer,
            ...(reference === undefined
              ? {}
              : {
                  subject_reference: [
                    {
                      type: "character",
                      image_file: `data:${reference.contentType};base64,${reference.base64}`,
                    },
                  ],
                }),
          }),
          signal: controller.signal,
        });
      } catch (err) {
        if ((err as { name?: string }).name === "AbortError") {
          const e = new ImageGenerationError(
            `MiniMax image request timed out after ${this.requestTimeoutMs}ms`,
            this.name,
          );
          (e as ImageGenerationError & { timeoutMs: number }).timeoutMs =
            this.requestTimeoutMs;
          throw e;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
      const text = await res.text();
      if (!res.ok) {
        const excerpt = text.slice(0, 200);
        const err = new ImageGenerationError(
          `MiniMax image API ${res.status}: ${excerpt.slice(0, 80)}`,
          this.name,
        );
        (err as ImageGenerationError & { status: number }).status = res.status;
        (err as ImageGenerationError & { body_excerpt: string }).body_excerpt =
          excerpt;
        throw err;
      }
      return JSON.parse(text) as MiniMaxImageResponse;
    };
    const data = await retry(
      async () => {
        let parsed = await callApi();
        // Envelope 1002 (rate limit / RPM) rides inside an HTTP 200, so
        // the retry classifier below never sees it. It is a rolling
        // per-minute window: sleep it out and re-send the same request
        // here rather than failing the scene (observed nightly when the
        // 8-wide scene pool bursts the cap).
        for (let i = 0; (parsed.base_resp?.status_code ?? 0) === 1002; i += 1) {
          const ms = this.rateLimitSleeps[i];
          if (ms === undefined) break;
          await sleep(ms);
          parsed = await callApi();
        }
        return parsed;
      },
      {
        // Timeout is the client's cap on a hung connection. The server
        // hasn't hung anything; we may legitimately retry the same
        // request later. Internal errors are also retried (they sometimes
        // resolve on a second attempt), only 4xx is not.
        isRetriable: (err) =>
          !/MiniMax image API (?:4\d\d|request timed out)/.test(String(err)),
        delaysMs: this.retrySleeps,
      },
    );
    // MiniMax reports quota/auth failures inside a 200 via base_resp
    // (envelope semantics per platform docs: 1004 auth, 2038 verification,
    // 2056 quota…). Surface them instead of returning "no image".
    const envelope = data.base_resp;
    if (envelope && (envelope.status_code ?? 0) !== 0) {
      throw new ImageGenerationError(
        `MiniMax image API envelope error ${envelope.status_code}: ${envelope.status_msg ?? "unknown"}`,
        this.name,
      );
    }
    const images = data.data?.image_base64 ?? [];
    const first = images[0];
    if (!first) {
      const blocked = (data.metadata?.failed_count ?? 0) > 0;
      throw new ImageGenerationError(
        blocked
          ? `no image generated — blocked by content safety (failed_count=${data.metadata?.failed_count})`
          : "no image in response",
        this.name,
      );
    }
    const bytes = Uint8Array.from(Buffer.from(first, "base64"));
    return { bytes, contentType: "image/jpeg" };
  }
}
