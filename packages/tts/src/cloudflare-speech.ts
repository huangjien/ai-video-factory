import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultModel } from "@video/llm";
import { probeAudioDuration } from "./audio-duration.js";
import {
  TTSError,
  type TTSProvider,
  type TTSRequest,
  type TTSResult,
} from "./provider.js";

export class CloudflareSpeechProvider implements TTSProvider {
  constructor(readonly name: "cloudflare-melotts" | "cloudflare-aura") {}

  async synthesize(req: TTSRequest): Promise<TTSResult> {
    const account = process.env["CLOUDFLARE_ACCOUNT_ID"];
    const token = process.env["CLOUDFLARE_API_TOKEN"];
    if (!account || !token)
      throw new TTSError(
        "Cloudflare Workers AI credentials are missing",
        this.name,
      );
    const model = defaultModel("tts", this.name);
    const payload =
      this.name === "cloudflare-melotts"
        ? { prompt: req.text, lang: req.language.split("-")[0] }
        : { text: req.text, speaker: req.voice, encoding: "mp3" };
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${model}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(90_000),
      },
    );
    if (!response.ok)
      throw new TTSError(
        `Cloudflare TTS HTTP ${response.status}`,
        this.name,
        response.status,
      );
    const audio = new Uint8Array(await response.arrayBuffer());
    if (!audio.length)
      throw new TTSError("Cloudflare TTS returned empty audio", this.name);
    const dir = await mkdtemp(join(tmpdir(), "cloudflare-speech-"));
    try {
      const file = join(dir, "speech.mp3");
      await writeFile(file, audio);
      const durationMs = await probeAudioDuration(file);
      if (!durationMs)
        throw new TTSError(
          "Cloudflare TTS returned unreadable audio",
          this.name,
        );
      return { audio, durationMs, words: [] };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
