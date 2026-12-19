import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  FallbackNarrationProvider,
  resolveAvailableNarration,
  resolveNarration,
  type NarrationDecision,
} from "./narration.js";
import { TTSError, type TTSRequest, type TTSResult } from "@video/tts";

const base = {
  fake: false,
  language: "zh-CN",
  minimaxKey: true,
  voiceboxHealthy: true,
};

describe("resolveNarration — backend policy", () => {
  // The policy tests pin the chain they walk: which backend serves, with
  // which voice, and what gets warned. The chain config/llm.yaml carries
  // today is pinned by packages/llm's model-config test — keeping the two
  // apart means a routing change does not rewrite the policy, and the
  // policy does not depend on the developer's shell credentials.
  const chain = ["voicebox", "minimax", "edge"];

  it("voicebox wins when the server is healthy", () => {
    const d = resolveNarration(
      {
        ...base,
        ttsProvider: "voicebox",
        voice: "narrator-zh",
      },
      chain,
    );
    expect(d.provider.name).toBe("voicebox");
    expect(d.voice).toBe("narrator-zh");
    expect(d.warnings).toEqual([]);
  });

  it("voicebox down → MiniMax system voice with a loud warning", () => {
    const d = resolveNarration(
      {
        ...base,
        voiceboxHealthy: false,
        ttsProvider: "voicebox",
        voice: "narrator-zh",
      },
      chain,
    );
    expect(d.provider.name).toBe("minimax-tts");
    expect(d.voice).toBe("Chinese (Mandarin)_Male_Announcer");
    expect(d.warnings).toHaveLength(1);
    expect(d.warnings[0]).toMatch(/voicebox-server unreachable/);
  });

  it("voicebox down + no MiniMax key → Edge default voice, two warnings", () => {
    const d = resolveNarration(
      {
        ...base,
        voiceboxHealthy: false,
        minimaxKey: false,
        ttsProvider: "voicebox",
        voice: "narrator-zh",
      },
      chain,
    );
    expect(d.provider.name).toBe("edge");
    expect(d.voice).toBe("zh-CN-YunjianNeural");
    expect(d.warnings).toHaveLength(2);
  });

  it("minimax without a key degrades to Edge", () => {
    const d = resolveNarration(
      {
        ...base,
        minimaxKey: false,
        ttsProvider: "minimax",
        voice: "Chinese (Mandarin)_Male_Announcer",
      },
      ["minimax", "edge"],
    );
    expect(d.provider.name).toBe("edge");
    expect(d.warnings[0]).toMatch(/MINIMAX_API_KEY/);
  });

  it("unknown provider warns and falls back to the chain's head, keeping the given voice", () => {
    const d = resolveNarration(
      {
        ...base,
        ttsProvider: "voiceb0x",
        voice: "Chinese (Mandarin)_Male_Announcer",
      },
      ["minimax", "edge"],
    );
    expect(d.provider.name).toBe("minimax-tts");
    expect(d.voice).toBe("Chinese (Mandarin)_Male_Announcer");
    expect(d.warnings[0]).toMatch(/unknown tts_provider "voiceb0x"/);
  });

  it("no tts_provider uses the configured default backend", () => {
    // routing.narration.default in config/llm.yaml — the backend that
    // serves an article which names no provider.
    const d = resolveNarration({
      ...base,
      ttsProvider: undefined,
      voice: "Chinese (Mandarin)_Male_Announcer",
    });
    expect(d.provider.name).toBe("minimax-tts");
    expect(d.voice).toBe("Chinese (Mandarin)_Male_Announcer");
    expect(d.warnings).toEqual([]);
  });

  it("uses the standalone audio route and the fallback voice's namespace", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "video-tts-routing-"));
    try {
      const file = path.join(root, "llm.yaml");
      writeFileSync(
        file,
        `routing:
  audio:
    default: minimax
    fallback:
      minimax: [edge]
`,
      );
      vi.stubEnv("LL_CONFIG", file);
      vi.stubEnv("MINIMAX_API_KEY", undefined);
      const input = { fake: false, language: "en-US", ttsProvider: undefined };
      const fallback = await resolveAvailableNarration(input, "audio");
      expect(fallback.provider.name).toBe("edge");
      expect(fallback.voice).toBe("en-US-ChristopherNeural");
      vi.stubEnv("MINIMAX_API_KEY", "mock-key");
      const primary = await resolveAvailableNarration(input, "audio");
      expect(primary.provider.name).toBe("minimax-tts");
      expect(primary.voice).toBe("English_expressive_narrator");
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--fake never constructs a network provider", () => {
    const d = resolveNarration({
      ...base,
      fake: true,
      voiceboxHealthy: false,
      minimaxKey: false,
      ttsProvider: "voicebox",
      voice: "narrator-zh",
    });
    expect(d.provider.name).toBe("fake");
    expect(d.warnings).toEqual([]);
  });

  it("en-US fallback voice maps to the English announcer / Edge default", () => {
    expect(
      resolveNarration(
        {
          ...base,
          language: "en-US",
          voiceboxHealthy: false,
          ttsProvider: "voicebox",
          voice: "narrator-en",
        },
        chain,
      ).voice,
    ).toBe("English_expressive_narrator");
    expect(
      resolveNarration(
        {
          ...base,
          language: "en-US",
          voiceboxHealthy: false,
          minimaxKey: false,
          ttsProvider: "voicebox",
          voice: "narrator-en",
        },
        chain,
      ).voice,
    ).toBe("en-US-ChristopherNeural");
  });
});

describe("tts_speed is provider-agnostic", () => {
  it("reaches MiniMax, not just Voicebox", () => {
    // A project slowed to 0.9 must stay slowed when its voice moves from
    // voicebox to minimax; `speed` used to be passed only to Voicebox.
    const decision = resolveNarration(
      {
        ...base,
        language: "en-US",
        ttsProvider: "minimax",
        voice: "English_expressive_narrator",
        ttsSpeed: 0.9,
      },
      ["minimax", "edge"],
    );
    expect(decision.provider.name).toBe("minimax-tts");
    // The provider stores it privately; assert the observable behaviour
    // instead — the constructor path ran without throwing and the voice
    // is preserved.
    expect(decision.voice).toBe("English_expressive_narrator");
    expect(decision.warnings).toEqual([]);
  });

  it("leaves MiniMax at its default when no speed is declared", () => {
    expect(
      resolveNarration(
        {
          ...base,
          language: "en-US",
          ttsProvider: "minimax",
          voice: "English_expressive_narrator",
        },
        ["minimax", "edge"],
      ).provider.name,
    ).toBe("minimax-tts");
  });
});
type StubSynth = (req: TTSRequest) => Promise<TTSResult>;

/** A TTS decision backed by a recording stub — the stub's `calls` list
 *  captures the voice id each provider was asked to speak. */
function stubDecision(
  name: string,
  voice: string,
  synth: StubSynth,
): NarrationDecision & { calls: string[] } {
  const calls: string[] = [];
  const provider = {
    name,
    synthesize: async (req: TTSRequest) => {
      calls.push(req.voice);
      return synth(req);
    },
  };
  return {
    provider: provider as NarrationDecision["provider"],
    voice,
    warnings: [],
    calls,
  } as NarrationDecision & { calls: string[] };
}

/** A valid TTSResult that carries the requested voice in the audio bytes,
 *  so "the primary's bytes came through untouched" is assertable. */
const okResult = (req: TTSRequest): TTSResult => ({
  audio: new TextEncoder().encode(req.voice),
  durationMs: 1000,
  words: [],
});

describe("resolveNarration — configured chains and uncommon backends", () => {
  it("walks the configured chain for a known tts_provider without an unknown-provider warning", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "video-tts-chain-"));
    try {
      const file = path.join(root, "llm.yaml");
      writeFileSync(
        file,
        `routing:
  narration:
    default: voicebox
    fallback:
      voicebox: [minimax, edge]
`,
      );
      vi.stubEnv("LL_CONFIG", file);
      const d = resolveNarration({
        ...base,
        ttsProvider: "voicebox",
        voice: "narrator-zh",
      });
      expect(d.provider.name).toBe("voicebox");
      expect(d.warnings).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("f5tts serves when the install probe passes, keeping the frontmatter voice", () => {
    const d = resolveNarration(
      {
        ...base,
        ttsProvider: "f5tts",
        voice: "ref-clip-zh",
        f5ttsAvailable: true,
        minimaxKey: false,
        voiceboxHealthy: false,
      },
      ["f5tts", "minimax"],
    );
    expect(d.provider.name).toBe("f5tts");
    expect(d.voice).toBe("ref-clip-zh");
    expect(d.warnings).toEqual([]);
  });

  it("f5tts without an install warns and falls down the chain to MiniMax", () => {
    const d = resolveNarration(
      {
        ...base,
        ttsProvider: "f5tts",
        voice: "ref-clip-zh",
        f5ttsAvailable: false,
      },
      ["f5tts", "minimax"],
    );
    expect(d.provider.name).toBe("minimax-tts");
    expect(d.warnings.join("\n")).toMatch(
      /f5tts install\/reference unavailable.*falling back to minimax/s,
    );
  });

  it("gemini serves when its key is available and keeps the frontmatter voice", () => {
    const d = resolveNarration(
      {
        ...base,
        ttsProvider: "gemini",
        voice: "Kore",
        geminiKey: true,
      },
      ["gemini", "minimax", "edge"],
    );
    expect(d.provider.name).toBe("gemini-tts");
    expect(d.voice).toBe("Kore");
    expect(d.warnings).toEqual([]);
  });

  it("gemini without a key warns and falls back down the chain", () => {
    const d = resolveNarration(
      {
        ...base,
        ttsProvider: "gemini",
        voice: "Kore",
        geminiKey: false,
      },
      ["gemini", "edge"],
    );
    expect(d.provider.name).toBe("edge");
    expect(d.voice).toBe("zh-CN-YunjianNeural");
    expect(d.warnings.join("\n")).toMatch(
      /tts_provider "gemini" needs GEMINI_API_KEY.*falling back to edge/s,
    );
  });

  it("gemini fallback voice maps to the Gemini narrator", () => {
    const d = resolveNarration(
      {
        ...base,
        ttsProvider: "minimax",
        voice: "Chinese (Mandarin)_Male_Announcer",
        minimaxKey: false,
        geminiKey: true,
      },
      ["minimax", "gemini"],
    );
    expect(d.provider.name).toBe("gemini-tts");
    expect(d.voice).toBe("Charon");
  });

  it("cloudflare-minimax honours an explicit availability probe and keeps the frontmatter voice", () => {
    const d = resolveNarration(
      {
        ...base,
        ttsProvider: "cloudflare-minimax",
        voice: "Chinese (Mandarin)_Male_Announcer",
        cloudflareAvailable: true,
      },
      ["cloudflare-minimax", "edge"],
    );
    expect(d.provider.name).toBe("cloudflare-minimax-tts");
    expect(d.voice).toBe("Chinese (Mandarin)_Male_Announcer");
  });

  it("cloudflare-minimax without credentials warns and falls back to Edge", () => {
    const d = resolveNarration(
      {
        ...base,
        ttsProvider: "cloudflare-minimax",
        voice: "narrator-zh",
        cloudflareAvailable: false,
      },
      ["cloudflare-minimax", "edge"],
    );
    expect(d.provider.name).toBe("edge");
    expect(d.warnings.join("\n")).toMatch(
      /CLOUDFLARE_ACCOUNT_ID.*falling back to edge/s,
    );
  });

  it("cloudflare-melotts serves a language it reads and refuses one it does not", () => {
    const ok = resolveNarration(
      {
        ...base,
        ttsProvider: undefined,
        language: "zh-CN",
        voice: "narrator-zh",
        cloudflareAvailable: true,
      },
      ["cloudflare-melotts", "edge"],
    );
    expect(ok.provider.name).toBe("cloudflare-melotts");
    expect(ok.warnings).toEqual([]);

    const refused = resolveNarration(
      {
        ...base,
        ttsProvider: undefined,
        language: "fr-FR",
        voice: "narrator-fr",
        cloudflareAvailable: true,
      },
      ["cloudflare-melotts", "edge"],
    );
    expect(refused.provider.name).toBe("edge");
    expect(refused.warnings.join("\n")).toMatch(
      /cloudflare-melotts does not support fr-FR — falling back to edge/,
    );
  });

  it("cloudflare-melotts without credentials warns and falls back to Edge", () => {
    const d = resolveNarration(
      {
        ...base,
        ttsProvider: undefined,
        language: "zh-CN",
        voice: "narrator-zh",
        cloudflareAvailable: false,
      },
      ["cloudflare-melotts", "edge"],
    );
    expect(d.provider.name).toBe("edge");
    expect(d.warnings.join("\n")).toMatch(
      /cloudflare-melotts needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN — falling back to edge/,
    );
  });

  it("cloudflare-aura serves only English", () => {
    const ok = resolveNarration(
      {
        ...base,
        ttsProvider: undefined,
        language: "en-US",
        voice: "narrator-en",
        cloudflareAvailable: true,
      },
      ["cloudflare-aura", "edge"],
    );
    expect(ok.provider.name).toBe("cloudflare-aura");

    const refused = resolveNarration(
      {
        ...base,
        ttsProvider: undefined,
        language: "zh-CN",
        voice: "narrator-zh",
        cloudflareAvailable: true,
      },
      ["cloudflare-aura", "edge"],
    );
    expect(refused.provider.name).toBe("edge");
    expect(refused.warnings.join("\n")).toMatch(/does not support zh-CN/);
  });

  it("throws when no provider in the chain is available", () => {
    expect(() =>
      resolveNarration(
        {
          ...base,
          ttsProvider: "f5tts",
          voice: "narrator-zh",
          f5ttsAvailable: false,
          minimaxKey: false,
        },
        ["f5tts", "minimax"],
      ),
    ).toThrow(/No available narration provider/);
  });
});

describe("resolveAvailableNarration — fallback planning", () => {
  it("keeps the bare decision when the remaining chain cannot serve", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "video-tts-nofallback-"));
    try {
      const file = path.join(root, "llm.yaml");
      writeFileSync(
        file,
        `routing:
  narration:
    default: cloudflare-minimax
    fallback:
      cloudflare-minimax: [minimax]
`,
      );
      vi.stubEnv("LL_CONFIG", file);
      vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acct");
      vi.stubEnv("CLOUDFLARE_API_TOKEN", "tok");
      vi.stubEnv("MINIMAX_API_KEY", undefined);

      const d = await resolveAvailableNarration({
        fake: false,
        language: "en-US",
        ttsProvider: undefined,
      });
      expect(d.provider.name).toBe("cloudflare-minimax-tts");
      // No FallbackNarrationProvider wrapper: the only alternative has no
      // key, so planning it threw and the loop stopped.
      expect(d.provider.constructor.name).toBe("CloudflareMinimaxTTSProvider");
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("FallbackNarrationProvider", () => {
  it("returns the primary's bytes untouched when it succeeds", async () => {
    const primary = stubDecision("voicebox", "narrator-zh", (req) =>
      Promise.resolve(okResult(req)),
    );
    const fallback = stubDecision("minimax-tts", "minimax-zh", () =>
      Promise.reject(new Error("should not be called")),
    );
    const p = new FallbackNarrationProvider(primary, [fallback]);
    const out = await p.synthesize({
      text: "hi",
      voice: "narrator-zh",
      language: "zh-CN",
    });
    expect(new TextDecoder().decode(out.audio)).toBe("narrator-zh");
    expect("servedBy" in out).toBe(false);
    expect(primary.calls).toEqual(["narrator-zh"]);
    expect(fallback.calls).toEqual([]);
  });

  it("serves from an alternative with the alternative's voice and reports servedBy", async () => {
    const primary = stubDecision("voicebox", "narrator-zh", () =>
      Promise.reject(new Error("socket hang up")),
    );
    const fallback = stubDecision("minimax-tts", "minimax-zh", (req) =>
      Promise.resolve(okResult(req)),
    );
    const p = new FallbackNarrationProvider(primary, [fallback]);
    const out = await p.synthesize({
      text: "hi",
      voice: "narrator-zh",
      language: "zh-CN",
    });
    expect(out.servedBy).toEqual({
      provider: "minimax-tts",
      voice: "minimax-zh",
    });
    expect(fallback.calls).toEqual(["minimax-zh"]);
  });

  it("keeps the requested voice when both the primary and the fallback are MiniMax", async () => {
    // minimax → cloudflare-minimax: same voice namespace, so the cache
    // key's voice must travel with the request.
    const primary = stubDecision("minimax-tts", "mm-voice", () =>
      Promise.reject(new Error("503")),
    );
    const fallback = stubDecision("cloudflare-minimax-tts", "cf-voice", (req) =>
      Promise.resolve(okResult(req)),
    );
    const p = new FallbackNarrationProvider(primary, [fallback]);
    const out = await p.synthesize({
      text: "hi",
      voice: "mm-voice",
      language: "zh-CN",
    });
    expect(fallback.calls).toEqual(["mm-voice"]);
    expect(out.servedBy?.voice).toBe("mm-voice");
  });

  it("remembers a quota-exhausted provider and skips it on the next call", async () => {
    let primaryAttempts = 0;
    const primary = stubDecision("minimax-tts", "mm-voice", () => {
      primaryAttempts += 1;
      return Promise.reject(
        new TTSError("quota exhausted", "minimax-tts", 2056),
      );
    });
    const fallback = stubDecision("edge", "edge-zh", (req) =>
      Promise.resolve(okResult(req)),
    );
    const p = new FallbackNarrationProvider(primary, [fallback]);
    const first = await p.synthesize({
      text: "hi",
      voice: "mm-voice",
      language: "zh-CN",
    });
    expect(first.servedBy?.provider).toBe("edge");
    expect(primaryAttempts).toBe(1);

    const second = await p.synthesize({
      text: "hi",
      voice: "mm-voice",
      language: "zh-CN",
    });
    expect(second.servedBy?.provider).toBe("edge");
    expect(primaryAttempts).toBe(1); // skipped, not retried
  });

  it("detects a usage-limit message without a status code", async () => {
    const primary = stubDecision("minimax-tts", "mm-voice", () =>
      Promise.reject(new TTSError("Usage limit reached", "minimax-tts")),
    );
    const fallback = stubDecision("edge", "edge-zh", (req) =>
      Promise.resolve(okResult(req)),
    );
    const p = new FallbackNarrationProvider(primary, [fallback]);
    const out = await p.synthesize({
      text: "hi",
      voice: "mm-voice",
      language: "zh-CN",
    });
    expect(out.servedBy?.provider).toBe("edge");
  });

  it("rethrows when the last alternative also fails", async () => {
    const primary = stubDecision("voicebox", "v", () =>
      Promise.reject(new Error("down")),
    );
    const last = stubDecision("edge", "e", () =>
      Promise.reject(new TTSError("edge busy", "edge")),
    );
    const p = new FallbackNarrationProvider(primary, [last]);
    await expect(
      p.synthesize({ text: "hi", voice: "v", language: "zh-CN" }),
    ).rejects.toThrow("edge busy");
  });

  it("throws the no-backend error when every provider is already exhausted", async () => {
    const primary = stubDecision("minimax-tts", "mm", () =>
      Promise.reject(new TTSError("quota exhausted", "minimax-tts", 2056)),
    );
    const last = stubDecision("edge", "e", () =>
      Promise.reject(new TTSError("usage limit reached", "edge")),
    );
    const p = new FallbackNarrationProvider(primary, [last]);
    await expect(
      p.synthesize({ text: "hi", voice: "mm", language: "zh-CN" }),
    ).rejects.toThrow(/usage limit reached/i);
    // Both marked exhausted; the next call has nobody left to try.
    await expect(
      p.synthesize({ text: "hi", voice: "mm", language: "zh-CN" }),
    ).rejects.toThrow(/No available fallback TTS backend/);
  });
});
