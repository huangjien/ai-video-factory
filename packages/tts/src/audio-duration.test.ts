import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probeAudioDuration } from "./audio-duration.js";

// Real-container fixtures, generated with ffmpeg — the same strategy as
// packages/media/src/probe-video.test.ts and the audio-mix tests.
// probeAudioDuration accepts anything ffprobe reads, so wav, mp3 and mp4
// (a video container carrying the audio track) all belong under test.
const dirs: string[] = [];

function makeFile(name: string, args: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "tts-duration-"));
  dirs.push(dir);
  const file = join(dir, name);
  execFileSync("ffmpeg", ["-y", "-v", "error", ...args, file], {
    stdio: "ignore",
  });
  return file;
}

function makeWav(seconds: number): string {
  return makeFile("a.wav", [
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=440:duration=${seconds}`,
    "-ar",
    "44100",
    "-ac",
    "1",
  ]);
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("probeAudioDuration", () => {
  it("rounds a wav's sample-accurate duration to whole ms", async () => {
    await expect(probeAudioDuration(makeWav(1.5))).resolves.toBe(1500);
  });

  it("rounds fractional seconds to the nearest ms", async () => {
    // 1.234 s at 44.1 kHz is 54419 samples = 1.233991 s → 1234 ms.
    await expect(probeAudioDuration(makeWav(1.234))).resolves.toBe(1234);
  });

  it("times an mp3", async () => {
    const file = makeFile("a.mp3", [
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=1.5",
      "-ar",
      "44100",
      "-ac",
      "1",
    ]);
    await expect(probeAudioDuration(file)).resolves.toBeCloseTo(1500, -1);
  });

  it("times audio inside a video container (mp4)", async () => {
    const file = makeFile("v.mp4", [
      "-f",
      "lavfi",
      "-i",
      "testsrc=duration=1.5:size=320x180:rate=15",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=1.5",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
    ]);
    await expect(probeAudioDuration(file)).resolves.toBeCloseTo(1500, -1);
  });

  it("returns null for a missing file instead of throwing", async () => {
    await expect(
      probeAudioDuration(join(tmpdir(), "tts-duration-missing", "nope.wav")),
    ).resolves.toBeNull();
  });

  it("returns null for bytes ffprobe cannot parse", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tts-duration-"));
    dirs.push(dir);
    const file = join(dir, "garbage.wav");
    writeFileSync(file, "this is not audio, just text\n".repeat(10));
    await expect(probeAudioDuration(file)).resolves.toBeNull();
  });

  it("returns null when ffprobe is not on PATH", async () => {
    // Fixture first — generating it needs ffmpeg, which lives on PATH too.
    const file = makeWav(0.5);
    vi.stubEnv("PATH", "/nonexistent-tts-duration-test");
    await expect(probeAudioDuration(file)).resolves.toBeNull();
  });
});
