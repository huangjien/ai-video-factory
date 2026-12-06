import { mediaRouting, providerChain } from "@video/llm";
import {
  CloudflareMinimaxTTSProvider,
  EdgeTTSProvider,
  FakeTTSProvider,
  F5TTSProvider,
  MinimaxTTSProvider,
  VoiceboxTTSProvider,
  minimaxSystemVoice,
  f5ttsStatus,
  voiceboxStatus,
  type TTSProvider,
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
) {
  const route = mediaRouting(routeKey);
  switch (preferred) {
    case "minimax":
    case "cloudflare-minimax":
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
      case "minimax":
        if (input.minimaxKey) {
          return {
            provider: new MinimaxTTSProvider(
              primary === "minimax" && input.ttsSpeed !== undefined
                ? { speed: input.ttsSpeed }
                : {},
            ),
            voice: fallback ? minimaxSystemVoice(input.language) : input.voice,
            warnings,
          };
        }
        warnings.push('tts_provider "minimax" needs MINIMAX_API_KEY');
        break;
      case "cloudflare-minimax":
        if (
          chain.length === 1 ||
          (process.env["CLOUDFLARE_ACCOUNT_ID"] &&
            process.env["CLOUDFLARE_API_TOKEN"])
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
    "voice" | "voiceboxHealthy" | "f5ttsAvailable" | "minimaxKey"
  > & { voice?: string | undefined },
  route: NarrationRoute = "narration",
): Promise<NarrationDecision> {
  const chain = input.fake ? [] : narrationChain(input.ttsProvider, route);
  const voice = effectiveTtsVoice(
    input.voice,
    input.language,
    chain[0] ?? input.ttsProvider,
  );
  return resolveNarration(
    {
      ...input,
      voice,
      voiceboxHealthy:
        chain.includes("voicebox") && (await voiceboxStatus()).healthy,
      f5ttsAvailable:
        chain.includes("f5tts") && (await f5ttsStatus()).available,
      minimaxKey: Boolean(process.env["MINIMAX_API_KEY"]),
    },
    chain,
  );
}
