import { beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The mixer shells out to ffmpeg twice per mix (concat + final) and probes
// the concatenated narration via @video/media. Mock both so these tests
// pin the *argument contracts* — the CLI shapes handed to execFile —
// deterministically and offline. Real-ffmpeg behavior lives in mix.test.ts
// and mix-with-spec.test.ts.
const { execFileMock, probeMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
  probeMock: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  execFile: execFileMock,
}));

vi.mock("@video/media", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@video/media")>();
  return { ...actual, probeAudioDuration: probeMock };
});

import { mixTracks, mixTracksWithSpec } from "./index.js";

// promisify(execFile) runs at import time in the module under test, so the
// mock must honor the callback convention: (cmd, args, opts, cb).
execFileMock.mockImplementation(
  (
    _cmd: string,
    args: string[],
    _opts: unknown,
    cb: (err: null, stdout: string, stderr: string) => void,
  ) => {
    cb(null, "", "");
  },
);

function ffmpegCalls(): string[][] {
  return execFileMock.mock.calls.map((call) => call[1] as string[]);
}

let dir: string;
let narration: string;
let bgm: string;

beforeEach(() => {
  execFileMock.mockClear();
  probeMock.mockResolvedValue(10);
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = mkdtempSync(path.join(tmpdir(), "mix-units-"));
  narration = path.join(dir, "nar.wav");
  bgm = path.join(dir, "bgm.wav");
  writeFileSync(narration, "x");
  writeFileSync(bgm, "x");
});

describe("mixTracks — argument contracts (ffmpeg mocked)", () => {
  it("throws before touching ffmpeg when narrationPaths is empty", async () => {
    await expect(
      mixTracks({
        narrationPaths: [],
        bgmPath: bgm,
        outPath: path.join(dir, "out.wav"),
      }),
    ).rejects.toThrow("at least one narration path is required");
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("pads a lone narration via -af apad when a minimum duration is given", async () => {
    const outPath = path.join(dir, "out.wav");
    await mixTracks({
      narrationPaths: [narration],
      narrationMinimumDurationsSec: [3.5],
      bgmPath: bgm,
      outPath,
    });
    const concatCall = ffmpegCalls()[0]!;
    expect(concatCall).toContain(narration);
    const af = concatCall[concatCall.indexOf("-af") + 1]!;
    expect(af).toContain("apad=whole_dur=3.5");
    expect(af).toContain("aformat=sample_rates=44100:channel_layouts=mono");
  });

  it("skips the pad for zero, negative and non-finite minimum durations", async () => {
    const outPath = path.join(dir, "out.wav");
    await mixTracks({
      narrationPaths: [narration, narration],
      narrationMinimumDurationsSec: [0, Number.NaN],
      bgmPath: bgm,
      outPath,
    });
    const filter =
      ffmpegCalls()[0]![ffmpegCalls()[0]!.indexOf("-filter_complex") + 1]!;
    expect(filter).not.toContain("apad");
    expect(filter).toContain("concat=n=2:v=0:a=1");
    expect(filter).toContain("[scene0][scene1]");
  });

  it("mixes video through when videoPath exists (mapped as input 2, codec copy)", async () => {
    const video = path.join(dir, "v.mp4");
    writeFileSync(video, "x");
    const outPath = path.join(dir, "out.mp4");
    await mixTracks({
      narrationPaths: [narration],
      bgmPath: bgm,
      videoPath: video,
      outPath,
    });
    const mix = ffmpegCalls()[1]!;
    expect(mix.filter((a) => a === "-i")).toHaveLength(3);
    expect(mix).toContain("-map");
    expect(mix).toContain("2:v");
    expect(mix).toContain("copy");
    expect(mix.indexOf("-movflags")).toBeLessThan(mix.indexOf(outPath));
    expect(mix.indexOf("-b:a")).toBeLessThan(mix.indexOf(outPath));
  });

  it("ignores a videoPath that does not exist on disk", async () => {
    const outPath = path.join(dir, "out.wav");
    await mixTracks({
      narrationPaths: [narration],
      bgmPath: bgm,
      videoPath: path.join(dir, "missing.mp4"),
      outPath,
    });
    const mix = ffmpegCalls()[1]!;
    expect(mix.filter((a) => a === "-i")).toHaveLength(2);
    expect(mix).not.toContain("copy");
  });

  it("cleans up the temp mix directory on success", async () => {
    const outPath = path.join(dir, "out.wav");
    await mixTracks({ narrationPaths: [narration], bgmPath: bgm, outPath });
    const leftovers = execFileMock.mock.calls.map((c) => c[1] as string[]);
    const tmpInputs = leftovers.flat().filter((a) => a.includes(".mix-"));
    expect(tmpInputs.length).toBeGreaterThan(0);
    const tmpDir = path.dirname(tmpInputs[0]!);
    expect(existsSync(tmpDir)).toBe(false);
  });
});

describe("mixTracksWithSpec — validation and argument contracts (ffmpeg mocked)", () => {
  const base = () => ({
    narrationPaths: [narration],
    bgmPath: bgm,
    outPath: path.join(dir, "out.wav"),
  });

  it("throws when narrationPaths is empty", async () => {
    await expect(
      mixTracksWithSpec({ ...base(), narrationPaths: [] }),
    ).rejects.toThrow("at least one narration path is required");
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("rejects a negative SFX cue time before any ffmpeg call", async () => {
    await expect(
      mixTracksWithSpec({ ...base(), sfxCues: [{ atSec: -1, path: bgm }] }),
    ).rejects.toThrow("SFX cue atSec must be >= 0 (got -1)");
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("rejects a missing SFX cue file before any ffmpeg call", async () => {
    await expect(
      mixTracksWithSpec({
        ...base(),
        sfxCues: [{ atSec: 1, path: path.join(dir, "nope.wav") }],
      }),
    ).rejects.toThrow("SFX cue file not found");
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("builds the minimal graph without stereo, cues or fades", async () => {
    await mixTracksWithSpec(base());
    const mix = ffmpegCalls()[1]!;
    const filter = mix[mix.indexOf("-filter_complex") + 1]!;
    expect(filter).toContain("[0:a]aresample=44100[nar]");
    expect(filter).toContain("apad=whole_dur=10");
    expect(filter).toContain("[0:a][bgm]amix=inputs=2:");
    expect(filter).not.toContain("afade");
    expect(filter).not.toContain("adelay");
    expect(mix).not.toContain("-ac");
  });

  it("pads the BGM to the probed narration duration in the spec graph", async () => {
    probeMock.mockResolvedValue(12.5);
    await mixTracksWithSpec(base());
    const mix = ffmpegCalls()[1]!;
    const filter = mix[mix.indexOf("-filter_complex") + 1]!;
    expect(filter).toContain("apad=whole_dur=12.5");
    // probe input is the temp concat output (input 0 of the probe command)
    expect(ffmpegCalls()[0]!.at(-1)).toContain(".mix-");
  });

  it("adds fade envelope segments when fadeIn/fadeOut are set", async () => {
    await mixTracksWithSpec({ ...base(), bgmFadeInSec: 0.5, bgmFadeOutSec: 2 });
    const mix = ffmpegCalls()[1]!;
    const filter = mix[mix.indexOf("-filter_complex") + 1]!;
    expect(filter).toContain("[bgm]afade=in:st=0:d=0.5[bgm_fi]");
    expect(filter).toContain("[bgm_fi]afade=out:st=8:d=2[bgm_fo]");
    expect(filter).toContain("[0:a][bgm_fo]amix=inputs=2:");
  });

  it("clamps negative fade values to 0 (no afade segments)", async () => {
    await mixTracksWithSpec({ ...base(), bgmFadeInSec: -3, bgmFadeOutSec: -1 });
    const mix = ffmpegCalls()[1]!;
    const filter = mix[mix.indexOf("-filter_complex") + 1]!;
    expect(filter).not.toContain("afade");
  });

  it("delays SFX cues in ms and mixes them as extra amix inputs", async () => {
    const sfx = path.join(dir, "sfx.wav");
    writeFileSync(sfx, "x");
    await mixTracksWithSpec({
      ...base(),
      sfxCues: [
        { atSec: 1.25, path: sfx },
        { atSec: 0, path: sfx },
      ],
    });
    const mix = ffmpegCalls()[1]!;
    const filter = mix[mix.indexOf("-filter_complex") + 1]!;
    expect(filter).toContain("adelay=1250|1250[sfx_0]");
    expect(filter).toContain("adelay=0|0[sfx_1]");
    expect(filter).toContain("[sfx_0][sfx_1]");
    expect(filter).toContain("amix=inputs=4:");
  });

  it("switches to stereo: aformat dry branch, stereo amix input and -ac 2", async () => {
    await mixTracksWithSpec({ ...base(), stereo: true });
    const mix = ffmpegCalls()[1]!;
    const filter = mix[mix.indexOf("-filter_complex") + 1]!;
    expect(filter).toContain("[0:a]aformat=channel_layouts=stereo[dry]");
    expect(filter).toContain("[dry][bgm]amix=inputs=2:");
    expect(mix).toEqual(expect.arrayContaining(["-ac", "2"]));
  });

  it("maps an existing video input after narration, bgm and every sfx cue", async () => {
    const video = path.join(dir, "v.mp4");
    const sfx = path.join(dir, "sfx.wav");
    writeFileSync(video, "x");
    writeFileSync(sfx, "x");
    const outPath = path.join(dir, "out.mp4");
    await mixTracksWithSpec({
      ...base(),
      videoPath: video,
      sfxCues: [{ atSec: 2, path: sfx }],
      outPath,
    });
    const mix = ffmpegCalls()[1]!;
    expect(mix.filter((a) => a === "-i")).toHaveLength(4);
    expect(mix).toContain("3:v");
    expect(mix).toContain("copy");
    expect(mix.indexOf(outPath)).toBe(mix.length - 1);
  });

  it("propagates the default attenuation and ducker threshold into the graph", async () => {
    await mixTracksWithSpec(base());
    const mix = ffmpegCalls()[1]!;
    const filter = mix[mix.indexOf("-filter_complex") + 1]!;
    expect(filter).toContain("volume=0.");
    expect(filter).toContain("sidechaincompress=threshold=0.05");
  });
});
