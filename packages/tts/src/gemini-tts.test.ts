import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GeminiTTSProvider,
  geminiNarrationText,
  wavDurationMs,
} from "./gemini-tts.js";
import { TTSError } from "./provider.js";

function wavBytes(durationMs = 1000): Buffer {
  const sampleRate = 24000;
  const dataSize = Math.round((sampleRate * 2 * durationMs) / 1000);
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function okResponse(audio: Buffer): Response {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                inlineData: {
                  mimeType: "audio/wav",
                  data: audio.toString("base64"),
                },
              },
            ],
          },
        },
      ],
    }),
  );
}

function makeFetch(reply: () => Response): {
  fetch: typeof globalThis.fetch;
  calls: { url: string; init?: RequestInit }[];
} {
  const calls: { url: string; init?: RequestInit }[] = [];
  const handle = async (
    input: string | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    calls.push({ url: String(input), ...(init !== undefined ? { init } : {}) });
    return reply();
  };
  return { fetch: handle as typeof globalThis.fetch, calls };
}

describe("GeminiTTSProvider", () => {
  beforeEach(() => {
    process.env["GEMINI_API_KEY"] = "test-key";
  });
  afterEach(() => {
    delete process.env["GEMINI_API_KEY"];
  });

  it("sends the Gemini 3.8 TTS request shape and decodes WAV audio", async () => {
    const audio = wavBytes(1500);
    const { fetch, calls } = makeFetch(() => okResponse(audio));
    const provider = new GeminiTTSProvider({ fetchImpl: fetch });
    const result = await provider.synthesize({
      text: "第一场的话。",
      voice: "Charon",
      language: "zh-CN",
    });

    expect(calls[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-tts:generateContent",
    );
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers["x-goog-api-key"]).toBe("test-key");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      contents: [{ role: "user", parts: [{ text: "第一场的话。" }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { voice: "Charon" } },
      },
    });
    expect(result.audio).toEqual(new Uint8Array(audio));
    expect(result.durationMs).toBe(1500);
    expect(result.words).toEqual([]);
  });

  it("maps sentence pauses to Gemini inline pause tags", () => {
    expect(
      geminiNarrationText({
        text: "第一句。第二句！第三句？",
        voice: "Charon",
        language: "zh-CN",
        pauseBetweenSentencesSec: 0.5,
      }),
    ).toBe("第一句。<short pause> 第二句！<short pause> 第三句？");
    expect(
      geminiNarrationText({
        text: "One. Two! 3.5 stays.",
        voice: "Charon",
        language: "en-US",
        pauseBetweenSentencesSec: 1.5,
      }),
    ).toBe("One. <long pause> Two! <long pause> 3.5 stays.");
    expect(
      geminiNarrationText({
        text: "No pause. Here.",
        voice: "Charon",
        language: "en-US",
      }),
    ).toBe("No pause. Here.");
  });

  it("honors baseUrl, model and GEMINI_BASE_URL overrides", async () => {
    const { fetch, calls } = makeFetch(() => okResponse(wavBytes()));
    await new GeminiTTSProvider({
      fetchImpl: fetch,
      baseUrl: "https://example.test/v1beta/",
      model: "gemini-3.8-flash-lite-tts",
    }).synthesize({ text: "x", voice: "Kore", language: "en-US" });
    expect(calls[0]?.url).toBe(
      "https://example.test/v1beta/models/gemini-3.8-flash-lite-tts:generateContent",
    );

    process.env["GEMINI_BASE_URL"] = "https://env.test/v1beta";
    try {
      await new GeminiTTSProvider({ fetchImpl: fetch }).synthesize({
        text: "x",
        voice: "Kore",
        language: "en-US",
      });
      expect(calls[1]?.url).toBe(
        "https://env.test/v1beta/models/gemini-3.8-flash-tts:generateContent",
      );
    } finally {
      delete process.env["GEMINI_BASE_URL"];
    }
  });

  it("throws when GEMINI_API_KEY is missing", async () => {
    delete process.env["GEMINI_API_KEY"];
    const { fetch } = makeFetch(() => okResponse(wavBytes()));
    await expect(
      new GeminiTTSProvider({ fetchImpl: fetch }).synthesize({
        text: "x",
        voice: "Charon",
        language: "zh-CN",
      }),
    ).rejects.toThrow(/GEMINI_API_KEY not set/);
  });

  it("surfaces HTTP errors with status and message", async () => {
    const { fetch } = makeFetch(
      () =>
        new Response(
          JSON.stringify({ error: { message: "Resource exhausted" } }),
          { status: 429 },
        ),
    );
    const promise = new GeminiTTSProvider({ fetchImpl: fetch }).synthesize({
      text: "x",
      voice: "Charon",
      language: "zh-CN",
    });
    await expect(promise).rejects.toBeInstanceOf(TTSError);
    await expect(promise).rejects.toMatchObject({ status: 429 });
    await expect(promise).rejects.toThrow(
      /Gemini TTS HTTP 429.*Resource exhausted/,
    );
  });

  it("surfaces non-JSON bodies and responses without audio", async () => {
    const { fetch } = makeFetch(() => new Response("<html>oops</html>"));
    await expect(
      new GeminiTTSProvider({ fetchImpl: fetch }).synthesize({
        text: "x",
        voice: "Charon",
        language: "zh-CN",
      }),
    ).rejects.toThrow(/non-JSON/);

    const { fetch: blockedFetch } = makeFetch(
      () =>
        new Response(
          JSON.stringify({
            promptFeedback: { blockReason: "SAFETY" },
            candidates: [],
          }),
        ),
    );
    await expect(
      new GeminiTTSProvider({ fetchImpl: blockedFetch }).synthesize({
        text: "x",
        voice: "Charon",
        language: "zh-CN",
      }),
    ).rejects.toThrow(/no audio — blocked \(SAFETY\)/);
  });

  it("concatenates multiple audio parts and parses WAV duration", async () => {
    const wav = wavBytes(500);
    const { fetch } = makeFetch(
      () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { inlineData: { data: wav.toString("base64") } },
                    { inlineData: { data: wav.toString("base64") } },
                  ],
                },
              },
            ],
          }),
        ),
    );
    const result = await new GeminiTTSProvider({ fetchImpl: fetch }).synthesize(
      {
        text: "x",
        voice: "Charon",
        language: "zh-CN",
      },
    );
    expect(result.audio.length).toBe(wav.length * 2);
    expect(wavDurationMs(new Uint8Array(wav))).toBe(500);
    expect(wavDurationMs(new Uint8Array([1, 2, 3]))).toBe(0);
  });
});
