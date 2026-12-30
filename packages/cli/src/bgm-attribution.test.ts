import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { appendBgmAttribution, collectBgmTags } from "./bgm-attribution.js";

/**
 * The attribution block rides in packaged descriptions whenever the
 * project's audio-config names a third-party (licensed) BGM track.
 * Fixtures write audio-config.yaml into a temp project dir; the real
 * catalogue in packages/prompts/prompts/music.json backs the mapping
 * (classical-gymnopedie-no-3 = licensed YTA, chinese-fanju = in-house).
 */

const LICENSED = "classical-gymnopedie-no-3";
const SYNTH = "chinese-fanju";

function projectWith(audioConfig: string | null): string {
  const dir = mkdtempSync(path.join(tmpdir(), "bgm-attrib-"));
  if (audioConfig !== null) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "audio-config.yaml"), audioConfig);
  }
  return dir;
}

describe("collectBgmTags", () => {
  it("unions bgm and bgm_tracks, dropping file-path tracks", () => {
    expect(
      collectBgmTags({
        bgm: LICENSED,
        bgm_tracks: [{ track: "assets/bgm/local-take.wav" }, { track: SYNTH }],
      }),
    ).toEqual([LICENSED, SYNTH]);
  });

  it("tolerates null/absent fields", () => {
    expect(collectBgmTags({ bgm: null })).toEqual([]);
    expect(collectBgmTags(undefined)).toEqual([]);
  });
});

describe("appendBgmAttribution", () => {
  it("returns the description unchanged with no audio-config", () => {
    const dir = projectWith(null);
    try {
      expect(appendBgmAttribution("intro text", dir)).toBe("intro text");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns the description unchanged for an unparseable audio-config", () => {
    const dir = projectWith("bgm: [unclosed");
    try {
      expect(appendBgmAttribution("intro text", dir)).toBe("intro text");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adds no credits for in-house synth tracks", () => {
    const dir = projectWith(`bgm: ${SYNTH}\n`);
    try {
      expect(appendBgmAttribution("intro text", dir)).toBe("intro text");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("appends one credit block for a licensed track", () => {
    const dir = projectWith(`bgm: ${LICENSED}\n`);
    try {
      const out = appendBgmAttribution("intro text", dir);
      expect(out.startsWith("intro text\n\nMusic credits:\n")).toBe(true);
      expect(out).toContain(
        "Wahneta Meixsell (Satie) - Gymnopedie No. 3 · " +
          "YouTube Audio Library terms (free commercial use) · " +
          "https://www.youtube.com/watch?v=eO2MmgE7IXk",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dedups a track named by both bgm and bgm_tracks", () => {
    const dir = projectWith(
      `bgm: ${LICENSED}\nbgm_tracks:\n  - { track: ${LICENSED}, until_sec: 18 }\n`,
    );
    try {
      const out = appendBgmAttribution("intro", dir);
      expect(out.split("Wahneta Meixsell (Satie)")).toHaveLength(2); // block + one credit
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("truncates the description under a platform cap, never the credits", () => {
    const dir = projectWith(`bgm: ${LICENSED}\n`);
    try {
      const long = "x".repeat(300);
      const cap = 200;
      const out = appendBgmAttribution(long, dir, cap);
      expect(out.length).toBeLessThanOrEqual(cap);
      expect(out.endsWith("Music credits:")).toBe(false);
      expect(out).toContain("Gymnopedie No. 3");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
