import * as fc from "fast-check";
import { expect, it, vi } from "vitest";
import { GLMProvider } from "./glm.js";
import { MiniMaxProvider } from "./minimax.js";

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock("./http.js", () => ({ llmFetch: fetchMock }));

it("uses abort signals for generated GLM and MiniMax non-streaming requests", async () => {
  vi.stubEnv("GLM_API_KEY", "test-key");
  vi.stubEnv("MINIMAX_API_KEY", "test-key");
  try {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ minLength: 1 }),
        fc.boolean(),
        async (question, glm) => {
          fetchMock.mockReset();
          fetchMock.mockImplementation(async (_url, init) => {
            expect(init?.signal).toBeInstanceOf(AbortSignal);
            expect(init?.signal?.aborted).toBe(false);
            expect(init).not.toHaveProperty("dispatcher");
            expect(JSON.parse(String(init?.body)).messages).toEqual([
              { role: "user", content: question },
            ]);
            return Response.json({
              choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 1, completion_tokens: 1 },
            });
          });
          const provider = glm
            ? new GLMProvider({ baseUrl: "https://glm.invalid" })
            : new MiniMaxProvider({ apiHost: "https://minimax.invalid" });
          expect(
            (
              await provider.chat({
                messages: [{ role: "user", content: question }],
              })
            ).content,
          ).toBe("ok");
          expect(fetchMock).toHaveBeenCalledTimes(1);
        },
      ),
      { numRuns: 45 },
    );
  } finally {
    fetchMock.mockReset();
    vi.unstubAllEnvs();
  }
});
