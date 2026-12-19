import { defaultModel } from "@video/llm";
import type { TTSProvider, TTSRequest, TTSResult } from "./provider.js";
import { TTSError } from "./provider.js";

export interface GeminiTTSProviderOptions {
  /** API base including the version segment. Default: $GEMINI_BASE_URL or
   *  https://generativelanguage.googleapis.com/v1beta. Gemini TTS requires
   *  v1beta — v1 rejects speechConfig. */
  baseUrl?: string | undefined;
  /** TTS model. Default `models.tts.gemini` in `config/llm.yaml`
   *  (`gemini-3.8-flash-tts`). */
  model?: string | undefined;
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch | undefined;
  /** Hard ceiling on one synthesize request. Default 300 s. */
  timeoutMs?: number | undefined;
}

const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const DEFAULT_TIMEOUT_MS = 300_000;

/** Gemini 3.8 TTS accepts inline pause tags in the transcript. The numeric
 *  pause setting maps to the nearest documented tag rather than an exact
 *  duration. */
export function geminiNarrationText(req: TTSRequest): string {
  const pause = req.pauseBetweenSentencesSec ?? 0;
  if (pause <= 0) return req.text;
  const tag = pause >= 1 ? "<long pause>" : "<short pause>";
  return req.text.replace(/([。！？!?]+|\.(?!\d))(\s*)(?=\S)/g, `$1$2${tag} `);
}

function chunkTag(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );
}

/** Duration of a RIFF/WAVE buffer in milliseconds, or 0 when the buffer is
 *  not a readable WAV. Gemini 3.8 unary TTS returns complete WAV (24 kHz,
 *  mono, 16-bit PCM), so the header carries the exact duration. */
export function wavDurationMs(bytes: Uint8Array): number {
  if (
    bytes.length < 12 ||
    chunkTag(bytes, 0) !== "RIFF" ||
    chunkTag(bytes, 8) !== "WAVE"
  )
    return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let byteRate = 0;
  let dataBytes = 0;
  while (offset + 8 <= bytes.length) {
    const id = chunkTag(bytes, offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt " && size >= 12 && body + 12 <= bytes.length) {
      byteRate = view.getUint32(body + 8, true);
    } else if (id === "data") {
      dataBytes = Math.min(size, bytes.length - body);
    }
    offset = body + size + (size % 2);
  }
  if (byteRate <= 0 || dataBytes <= 0) return 0;
  return Math.round((dataBytes / byteRate) * 1000);
}

interface GeminiTtsResponse {
  candidates?: {
    content?: {
      parts?: { inlineData?: { data?: string; mimeType?: string } | null }[];
    };
    finishReason?: string;
  }[];
  promptFeedback?: { blockReason?: string };
  error?: { message?: string; status?: string };
}

function describeError(text: string): string {
  try {
    const parsed = JSON.parse(text) as {
      error?: { message?: string } | { message?: string }[];
    };
    const err = Array.isArray(parsed.error) ? parsed.error[0] : parsed.error;
    if (err?.message) return err.message.slice(0, 160);
  } catch {
    // fall through to raw excerpt
  }
  return text.slice(0, 160);
}

/**
 * Google Gemini TTS adapter
 * (ai.google.dev/gemini-api/docs/generate-content/speech-generation,
 * verified 2026-12-19).
 *
 * POST `${baseUrl}/models/{model}:generateContent` with
 * `generationConfig.responseModalities: ["AUDIO"]` and
 * `speechConfig.voiceConfig.voice` (Gemini 3.8 schema; the older
 * `prebuiltVoiceConfig.voiceName` shape belongs to the preview models).
 * Auth is the `x-goog-api-key` header carrying `GEMINI_API_KEY`.
 *
 * `req.voice` is a prebuilt voice name (Charon, Kore, Puck, …) or a
 * custom/extended voice id (`voice_...`). Unary requests return complete
 * WAV bytes in `candidates[0].content.parts[].inlineData.data`, so no
 * container wrapping is needed. The model detects the input language.
 */
export class GeminiTTSProvider implements TTSProvider {
  readonly name = "gemini-tts";
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: GeminiTTSProviderOptions = {}) {
    this.baseUrl = (
      opts.baseUrl ??
      process.env["GEMINI_BASE_URL"] ??
      DEFAULT_BASE_URL
    ).replace(/\/+$/, "");
    this.model = opts.model ?? defaultModel("tts", "gemini");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async synthesize(req: TTSRequest): Promise<TTSResult> {
    const key = process.env["GEMINI_API_KEY"];
    if (!key) {
      throw new TTSError("GEMINI_API_KEY not set in environment", this.name);
    }

    let res: Response;
    try {
      res = await this.fetchImpl(
        `${this.baseUrl}/models/${encodeURIComponent(this.model)}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": key,
          },
          body: JSON.stringify({
            contents: [
              {
                role: "user",
                parts: [{ text: geminiNarrationText(req) }],
              },
            ],
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: { voice: req.voice },
              },
            },
          }),
          signal: AbortSignal.timeout(this.timeoutMs),
        },
      );
    } catch (err) {
      throw new TTSError(
        `Gemini TTS request failed: ${(err as Error).message}`,
        this.name,
      );
    }

    const raw = await res.text();
    if (!res.ok) {
      throw new TTSError(
        `Gemini TTS HTTP ${res.status}: ${describeError(raw)}`,
        this.name,
        res.status,
      );
    }

    let body: GeminiTtsResponse;
    try {
      body = JSON.parse(raw) as GeminiTtsResponse;
    } catch {
      throw new TTSError(
        `Gemini TTS returned non-JSON: ${raw.slice(0, 120)}`,
        this.name,
      );
    }
    if (body.error?.message) {
      throw new TTSError(
        `Gemini TTS error: ${body.error.message.slice(0, 200)}`,
        this.name,
      );
    }

    const candidate = body.candidates?.[0];
    const parts = candidate?.content?.parts ?? [];
    const chunks = parts.flatMap((part) => {
      const data = part.inlineData?.data;
      return typeof data === "string" && data.length > 0
        ? [Buffer.from(data, "base64")]
        : [];
    });
    if (chunks.length === 0) {
      const reason =
        body.promptFeedback?.blockReason !== undefined
          ? `blocked (${body.promptFeedback.blockReason})`
          : candidate?.finishReason !== undefined
            ? `finishReason ${candidate.finishReason}`
            : "no inline audio data";
      throw new TTSError(`Gemini TTS returned no audio — ${reason}`, this.name);
    }

    const audio = new Uint8Array(Buffer.concat(chunks));
    return { audio, durationMs: wavDurationMs(audio), words: [] };
  }
}
