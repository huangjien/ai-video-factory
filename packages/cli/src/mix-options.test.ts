import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadAudioConfig, mixOptionsFromAudioConfig } from "@video/make";

function tempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "video-mixopts-"));
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(dir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body, "utf8");
  }
  return dir;
}

describe("mixOptionsFromAudioConfig", () => {
  it("reads the BGM, the fades and the cues from audio-config.yaml", async () => {
    // The regression (2026-11-16): `video mix` ignored audio-config.yaml
    // and mixed whatever mix.yaml said — a file the pipeline does not
    // write — so the command played a DIFFERENT track with no cues.
    const dir = tempProject({
      "audio-config.yaml":
        'bgm: "light-gravity"\nbgm_fade_in_sec: 2\nbgm_fade_out_sec: 2.5\nloudness_target_lufs: -16\nsfx_lead_sec: 0.4\nsfx:\n  scene_1: whoosh\n  scene_10: ding\n',
      "assets/audio-assets/bgm/light-gravity.wav": "not really audio",
    });
    try {
      const opts = await mixOptionsFromAudioConfig(
        dir,
        await loadAudioConfig(dir),
      );
      expect(opts.bgmPath).toContain("light-gravity");
      expect(opts.bgmFadeInSec).toBe(2);
      expect(opts.bgmFadeOutSec).toBe(2.5);
      expect(opts.loudnessTargetLufs).toBe(-16);
      expect(opts.sfxLeadSec).toBe(0.4);
      expect(opts.sfx).toEqual({ scene_1: "whoosh", scene_10: "ding" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("works on a project with no audio-config.yaml at all", async () => {
    const dir = tempProject({});
    try {
      const opts = await mixOptionsFromAudioConfig(
        dir,
        await loadAudioConfig(dir),
      );
      expect(opts.bgmPath).toBeUndefined();
      expect(opts.sfx).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
