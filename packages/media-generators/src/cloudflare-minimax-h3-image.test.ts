import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudflareMinimaxH3ImageProvider } from "./cloudflare-minimax-h3-image.js";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

function stubFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response>,
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) =>
      handler(String(url), init),
    ),
  );
}

describe("CloudflareMinimaxH3ImageProvider — developers.cloudflare.com/ai/models/minimax/h3-image", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function withEnv(run: () => Promise<void>): () => Promise<void> {
    return async () => {
      vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acct");
      vi.stubEnv("CLOUDFLARE_API_TOKEN", "tok");
      try {
        await run();
      } finally {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
      }
    };
  }

  it(
    "posts {model, input} to /ai/run and downloads the hosted image",
    withEnv(async () => {
      expect.assertions(6);
      stubFetch(async (url, init) => {
        if (url.includes("/ai/run")) {
          expect(url).toBe(
            "https://api.cloudflare.com/client/v4/accounts/acct/ai/run",
          );
          expect(init?.headers).toMatchObject({
            Authorization: "Bearer tok",
          });
          expect(JSON.parse(String(init?.body))).toEqual({
            model: "minimax/h3-image",
            input: {
              prompt: "Park in May",
              size: "1920x1080",
              n: 1,
              output_format: "jpeg",
              disable_prompt_enhanced: true,
            },
          });
          return Response.json({
            state: "Completed",
            result: { image: "https://cdn.minimax.io/img/abc.jpg" },
          });
        }
        expect(url).toBe("https://cdn.minimax.io/img/abc.jpg");
        return new Response(JPEG, {
          headers: { "Content-Type": "image/jpeg" },
        });
      });
      const p = new CloudflareMinimaxH3ImageProvider();
      const result = await p.generate({
        prompt: "Park in May",
        width: 1920,
        height: 1080,
      });
      expect(result.bytes).toEqual(JPEG);
      expect(result.contentType).toBe("image/jpeg");
    }),
  );

  it(
    "omits disable_prompt_enhanced on edit calls — the gateway rejects it (image edits always use prompt enhancement)",
    withEnv(async () => {
      // 2026-12-12: every cast scene's Cloudflare fallback failed 400
      // invalid_input because the flag was sent unconditionally. The
      // gateway route enforces enhancement on edit calls.
      stubFetch(async (url, init) => {
        if (url.includes("/ai/run")) {
          const body = JSON.parse(String(init?.body));
          expect(body.input.disable_prompt_enhanced).toBeUndefined();
          expect(body.input.images).toHaveLength(1);
          return Response.json({
            state: "Completed",
            result: { image: "https://cdn.minimax.io/img/ref.jpg" },
          });
        }
        return new Response(JPEG, {
          headers: { "Content-Type": "image/jpeg" },
        });
      });
      const p = new CloudflareMinimaxH3ImageProvider();
      const result = await p.generate({
        prompt: "Chalmers at his desk",
        width: 1920,
        height: 1080,
        referenceImages: [{ base64: "AAAA", contentType: "image/jpeg" }],
      });
      expect(result.bytes).toEqual(JPEG);
    }),
  );

  it(
    "sends references as data URIs and caps them at 16",
    withEnv(async () => {
      expect.assertions(3);
      expect(new CloudflareMinimaxH3ImageProvider().supportsReferences).toBe(
        true,
      );
      stubFetch(async (url, init) => {
        if (url.includes("/ai/run")) {
          const input = JSON.parse(String(init?.body)).input as {
            images?: string[];
          };
          expect(input.images).toEqual([
            "data:image/jpeg;base64,YQ==",
            "data:image/png;base64,Yg==",
          ]);
          return Response.json({
            result: {
              result: { images: ["https://cdn.minimax.io/img/abc.jpg"] },
            },
          });
        }
        return new Response(JPEG, {
          headers: { "Content-Type": "image/jpeg" },
        });
      });
      await new CloudflareMinimaxH3ImageProvider().generate({
        prompt: "Two people",
        width: 1920,
        height: 1080,
        referenceImages: [
          { base64: "YQ==", contentType: "image/jpeg" },
          { base64: "Yg==", contentType: "image/png" },
        ],
      });
      expect(new CloudflareMinimaxH3ImageProvider().maxReferenceImages).toBe(
        16,
      );
    }),
  );

  it("fails loudly without Cloudflare credentials", async () => {
    delete process.env["CLOUDFLARE_ACCOUNT_ID"];
    delete process.env["CLOUDFLARE_API_TOKEN"];
    const p = new CloudflareMinimaxH3ImageProvider();
    await expect(
      p.generate({ prompt: "x", width: 1920, height: 1080 }),
    ).rejects.toThrow("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN");
  });

  it(
    "maps an HTTP error and a withheld image to ImageGenerationError",
    withEnv(async () => {
      stubFetch(async () => new Response("quota", { status: 429 }));
      const p = new CloudflareMinimaxH3ImageProvider();
      await expect(
        p.generate({ prompt: "x", width: 1920, height: 1080 }),
      ).rejects.toThrow("Cloudflare H3-Image API 429");
      stubFetch(async () =>
        Response.json({ state: "Completed", result: { images: [] } }),
      );
      await expect(
        p.generate({ prompt: "x", width: 1920, height: 1080 }),
      ).rejects.toThrow("returned no image");
    }),
  );
});
