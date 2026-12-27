/** Bounded retry with linear backoff for non-LLM I/O (uploads, image
 *  APIs, search). Same loop semantics as `@video/llm`'s `withRetry`
 *  minus the provider telemetry and cooldown machinery, which no
 *  non-LLM caller opts into: validation failures are never retried
 *  (opt out via `isRetriable`), exhaustion rethrows the last error so
 *  callers see the underlying cause.
 *
 *  This is deliberately a second, smaller implementation rather than
 *  an option flag on the LLM one: the LLM version carries discarded-
 *  attempt cost into results and errors — a contract only provider
 *  responses honor. */

const DEFAULT_DELAYS_MS = [1000, 2000, 4000];

/** Wait `ms` milliseconds. For rate-limit windows that arrive as
 *  429 headers or provider-side retry hints, not for test fake timers. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface RetryOptions {
  /** Milliseconds to wait before each retry attempt. The call runs at
   *  most `delaysMs.length + 1` times. */
  delaysMs?: readonly number[] | undefined;
  /** Return false to rethrow immediately (e.g. 4xx responses). */
  isRetriable?: (err: unknown) => boolean;
  /** Test seam; defaults to `setTimeout`. */
  sleepFn?: (ms: number) => Promise<void>;
}

export async function retry<T>(
  fn: () => Promise<T>,
  opts: RetryOptions = {},
): Promise<T> {
  const delaysMs = opts.delaysMs ?? DEFAULT_DELAYS_MS;
  const isRetriable = opts.isRetriable ?? (() => true);
  const sleepFn = opts.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let lastErr: unknown;
  for (let attempt = 0; attempt <= delaysMs.length; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isRetriable(err)) throw err;
      if (attempt === delaysMs.length) break;
      const ms = delaysMs[attempt];
      if (ms === undefined) break;
      await sleepFn(ms);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}
