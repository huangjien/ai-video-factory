import { execFile } from "node:child_process";
import { open } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Geometry + duration + audio presence of a video file — the checks the
 *  VDSL validator runs on a scene clip (1080×1920, no audio track,
 *  covers the scene). */
export interface VideoProbeMeta {
  width: number;
  height: number;
  durationSec: number;
  hasAudio: boolean;
}

/** Null when ffprobe cannot read the file — the validator treats that as
 *  an error-level finding, but the probe itself never throws so the
 *  message stays in one place. */
export async function probeVideoMetaOrNull(
  file: string,
  opts: { videoStreamDuration?: boolean } = {},
): Promise<VideoProbeMeta | null> {
  try {
    const stdout = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration:stream=index,codec_type,width,height,duration",
      "-of",
      "json",
      file,
    ]);
    const parsed = JSON.parse(stdout.stdout) as {
      streams?: {
        index: number;
        codec_type?: string;
        width?: number;
        height?: number;
        duration?: string;
      }[];
      format?: { duration?: string };
    };
    const video = parsed.streams?.find((s) => s.codec_type === "video");
    const durationStr = opts.videoStreamDuration
      ? video?.duration
      : parsed.format?.duration;
    const durationSec =
      durationStr !== undefined ? Number.parseFloat(durationStr) : Number.NaN;
    if (
      video?.width === undefined ||
      video.height === undefined ||
      !Number.isFinite(durationSec)
    ) {
      return null;
    }
    return {
      width: video.width,
      height: video.height,
      durationSec,
      hasAudio: (parsed.streams ?? []).some((s) => s.codec_type === "audio"),
    };
  } catch {
    return null;
  }
}

// The pipeline writes 16-bit PCM RIFF WAVs. Read just their headers
// rather than starting ffprobe once per scene. Other layouts and codecs
// keep the general probe path.
async function pcmWavDuration(file: string): Promise<number | undefined> {
  const handle = await open(file, "r");
  try {
    const header = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (
      bytesRead < 44 ||
      header.toString("ascii", 0, 4) !== "RIFF" ||
      header.toString("ascii", 8, 12) !== "WAVE" ||
      header.toString("ascii", 12, 16) !== "fmt " ||
      header.readUInt32LE(16) !== 16 ||
      header.readUInt16LE(20) !== 1 ||
      header.readUInt16LE(34) !== 16
    ) {
      return undefined;
    }
    const channels = header.readUInt16LE(22);
    const sampleRate = header.readUInt32LE(24);
    const byteRate = header.readUInt32LE(28);
    const frameBytes = header.readUInt16LE(32);
    if (
      !channels ||
      !sampleRate ||
      frameBytes !== 2 * channels ||
      byteRate !== sampleRate * frameBytes
    ) {
      return undefined;
    }

    for (let offset = 36; offset + 8 <= bytesRead;) {
      const kind = header.toString("ascii", offset, offset + 4);
      const size = header.readUInt32LE(offset + 4);
      const end = offset + 8 + size + (size % 2);
      if (kind === "data") {
        const { size: fileSize } = await handle.stat();
        if (
          size > 0 &&
          size % frameBytes === 0 &&
          end === fileSize &&
          header.readUInt32LE(4) + 8 === fileSize
        ) {
          return Math.round((size / byteRate) * 1_000_000) / 1_000_000;
        }
        return undefined;
      }
      if (kind !== "LIST" && kind !== "JUNK") return undefined;
      offset = end;
    }
    return undefined;
  } finally {
    await handle.close();
  }
}

export async function probeAudioDuration(file: string): Promise<number> {
  if (path.extname(file).toLowerCase() === ".wav") {
    const duration = await pcmWavDuration(file).catch(() => undefined);
    if (duration !== undefined) return duration;
  }
  const { stdout } = await execFileAsync("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    file,
  ]);
  const duration = Number.parseFloat(stdout.trim());
  if (Number.isNaN(duration)) {
    throw new Error(`ffprobe returned no duration for ${file}`);
  }
  return duration;
}

/** Nullable variant for advisory probing (library scans, tag
 * resolution, report lines): ffprobe missing or audio unreadable →
 * null instead of throwing. The mix paths that need a real number
 * (fade timestamps, apad targets) must use the throwing variant — a
 * NaN there poisons the whole filtergraph. */
export async function probeAudioDurationOrNull(
  file: string,
): Promise<number | null> {
  try {
    return await probeAudioDuration(file);
  } catch {
    return null;
  }
}
