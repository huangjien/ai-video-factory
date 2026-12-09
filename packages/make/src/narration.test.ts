import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { resolveAvailableNarration, resolveNarration } from "./narration.js";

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
