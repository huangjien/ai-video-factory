import { afterEach, expect, it, vi } from "vitest";
import { CloudflareMinimaxTTSProvider } from "./cloudflare-minimax-tts.js";
import { parseTtsChoice } from "./voicebox.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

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
