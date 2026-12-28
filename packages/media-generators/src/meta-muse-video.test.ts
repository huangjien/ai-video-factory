import { afterEach, describe, expect, it, vi } from "vitest";
import { MetaMuseVideoProvider } from "./meta-muse-video.js";

const REQUEST = {
  prompt: "印象派笔触：雪橇沿冰坡高速下滑",
  width: 1920,
  height: 1080,
  durationSec: 6,
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("MetaMuseVideoProvider", () => {
  it("refuses to spend before MODEL_API_KEY exists", async () => {
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", request);
    const provider = new MetaMuseVideoProvider();
    await expect(provider.generate(REQUEST)).rejects.toThrow(/MODEL_API_KEY/);
    expect(request).not.toHaveBeenCalled();
  });

  it("creates the job with the docs payload, polls to completion, downloads the mp4", async () => {
    vi.stubEnv("MODEL_API_KEY", "test-key");
    const bytes = new Uint8Array([1, 0, 1, 0]);
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ id: "vid_1", status: "queued" }),
      )
      .mockResolvedValueOnce(
        Response.json({ id: "vid_1", status: "in_progress" }),
      )
      .mockResolvedValueOnce(
        Response.json({ id: "vid_1", status: "completed", seconds: "6" }),
      )
      .mockResolvedValueOnce(new Response(bytes, { status: 200 }));
    vi.stubGlobal("fetch", request);

    const provider = new MetaMuseVideoProvider({ pollIntervalMs: 1 });
    const result = await provider.generate({
      ...REQUEST,
      firstFrameImageUrl: "https://example.com/frame.jpg",
    });

    const [createEndpoint, createInit] = request.mock.calls[0]!;
    expect(createEndpoint).toBe("https://api.meta.ai/v1/videos");
    expect(createInit?.method).toBe("POST");
    const headers = createInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer test-key");
    const body = JSON.parse(createInit?.body as string) as Record<string, unknown>;
    expect(body.model).toBe("muse-video-2.0");
    expect(body.duration).toBe(6);
    expect(body.ratio).toBe("16:9");
    expect(body.reference_images).toEqual([
      { image_url: "https://example.com/frame.jpg" },
    ]);
    expect(String(body.prompt)).toContain(
      "Use @Image1 as the exact first frame",
    );
    expect(request.mock.calls[1]?.[0]).toBe(
      "https://api.meta.ai/v1/videos/vid_1",
    );
    expect(request.mock.calls[3]?.[0]).toBe(
      "https://api.meta.ai/v1/videos/vid_1/content",
    );
    expect(result).toEqual({ bytes, contentType: "video/mp4" });
  });

  it("surfaces failed jobs with the error code and retryability", async () => {
    vi.stubEnv("MODEL_API_KEY", "test-key");
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ id: "vid_2", status: "queued" }),
      )
      .mockResolvedValueOnce(
        Response.json({
          id: "vid_2",
          status: "failed",
          error: {
            code: "content_policy_violation",
            message: "blocked after generation",
            retryable: false,
          },
        }),
      );
    vi.stubGlobal("fetch", request);

    const provider = new MetaMuseVideoProvider({ pollIntervalMs: 1 });
    await expect(provider.generate(REQUEST)).rejects.toThrow(
      /content_policy_violation.*blocked after generation.*\(not retryable\)/s,
    );
  });
});
