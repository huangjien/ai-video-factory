import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearAllCooldowns,
  cooldownRemainingMs,
  CooldownActiveError,
  DEFAULT_COOLDOWN_MS,
  isRateLimitError,
  noteRateLimited,
  parseRetryHintMs,
  resetRateLimit,
  chatWithFallback,
  withRetry,
} from "./index.js";
import type { ChatRequest, ChatResponse, Provider } from "./provider.js";

const FILE_ENV = "LLM_COOLDOWN_FILE";
let fileCounter = 0;

/** Each test gets its own state file so cases never share windows. */
function isolateStateFile(): void {
  process.env[FILE_ENV] =
    `/tmp/llm-cooldown-test-${Date.now()}-${(fileCounter += 1)}.json`;
  clearAllCooldowns();
}

function rateLimitError(message: string): Error {
  return new Error(message);
}

const req: ChatRequest = { messages: [{ role: "user", content: "hi" }] };

function okProvider(name: string): Provider {
  return {
    name,
    async chat(): Promise<ChatResponse> {
      return {
        content: "ok",
        usage: { input: 1, output: 1 },
        telemetry: {
          requests: 1,
          streams: 0,
          headersTimeoutRetries: 0,
          reasoningTokens: 0,
          durationMs: 1,
        },
      };
    },
  };
}

function rateLimitedProvider(
  name: string,
  message = "429 rate limit exceeded",
): Provider {
  return {
    name,
    async chat(): Promise<ChatResponse> {
      throw rateLimitError(message);
    },
  };
}

beforeEach(() => isolateStateFile());
afterEach(() => clearAllCooldowns());

describe("parseRetryHintMs", () => {
  it("reads a Retry-After header in seconds", () => {
    const err = { headers: { "retry-after": "120" } };
    expect(parseRetryHintMs(err)).toBe(120_000);
  });

  it("reads a Retry-After HTTP-date", () => {
    const in90s = new Date(Date.now() + 90_000).toUTCString();
    const ms = parseRetryHintMs({ headers: { "Retry-After": in90s } });
    expect(ms).toBeGreaterThan(80_000);
    expect(ms).toBeLessThanOrEqual(90_000);
  });

  it("reads retry_after JSON fields", () => {
    expect(parseRetryHintMs({ message: '{"retry_after": 30}' })).toBe(30_000);
  });

  it("reads prose windows from providers", () => {
    expect(parseRetryHintMs({ message: "try again in 5 minutes" })).toBe(
      300_000,
    );
    expect(
      parseRetryHintMs({
        message: "Token Plan usage limit reached: 请于 60 秒后重试",
      }),
    ).toBe(60_000);
  });

  it("returns null when no window is named", () => {
    expect(parseRetryHintMs({ message: "quota exhausted" })).toBeNull();
    expect(parseRetryHintMs(null)).toBeNull();
  });

  it("clamps absurd hints to 24h", () => {
    expect(
      parseRetryHintMs({ message: '{"retry_after": 100000000}' }),
    ).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
  });
});

describe("noteRateLimited / cooldownRemainingMs", () => {
  it("applies the 10-minute floor when the error names no window", () => {
    const until = noteRateLimited("minimax", rateLimitError("429"));
    const remaining = until - Date.now();
    expect(remaining).toBeLessThanOrEqual(DEFAULT_COOLDOWN_MS);
    expect(remaining).toBeGreaterThan(DEFAULT_COOLDOWN_MS - 5_000);
    expect(cooldownRemainingMs("minimax")).toBeGreaterThan(
      DEFAULT_COOLDOWN_MS - 5_000,
    );
  });

  it("prefers a longer provider-advertised window over the floor", () => {
    noteRateLimited("minimax", rateLimitError("429: try again in 20 minutes"));
    expect(cooldownRemainingMs("minimax")).toBeGreaterThan(15 * 60_000);
  });

  it("never shortens the floor for a hint below 10 minutes", () => {
    noteRateLimited("minimax", rateLimitError('{"retry_after": 5}'));
    expect(cooldownRemainingMs("minimax")).toBeGreaterThan(9 * 60_000);
  });

  it("survives a fresh process via the state file", () => {
    noteRateLimited("minimax", rateLimitError("429"));
    const file = process.env[FILE_ENV];
    const persisted = readFileSync(file!, "utf8");
    // Simulate a new process: drop the in-memory map, restore the file
    // the previous process wrote.
    clearAllCooldowns();
    writeFileSync(file!, persisted, "utf8");
    expect(cooldownRemainingMs("minimax")).toBeGreaterThan(9 * 60_000);
  });

  it("expires the window and clears it after a success", () => {
    noteRateLimited("glm", rateLimitError("429"));
    resetRateLimit("glm");
    expect(cooldownRemainingMs("glm")).toBe(0);
  });

  it("isRateLimitError matches status, body, and envelope shapes", () => {
    expect(isRateLimitError({ status: 429 })).toBe(true);
    expect(
      isRateLimitError({ message: "MiniMax API 429: rate_limit_error" }),
    ).toBe(true);
    expect(
      isRateLimitError({ message: "Token Plan usage limit reached" }),
    ).toBe(true);
    expect(
      isRateLimitError({ message: "base_resp status_code 2056 quota" }),
    ).toBe(true);
    expect(isRateLimitError({ message: "invalid request" })).toBe(false);
  });
});

describe("withRetry provider cooldown", () => {
  it("stops the backoff loop on a rate-limit failure and opens the window", async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls += 1;
          throw rateLimitError("429 rate limit");
        },
        { provider: "minimax", sleeps: [1000, 2000] },
      ),
    ).rejects.toThrow(/429/);
    // Fast-fail: one attempt, not one attempt per sleep slot.
    expect(calls).toBe(1);
    expect(cooldownRemainingMs("minimax")).toBeGreaterThan(9 * 60_000);
  });

  it("throws CooldownActiveError without calling the provider inside the window", async () => {
    noteRateLimited("minimax", rateLimitError("429"));
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls += 1;
          return {} as unknown as Promise<string>;
        },
        { provider: "minimax" },
      ),
    ).rejects.toBeInstanceOf(CooldownActiveError);
    expect(calls).toBe(0);
  });

  it("does not engage the cooldown when no provider is named (legacy behavior)", async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls += 1;
          throw rateLimitError("429 rate limit");
        },
        { sleeps: [1, 1] },
      ),
    ).rejects.toThrow(/429/);
    expect(calls).toBe(3);
    expect(cooldownRemainingMs("untracked")).toBe(0);
  });
});

describe("chatWithFallback cooldown", () => {
  it("skips a cooling primary and serves from the fallback", async () => {
    noteRateLimited("minimax", rateLimitError("429"));
    const primary = rateLimitedProvider("minimax");
    const fallback = okProvider("glm");
    const result = await chatWithFallback(primary, fallback, req);
    expect(result.provider).toBe("glm");
    expect(result.failover).toBe(true);
  });

  it("throws CooldownActiveError when the primary cools with no fallback", async () => {
    noteRateLimited("minimax", rateLimitError("429"));
    const primary = rateLimitedProvider("minimax");
    await expect(chatWithFallback(primary, null, req)).rejects.toBeInstanceOf(
      CooldownActiveError,
    );
  });

  it("records the cooldown from the primary failure and fails over", async () => {
    const primary = rateLimitedProvider("minimax");
    const fallback = okProvider("glm");
    const result = await chatWithFallback(primary, fallback, req);
    expect(result.failover).toBe(true);
    // One attempt, not one per sleep slot: the window stops the grind.
    expect(cooldownRemainingMs("minimax")).toBeGreaterThan(9 * 60_000);
  });
});
