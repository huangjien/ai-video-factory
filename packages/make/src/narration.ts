import { mediaRouting, providerChain } from "@video/llm";
import {
  CloudflareMinimaxTTSProvider,
  CloudflareSpeechProvider,
  TTSError,
  defaultVoiceForProvider,
  EdgeTTSProvider,
  FakeTTSProvider,
  F5TTSProvider,
  GeminiTTSProvider,
  MinimaxTTSProvider,
  VoiceboxTTSProvider,
  geminiSystemVoice,
  minimaxSystemVoice,
  f5ttsStatus,
  voiceboxStatus,
  type TTSProvider,
  type TTSRequest,
  type TTSResult,
} from "@video/tts";
import { effectiveTtsVoice, EN_VOICE, ZH_VOICE } from "./tts-cache.js";

export interface NarrationDecision {
  provider: TTSProvider;
  /** Voice id in the chosen provider's namespace — may differ from the
   * frontmatter voice when a fallback replaced the backend. */
  voice: string;
  warnings: string[];
}

type NarrationRoute = "narration" | "audio";

function narrationChain(
  preferred?: string,
  routeKey: NarrationRoute = "narration",
): string[] {
  const route = mediaRouting(routeKey);
  switch (preferred) {
    case "minimax":
    case "gemini":
    case "cloudflare-minimax":
    case "cloudflare-melotts":
    case "cloudflare-aura":
    case "voicebox":
    case "f5tts":
    case "edge":
      return providerChain(route, preferred);
    default:
      return providerChain(route);
  }
}

/** Select the narration backend before synthesis, using availability probes
 * supplied by the caller and the chain in llm.yaml. */
export function resolveNarration(
  input: {
    fake: boolean;
    ttsProvider: string | undefined;
    voice: string;
    language: string;
    voiceboxHealthy: boolean;
    /** F5-TTS (MLX) install probe — interpreter + package + reference clip. */
    f5ttsAvailable?: boolean;
    minimaxKey: boolean;
    geminiKey?: boolean;
    cloudflareAvailable?: boolean;
    /** The project's `tts_speed`. Passed to whichever provider is chosen —
     *  Voicebox and MiniMax both honour it, Edge does not. */
    ttsSpeed?: number | undefined;
    voiceboxSpeed?: number | undefined;
    voiceboxSentencePauseSec?: number | undefined;
  },
  chain = input.fake ? [] : narrationChain(input.ttsProvider),
): NarrationDecision {
  const warnings: string[] = [];
  if (input.fake) {
    return {
      provider: new FakeTTSProvider({ sampleBytes: 256 }),
      voice: input.voice,
      warnings,
    };
  }

  const primary = chain[0];
  if (input.ttsProvider !== undefined && primary !== input.ttsProvider) {
    warnings.push(
      `unknown tts_provider "${input.ttsProvider}" — falling back to ${primary === "edge" ? "Edge TTS" : primary}`,
    );
  }
  for (const [index, name] of chain.entries()) {
    const fallback = name !== primary;
    switch (name) {
      case "f5tts":
        if (input.f5ttsAvailable) {
          return {
            provider: new F5TTSProvider(),
            voice: fallback ? "" : input.voice,
            warnings,
          };
        }
        warnings.push("f5tts install/reference unavailable");
        break;
      case "voicebox":
        if (input.voiceboxHealthy) {
          return {
            provider: new VoiceboxTTSProvider({
              ...(input.voiceboxSpeed !== undefined
                ? { speed: input.voiceboxSpeed }
                : {}),
              ...(input.voiceboxSentencePauseSec !== undefined
                ? { sentencePauseSec: input.voiceboxSentencePauseSec }
                : {}),
            }),
            voice: input.voice,
            warnings,
          };
        }
        warnings.push("voicebox-server unreachable (VOICEBOX_URL)");
        break;
      case "gemini":
        if (input.geminiKey ?? Boolean(process.env["GEMINI_API_KEY"])) {
          return {
            provider: new GeminiTTSProvider(),
            voice: fallback ? geminiSystemVoice(input.language) : input.voice,
            warnings,
          };
        }
        warnings.push('tts_provider "gemini" needs GEMINI_API_KEY');
        break;
      case "minimax":
        if (input.minimaxKey) {
          return {
            provider: new MinimaxTTSProvider(
              input.ttsSpeed !== undefined ? { speed: input.ttsSpeed } : {},
            ),
            voice: fallback ? minimaxSystemVoice(input.language) : input.voice,
            warnings,
          };
        }
        warnings.push('tts_provider "minimax" needs MINIMAX_API_KEY');
        break;
      case "cloudflare-minimax":
        if (
          input.cloudflareAvailable ??
          Boolean(
            process.env["CLOUDFLARE_ACCOUNT_ID"] &&
            process.env["CLOUDFLARE_API_TOKEN"],
          )
        ) {
          return {
            provider: new CloudflareMinimaxTTSProvider(input.ttsSpeed),
            voice: fallback ? minimaxSystemVoice(input.language) : input.voice,
            warnings,
          };
        }
        warnings.push(
          'tts_provider "cloudflare-minimax" needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN',
        );
        break;
      case "cloudflare-melotts":
      case "cloudflare-aura": {
        const supported =
          name === "cloudflare-aura"
            ? input.language.startsWith("en")
            : /^(zh|en)(-|$)/.test(input.language);
        if (!supported) {
          warnings.push(`${name} does not support ${input.language}`);
          break;
        }
        if (
          input.cloudflareAvailable ??
          Boolean(
            process.env["CLOUDFLARE_ACCOUNT_ID"] &&
            process.env["CLOUDFLARE_API_TOKEN"],
          )
        ) {
          return {
            provider: new CloudflareSpeechProvider(name),
            voice: defaultVoiceForProvider(name, input.language),
            warnings,
          };
        }
        warnings.push(
          `${name} needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN`,
        );
        break;
      }
      case "edge":
        return {
          provider: new EdgeTTSProvider(),
          voice: fallback
            ? input.language === "en-US"
              ? EN_VOICE
              : ZH_VOICE
            : input.voice,
          warnings,
        };
    }
    const next = chain[index + 1];
    if (next !== undefined)
      warnings[warnings.length - 1] += ` — falling back to ${next}`;
  }
  throw new Error(`No available narration provider: ${warnings.join(" | ")}`);
}

/** Resolve the same way for both the standalone audio command and video make. */
export async function resolveAvailableNarration(
  input: Omit<
    Parameters<typeof resolveNarration>[0],
    "voice" | "voiceboxHealthy" | "f5ttsAvailable" | "minimaxKey" | "geminiKey"
  > & { voice?: string | undefined },
  route: NarrationRoute = "narration",
): Promise<NarrationDecision> {
  const chain = input.fake ? [] : narrationChain(input.ttsProvider, route);
  const voice = effectiveTtsVoice(
    input.voice,
    input.language,
    chain[0] ?? input.ttsProvider,
  );
  const availability = {
    ...input,
    voice,
    voiceboxHealthy:
      chain.includes("voicebox") && (await voiceboxStatus()).healthy,
    f5ttsAvailable: chain.includes("f5tts") && (await f5ttsStatus()).available,
    minimaxKey: Boolean(process.env["MINIMAX_API_KEY"]),
    geminiKey: Boolean(process.env["GEMINI_API_KEY"]),
    cloudflareAvailable: Boolean(
      process.env["CLOUDFLARE_ACCOUNT_ID"] &&
      process.env["CLOUDFLARE_API_TOKEN"],
    ),
  };
  const chosen = resolveNarration(availability, chain);
  const remaining = chain.slice(chain.indexOf(routeName(chosen.provider)) + 1);
  const alternatives: NarrationDecision[] = [];
  while (remaining.length) {
    let candidate: NarrationDecision;
    try {
      candidate = resolveNarration(
        {
          ...availability,
          ttsProvider: remaining[0],
          voice: defaultVoiceForProvider(remaining[0]!, input.language),
        },
        remaining,
      );
    } catch {
      break;
    }
    alternatives.push(candidate);
    remaining.splice(0, remaining.indexOf(routeName(candidate.provider)) + 1);
  }
  return alternatives.length
    ? {
        ...chosen,
        provider: new FallbackNarrationProvider(chosen, alternatives),
      }
    : chosen;
}

function routeName(provider: TTSProvider) {
  return provider.name.replace(/-tts$/, "");
}

/** Retain the requested pair for cache lookups; report the pair that supplied the bytes. */
export class FallbackNarrationProvider implements TTSProvider {
  readonly name: string;
  private readonly quotaExhausted = new Set<string>();

  constructor(
    private readonly primary: NarrationDecision,
    private readonly alternatives: NarrationDecision[],
  ) {
    this.name = primary.provider.name;
  }

  async synthesize(req: TTSRequest): Promise<TTSResult> {
    let failure: unknown;
    // A pronunciation-pinned request may only go to a backend that honors
    // the dict. Dropping the dict silently would ship exactly the
    // mispronunciation the config was written to fix — fail instead.
    const honorsDict = (providerName: string) => providerName === "minimax-tts";
    const candidates = req.pronunciations?.length
      ? [this.primary, ...this.alternatives].filter((c) =>
          honorsDict(c.provider.name),
        )
      : [this.primary, ...this.alternatives];
    if (req.pronunciations?.length && candidates.length === 0) {
      throw new TTSError(
        `audio-config pronunciations require direct MiniMax TTS, but no ` +
          `backend in the narration chain honors the dict (chain: ` +
          `${[this.primary, ...this.alternatives].map((c) => c.provider.name).join(" -> ")})`,
        this.name,
      );
    }
    for (const candidate of candidates) {
      const { provider } = candidate;
      if (this.quotaExhausted.has(provider.name)) continue;
      const voice =
        candidate === this.primary ||
        (routeName(this.primary.provider).includes("minimax") &&
          routeName(provider).includes("minimax"))
          ? req.voice
          : candidate.voice;
      try {
        const result = await provider.synthesize({ ...req, voice });
        if (candidate === this.primary) return result;
        return { ...result, servedBy: { provider: provider.name, voice } };
      } catch (error) {
        failure = error;
        if (
          error instanceof TTSError &&
          (error.status === 2056 ||
            /quota exhausted|usage limit reached/i.test(error.message))
        ) {
          this.quotaExhausted.add(provider.name);
        }
        if (candidate === this.alternatives.at(-1)) throw error;
        console.warn(
          `warning: ${provider.name} synthesis failed, trying the next available TTS backend`,
        );
      }
    }
    throw (
      failure ?? new TTSError("No available fallback TTS backend", this.name)
    );
  }
}
