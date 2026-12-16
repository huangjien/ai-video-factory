import {
  AudioAssetError,
  type AssetResult,
  type AudioAssetProvider,
  type BgmOptions,
  type SfxOptions,
} from "./schemas.js";

/** SFX generation through Cloudflare Workers AI serving ElevenLabs' sound
 *  model (default `elevenlabs/eleven-text-to-sound-v3`). Same call shape as
 *  the Cloudflare MiniMax TTS provider: POST `ai/run` with the repo's
 *  CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN, then download the result
 *  URL. The response audio is MP3 (default output_format mp3_44100_128) —
 *  callers convert to WAV before staging, the way the pipeline expects. */
export class CloudflareElevenLabsSfxProvider implements AudioAssetProvider {
  readonly name = "cloudflare-elevenlabs";

  constructor(
    private readonly opts: {
      /** Workers AI model id. Callers pass `defaultModel("sfx", name)` so
       *  the id lives in config/llm.yaml like every other model. */
      modelId: string;
      /** Text sent to the model; falls back to a template around the tag. */
      prompt?: string;
      /** Seconds of audio; the Workers AI schema requires the field
       *  (0.5–30). Defaults to 3 — a one-shot effect length. */
      durationSec?: number;
      fetchFn?: typeof fetch;
      endpoint?: string;
    },
  ) {}

  async pickBackgroundMusic(_opts?: BgmOptions): Promise<AssetResult> {
    throw new AudioAssetError(
      "BGM is resolved from the curated library, not generated — see resolveBgmTag",
      this.name,
    );
  }

  async pickSoundEffect(opts: SfxOptions): Promise<AssetResult> {
    const account = process.env["CLOUDFLARE_ACCOUNT_ID"];
    const token = process.env["CLOUDFLARE_API_TOKEN"];
    if (!account || !token) {
      throw new AudioAssetError(
        "Cloudflare ElevenLabs SFX requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN",
        this.name,
      );
    }
    const doFetch = this.opts.fetchFn ?? fetch;
    const endpoint =
      this.opts.endpoint ??
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run`;
    const seconds = clampDuration(this.opts.durationSec ?? opts.durationSec);
    const text =
      opts.prompt ?? this.opts.prompt ?? `${opts.tag} sound effect`;
    let response: Response;
    try {
      response = await doFetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this.opts.modelId,
          input: { text, duration_seconds: seconds },
        }),
        signal: AbortSignal.timeout(300_000),
      });
    } catch (error) {
      throw new AudioAssetError(
        `Cloudflare ElevenLabs SFX request failed: ${error instanceof Error ? error.message : String(error)}`,
        this.name,
      );
    }
    if (!response.ok) {
      throw new AudioAssetError(
        `Cloudflare ElevenLabs SFX HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`,
        this.name,
      );
    }
    const body = (await response.json().catch(() => null)) as {
      result?: { audio?: string; result?: { audio?: string } };
    } | null;
    const audioUrl = body?.result?.result?.audio ?? body?.result?.audio;
    if (!audioUrl || new URL(audioUrl).protocol !== "https:") {
      throw new AudioAssetError(
        "Cloudflare ElevenLabs SFX returned no HTTPS audio URL",
        this.name,
      );
    }
    let audio: Response;
    try {
      audio = await doFetch(audioUrl, { signal: AbortSignal.timeout(60_000) });
    } catch (error) {
      throw new AudioAssetError(
        `Cloudflare ElevenLabs SFX audio download failed: ${error instanceof Error ? error.message : String(error)}`,
        this.name,
      );
    }
    if (!audio.ok) {
      throw new AudioAssetError(
        `Cloudflare ElevenLabs SFX audio download HTTP ${audio.status}`,
        this.name,
      );
    }
    const bytes = new Uint8Array(await audio.arrayBuffer());
    if (!bytes.length) {
      throw new AudioAssetError(
        "Cloudflare ElevenLabs SFX returned empty audio",
        this.name,
      );
    }
    return {
      bytes,
      contentType: "audio/mpeg",
      durationSec: null,
      license:
        "generated (ElevenLabs text-to-sound via Cloudflare Workers AI; rights per elevenlabs.io/terms)",
      source: `cloudflare-elevenlabs:${this.opts.modelId}`,
    };
  }
}

/** The Workers AI input schema pins duration_seconds to 0.5–30. */
function clampDuration(seconds: number | undefined): number {
  if (seconds === undefined) return 3;
  return Math.min(30, Math.max(0.5, seconds));
}
