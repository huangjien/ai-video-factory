import type {
  ChatRequest,
  ChatResponse,
  Provider,
  ProviderTelemetry,
} from "./provider.js";
import { addTelemetry, emptyTelemetry } from "./provider.js";

/** Wait `ms` milliseconds. Used between retry attempts and for
 *  provider-side rate-limit windows (envelope 1002), which arrive
 *  inside HTTP 200 where `withRetry`'s classifier cannot see them.
 *  Inline executor form: the repo's TS lib target predates
 *  `Promise.withResolvers` (same pattern as withRetry below). */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Bounded retry policy per doc §62.1:
 * validation failures are NEVER retried; transient (network / 5xx / timeouts)
 * up to 3 attempts with backoff. The `isRetriable` predicate defaults to
 * "retry anything" — callers must opt OUT (e.g. 4xx). Exhaustion rethrows
 * the last error so callers see the underlying cause.
 *
 * `chatWithFallback` layers provider failover on top: the PRIMARY call gets
 * the bounded transient retry; once exhausted, fallback-eligible errors
 * (quota / rate-limit / missing API key / transient exhaustion) trigger ONE
 * attempt on the fallback provider, which receives the request WITHOUT the
 * `model` field so it uses its own default model. Non-eligible errors
 * (e.g. 400) surface immediately.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: {
    sleeps?: number[] | undefined;
    isRetriable?: ((err: unknown) => boolean) | undefined;
  } = {},
): Promise<T> {
  const sleeps = opts.sleeps ?? [1000, 2000, 4000];
  const isRetriable = opts.isRetriable ?? (() => true);
  let lastErr: unknown;
  // The requests the FAILED attempts burned. A discarded request is
  // still money and still wall-clock time, so it is carried into the
  // surviving response instead of vanishing with the error.
  let discarded = emptyTelemetry();
  for (let attempt = 0; attempt <= sleeps.length; attempt += 1) {
    try {
      const out = await fn();
      return mergeTelemetry(out, discarded);
    } catch (err) {
      lastErr = err;
      discarded = addTelemetry(discarded, errorTelemetry(err));
      if (!isRetriable(err)) {
        setErrorTelemetry(err, discarded);
        throw err;
      }
      if (attempt === sleeps.length) break;
      const ms = sleeps[attempt];
      if (ms === undefined) break;
      await new Promise((r) => setTimeout(r, ms));
    }
  }
  const finalErr =
    lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  // Hand the accumulated cost to whoever handles the failure (the
  // failover path) — the error is the only carrier left.
  setErrorTelemetry(finalErr, discarded);
  throw finalErr;
}

/** Put the accumulated cost on the error. The sum already contains
 *  this attempt's own telemetry, so nothing is counted twice. */
function setErrorTelemetry(err: unknown, total: ProviderTelemetry): void {
  if (err === null || typeof err !== "object") return;
  (err as { telemetry?: ProviderTelemetry }).telemetry = total;
}

/** The telemetry a failed attempt attached to its error, if any. */
function errorTelemetry(err: unknown): ProviderTelemetry | undefined {
  if (err === null || typeof err !== "object") return undefined;
  const t = (err as { telemetry?: ProviderTelemetry }).telemetry;
  return t === undefined ? undefined : t;
}

/** Fold the cost of discarded attempts into the surviving result.
 *  A result with no telemetry of its own stays untouched — mock
 *  providers must not grow a field they never had. */
function mergeTelemetry<T>(value: T, discarded: ProviderTelemetry): T {
  if (
    discarded.requests === 0 &&
    discarded.streams === 0 &&
    discarded.headersTimeoutRetries === 0 &&
    discarded.durationMs === 0
  ) {
    return value;
  }
  if (value === null || typeof value !== "object") return value;
  const own = (value as { telemetry?: ProviderTelemetry }).telemetry;
  const merged = addTelemetry(discarded, own);
  return { ...(value as object), telemetry: merged } as T;
}

/** True for transient failures a bounded retry can fix: network errors,
 * HTTP 5xx, and timeout/abort errors. 4xx client errors are NEVER
 * transient (a 400 will not get better by trying again). */
export function isTransientError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { status?: unknown; name?: unknown; message?: unknown };
  if (typeof e.status === "number") return e.status >= 500;
  const name = typeof e.name === "string" ? e.name.toLowerCase() : "";
  if (name === "aborterror" || name === "timeouterror") return true;
  const msg = typeof e.message === "string" ? e.message.toLowerCase() : "";
  return (
    msg.includes("fetch failed") ||
    msg.includes("network") ||
    msg.includes("econnreset") ||
    msg.includes("econnrefused") ||
    msg.includes("enotfound") ||
    msg.includes("etimedout") ||
    msg.includes("socket hang up") ||
    msg.includes("timeout") ||
    msg.includes("abort")
  );
}

/** True when the primary provider cannot serve the request at all and the
 * fallback should get a shot: quota / rate-limit / balance exhaustion,
 * a missing API key on the primary, or transient errors after the retry
 * budget is exhausted. 4xx client errors (e.g. 400 invalid input) are NOT
 * fallback-eligible — they surface immediately. */
export function isFallbackEligible(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { status?: unknown; provider?: unknown; message?: unknown };
  if (typeof e.status === "number") {
    if (e.status === 429 || e.status === 402 || e.status === 403) {
      return true;
    }
  }
  const body = (e as { body_excerpt?: unknown }).body_excerpt;
  if (typeof body === "string") {
    const lower = body.toLowerCase();
    if (
      lower.includes("insufficient") ||
      lower.includes("quota") ||
      lower.includes("balance") ||
      lower.includes("rate_limit") ||
      lower.includes("rate limit") ||
      lower.includes("exhausted")
    ) {
      return true;
    }
  }
  const msg = typeof e.message === "string" ? e.message.toLowerCase() : "";
  if (
    msg.includes("insufficient") ||
    msg.includes("quota") ||
    msg.includes("rate limit") ||
    // Providers throw Error("<NAME>_API_KEY not set in environment")
    // with no status when the key is missing — the fallback may have one.
    msg.includes("api_key not set")
  ) {
    return true;
  }
  return isTransientError(err);
}

/** Try `primary.chat(req)` with a bounded transient retry (network / 5xx /
 * timeout — never 4xx), then consult the fallback ONCE for fallback-eligible
 * errors (quota / rate-limit / missing API key / exhausted transients).
 * The returned object carries the name of the provider that actually served
 * the request so callers can log it.
 *
 * The fallback receives the request WITHOUT the `model` field so it uses
 * its own provider default — a primary-specific model id (e.g.
 * "MiniMax-M3") would be rejected as unknown by the fallback provider.
 * If the fallback also fails, its error propagates. Non-eligible errors
 * (e.g. 400 invalid input) on the primary surface immediately. */
export async function chatWithFallback(
  primary: Provider,
  fallback: Provider | null,
  req: ChatRequest,
  opts: { sleeps?: number[] | undefined } = {},
): Promise<{
  provider: string;
  response: ChatResponse;
  /** True when the primary could not serve the request and the fallback
   *  did — the run record says so, because a failover also explains a
   *  long call (the primary burned its retry budget first). */
  failover: boolean;
}> {
  try {
    const response = await withRetry(() => primary.chat(req), {
      sleeps: opts.sleeps,
      isRetriable: isTransientError,
    });
    return { provider: primary.name, response, failover: false };
  } catch (err) {
    if (!fallback || !isFallbackEligible(err)) throw err;
    // Strip `model`: the fallback must use its own default model.
    // Everything else rides along — including `thinking` and the two
    // bounds. Dropping `thinking` here would silently re-enable the
    // reasoning the caller asked to turn off, on the one call where
    // nobody is watching the tokens.
    const fallbackReq: ChatRequest = {
      messages: req.messages,
      ...(req.temperature !== undefined
        ? { temperature: req.temperature }
        : {}),
      ...(req.response_format ? { response_format: req.response_format } : {}),
      ...(req.thinking !== undefined ? { thinking: req.thinking } : {}),
      ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
    };
    const response = await fallback.chat(fallbackReq);
    // The primary's discarded requests are part of this call's cost:
    // the caller paid for them in time and in tokens.
    const discarded = errorTelemetry(err);
    const merged =
      discarded === undefined
        ? response
        : ({
            ...response,
            telemetry: addTelemetry(discarded, response.telemetry),
          } satisfies typeof response);
    return { provider: fallback.name, response: merged, failover: true };
  }
}

/** Match provider quota and rate-limit messages. */
export function isQuotaError(message: string | null | undefined): boolean {
  if (!message) return false;
  return /429|rate.?limit|usage limit|quota|resource_exhausted/i.test(message);
}
