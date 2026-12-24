import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudflareH3LiteVideoProvider } from "./cloudflare-h3-lite-video.js";
import { ImageGenerationError } from "./image.js";

const DOWNLOAD_URL = "https://video-product.cdn.minimax.io/signed/clip.mp4";

const REQUEST = {
  prompt: "一只猫走过书架",
  width: 1080,
  height: 1920,
  durationSec: 6,
};

function taskAt(depth: "result.result" | "result" | "flat", task: unknown) {
  const body =
    depth === "result.result"
      ? { result: { result: { task } } }
      : depth === "result"
        ? { result: { task } }
        : { task };
  return Response.json(body);
}

function stubCredentials(): void {
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "test-account");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "test-token");
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("CloudflareH3LiteVideoProvider", () => {
  it("posts the H3-Lite input to the unified /ai/run endpoint and downloads the mp4", async () => {
    stubCredentials();
    const bytes = new Uint8Array([1, 0, 1, 0]);
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        taskAt("result.result", {
          id: "cf-1",
          status: "succeeded",
          content: { url: DOWNLOAD_URL },
        }),
      )
      .mockResolvedValueOnce(new Response(bytes, { status: 200 }));
    vi.stubGlobal("fetch", request);
    const onSubmitted = vi.fn<(id: string, url?: string) => Promise<void>>();

    const provider = new CloudflareH3LiteVideoProvider();
    const result = await provider.generate(REQUEST, { onSubmitted });

    // The one-shot POST — model id from config, geometry derived like the
    // MiniMax v2 call.
    const [endpoint, init] = request.mock.calls[0]!;
    expect(endpoint).toBe(
      "https://api.cloudflare.com/client/v4/accounts/test-account/ai/run",
    );
    expect(init?.method).toBe("POST");
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      "Bearer test-token",
    );
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: "minimax/h3-lite",
      input: {
        content: [{ type: "text", text: "一只猫走过书架" }],
        resolution: "768P",
        duration: 6,
        ratio: "9:16",
      },
    });
    // The receipt lands as soon as the task comes back completed.
    expect(onSubmitted).toHaveBeenCalledWith("cf-1", DOWNLOAD_URL);
    expect(result.bytes).toEqual(bytes);
    expect(result.contentType).toBe("video/mp4");
    // The signed CDN link is fetched verbatim, no Authorization header.
    expect(request.mock.calls[1]?.[0]).toBe(DOWNLOAD_URL);
  });

  it.each(["result", "flat"] as const)(
    "reads the completed task from the %s nesting too",
    async (depth) => {
      stubCredentials();
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          taskAt(depth, {
            id: "cf-2",
            status: "succeeded",
            content: { url: DOWNLOAD_URL },
          }),
        )
        .mockResolvedValueOnce(new Response(new Uint8Array([5])));
      vi.stubGlobal("fetch", request);
      const provider = new CloudflareH3LiteVideoProvider();
      const result = await provider.generate(REQUEST);
      expect(result.bytes).toEqual(new Uint8Array([5]));
    },
  );

  it("skips the POST when the receipt already carries a download URL", async () => {
    stubCredentials();
    const bytes = new Uint8Array([7, 7, 7]);
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(bytes));
    vi.stubGlobal("fetch", request);

    const provider = new CloudflareH3LiteVideoProvider();
    const result = await provider.generate(REQUEST, {
      id: "cf-3",
      downloadUrl: DOWNLOAD_URL,
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(result.bytes).toEqual(bytes);
  });

  it("rejects a receipt that has an id but no download URL", async () => {
    stubCredentials();
    const provider = new CloudflareH3LiteVideoProvider();
    await expect(provider.generate(REQUEST, { id: "cf-4" })).rejects.toThrow(
      /receipt has no download URL/,
    );
  });

  it("fails loudly when the Cloudflare credentials are missing", async () => {
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", request);
    const provider = new CloudflareH3LiteVideoProvider();
    await expect(provider.generate(REQUEST)).rejects.toThrow(
      /CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN/,
    );
    expect(request).not.toHaveBeenCalled();
  });

  it("surfaces the API status and body excerpt on a non-OK response", async () => {
    stubCredentials();
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response("model not entitled", { status: 403 })),
    );
    const provider = new CloudflareH3LiteVideoProvider();
    await expect(provider.generate(REQUEST)).rejects.toThrow(
      /Cloudflare H3-Lite API 403: model not entitled/,
    );
  });

  it("rejects a task that is not a completed video", async () => {
    stubCredentials();
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          taskAt("result.result", { id: "cf-5", status: "running" }),
        ),
    );
    const provider = new CloudflareH3LiteVideoProvider();
    await expect(provider.generate(REQUEST)).rejects.toThrow(
      /did not return a completed video \(status: running\)/,
    );
  });

  it("rejects download URLs that are not the MiniMax CDN over https", async () => {
    stubCredentials();
    const provider = new CloudflareH3LiteVideoProvider();
    // Wrong host.
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        taskAt("result.result", {
          id: "cf-6",
          status: "succeeded",
          content: { url: "https://evil.example.com/clip.mp4" },
        }),
      ),
    );
    await expect(provider.generate(REQUEST)).rejects.toThrow(
      /Unexpected Cloudflare H3-Lite download URL/,
    );
    // Right host, downgraded scheme.
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        taskAt("result.result", {
          id: "cf-7",
          status: "succeeded",
          content: { url: "http://video-product.cdn.minimax.io/clip.mp4" },
        }),
      ),
    );
    await expect(provider.generate(REQUEST)).rejects.toThrow(
      /Unexpected Cloudflare H3-Lite download URL/,
    );
  });

  it("wraps a failed CDN download in an ImageGenerationError", async () => {
    stubCredentials();
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          taskAt("result.result", {
            id: "cf-8",
            status: "succeeded",
            content: { url: DOWNLOAD_URL },
          }),
        )
        .mockResolvedValueOnce(new Response("expired", { status: 403 })),
    );
    const provider = new CloudflareH3LiteVideoProvider();
    const generation = provider.generate(REQUEST);
    await expect(generation).rejects.toBeInstanceOf(ImageGenerationError);
    await expect(generation).rejects.toThrow(
      /Cloudflare H3-Lite video download 403/,
    );
  });
});
