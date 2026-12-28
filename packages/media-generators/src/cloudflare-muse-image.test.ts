import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CloudflareMuseImageProvider,
  clampMuseSize,
} from "./cloudflare-muse-image.js";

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

describe("CloudflareMuseImageProvider — developers.cloudflare.com/ai/models/meta/muse-image-2.0", () => {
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
            model: "meta/muse-image-2.0",
            input: {
              prompt: "Park in May",
              size: "1920x1080",
              n: 1,
              output_format: "jpeg",
            },
          });
          return Response.json({
            result: { image: "https://cdn.meta.ai/img/abc.jpg" },
          });
        }
        expect(url).toBe("https://cdn.meta.ai/img/abc.jpg");
        return new Response(JPEG, {
          headers: { "Content-Type": "image/jpeg" },
        });
      });
      const p = new CloudflareMuseImageProvider();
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
    "sends references as data URIs and decodes a data-URI answer",
    withEnv(async () => {
      expect.assertions(3);
      stubFetch(async (url, init) => {
        expect(url).toContain("/ai/run");
        const body = JSON.parse(String(init?.body)) as {
          input: { images?: string[] };
        };
        expect(body.input.images).toEqual(["data:image/jpeg;base64,FFD8FFD9"]);
        return Response.json({
          result: {
            images: [
              `data:image/jpeg;base64,${Buffer.from(JPEG).toString("base64")}`,
            ],
          },
        });
      });
      const p = new CloudflareMuseImageProvider();
      const result = await p.generate({
        prompt: "reuse @Image1's likeness for the boy at the window",
        width: 1080,
        height: 1920,
        referenceImages: [{ base64: "FFD8FFD9", contentType: "image/jpeg" }],
      });
      expect(result.bytes).toEqual(JPEG);
    }),
  );

  it(
    "rejects missing credentials and non-https answers",
    withEnv(async () => {
      vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
      const p = new CloudflareMuseImageProvider();
      await expect(
        p.generate({ prompt: "x", width: 100, height: 100 }),
      ).rejects.toThrow("requires CLOUDFLARE_ACCOUNT_ID");

      vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acct");
      stubFetch(async () =>
        Response.json({ result: { image: "http://cdn/img.jpg" } }),
      );
      await expect(
        p.generate({ prompt: "x", width: 100, height: 100 }),
      ).rejects.toThrow("neither an https URL nor a data URI");
    }),
  );

  it("clamps sizes into Muse's 262,144–4,608,000 px window", () => {
    // Inside the window: identity.
    expect(clampMuseSize(1080, 1920)).toEqual({ width: 1080, height: 1920 });
    // A 4K poster ask is clamped down to the ceiling, aspect kept.
    const clamped = clampMuseSize(4096, 4096);
    expect(clamped.width * clamped.height).toBeLessThanOrEqual(4_608_000);
    expect(clamped.width).toBe(clamped.height);
    // Below the floor: scaled up.
    const grown = clampMuseSize(256, 256);
    expect(grown.width * grown.height).toBeGreaterThanOrEqual(262_144);
  });
});
