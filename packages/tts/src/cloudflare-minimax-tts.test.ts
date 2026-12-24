import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudflareMinimaxTTSProvider } from "./cloudflare-minimax-tts.js";
import { defaultModel } from "@video/llm";
import { TTSError, type TTSRequest } from "./provider.js";
import { parseTtsChoice } from "./voicebox.js";
import { probeAudioDuration } from "./audio-duration.js";

// probeAudioDuration shells out to ffprobe on a temp file — mock it so the
// provider test stays hermetic and only the HTTP contract is under test
// (same pattern as cloudflare-speech.test.ts; the real ffprobe round-trip
// is covered in audio-duration.test.ts).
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

function baseReq(overrides: Partial<TTSRequest> = {}): TTSRequest {
  return {
    text: "你好。",
    voice: "Chinese (Mandarin)_Male_Announcer",
    language: "zh-CN",
    ...overrides,
  };
}

/** Stubs the two-leg flow: gateway POST → audio download. */
function stubFetch(body: unknown, audio = new Uint8Array([1, 2, 3])) {
  return vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(body))
    .mockResolvedValueOnce(new Response(audio));
}

it("selects the MiniMax system voice and downloads Cloudflare's synthesized MP3", async () => {
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "test-account");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "test-token");
  const url = "https://example.test/speech.mp3";
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ result: { result: { audio: url } } }),
    )
    .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3])));
  vi.stubGlobal("fetch", request);
  const choice = parseTtsChoice("cloudflare-minimax", "zh-CN");
  expect(choice).toEqual({
    ttsProvider: "cloudflare-minimax",
    voice: "Chinese (Mandarin)_Male_Announcer",
  });
  const result = await new CloudflareMinimaxTTSProvider(0.9).synthesize({
    text: "第一句。第二句。",
    voice: choice.voice!,
    language: "zh-CN",
    pauseBetweenSentencesSec: 0.4,
  });
  const [endpoint, init] = request.mock.calls[0]!;
  expect(endpoint).toBe(
    "https://api.cloudflare.com/client/v4/accounts/test-account/ai/run",
  );
  expect(JSON.parse(String(init?.body))).toMatchObject({
    model: "minimax/speech-2.8-hd",
    input: {
      text: "第一句。<#0.40#>第二句。",
      voice_id: choice.voice,
      speed: 0.9,
      format: "mp3",
    },
  });
  expect(request.mock.calls[1]?.[0]).toBe(url);
  expect(result.audio).toEqual(new Uint8Array([1, 2, 3]));
});

describe("CloudflareMinimaxTTSProvider", () => {
  it("posts the full input shape with auth headers and returns probed duration", async () => {
    stubCredentials();
    probeMock.mockResolvedValue(1500);
    const url = "https://example.test/speech.mp3";
    const audio = new Uint8Array([9, 8, 7]);
    const request = stubFetch({ result: { result: { audio: url } } }, audio);
    vi.stubGlobal("fetch", request);

    const result = await new CloudflareMinimaxTTSProvider().synthesize(
      baseReq(),
    );

    expect(request).toHaveBeenCalledTimes(2);
    const [endpoint, init] = request.mock.calls[0]!;
    expect(endpoint).toBe(
      "https://api.cloudflare.com/client/v4/accounts/test-account/ai/run",
    );
    expect(init?.method).toBe("POST");
    const headers = init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer test-token");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(String(init?.body))).toEqual({
      model: defaultModel("tts", "cloudflare-minimax"),
      input: {
        text: "你好。", // no pauseBetweenSentencesSec → no <#x#> markers
        voice_id: "Chinese (Mandarin)_Male_Announcer",
        speed: 1,
        volume: 1,
        pitch: 0,
        format: "mp3",
        sample_rate: 44100,
      },
    });
    // Second leg downloads the audio from the returned URL.
    expect(request.mock.calls[1]?.[0]).toBe(url);
    expect(result.audio).toEqual(audio);
    expect(result.durationMs).toBe(1500);
    expect(result.words).toEqual([]);
  });

  it("also accepts the flat result.audio URL shape", async () => {
    stubCredentials();
    probeMock.mockResolvedValue(10);
    const url = "https://example.test/flat.mp3";
    const request = stubFetch({ result: { audio: url } });
    vi.stubGlobal("fetch", request);

    const result = await new CloudflareMinimaxTTSProvider().synthesize(
      baseReq(),
    );
    expect(request.mock.calls[1]?.[0]).toBe(url);
    expect(result.durationMs).toBe(10);
  });

  it("encodes a non-trivial account id into the endpoint", async () => {
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "a/b c");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "test-token");
    probeMock.mockResolvedValue(0);
    const request = stubFetch({
      result: { audio: "https://example.test/a.mp3" },
    });
    vi.stubGlobal("fetch", request);

    await new CloudflareMinimaxTTSProvider().synthesize(baseReq());
    expect(request.mock.calls[0]?.[0]).toBe(
      "https://api.cloudflare.com/client/v4/accounts/a%2Fb%20c/ai/run",
    );
  });

  it("rejects pronunciations before any request", async () => {
    stubCredentials();
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", request);

    const error = await new CloudflareMinimaxTTSProvider()
      .synthesize(baseReq({ pronunciations: ["长 -> chang2"] }))
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(TTSError);
    expect((error as TTSError).providerName).toBe("cloudflare-minimax-tts");
    expect((error as TTSError).message).toContain("pronunciation_dict");
    expect(request).not.toHaveBeenCalled();
  });

  it("fails before any request when the API token is missing", async () => {
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "test-account");
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", request);

    const error = await new CloudflareMinimaxTTSProvider()
      .synthesize(baseReq())
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(TTSError);
    expect((error as TTSError).message).toContain(
      "CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN",
    );
    expect(request).not.toHaveBeenCalled();
  });

  it("maps a gateway HTTP error to a TTSError with status and a body snippet", async () => {
    stubCredentials();
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(`quota exceeded ${"x".repeat(300)} BEYOND-300-CHARS`, {
        status: 429,
      }),
    );
    vi.stubGlobal("fetch", request);

    const error = await new CloudflareMinimaxTTSProvider()
      .synthesize(baseReq())
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(TTSError);
    const ttsError = error as TTSError;
    expect(ttsError.providerName).toBe("cloudflare-minimax-tts");
    expect(ttsError.status).toBe(429);
    expect(ttsError.message).toContain("HTTP 429");
    expect(ttsError.message).toContain("quota exceeded");
    // Body is truncated to 300 chars — the tail beyond that is dropped.
    expect(ttsError.message).not.toContain("BEYOND-300-CHARS");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("maps a failed audio download to a TTSError with its status", async () => {
    stubCredentials();
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          result: { audio: "https://example.test/gone.mp3" },
        }),
      )
      .mockResolvedValueOnce(new Response("", { status: 403 }));
    vi.stubGlobal("fetch", request);

    const error = await new CloudflareMinimaxTTSProvider()
      .synthesize(baseReq())
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(TTSError);
    expect((error as TTSError).status).toBe(403);
    expect((error as TTSError).message).toContain("audio download HTTP 403");
  });

  it("rejects a non-HTTPS audio URL without downloading it", async () => {
    stubCredentials();
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        result: { audio: "http://example.test/insecure.mp3" },
      }),
    );
    vi.stubGlobal("fetch", request);

    const error = await new CloudflareMinimaxTTSProvider()
      .synthesize(baseReq())
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(TTSError);
    expect((error as TTSError).message).toContain("no HTTPS audio URL");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("rejects a response with no audio URL", async () => {
    stubCredentials();
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ result: {} }));
    vi.stubGlobal("fetch", request);

    const error = await new CloudflareMinimaxTTSProvider()
      .synthesize(baseReq())
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(TTSError);
    expect((error as TTSError).message).toContain("no HTTPS audio URL");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("rejects empty audio bytes", async () => {
    stubCredentials();
    probeMock.mockResolvedValue(0);
    const request = stubFetch(
      { result: { audio: "https://example.test/empty.mp3" } },
      new Uint8Array(0),
    );
    vi.stubGlobal("fetch", request);

    const error = await new CloudflareMinimaxTTSProvider()
      .synthesize(baseReq())
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(TTSError);
    expect((error as TTSError).message).toContain("empty audio");
    expect(probeMock).not.toHaveBeenCalled();
  });

  it("falls back to a 0 duration when ffprobe cannot time the bytes", async () => {
    stubCredentials();
    probeMock.mockResolvedValue(null);
    const request = stubFetch({
      result: { audio: "https://example.test/speech.mp3" },
    });
    vi.stubGlobal("fetch", request);

    const result = await new CloudflareMinimaxTTSProvider().synthesize(
      baseReq(),
    );
    expect(result.durationMs).toBe(0);
    expect(result.audio).toEqual(new Uint8Array([1, 2, 3]));
  });
});
