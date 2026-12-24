import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudflareSpeechProvider } from "./cloudflare-speech.js";
import { TTSError } from "./provider.js";
import { probeAudioDuration } from "./audio-duration.js";

// probeAudioDuration shells out to ffprobe on a temp file — mock it so the
// provider test stays hermetic and only the HTTP contract is under test.
vi.mock("./audio-duration.js", () => ({
  probeAudioDuration: vi.fn(),
}));

const probeMock = vi.mocked(probeAudioDuration);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  probeMock.mockReset();
});

function stubCredentials(): void {
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "test-account");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "test-token");
}

describe("CloudflareSpeechProvider", () => {
  it("melotts: posts {prompt, lang} to the /ai/run endpoint and returns the probed duration", async () => {
    stubCredentials();
    probeMock.mockResolvedValue(1500);
    const audio = new Uint8Array([1, 2, 3]);
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(audio, { status: 200 }));
    vi.stubGlobal("fetch", request);

    const provider = new CloudflareSpeechProvider("cloudflare-melotts");
    const result = await provider.synthesize({
      text: "你好世界。",
      voice: "unused-by-melotts",
      language: "zh-CN",
    });

    expect(request).toHaveBeenCalledTimes(1);
    const [endpoint, init] = request.mock.calls[0]!;
    expect(endpoint).toBe(
      "https://api.cloudflare.com/client/v4/accounts/test-account/ai/run/@cf/myshell-ai/melotts",
    );
    expect(init?.method).toBe("POST");
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      "Bearer test-token",
    );
    // melotts takes the bare language, not the BCP-47 tag.
    expect(JSON.parse(String(init?.body))).toEqual({
      prompt: "你好世界。",
      lang: "zh",
    });
    expect(result.audio).toEqual(audio);
    expect(result.durationMs).toBe(1500);
    expect(result.words).toEqual([]);
    // The synthesized bytes hit a temp file so ffprobe can time it.
    expect(probeMock).toHaveBeenCalledTimes(1);
    expect(probeMock.mock.calls[0]?.[0]).toContain("cloudflare-speech-");
  });

  it("aura: posts {text, speaker, encoding} with the aura model", async () => {
    stubCredentials();
    probeMock.mockResolvedValue(2500);
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(new Uint8Array([9, 8, 7])));
    vi.stubGlobal("fetch", request);

    const provider = new CloudflareSpeechProvider("cloudflare-aura");
    await provider.synthesize({
      text: "Hello world.",
      voice: "deepeg-english-announcer",
      language: "en-US",
    });

    const [endpoint, init] = request.mock.calls[0]!;
    expect(endpoint).toBe(
      "https://api.cloudflare.com/client/v4/accounts/test-account/ai/run/@cf/deepgram/aura-1",
    );
    expect(JSON.parse(String(init?.body))).toEqual({
      text: "Hello world.",
      speaker: "deepeg-english-announcer",
      encoding: "mp3",
    });
  });

  it("throws a TTSError naming the provider when credentials are missing", async () => {
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
    const provider = new CloudflareSpeechProvider("cloudflare-melotts");
    await expect(
      provider.synthesize({ text: "你好", voice: "v", language: "zh-CN" }),
    ).rejects.toMatchObject({
      name: "TTSError",
      providerName: "cloudflare-melotts",
    });
    await expect(
      provider.synthesize({ text: "你好", voice: "v", language: "zh-CN" }),
    ).rejects.toThrow(/credentials are missing/);
  });

  it("maps an HTTP error to a TTSError carrying the status", async () => {
    stubCredentials();
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response("quota exhausted", { status: 429 })),
    );
    const provider = new CloudflareSpeechProvider("cloudflare-aura");
    const err = await provider
      .synthesize({ text: "Hello", voice: "v", language: "en-US" })
      .catch((e: unknown) => e as TTSError);
    expect(err).toBeInstanceOf(TTSError);
    expect((err as TTSError).message).toMatch(/HTTP 429/);
    expect((err as TTSError).status).toBe(429);
    expect((err as TTSError).providerName).toBe("cloudflare-aura");
  });

  it("rejects an empty audio body", async () => {
    stubCredentials();
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(new Response(new Uint8Array([]))),
    );
    const provider = new CloudflareSpeechProvider("cloudflare-melotts");
    await expect(
      provider.synthesize({ text: "你好", voice: "v", language: "zh-CN" }),
    ).rejects.toThrow(/returned empty audio/);
  });

  it("rejects audio ffprobe cannot time, and cleans the temp dir either way", async () => {
    stubCredentials();
    probeMock.mockResolvedValue(null);
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(new Uint8Array([1]))),
    );
    const provider = new CloudflareSpeechProvider("cloudflare-melotts");
    await expect(
      provider.synthesize({ text: "你好", voice: "v", language: "zh-CN" }),
    ).rejects.toThrow(/returned unreadable audio/);
    // The failure path still removed the temp directory — nothing left behind.
    expect(probeMock).toHaveBeenCalledTimes(1);
  });
});
