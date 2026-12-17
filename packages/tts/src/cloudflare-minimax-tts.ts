import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeAudioDuration } from "./audio-duration.js";
import { defaultModel } from "@video/llm";
import { minimaxNarrationText } from "./minimax-tts.js";
import {
  TTSError,
  type TTSProvider,
  type TTSRequest,
  type TTSResult,
} from "./provider.js";

export class CloudflareMinimaxTTSProvider implements TTSProvider {
  readonly name = "cloudflare-minimax-tts";

  constructor(private readonly speed = 1) {}

  async synthesize(req: TTSRequest): Promise<TTSResult> {
    // The gateway rejects pronunciation_dict outright (validated field
    // list), so a dict request here would be SILENTLY mispronounced —
    // audio-config pins pronunciations precisely because a name reads
    // wrong without them. Fail loudly instead of degrading.
    if (req.pronunciations?.length) {
      throw new TTSError(
        "pronunciation_dict is not supported on the Cloudflare gateway — " +
          "audio-config pronunciations require direct MiniMax TTS",
        this.name,
      );
    }
    const account = process.env["CLOUDFLARE_ACCOUNT_ID"];
    const token = process.env["CLOUDFLARE_API_TOKEN"];
    if (!account || !token) {
      throw new TTSError(
        "Cloudflare MiniMax TTS requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN",
        this.name,
      );
    }

    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: defaultModel("tts", "cloudflare-minimax"),
        input: {
          text: minimaxNarrationText(req),
          voice_id: req.voice,
          speed: this.speed,
          volume: 1,
          pitch: 0,
          format: "mp3",
          sample_rate: 44100,
        },
      }),
      signal: AbortSignal.timeout(300_000),
    });
    if (!response.ok) {
      throw new TTSError(
        `Cloudflare MiniMax TTS HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`,
        this.name,
        response.status,
      );
    }
    const body = (await response.json()) as {
      result?: { audio?: string; result?: { audio?: string } };
    };
    const audioUrl = body.result?.result?.audio ?? body.result?.audio;
    if (!audioUrl || new URL(audioUrl).protocol !== "https:") {
      throw new TTSError(
        "Cloudflare MiniMax TTS returned no HTTPS audio URL",
        this.name,
      );
    }
    const audio = await fetch(audioUrl, {
      signal: AbortSignal.timeout(60_000),
    });
    if (!audio.ok) {
      throw new TTSError(
        `Cloudflare MiniMax TTS audio download HTTP ${audio.status}`,
        this.name,
        audio.status,
      );
    }
    const bytes = new Uint8Array(await audio.arrayBuffer());
    if (!bytes.length)
      throw new TTSError(
        "Cloudflare MiniMax TTS returned empty audio",
        this.name,
      );
    const dir = await mkdtemp(join(tmpdir(), "cloudflare-tts-"));
    try {
      const file = join(dir, "speech.mp3");
      await writeFile(file, bytes);
      return {
        audio: bytes,
        durationMs: (await probeAudioDuration(file)) ?? 0,
        words: [],
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
