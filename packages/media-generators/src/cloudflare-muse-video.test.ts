import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudflareMuseVideoProvider } from "./cloudflare-muse-video.js";

const REQUEST = {
  prompt: "印象派笔触：雪橇沿冰坡高速下滑",
  width: 1920,
  height: 1080,
  durationSec: 6,
};

const VIDEO_URL =
  "https://ai-gateway-outputs.0d37909e38d3e99c29fa2cd343ac421a.r2.cloudflarestorage.com/provider-outputs/01a2/7dde?X-Amz-Signature=abc";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function stubCredentials(): void {
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "test-account");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "test-token");
}

describe("CloudflareMuseVideoProvider", () => {
  it("runs the unified /ai/run route and downloads the R2 presigned mp4", async () => {
    stubCredentials();
    const bytes = new Uint8Array([1, 0, 1, 0]);
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          result: { state: "Completed", result: { video: VIDEO_URL } },
          success: true,
        }),
      )
      .mockResolvedValueOnce(new Response(bytes, { status: 200 }));
    vi.stubGlobal("fetch", request);

    const provider = new CloudflareMuseVideoProvider();
    const result = await provider.generate({
      ...REQUEST,
      referenceImageUrl: "https://example.com/still.jpg",
    });

    const [endpoint, init] = request.mock.calls[0]!;
    expect(endpoint).toBe(
      "https://api.cloudflare.com/client/v4/accounts/test-account/ai/run",
    );
    expect(init?.method).toBe("POST");
    const headers = init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer test-token");
    const body = JSON.parse(init?.body as string) as {
      model: string;
      input: Record<string, unknown>;
    };
    expect(body.model).toBe("meta/muse-video-2.0");
    expect(body.input.prompt).toContain("@Image1");
    expect(body.input.reference_images).toEqual([
      "https://example.com/still.jpg",
    ]);
    expect(body.input.duration).toBe(6);
    expect(body.input.ratio).toBe("16:9");
    expect(body.input.resolution).toBe("720p");
    expect(request.mock.calls[1]?.[0]).toBe(VIDEO_URL);
    expect(result).toEqual({ bytes, contentType: "video/mp4" });
  });

  it("drops a data: URI reference — the CF route only fetches https", async () => {
    stubCredentials();
    const bytes = new Uint8Array([1, 0, 1, 0]);
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          result: { state: "Completed", result: { video: VIDEO_URL } },
          success: true,
        }),
      )
      .mockResolvedValueOnce(new Response(bytes, { status: 200 }));
    vi.stubGlobal("fetch", request);

    const provider = new CloudflareMuseVideoProvider();
    await provider.generate({
      ...REQUEST,
      referenceImageUrl: "data:image/jpeg;base64,QUJD",
    });

    const [endpoint, init] = request.mock.calls[0]!;
    expect(endpoint).toBe(
      "https://api.cloudflare.com/client/v4/accounts/test-account/ai/run",
    );
    const body = JSON.parse(init?.body as string) as {
      model: string;
      input: { prompt: string; reference_images?: string[] };
    };
    expect(body.model).toBe("meta/muse-video-2.0");
    expect(body.input.reference_images).toBeUndefined();
    expect(body.input.prompt).not.toContain("@Image");
    expect(body.input.prompt).toContain(REQUEST.prompt);
  });

  it("rejects an incomplete task with the CF error detail", async () => {
    stubCredentials();
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json({
        success: false,
        errors: [{ message: "withheld by the safety check" }],
        result: { state: "Failed" },
      }),
    );
    vi.stubGlobal("fetch", request);

    const provider = new CloudflareMuseVideoProvider();
    await expect(provider.generate(REQUEST)).rejects.toThrow(
      /Failed.*withheld by the safety check/s,
    );
    expect(request).toHaveBeenCalledTimes(1);
  });
});
