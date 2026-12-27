import { beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const { execFileMock, probeMock } = vi.hoisted(() => {
  const execFileMock = vi.fn();
  // Node's execFile carries util.promisify.custom, which resolves
  // { stdout, stderr } — the mock needs the same contract so a
  // promisified call can read stderr (where loudnorm prints its JSON).
  (
    execFileMock as unknown as Record<symbol, unknown>
  )[Symbol.for("nodejs.util.promisify.custom")] = (
    cmd: string,
    args: string[],
    opts?: unknown,
  ) =>
    new Promise((resolve, reject) => {
      execFileMock(
        cmd,
        args,
        opts,
        (err: Error | null, stdout: string, stderr: string) =>
          err ? reject(err) : resolve({ stdout, stderr }),
      );
    });
  return { execFileMock, probeMock: vi.fn() };
});

vi.mock("node:child_process", () => ({
  execFile: execFileMock,
}));

vi.mock("@video/media", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@video/media")>();
  return { ...actual, probeAudioDuration: probeMock };
});

import {
  buildLoudnormFilter,
  mixTracks,
  mixTracksWithSpec,
  parseLoudnormMeasurement,
} from "./index.js";

/** Stderr of a loudnorm measurement pass for a sine programme. */
const LOUDNORM_JSON = `[Parsed_loudnorm_0 @ 0x0]
{
\t"input_i" : "-21.75",
\t"input_tp" : "-18.06",
\t"input_lra" : "0.00",
\t"input_thresh" : "-31.75",
\t"output_i" : "-14.05",
\t"output_tp" : "-10.31",
\t"output_lra" : "0.00",
\t"output_thresh" : "-24.05",
\t"normalization_type" : "linear",
\t"target_offset" : "0.05"
}
size=N/A time=00:00:02.00 bitrate=N/A speed=95.2x
`;

/** Stderr of a measurement on silence — loudnorm reports ±Inf. */
const LOUDNORM_SILENCE_JSON = `{
\t"input_i" : "-inf",
\t"input_tp" : "-inf",
\t"input_lra" : "0.00",
\t"input_thresh" : "-70.00",
\t"target_offset" : "inf"
}
`;

let measureStderr = "";

function ffmpegCalls(): string[][] {
  return execFileMock.mock.calls.map((call) => call[1] as string[]);
}

function finalizeCall(): string[] {
  return ffmpegCalls().at(-1)!;
}

function isMeasureCall(args: string[]): boolean {
  return args.some(
    (arg) => typeof arg === "string" && arg.includes("print_format=json"),
  );
}

let dir: string;
let narration: string;
let bgm: string;

beforeEach(() => {
  execFileMock.mockClear();
  measureStderr = "";
  // promisify(execFile) runs at import time in the module under test, so
  // the mock must honor the callback convention: (cmd, args, opts, cb).
  execFileMock.mockImplementation(
    (
      _cmd: string,
      args: string[],
      _opts: unknown,
      cb: (err: null, stdout: string, stderr: string) => void,
    ) => {
      cb(null, "", isMeasureCall(args) ? measureStderr : "");
    },
  );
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
    const mix = finalizeCall();
    expect(mix.filter((a) => a === "-i")).toHaveLength(2);
    expect(mix).toContain("-map");
    expect(mix).toContain("1:v");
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
    const mix = finalizeCall();
    expect(mix.filter((a) => a === "-i")).toHaveLength(1);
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
    expect(finalizeCall()).toEqual(expect.arrayContaining(["-ac", "2"]));
  });

  it("maps an existing video input in the final mux, after the mixed WAV", async () => {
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
    const mix = finalizeCall();
    expect(mix.filter((a) => a === "-i")).toHaveLength(2);
    expect(mix).toContain("1:v");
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

describe("loudness normalization — argument contracts (ffmpeg mocked)", () => {
  const base = () => ({
    narrationPaths: [narration],
    bgmPath: bgm,
    outPath: path.join(dir, "out.m4a"),
  });

  it("normalizes the master to -14 LUFS with a linear loudnorm built from the measurement", async () => {
    measureStderr = LOUDNORM_JSON;
    await mixTracksWithSpec(base());
    const fin = finalizeCall();
    const af = fin[fin.indexOf("-af") + 1]!;
    expect(af).toBe(
      "loudnorm=I=-14:TP=-1:LRA=11:measured_I=-21.75:measured_TP=-18.06:measured_LRA=0.00:measured_thresh=-31.75:offset=0.05:linear=true",
    );
    expect(fin.indexOf("-af")).toBeLessThan(fin.indexOf("-c:a"));
    expect(fin.indexOf("-af")).toBeLessThan(fin.indexOf("-ar"));
  });

  it("applies the same normalization on the plain two-layer mix", async () => {
    measureStderr = LOUDNORM_JSON;
    await mixTracks(base());
    const fin = finalizeCall();
    expect(fin[fin.indexOf("-af") + 1]).toContain("loudnorm=I=-14:");
  });

  it("honors a custom loudness target", async () => {
    measureStderr = LOUDNORM_JSON;
    await mixTracksWithSpec({ ...base(), loudnessTargetLufs: -20 });
    const fin = finalizeCall();
    const af = fin[fin.indexOf("-af") + 1]!;
    expect(af).toContain("loudnorm=I=-20:");
    const measure = ffmpegCalls().find(isMeasureCall)!;
    expect(measure[measure.indexOf("-af") + 1]).toContain("loudnorm=I=-20:");
  });

  it("skips both the measurement and the filter when loudnessTargetLufs is null", async () => {
    measureStderr = LOUDNORM_JSON;
    await mixTracksWithSpec({ ...base(), loudnessTargetLufs: null });
    expect(ffmpegCalls().some(isMeasureCall)).toBe(false);
    expect(finalizeCall()).not.toContain("-af");
  });

  it("skips the filter when the programme is silent (measurement reports -inf)", async () => {
    measureStderr = LOUDNORM_SILENCE_JSON;
    await mixTracksWithSpec(base());
    expect(finalizeCall()).not.toContain("-af");
  });

  it("skips the filter when the measurement pass yields no JSON", async () => {
    await mixTracksWithSpec(base());
    expect(finalizeCall()).not.toContain("-af");
  });

  it("parses the loudnorm JSON block out of ffmpeg's stderr", () => {
    const parsed = parseLoudnormMeasurement(LOUDNORM_JSON);
    expect(parsed).toEqual({
      input_i: "-21.75",
      input_tp: "-18.06",
      input_lra: "0.00",
      input_thresh: "-31.75",
      target_offset: "0.05",
    });
    expect(parseLoudnormMeasurement("no json here")).toBeNull();
  });

  it("refuses a non-finite measurement instead of building a filter", () => {
    expect(
      buildLoudnormFilter(-14, {
        input_i: "-inf",
        input_tp: "-inf",
        input_lra: "0.00",
        input_thresh: "-70.00",
        target_offset: "inf",
      }),
    ).toBeNull();
  });
});
