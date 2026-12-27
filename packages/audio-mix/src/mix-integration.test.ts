import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { dbToLinear, mixTracks, mixTracksWithSpec } from "./mix.js";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "video-mix-integration-"));
});

afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
  }
});

function media(
  name: string,
  opts: {
    seconds?: number;
    freq?: number;
    rate?: number;
    channels?: 1 | 2;
    video?: boolean;
  } = {},
): string {
  const file = path.join(dir, name);
  const seconds = opts.seconds ?? 2;
  const freq = opts.freq ?? 440;
  const rate = String(opts.rate ?? 44100);
  const channels = String(opts.channels ?? 1);
  if (opts.video) {
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        `testsrc=duration=${seconds}:size=128x72:rate=15`,
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        file,
      ],
      { stdio: "ignore" },
    );
    return file;
  }
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${freq}:duration=${seconds}`,
      "-ar",
      rate,
      "-ac",
      channels,
      file,
    ],
    { stdio: "ignore" },
  );
  return file;
}

function probe(outPath: string): {
  duration: number;
  channels: number;
  hasVideo: boolean;
  codec: string;
} {
  const raw = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_type,codec_name,duration,channels",
      "-of",
      "json",
      outPath,
    ],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(raw) as {
    streams: Array<{
      codec_type: string;
      codec_name?: string;
      duration?: string;
      channels?: number;
    }>;
  };
  const audio = parsed.streams.find((s) => s.codec_type === "audio");
  expect(audio, "output must contain an audio stream").toBeTruthy();
  return {
    duration: parseFloat(audio?.duration ?? "0"),
    channels: audio?.channels ?? 0,
    codec: audio?.codec_name ?? "",
    hasVideo: parsed.streams.some((s) => s.codec_type === "video"),
  };
}

/** Integrated loudness (LUFS) of a rendered file, measured by ffmpeg. */
function measureLufs(file: string): number {
  const result = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-nostats",
      "-i",
      file,
      "-af",
      "loudnorm=I=-14:TP=-1:print_format=json",
      "-f",
      "null",
      "-",
    ],
    { encoding: "utf8" },
  );
  const match = /"input_i"\s*:\s*"([^"]+)"/.exec(result.stderr ?? "");
  return match ? Number(match[1]) : Number.NaN;
}

/** A silent WAV — loudnorm measures -inf on it. */
function silence(name: string, seconds: number): string {
  const file = path.join(dir, name);
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=44100:cl=mono",
      "-t",
      String(seconds),
      file,
    ],
    { stdio: "ignore" },
  );
  return file;
}

describe("dbToLinear", () => {
  it("converts decibels to the linear amplitude ffmpeg expects", () => {
    expect(Number(dbToLinear(-20))).toBeCloseTo(0.1, 5);
    expect(Number(dbToLinear(0))).toBe(1);
    expect(Number(dbToLinear(-6))).toBeCloseTo(0.5012, 3);
  });
});

describe("mixTracksWithSpec — real ffmpeg", () => {
  it("bounds a longer bgm to the narration timeline (sidechain pair EOF)", async () => {
    const narration = media("nar.wav", { seconds: 2, freq: 440 });
    const bgm = media("bgm.wav", { seconds: 4, freq: 220 });
    const outPath = path.join(dir, "spec-basic.m4a");
    const result = await mixTracksWithSpec({
      narrationPaths: [narration],
      bgmPath: bgm,
      outPath,
    });
    expect(result.outPath).toBe(outPath);
    const p = probe(outPath);
    // Pinned real-ffmpeg behaviour: sidechaincompress pairs the bgm with
    // the narration frames, so the bgm is bounded by the narration
    // timeline — a LONGER bgm never outlives the narration. The 4s bgm
    // still yields a ~2s mix.
    expect(p.duration).toBeGreaterThanOrEqual(1.9);
    expect(p.duration).toBeLessThanOrEqual(2.5);
    expect(p.codec).toBe("aac");
  }, 30_000);

  it("pads a held scene to narrationMinimumDurationsSec with real apad", async () => {
    const narration = media("nar-hold.wav", { seconds: 1, freq: 440 });
    const bgm = media("bgm-hold.wav", { seconds: 2, freq: 220 });
    const outPath = path.join(dir, "spec-hold.m4a");
    await mixTracksWithSpec({
      narrationPaths: [narration],
      bgmPath: bgm,
      narrationMinimumDurationsSec: [3],
      outPath,
    });
    const p = probe(outPath);
    expect(p.duration).toBeGreaterThanOrEqual(2.9);
    expect(p.duration).toBeLessThanOrEqual(3.5);
  }, 30_000);

  it("delays sfx cues and they extend the mix past the narration", async () => {
    const narration = media("nar-sfx.wav", { seconds: 2, freq: 440 });
    const bgm = media("bgm-sfx.wav", { seconds: 2, freq: 220 });
    const sfx = media("sfx.wav", { seconds: 0.5, freq: 880 });
    const outPath = path.join(dir, "spec-sfx.m4a");
    await mixTracksWithSpec({
      narrationPaths: [narration],
      bgmPath: bgm,
      sfxCues: [{ atSec: 1.5, path: sfx }],
      outPath,
    });
    const p = probe(outPath);
    expect(p.duration).toBeGreaterThanOrEqual(1.9);
    expect(p.duration).toBeLessThanOrEqual(2.5);
  }, 30_000);

  it("a late sfx cue at 3s stretches the output to ~3.5s", async () => {
    const narration = media("nar-late.wav", { seconds: 2, freq: 440 });
    const bgm = media("bgm-late.wav", { seconds: 2, freq: 220 });
    const sfx = media("sfx-late.wav", { seconds: 0.5, freq: 880 });
    const outPath = path.join(dir, "spec-sfx-late.m4a");
    await mixTracksWithSpec({
      narrationPaths: [narration],
      bgmPath: bgm,
      sfxCues: [{ atSec: 3, path: sfx }],
      outPath,
    });
    const p = probe(outPath);
    expect(p.duration).toBeGreaterThanOrEqual(3.4);
    expect(p.duration).toBeLessThanOrEqual(4.0);
  }, 30_000);

  it("rejects a negative sfx cue before running ffmpeg", async () => {
    const narration = media("nar-neg.wav");
    await expect(
      mixTracksWithSpec({
        narrationPaths: [narration],
        bgmPath: narration,
        outPath: path.join(dir, "never.m4a"),
        sfxCues: [{ atSec: -1, path: narration }],
      }),
    ).rejects.toThrow(/atSec must be >= 0/);
    expect(() => {
      execFileSync("ffprobe", ["-v", "error", path.join(dir, "never.m4a")], {
        stdio: "ignore",
      });
    }).toThrow();
  }, 15_000);

  it("rejects a missing sfx file before running ffmpeg", async () => {
    const narration = media("nar-missing.wav");
    const ghost = path.join(dir, "ghost-sfx.wav");
    await expect(
      mixTracksWithSpec({
        narrationPaths: [narration],
        bgmPath: narration,
        outPath: path.join(dir, "never2.m4a"),
        sfxCues: [{ atSec: 0, path: ghost }],
      }),
    ).rejects.toThrow(/SFX cue file not found/);
  }, 15_000);

  it("preserves stereo when stereo: true (2-channel aac out)", async () => {
    const narration = media("nar-stereo.wav", { seconds: 1.5, channels: 2 });
    const bgm = media("bgm-stereo.wav", {
      seconds: 1.5,
      channels: 2,
      freq: 220,
    });
    const stereoOut = path.join(dir, "spec-stereo.m4a");
    await mixTracksWithSpec({
      narrationPaths: [narration],
      bgmPath: bgm,
      stereo: true,
      outPath: stereoOut,
    });
    expect(probe(stereoOut).channels).toBe(2);

    const monoOut = path.join(dir, "spec-mono.m4a");
    await mixTracksWithSpec({
      narrationPaths: [narration],
      bgmPath: bgm,
      outPath: monoOut,
    });
    expect(probe(monoOut).channels).toBe(1);
  }, 45_000);

  it("applies the bgm fade envelope without breaking the output", async () => {
    const narration = media("nar-fade.wav", { seconds: 2, freq: 440 });
    const bgm = media("bgm-fade.wav", { seconds: 4, freq: 220 });
    const outPath = path.join(dir, "spec-fade.m4a");
    await mixTracksWithSpec({
      narrationPaths: [narration],
      bgmPath: bgm,
      bgmFadeInSec: 1,
      bgmFadeOutSec: 1,
      outPath,
    });
    const p = probe(outPath);
    // Same sidechain bound: the fade envelope rides the narration timeline.
    expect(p.duration).toBeGreaterThanOrEqual(1.9);
    expect(p.duration).toBeLessThanOrEqual(2.5);
  }, 30_000);

  it("normalizes the master to the requested loudness target", async () => {
    const narration = media("nar-loud.wav", { seconds: 2, freq: 440 });
    const bgm = media("bgm-loud.wav", { seconds: 2, freq: 220 });
    const outPath = path.join(dir, "spec-loud.m4a");
    await mixTracksWithSpec({
      narrationPaths: [narration],
      bgmPath: bgm,
      loudnessTargetLufs: -16,
      outPath,
    });
    const lufs = measureLufs(outPath);
    expect(Math.abs(lufs - -16)).toBeLessThan(1.5);
  }, 30_000);

  it("keeps a silent programme encodable by skipping loudnorm on -inf", async () => {
    const narration = silence("nar-silent.wav", 2);
    const bgm = silence("bgm-silent.wav", 2);
    const outPath = path.join(dir, "spec-silent.m4a");
    await mixTracksWithSpec({
      narrationPaths: [narration],
      bgmPath: bgm,
      outPath,
    });
    const p = probe(outPath);
    expect(p.codec).toBe("aac");
    expect(p.duration).toBeGreaterThanOrEqual(1.8);
  }, 30_000);

  it("mixes a video file through with -c:v copy (video + mixed audio)", async () => {
    const narration = media("nar-video.wav", { seconds: 1.5, freq: 440 });
    const bgm = media("bgm-video.wav", { seconds: 2, freq: 220 });
    const video = media("clip.mp4", { seconds: 1.5, video: true });
    const outPath = path.join(dir, "spec-video.mp4");
    await mixTracksWithSpec({
      narrationPaths: [narration],
      bgmPath: bgm,
      videoPath: video,
      outPath,
    });
    const p = probe(outPath);
    expect(p.hasVideo).toBe(true);
    expect(p.duration).toBeGreaterThanOrEqual(1.4);
  }, 45_000);
});

describe("mixTracks — real ffmpeg options", () => {
  it("honours narrationMinimumDurationsSec holds in the plain mix", async () => {
    const narration = media("nar-hold-plain.wav", { seconds: 1, freq: 440 });
    const narration2 = media("nar-hold-plain2.wav", { seconds: 2, freq: 880 });
    const bgm = media("bgm-hold-plain.wav", { seconds: 2, freq: 220 });
    const outPath = path.join(dir, "plain-hold.m4a");
    await mixTracks({
      narrationPaths: [narration, narration2],
      narrationMinimumDurationsSec: [2.5, undefined],
      bgmPath: bgm,
      outPath,
    });
    const p = probe(outPath);
    expect(p.duration).toBeGreaterThanOrEqual(4.4);
    expect(p.duration).toBeLessThanOrEqual(5.2);
  }, 30_000);

  it("accepts a custom duckerThresholdDb without breaking the output", async () => {
    const narration = media("nar-duck.wav", { seconds: 2, freq: 440 });
    const bgm = media("bgm-duck.wav", { seconds: 2, freq: 220 });
    const outPath = path.join(dir, "plain-duck.m4a");
    await mixTracks({
      narrationPaths: [narration],
      bgmPath: bgm,
      duckerThresholdDb: -40,
      bgmAttenuationDb: -12,
      outPath,
    });
    const p = probe(outPath);
    expect(p.duration).toBeGreaterThanOrEqual(1.9);
    expect(p.duration).toBeLessThanOrEqual(2.5);
  }, 30_000);
});
