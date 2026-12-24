/** Provider rate-limit cooldown registry.
 *
 * 2026-12-13 design (operator request): when a provider answers with a
 * rate-limit / quota error, remember WHEN that happened and refuse to
 * retry that provider for 10 minutes — unless the error itself names a
 * longer recovery window, in which case the window wins. The point is
 * to stop the grind observed on 2026-12-13: a quota-dead MiniMax kept
 * absorbing 20-second backoff sleeps for an hour while every caller
 * waited on it, when the correct move was to fail fast to the fallback
 * and stay away until the window passed.
 *
 * The registry survives process exits via a JSON state file, because
 * the CLI is a fresh process per `video make` / `video draft` run and
 * a cooldown that dies with the process would not survive the retry
 * loops the operators actually complain about. Writes are best-effort:
 * a read-only tmpdir degrades to memory-only, never fails a call.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** Never retry a rate-limited provider sooner than this. */
export const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;
/** A provider-advertised window longer than this is treated as garbage
 * (a misparsed date, a yearly reset counter) and clamped. */
export const MAX_HINT_MS = 24 * 60 * 60 * 1000;

export const COOLDOWN_FILE_ENV = "LLM_COOLDOWN_FILE";

function stateFile(): string {
  return (
    process.env[COOLDOWN_FILE_ENV] ??
    path.join(tmpdir(), "video-llm-cooldown.json")
  );
}

interface CooldownEntry {
  /** Epoch ms when the provider may be tried again. */
  until: number;
  /** Epoch ms of the failure that opened the window. */
  since: number;
}

type CooldownState = Record<string, CooldownEntry>;

const memory = new Map<string, CooldownEntry>();

function readState(): CooldownState {
  const state: CooldownState = {};
  try {
    const raw = readFileSync(stateFile(), "utf8");
    const parsed = JSON.parse(raw) as CooldownState;
    for (const [provider, entry] of Object.entries(parsed)) {
      if (
        entry !== null &&
        typeof entry === "object" &&
        typeof (entry as CooldownEntry).until === "number"
      ) {
        state[provider] = entry as CooldownEntry;
      }
    }
  } catch {
    // Missing / corrupt / unreadable file → memory only.
  }
  return state;
}

function writeState(state: CooldownState): void {
  try {
    writeFileSync(stateFile(), JSON.stringify(state), "utf8");
  } catch {
    // Best-effort persistence; memory still governs this process.
  }
}

function loadProvider(
  provider: string,
  state: CooldownState,
): CooldownEntry | undefined {
  return memory.get(provider) ?? state[provider];
}

/** True when the error is a rate-limit / quota refusal worth a cooldown:
 * HTTP 429/402/403, the envelope codes MiniMax rides inside HTTP 200
 * (1002 RPM window, 2056 quota), or any message/body text that names a
 * rate or usage limit. Deliberately broader than `isQuotaError` —
 * provider bodies phrase the same refusal many ways. */
export function isRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as {
    status?: unknown;
    message?: unknown;
    body_excerpt?: unknown;
  };
  if (typeof e.status === "number") {
    if (e.status === 429 || e.status === 402 || e.status === 403) return true;
  }
  const haystacks = [e.message, e.body_excerpt];
  for (const h of haystacks) {
    if (typeof h !== "string") continue;
    if (
      /429|rate.?limit|usage limit|quota|token.?plan|resource_exhausted|envelope 1002|status_code[":\s]+1002|status_code[":\s]+2056/i.test(
        h,
      )
    ) {
      return true;
    }
  }
  return false;
}

/** Pull a recovery window out of the error, in ms. Returns null when the
 * error names none. Understood shapes:
 *  - `Retry-After` header (delta-seconds or HTTP-date)
 *  - JSON fields: retry_after / retryAfter / reset / x-ratelimit-reset
 *  - prose: "try again in 5 minutes", "retry after 30s", "请于 60 秒后重试"
 * Units are seconds unless the text says minutes/ms; bare numbers inside
 * JSON bodies are read as seconds (the RFC and both providers agree). */
export function parseRetryHintMs(
  err: unknown,
  now = Date.now(),
): number | null {
  const e = err as {
    headers?: unknown;
    message?: unknown;
    body_excerpt?: unknown;
    retryAfterMs?: unknown;
  } | null;
  if (!e || typeof e !== "object") return null;
  // Callers that already parsed a header may hand the ms directly.
  if (typeof e.retryAfterMs === "number" && e.retryAfterMs > 0) {
    return Math.min(e.retryAfterMs, MAX_HINT_MS);
  }
  const headers = e.headers;
  if (headers && typeof headers === "object") {
    const record = headers as Record<string, unknown>;
    const ra = record["retry-after"] ?? record["Retry-After"];
    if (typeof ra === "string" && ra !== "") {
      const seconds = Number(ra);
      if (Number.isFinite(seconds) && seconds > 0) {
        return Math.min(seconds * 1000, MAX_HINT_MS);
      }
      const date = Date.parse(ra);
      if (!Number.isNaN(date) && date > now) {
        return Math.min(date - now, MAX_HINT_MS);
      }
    }
  }
  const text =
    typeof e.body_excerpt === "string" && e.body_excerpt !== ""
      ? e.body_excerpt
      : typeof e.message === "string"
        ? e.message
        : "";
  if (text === "") return null;
  const patterns: { re: RegExp; unit: "s" | "ms" | "min" }[] = [
    {
      re: /retry[-_ ]?after["':\s=]+(\d+(?:\.\d+)?)\s*(ms|milliseconds)/i,
      unit: "ms",
    },
    {
      re: /retry[-_ ]?after["':\s=]+(\d+(?:\.\d+)?)(\s*(m|min|minutes?))?/i,
      unit: "s",
    },
    {
      re: /try again in\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds|minutes?|m|min|s|sec|seconds?)/i,
      unit: "s",
    },
    { re: /请于\s*(\d+)\s*秒/, unit: "s" },
    { re: /(\d+)\s*秒(后|之后)(再|重试)/, unit: "s" },
    { re: /x-ratelimit-(?:reset|retry)["':\s=]+(\d+(?:\.\d+)?)/i, unit: "s" },
  ];
  for (const { re, unit } of patterns) {
    const m = text.match(re);
    if (!m) continue;
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0) continue;
    const token = (m[2] ?? "").toLowerCase();
    let ms: number;
    if (unit === "ms" || token === "ms" || token === "milliseconds") {
      ms = n;
    } else if (
      unit === "min" ||
      token === "m" ||
      token === "min" ||
      token === "minute" ||
      token === "minutes"
    ) {
      ms = n * 60_000;
    } else {
      ms = n * 1000;
    }
    if (ms <= 0) continue;
    return Math.min(ms, MAX_HINT_MS);
  }
  return null;
}

/** Open (or extend) the cooldown window for `provider`. Returns the epoch
 * ms until which the provider must not be retried. The window is the
 * provider-advertised hint when present and longer than the 10-minute
 * default, otherwise the default — a hint SHORTER than 10 minutes never
 * shortens the floor the operator asked for. */
export function noteRateLimited(
  provider: string,
  err?: unknown,
  now = Date.now(),
): number {
  const hint = parseRetryHintMs(err, now);
  const ms = Math.min(Math.max(DEFAULT_COOLDOWN_MS, hint ?? 0), MAX_HINT_MS);
  const until = now + ms;
  const previous = loadProvider(provider, readState());
  const effective = previous && previous.until > until ? previous.until : until;
  memory.set(provider, { until: effective, since: now });
  writeState({ ...readState(), [provider]: { until: effective, since: now } });
  return effective;
}

/** Milliseconds until `provider` may be retried again; 0 when clear.
 * Expired windows are dropped from the state file on read. */
export function cooldownRemainingMs(
  provider: string,
  now = Date.now(),
): number {
  const entry = loadProvider(provider, readState());
  if (entry === undefined) return 0;
  if (entry.until <= now) {
    if (memory.delete(provider)) writeState({ ...readState() });
    return 0;
  }
  return entry.until - now;
}

/** Clear the window after a success so a transient 429 does not keep a
 * healthy provider locked out for the full ten minutes. Both layers go:
 * the in-memory entry AND the persisted one — otherwise the next
 * `cooldownRemainingMs` read would reload the window from the file. */
export function resetRateLimit(provider: string): void {
  memory.delete(provider);
  const state = readState();
  if (provider in state) {
    delete state[provider];
    writeState(state);
  }
}

/** Test / operator escape hatch: forget every window. */
export function clearAllCooldowns(): void {
  memory.clear();
  try {
    writeFileSync(stateFile(), "{}", "utf8");
  } catch {
    // Memory is already clear; the stale file expires by `until`.
  }
}

/** The error thrown when a call is refused because the provider is still
 * inside its cooldown window. Non-transient by construction — a retry
 * milliseconds later hits the same window. */
export class CooldownActiveError extends Error {
  readonly provider: string;
  readonly remainingMs: number;
  constructor(provider: string, remainingMs: number) {
    super(
      `${provider} is rate-limited for another ${Math.ceil(remainingMs / 1000)}s (cooldown)`,
    );
    this.name = "CooldownActiveError";
    this.provider = provider;
    this.remainingMs = remainingMs;
  }
}
