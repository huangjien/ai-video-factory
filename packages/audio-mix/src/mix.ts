import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { probeAudioDuration } from "@video/media";

const execFileAsync = promisify(execFile);

/**
 * Hard ceiling on any ffmpeg call this module makes.
 *
 * The `sidechaincompress` filter can deadlock on some ffmpeg builds: the
 * process sleeps at 0% CPU waiting for a frame that never arrives, and
 * nothing ever kills it. Left alone, each hung run leaks one ffmpeg
 * process that stays behind forever — a leak that outlives the test
 * run that caused it and slows every later run.
 *
 * `execFile`'s `timeout` option kills the child (SIGTERM, then SIGKILL)
 * when it expires, so a deadlocked filter fails the call instead of
 * pinning a process. Generous, because a slow machine under a parallel
 * test suite is not a deadlock: a 4-second mix is seconds of work, and
 * the ceiling exists to catch a hang, not to police speed.
 */
const FFMPEG_TIMEOUT_MS = 120_000;

export interface MixOptions {
  narrationPaths: string[];
  /** Resolved storyboard duration for scenes that hold after their narration. */
  narrationMinimumDurationsSec?: (number | undefined)[];
  bgmPath: string;
  outPath: string;
  /**
   * When set, mux this file's video stream into `outPath` via
   * `-c:v copy`. Its audio is ignored — `outPath`'s audio is the
   * mixed narrative + BGM. Undefined = audio-only output.
   */
  videoPath?: string;
  bgmAttenuationDb?: number;
  /**
   * Sidechain ducking gate in dBFS: narration below this level ducks the
   * BGM. Converted to the linear amplitude that ffmpeg's sidechaincompress
   * `threshold` option expects — earlier versions passed the raw number
   * through unconverted, so the old 0.05 default only worked by accident
   * (0.05 is a sane *linear* value). Default -26 dB ≡ linear 0.05.
   */
  duckerThresholdDb?: number;
  /** Master loudness target (integrated LUFS) applied to the output mix.
   *  Default `DEFAULT_LOUDNESS_TARGET_LUFS` (-14). `null` disables
   *  normalization. */
  loudnessTargetLufs?: number | null | undefined;
}

/** Default master loudness target (integrated LUFS) — YouTube's
 *  normalization reference; Bilibili and WeChat sit in the same range. */
export const DEFAULT_LOUDNESS_TARGET_LUFS = -14;
/** True-peak ceiling the loudnorm filter holds the master under. */
export const DEFAULT_TRUE_PEAK_DBTP = -1;
const LOUDNORM_LRA = 11;

export interface LoudnormMeasurement {
  input_i: string;
  input_tp: string;
  input_lra: string;
  input_thresh: string;
  target_offset: string;
}

/** Parse the JSON block ffmpeg's loudnorm filter writes to stderr in its
 *  measurement pass. Returns null when no block is present. */
export function parseLoudnormMeasurement(
  stderr: string,
): LoudnormMeasurement | null {
  const start = stderr.lastIndexOf("{");
  const end = stderr.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const raw = JSON.parse(stderr.slice(start, end + 1)) as Record<
      string,
      unknown
    >;
    const pick = (key: string): string | null =>
      typeof raw[key] === "string" ? (raw[key] as string) : null;
    const input_i = pick("input_i");
    const input_tp = pick("input_tp");
    const input_lra = pick("input_lra");
    const input_thresh = pick("input_thresh");
    const target_offset = pick("target_offset");
    if (
      input_i === null ||
      input_tp === null ||
      input_lra === null ||
      input_thresh === null ||
      target_offset === null
    )
      return null;
    return { input_i, input_tp, input_lra, input_thresh, target_offset };
  } catch {
    return null;
  }
}

/** Linear loudnorm filter built from a measurement: one gain for the whole
 *  programme, so the mix keeps its dynamics instead of loudnorm pumping
 *  them in its dynamic mode. Returns null when the measurement is not
 *  finite (a silent mix reads -inf, which the AAC encoder rejects as NaN)
 *  — callers skip normalization in that case. */
export function buildLoudnormFilter(
  targetLufs: number,
  measured: LoudnormMeasurement,
): string | null {
  const values = [
    measured.input_i,
    measured.input_tp,
    measured.input_lra,
    measured.input_thresh,
    measured.target_offset,
  ].map(Number);
  if (!values.every(Number.isFinite)) return null;
  return (
    `loudnorm=I=${targetLufs}:TP=${DEFAULT_TRUE_PEAK_DBTP}:LRA=${LOUDNORM_LRA}` +
    `:measured_I=${measured.input_i}:measured_TP=${measured.input_tp}` +
    `:measured_LRA=${measured.input_lra}:measured_thresh=${measured.input_thresh}` +
    `:offset=${measured.target_offset}:linear=true`
  );
}

async function measureLoudness(
  file: string,
  targetLufs: number,
): Promise<LoudnormMeasurement | null> {
  try {
    const { stderr } = await execFileAsync(
      "ffmpeg",
      [
        "-hide_banner",
        "-nostats",
        "-i",
        file,
        "-af",
        `loudnorm=I=${targetLufs}:TP=${DEFAULT_TRUE_PEAK_DBTP}:LRA=${LOUDNORM_LRA}:print_format=json`,
        "-f",
        "null",
        "-",
      ],
      { timeout: FFMPEG_TIMEOUT_MS },
    );
    return parseLoudnormMeasurement(stderr);
  } catch {
    return null;
  }
}

/** Encode the mixed WAV into the final container, normalized to the
 *  loudness target when one is set. */
async function finalizeMix(opts: {
  mixedAudioPath: string;
  outPath: string;
  videoPath?: string | undefined;
  stereo?: boolean | undefined;
  loudnessTargetLufs?: number | null | undefined;
}): Promise<void> {
  const target =
    opts.loudnessTargetLufs === undefined
      ? DEFAULT_LOUDNESS_TARGET_LUFS
      : opts.loudnessTargetLufs;
  let loudnorm: string | null = null;
  if (target !== null) {
    const measured = await measureLoudness(opts.mixedAudioPath, target);
    loudnorm =
      measured === null ? null : buildLoudnormFilter(target, measured);
  }
  const videoPath =
    opts.videoPath && existsSync(opts.videoPath) ? opts.videoPath : undefined;
  const args: string[] = ["-y", "-i", opts.mixedAudioPath];
  if (videoPath !== undefined) args.push("-i", videoPath);
  args.push("-map", "0:a");
  if (videoPath !== undefined) args.push("-map", "1:v", "-c:v", "copy");
  if (loudnorm !== null) args.push("-af", loudnorm);
  args.push("-ar", "44100", "-c:a", "aac", "-b:a", "192k");
  if (opts.stereo) args.push("-ac", "2");
  // Per-output options MUST precede the output file — ffmpeg silently
  // drops trailing options ("Trailing option(s) found … may be ignored"),
  // which is how -b:a 192k went missing for the entire life of this code.
  args.push("-movflags", "+faststart", opts.outPath);
  await execFileAsync("ffmpeg", args, { timeout: FFMPEG_TIMEOUT_MS });
}

export interface SfxCue {
  atSec: number;
  path: string;
}

export interface MixWithSpecOptions extends MixOptions {
  /** Preserve stereo scores. FFmpeg 9.1 can stall encoding mono AAC at 192k. */
  stereo?: boolean;
  sfxCues?: SfxCue[];
  bgmFadeInSec?: number;
  bgmFadeOutSec?: number;
}

export interface MixResult {
  outPath: string;
}

async function concatNarration(
  opts: MixOptions,
  tmpDir: string,
): Promise<string> {
  const tmpNarration = path.join(tmpDir, "narration.wav");
  const lengths = opts.narrationMinimumDurationsSec;
  // Always resample through the concat FILTER. The concat demuxer copies
  // the first file's stream parameters onto every later file: a 24 kHz
  // Gemini narration followed by a 44.1 kHz Edge dub (or vice versa) was
  // played at the wrong rate and truncated the mixed track (2026-12-24:
  // a 167 s film shipped with a 117 s audio stream). One input needs no
  // concat filter, just the same resample.
  let args: string[];
  if (opts.narrationPaths.length === 1) {
    args = ["-i", opts.narrationPaths[0]!];
    const duration = lengths?.[0];
    if (
      typeof duration === "number" &&
      Number.isFinite(duration) &&
      duration > 0
    ) {
      args = [
        ...args,
        "-af",
        `aformat=sample_rates=44100:channel_layouts=mono,asetpts=PTS-STARTPTS,apad=whole_dur=${duration}`,
      ];
    }
  } else {
    const labels = opts.narrationPaths.map((_, index) => `[scene${index}]`);
    const filters = labels.map((label, index) => {
      const duration = lengths?.[index];
      const pad =
        typeof duration === "number" &&
        Number.isFinite(duration) &&
        duration > 0
          ? `,apad=whole_dur=${duration}`
          : "";
      return `[${index}:a]aformat=sample_rates=44100:channel_layouts=mono,asetpts=PTS-STARTPTS${pad}${label}`;
    });
    filters.push(`${labels.join("")}concat=n=${labels.length}:v=0:a=1[out]`);
    args = [
      ...opts.narrationPaths.flatMap((file) => ["-i", file]),
      "-filter_complex",
      filters.join(";"),
      "-map",
      "[out]",
    ];
  }
  await execFileAsync(
    "ffmpeg",
    ["-y", ...args, "-ar", "44100", "-ac", "1", tmpNarration],
    { timeout: FFMPEG_TIMEOUT_MS },
  );
  return tmpNarration;
}

/**
 * Mix per-scene narration WAVs with a single BGM track into one container.
 *
 * Approach:
 *   1) Concatenate all narrations into one WAV via the ffmpeg `concat`
 *      demuxer driven by a pre-written list-file (the pipe-separated
 *      "file a|file b" syntax doesn't work in ffmpeg 9.x — it treats the
 *      whole thing as one input path).
 *   2) Mix that concatenated narration with the BGM using `amix` plus a
 *      `sidechaincompress` keyed off the narration — the BGM is
 *      pre-attenuated ~-18 dB and ducks further whenever narration is
 *      speaking. Soundscape stays audible between lines; voice stays on top.
 *
 * v0.3.4 ships BGM-only mixing. SFX cueing requires a scene-to-cue mapping
 * convention (deferred).
 */
export async function mixTracks(opts: MixOptions): Promise<MixResult> {
  if (opts.narrationPaths.length === 0) {
    throw new Error("at least one narration path is required");
  }
  await mkdir(path.dirname(opts.outPath), { recursive: true });
  const bgmAttenuationDb = opts.bgmAttenuationDb ?? -18;
  const duckerThresholdDb =
    opts.duckerThresholdDb ?? DEFAULT_DUCKER_THRESHOLD_DB;
  const bgmLinear = dbToLinear(bgmAttenuationDb);
  const duckerThresholdLinear = dbToLinear(duckerThresholdDb);

  const tmpDir = await mkdtemp(path.join(path.dirname(opts.outPath), ".mix-"));
  try {
    const tmpNarration = await concatNarration(opts, tmpDir);
    const tmpMixed = path.join(tmpDir, "mixed.wav");

    const filter = buildMixFilterGraph({
      bgmLinear,
      duckerThreshold: duckerThresholdLinear,
    });
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-i",
        tmpNarration,
        "-i",
        opts.bgmPath,
        "-filter_complex",
        filter,
        "-map",
        "[out]",
        "-c:a",
        "pcm_s16le",
        "-ar",
        "44100",
        tmpMixed,
      ],
      { timeout: FFMPEG_TIMEOUT_MS },
    );
    await finalizeMix({
      mixedAudioPath: tmpMixed,
      outPath: opts.outPath,
      ...(opts.videoPath !== undefined ? { videoPath: opts.videoPath } : {}),
      ...(opts.loudnessTargetLufs !== undefined
        ? { loudnessTargetLufs: opts.loudnessTargetLufs }
        : {}),
    });
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
  return { outPath: opts.outPath };
}

/**
 * Default BGM-ducking gate in dBFS. 20·log10(0.05) ≈ -26 — reproduces the
 * pre-fix default, which sidechaincompress only accepted because 0.05 is
 * already a sane *linear* amplitude.
 */
export const DEFAULT_DUCKER_THRESHOLD_DB = -26;

/** Convert dBFS to the linear amplitude ffmpeg's `volume` and
 * sidechaincompress `threshold` options expect. */
export function dbToLinear(db: number): string {
  return String(Math.pow(10, db / 20));
}

/**
 * Full filter graph for the basic `mixTracks`. `normalize=0` is required:
 * ffmpeg's amix scales every input to 1/n by default, dropping the
 * narration 6 dB in a 2-input mix — and with dropout_transition=0 the
 * narration gain snaps back to 1.0 the moment the BGM stream ends, an
 * audible jump mid-video.
 */
export function buildMixFilterGraph(opts: {
  bgmLinear: string;
  duckerThreshold: string;
}): string {
  return [
    "[0:a]aresample=44100[nar]",
    `[1:a]aresample=44100,volume=${opts.bgmLinear}[bgm_pre]`,
    `[bgm_pre][nar]sidechaincompress=threshold=${opts.duckerThreshold}:ratio=8:attack=5:release=400[bgm]`,
    // Use [0:a] (original narration) for the final amix, not [nar]
    // (the resampled narration). ffmpeg 6.x has a parser bug that rejects
    // reusing the same label as BOTH a sidechain input AND an amix input
    // in the same graph — the parser reports "Invalid stream specifier"
    // and "matches no streams" for [nar] even though it's clearly defined
    // earlier. Using [0:a] for the final mix sidesteps the bug; the audio
    // is semantically equivalent (amix doesn't care about the 44.1kHz
    // resample that sidechaincompress needs).
    "[0:a][bgm]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0[out]",
  ].join(";");
}

/**
 * BGM-side segments for `mixTracksWithSpec`: resample, attenuate, pad to
 * the narration length, then duck under the narration sidechain. `apad
 * whole_dur` pads with silence up to a total length and never truncates,
 * so a BGM shorter than the narration still spans the whole video —
 * without it an afade timestamp computed as (narration length − fadeOut)
 * falls past a short BGM's end and the fade silently never fires.
 */
export function buildBgmSegments(opts: {
  bgmLinear: string;
  duckerThreshold: string;
  narrationDurationSec: number;
}): string[] {
  return [
    `[1:a]aresample=44100,volume=${opts.bgmLinear},apad=whole_dur=${opts.narrationDurationSec}[bgm_pre]`,
    `[bgm_pre][nar]sidechaincompress=threshold=${opts.duckerThreshold}:ratio=8:attack=5:release=400[bgm]`,
  ];
}

export interface BgmFadeChain {
  segments: string[];
  outputLabel: string;
}

/**
 * Optional afade envelope for the ducked BGM. Fade timestamps are computed
 * against the narration length — safe only because `buildBgmSegments`
 * pads the BGM to that length. Each afade gets its own output label
 * because a filter node can't feed the same stream twice.
 */
export function buildBgmFadeChain(opts: {
  narrationDurationSec: number;
  fadeInSec: number;
  fadeOutSec: number;
}): BgmFadeChain {
  const segments: string[] = [];
  let label = "bgm";
  if (opts.fadeInSec > 0) {
    segments.push(`[bgm]afade=in:st=0:d=${opts.fadeInSec}[bgm_fi]`);
    label = "bgm_fi";
  }
  if (opts.fadeOutSec > 0) {
    const fadeOutStart = Math.max(
      0,
      opts.narrationDurationSec - opts.fadeOutSec,
    );
    segments.push(
      `[${label}]afade=out:st=${fadeOutStart}:d=${opts.fadeOutSec}[bgm_fo]`,
    );
    label = "bgm_fo";
  }
  return { segments, outputLabel: label };
}

/**
 * Two-pass mixer: the basic `mixTracks` (BGM over narration) extended with
 * optional SFX cues placed at exact timestamps and optional BGM fade-in/
 * fade-out. The engine builds a single ffmpeg filter graph:
 *   1. concat narrations
 *   2. lay SFX cues on top of the narration timeline (amix with delays)
 *   3. lay BGM under both with sidechain compression (BGM ducks under
 *      narration) and optional afade envelope
 *   4. amix the three layers into one output WAV
 *   5. two-pass loudness normalization (linear loudnorm) and encode — the
 *      video stream, when given, is copied through untouched
 */
export async function mixTracksWithSpec(
  opts: MixWithSpecOptions,
): Promise<MixResult> {
  if (opts.narrationPaths.length === 0) {
    throw new Error("at least one narration path is required");
  }
  for (const cue of opts.sfxCues ?? []) {
    if (cue.atSec < 0) {
      throw new Error(`SFX cue atSec must be >= 0 (got ${cue.atSec})`);
    }
    if (!existsSync(cue.path)) {
      throw new Error(`SFX cue file not found: ${cue.path}`);
    }
  }
  await mkdir(path.dirname(opts.outPath), { recursive: true });
  const bgmAttenuationDb = opts.bgmAttenuationDb ?? -18;
  const duckerThresholdDb =
    opts.duckerThresholdDb ?? DEFAULT_DUCKER_THRESHOLD_DB;
  const bgmLinear = dbToLinear(bgmAttenuationDb);
  const duckerThresholdLinear = dbToLinear(duckerThresholdDb);
  const fadeIn = Math.max(0, opts.bgmFadeInSec ?? 0);
  const fadeOut = Math.max(0, opts.bgmFadeOutSec ?? 0);

  // Step 1: concatenate narrations.
  const tmpDir = await mkdtemp(path.join(path.dirname(opts.outPath), ".mix-"));
  try {
    const tmpNarration = await concatNarration(opts, tmpDir);
    // Probe concatenated narration duration so we can place the fade-out
    // at a concrete timestamp (afade=out:st=N requires an absolute second,
    // not the symbolic "END-N"). Shared probe throws on NaN — a NaN here
    // would poison apad=whole_dur and every fade timestamp silently.
    const narrationDuration = await probeAudioDuration(tmpNarration);

    // Step 2: build the combined filter graph.
    //   [0:a]aresample=44100[nar]
    //   [1:a]aresample=44100,volume=<bgm>,apad=whole_dur=<narration>[bgm_pre]
    //   [bgm_pre][nar]sidechaincompress=...[bgm]               ; duck under narration
    //   [bgm]afade=...[bgm_faded]                              ; optional fade envelope
    //   <each SFX input>[sfx_n]                                 ; one filter per cue
    //   [sfx_0][sfx_1]...[nar][bgm_faded][sfx_merged]amix=...[out]
    //
    // Label `nar` instead of `n` (cosmetic; not a workaround for any ffmpeg
    // build bug — the parser accepts both). Kept multi-char for readability.
    const bgmFade = buildBgmFadeChain({
      narrationDurationSec: narrationDuration,
      fadeInSec: fadeIn,
      fadeOutSec: fadeOut,
    });
    const filterParts: string[] = [
      "[0:a]aresample=44100[nar]",
      ...buildBgmSegments({
        bgmLinear,
        duckerThreshold: duckerThresholdLinear,
        narrationDurationSec: narrationDuration,
      }),
      ...bgmFade.segments,
    ];
    const bgmLabel = bgmFade.outputLabel;
    const inputs: string[] = [tmpNarration, opts.bgmPath];
    const sfxMergeLabels: string[] = [];
    for (let i = 0; i < (opts.sfxCues ?? []).length; i++) {
      const cue = (opts.sfxCues ?? [])[i]!;
      inputs.push(cue.path);
      const idx = inputs.length - 1;
      const label = `sfx_${i}`;
      filterParts.push(
        `[${idx}:a]aresample=44100,adelay=${Math.round(cue.atSec * 1000)}|${Math.round(cue.atSec * 1000)}[${label}]`,
      );
      sfxMergeLabels.push(`[${label}]`);
    }
    // Use [0:a] (original narration) for the final amix, not [nar]
    // (the resampled narration). ffmpeg 6.x has a parser bug that rejects
    // reusing the same label as BOTH a sidechain input AND an amix input
    // in the same graph; using [0:a] sidesteps it. See
    // buildMixFilterGraph() for the full explanation.
    if (opts.stereo)
      filterParts.push("[0:a]aformat=channel_layouts=stereo[dry]");
    const mixInputs = [
      opts.stereo ? "[dry]" : "[0:a]",
      `[${bgmLabel}]`,
      ...sfxMergeLabels,
    ].join("");
    const mixFilter = `${mixInputs}amix=inputs=${2 + sfxMergeLabels.length}:duration=longest:dropout_transition=0:normalize=0[out]`;
    filterParts.push(mixFilter);

    // Step 3: write the mixed WAV, then normalize and encode.
    const tmpMixed = path.join(tmpDir, "mixed.wav");
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        ...inputs.flatMap((p) => ["-i", p]),
        "-filter_complex",
        filterParts.join(";"),
        "-map",
        "[out]",
        "-c:a",
        "pcm_s16le",
        "-ar",
        "44100",
        tmpMixed,
      ],
      { timeout: FFMPEG_TIMEOUT_MS },
    );
    await finalizeMix({
      mixedAudioPath: tmpMixed,
      outPath: opts.outPath,
      ...(opts.videoPath !== undefined ? { videoPath: opts.videoPath } : {}),
      ...(opts.stereo !== undefined ? { stereo: opts.stereo } : {}),
      ...(opts.loudnessTargetLufs !== undefined
        ? { loudnessTargetLufs: opts.loudnessTargetLufs }
        : {}),
    });
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
  return { outPath: opts.outPath };
}
