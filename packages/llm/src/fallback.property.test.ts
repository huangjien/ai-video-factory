import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { chatWithFallback } from "./retry.js";
import type { ChatRequest } from "./provider.js";

const response = { content: "ok", usage: { input: 1, output: 1 } };

// caf339c, f3833ba: retries are bounded, and a fallback uses its own model.
it("dispatches transient, quota, and permanent failures with the right retry and fallback budget", async () => {
  vi.useFakeTimers();
  try {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(400, 402, 403, 429, 500, 502, 503),
        fc.array(fc.integer({ min: 1, max: 30 }), { maxLength: 4 }),
        fc.constantFrom("disabled" as const, "enabled" as const),
        fc.integer({ min: 64, max: 4096 }),
        fc.integer({ min: 1000, max: 10000 }),
        async (status, sleeps, thinking, maxTokens, timeoutMs) => {
          const failure = Object.assign(new Error("provider failed"), {
            status,
          });
          const primary = {
            name: "primary",
            chat: vi.fn().mockRejectedValue(failure),
          };
          const fallback = {
            name: "backup",
            chat: vi.fn().mockResolvedValue(response),
          };
          const request: ChatRequest = {
            model: "primary-only-model",
            messages: [{ role: "user", content: "test" }],
            thinking,
            maxTokens,
            timeoutMs,
          };
          const done = chatWithFallback(primary, fallback, request, {
            sleeps,
          }).then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          );
          await vi.runAllTimersAsync();
          expect(primary.chat).toHaveBeenCalledTimes(
            status >= 500 ? sleeps.length + 1 : 1,
          );
          if (status === 400) {
            expect(await done).toEqual({ error: failure });
            expect(fallback.chat).not.toHaveBeenCalled();
          } else {
            expect(await done).toMatchObject({
              value: { provider: "backup", failover: true },
            });
            expect(fallback.chat).toHaveBeenCalledExactlyOnceWith({
              messages: request.messages,
              thinking,
              maxTokens,
              timeoutMs,
            });
          }
        },
      ),
      { seed: 93871, numRuns: 110 },
    );
  } finally {
    vi.useRealTimers();
  }
});
