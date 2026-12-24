import { afterEach, describe, expect, it } from "vitest";
import { AudioAssetError, type AudioAssetProvider } from "./schemas.js";
import { CloudflareElevenLabsSfxProvider } from "./cloudflare-elevenlabs.js";

/** Contract tests for the Cloudflare Workers AI SFX provider. The two-hop
 *  flow (POST ai/run → JSON with an audio URL → GET the bytes) and the
 *  required-credentials guard mirror CloudflareMinimaxTTSProvider; the
 *  injected fetch lets every test observe the exact request bodies. */

const ENV = {
  CLOUDFLARE_ACCOUNT_ID: "acct-test",
  CLOUDFLARE_API_TOKEN: "tok-test",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function bytesResponse(bytes: Uint8Array, status = 200): Response {
  return new Response(new Blob([bytes.slice().buffer as ArrayBuffer]), {
    status,
  });
}

type RecordedCall = { url: string; init: RequestInit };

/** Install env + a recording fetch that answers POST with `resultBody`
 *  and every subsequent GET with `audioBytes`. Returns the call log. */
function installFetch(opts: {
  resultBody?: unknown;
  resultStatus?: number;
  audioBytes?: Uint8Array;
  audioStatus?: number;
}): RecordedCall[] {
  const calls: RecordedCall[] = [];
  const fake = async (
    url: string | URL | globalThis.Request,
    init?: RequestInit,
  ) => {
    calls.push({ url: String(url), init: init ?? {} });
    if (calls.length === 1) {
      if (opts.resultStatus !== undefined && opts.resultStatus !== 200)
        return jsonResponse(opts.resultBody ?? {}, opts.resultStatus);
      return jsonResponse(
        opts.resultBody ?? { result: { audio: "https://cdn.example/eff.mp3" } },
      );
    }
    return bytesResponse(
      opts.audioBytes ?? new Uint8Array([1, 2, 3]),
      opts.audioStatus ?? 200,
    );
  };
  globalThis.fetch = fake as typeof fetch;
  return calls;
}

describe("CloudflareElevenLabsSfxProvider", () => {
  afterEach(() => {
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
  });

  it("satisfies the AudioAssetProvider interface", () => {
    const provider: AudioAssetProvider = new CloudflareElevenLabsSfxProvider({
      modelId: "elevenlabs/eleven-text-to-sound-v3",
    });
    expect(provider.name).toBe("cloudflare-elevenlabs");
  });

  it("posts the model id, prompt text and duration, then downloads the audio URL", async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = ENV.CLOUDFLARE_ACCOUNT_ID;
    process.env.CLOUDFLARE_API_TOKEN = ENV.CLOUDFLARE_API_TOKEN;
    const mp3 = new Uint8Array([255, 251, 144, 0, 7, 8, 9]);
    const calls = installFetch({ audioBytes: mp3 });
    const provider = new CloudflareElevenLabsSfxProvider({
      modelId: "elevenlabs/eleven-text-to-sound-v3",
      prompt: "A single fast rope whoosh arcing into a night sky",
      fetchFn: globalThis.fetch,
    });
    const r = await provider.pickSoundEffect({ tag: "whoosh" });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acct-test/ai/run",
    );
    const body = JSON.parse(String(calls[0]!.init.body)) as {
      model: string;
      input: { text: string; duration_seconds: number };
    };
    expect(body.model).toBe("elevenlabs/eleven-text-to-sound-v3");
    expect(body.input.text).toBe(
      "A single fast rope whoosh arcing into a night sky",
    );
    expect(body.input.duration_seconds).toBe(3);
    const auth = (calls[0]!.init.headers as Record<string, string>)[
      "Authorization"
    ];
    expect(auth).toBe("Bearer tok-test");
    expect(calls[1]!.url).toBe("https://cdn.example/eff.mp3");
    expect(r.bytes).toEqual(mp3);
    expect(r.contentType).toBe("audio/mpeg");
    expect(r.durationSec).toBeNull();
    expect(r.source).toBe(
      "cloudflare-elevenlabs:elevenlabs/eleven-text-to-sound-v3",
    );
    expect(r.license).toContain("ElevenLabs");
  });

  it("falls back to a templated prompt from the tag and honors durationSec clamped to the schema", async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = ENV.CLOUDFLARE_ACCOUNT_ID;
    process.env.CLOUDFLARE_API_TOKEN = ENV.CLOUDFLARE_API_TOKEN;
    const calls = installFetch({});
    const provider = new CloudflareElevenLabsSfxProvider({
      modelId: "m",
      durationSec: 45,
      fetchFn: globalThis.fetch,
    });
    await provider.pickSoundEffect({ tag: "ding", durationSec: 0.1 });
    const body = JSON.parse(String(calls[0]!.init.body)) as {
      input: { text: string; duration_seconds: number };
    };
    expect(body.input.text).toBe("ding sound effect");
    expect(body.input.duration_seconds).toBe(30);
  });

  it("prefers the per-request prompt over the constructor prompt", async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = ENV.CLOUDFLARE_ACCOUNT_ID;
    process.env.CLOUDFLARE_API_TOKEN = ENV.CLOUDFLARE_API_TOKEN;
    const calls = installFetch({});
    const provider = new CloudflareElevenLabsSfxProvider({
      modelId: "m",
      prompt: "constructor text",
      fetchFn: globalThis.fetch,
    });
    await provider.pickSoundEffect({ tag: "t", prompt: "per-call text" });
    const body = JSON.parse(String(calls[0]!.init.body)) as {
      input: { text: string };
    };
    expect(body.input.text).toBe("per-call text");
  });

  it("throws when the Cloudflare credentials are absent", async () => {
    const calls = installFetch({});
    const provider = new CloudflareElevenLabsSfxProvider({
      modelId: "m",
      fetchFn: globalThis.fetch,
    });
    await expect(provider.pickSoundEffect({ tag: "whoosh" })).rejects.toThrow(
      AudioAssetError,
    );
    expect(calls).toHaveLength(0);
  });

  it("wraps HTTP errors with the status and a body snippet", async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = ENV.CLOUDFLARE_ACCOUNT_ID;
    process.env.CLOUDFLARE_API_TOKEN = ENV.CLOUDFLARE_API_TOKEN;
    installFetch({ resultBody: { error: "quota" }, resultStatus: 429 });
    const provider = new CloudflareElevenLabsSfxProvider({
      modelId: "m",
      fetchFn: globalThis.fetch,
    });
    const err = await provider
      .pickSoundEffect({ tag: "whoosh" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AudioAssetError);
    expect((err as AudioAssetError).provider).toBe("cloudflare-elevenlabs");
    expect((err as AudioAssetError).message).toContain("429");
    expect((err as AudioAssetError).message).toContain("quota");
  });

  it("rejects a non-HTTPS audio URL", async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = ENV.CLOUDFLARE_ACCOUNT_ID;
    process.env.CLOUDFLARE_API_TOKEN = ENV.CLOUDFLARE_API_TOKEN;
    installFetch({
      resultBody: { result: { audio: "http://cdn.example/eff.mp3" } },
    });
    const provider = new CloudflareElevenLabsSfxProvider({
      modelId: "m",
      fetchFn: globalThis.fetch,
    });
    await expect(provider.pickSoundEffect({ tag: "whoosh" })).rejects.toThrow(
      /no HTTPS audio URL/,
    );
  });

  it("rejects empty audio bytes", async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = ENV.CLOUDFLARE_ACCOUNT_ID;
    process.env.CLOUDFLARE_API_TOKEN = ENV.CLOUDFLARE_API_TOKEN;
    installFetch({ audioBytes: new Uint8Array(0) });
    const provider = new CloudflareElevenLabsSfxProvider({
      modelId: "m",
      fetchFn: globalThis.fetch,
    });
    await expect(provider.pickSoundEffect({ tag: "whoosh" })).rejects.toThrow(
      /empty audio/,
    );
  });

  it("does not generate BGM — the library resolves it", async () => {
    const provider = new CloudflareElevenLabsSfxProvider({ modelId: "m" });
    await expect(provider.pickBackgroundMusic()).rejects.toThrow(
      /resolved from the curated library/,
    );
  });
});
