import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { MiniMaxH3ImageProvider } from "./minimax-h3-image.js";
import { MiniMaxImageProvider } from "./minimax-image.js";

// 6093264: HTTP 200 envelope 1002 has its own bounded retry budget.
it("retries generated RPM bursts on both image providers, then stops at the first other envelope", async () => {
  vi.useFakeTimers();
  vi.stubEnv("MINIMAX_API_KEY", "local-test-key");
  try {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("image-01", "h3"),
        fc.integer({ min: 0, max: 8 }),
        fc.array(fc.integer({ min: 1, max: 25 }), { maxLength: 4 }),
        fc.constantFrom(0, 1004, 2038, 2056),
        async (model, rpmCount, rateLimitSleeps, terminalCode) => {
          let count = 0;
          const image = Buffer.from([255, 216, 255, 217]).toString("base64");
          vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
              const code = count++ < rpmCount ? 1002 : terminalCode;
              return Response.json({
                base_resp: { status_code: code },
                data:
                  model === "h3"
                    ? [{ b64_json: image }]
                    : { image_base64: [image] },
              });
            }),
          );
          const options = { retrySleeps: [1, 1, 1], rateLimitSleeps };
          const provider =
            model === "h3"
              ? new MiniMaxH3ImageProvider(options)
              : new MiniMaxImageProvider(options);
          const outcome = provider
            .generate({ prompt: "A still frame", width: 1280, height: 720 })
            .then(
              (value) => ({ value }),
              (error: unknown) => ({ error }),
            );
          await vi.runAllTimersAsync();
          expect(count).toBe(Math.min(rpmCount, rateLimitSleeps.length) + 1);
          const expectedCode =
            rpmCount > rateLimitSleeps.length ? 1002 : terminalCode;
          if (expectedCode === 0) {
            expect(await outcome).toEqual({
              value: {
                bytes: Uint8Array.from(Buffer.from(image, "base64")),
                contentType: "image/jpeg",
              },
            });
          } else {
            expect(await outcome).toMatchObject({
              error: {
                message: expect.stringContaining(
                  `envelope error ${expectedCode}`,
                ),
              },
            });
          }
        },
      ),
      { seed: 6093264, numRuns: 120 },
    );
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  }
});
