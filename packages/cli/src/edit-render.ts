import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { detectBlackFrames, probeVideo } from "@video/qa";
import { projectFile, type Cut, type EditPlan } from "./edit-plan.js";

const exec = promisify(execFile);
export const seconds = (value: number): string => value.toFixed(7);
const frameCount = (cut: Cut, fps: number): number =>
  Math.max(1, Math.round((cut.end - cut.start) * fps));

export async function ffmpeg(args: string[], cwd?: string): Promise<string> {
  const result = await exec(
    "ffmpeg",
    ["-hide_banner", "-nostdin", "-y", ...args],
    { cwd, maxBuffer: 8 * 1024 * 1024 },
  );
  return result.stderr;
}
export async function detectScenes(file: string): Promise<number[]> {
  const log = await ffmpeg([
    "-v",
    "info",
    "-i",
    file,
    "-an",
    "-vf",
    "scdet",
    "-f",
    "null",
    "-",
  ]);
  return [...log.matchAll(/lavfi\.scd\.time:\s*([\d.]+)/g)].map((match) =>
    Number(match[1]),
  );
}
export async function extractFrame(
  file: string,
  at: number,
  output: string,
): Promise<void> {
  await ffmpeg([
    "-v",
    "error",
    "-ss",
    seconds(at),
    "-i",
    file,
    "-frames:v",
    "1",
    output,
  ]);
}

function normalizePicture({ width, height, fps, fit }: EditPlan): string {
  const picture =
    fit === "cover"
      ? `scale=${width}:${height}:force_original_aspect_ratio=increase:force_divisible_by=2,crop=${width}:${height}`
      : `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`;
  return `${picture},setsar=1,fps=${fps},format=yuv420p`;
}

async function renderCut(
  root: string,
  plan: EditPlan,
  cut: Cut,
  output: string,
): Promise<void> {
  const source = cut.takes[cut.take];
  if (!source) throw new Error(`missing take on ${cut.id}`);
  const frames = frameCount(cut, plan.fps);
  const duration = seconds(frames / plan.fps);
  const args = [
    "-v",
    "error",
    "-ss",
    seconds(cut.start),
    "-i",
    await projectFile(root, source.file),
  ];
  const picture = normalizePicture(plan);
  const adjust = cut.color
    ? `,eq=brightness=${cut.color.brightness}:saturation=${cut.color.saturation}`
    : "";
  const pad = `tpad=stop_mode=clone:stop=1,trim=end_frame=${frames}`;
  const filters = [
    `[0:v]setpts=PTS-STARTPTS,${picture}${adjust},${pad}[primary]`,
  ];
  if (cut.broll) {
    const { file, start, at, duration: length } = cut.broll;
    args.push("-ss", seconds(start), "-i", await projectFile(root, file));
    filters.push(
      `[1:v]${picture},trim=duration=${seconds(length)},setpts=PTS-STARTPTS+${seconds(at)}/TB[insert]`,
    );
    filters.push("[primary][insert]overlay=eof_action=pass:repeatlast=0[v]");
  }
  filters.push(
    source.hasAudio
      ? `[0:a]aresample=48000:async=1:first_pts=0,aformat=channel_layouts=stereo,apad,atrim=duration=${duration}[a]`
      : `anullsrc=r=48000:cl=stereo,atrim=duration=${duration}[a]`,
  );
  await ffmpeg([
    ...args,
    "-filter_complex_threads",
    "2",
    "-filter_complex",
    filters.join(";"),
    "-map",
    cut.broll ? "[v]" : "[primary]",
    "-map",
    "[a]",
    "-t",
    duration,
    "-c:v",
    "libx264",
    "-threads",
    "4",
    "-preset",
    "veryfast",
    "-crf",
    "16",
    "-c:a",
    "pcm_s16le",
    output,
  ]);
}

type Cue = { start: number; end: number; text: string };

export function parseSrt(text: string): Cue[] {
  const parse = (stamp: string): number => {
    const [h, m, s] = stamp.replace(",", ".").split(":").map(Number);
    return (h ?? 0) * 3600 + (m ?? 0) * 60 + (s ?? 0);
  };
  return text
    .replaceAll("\r", "")
    .trim()
    .split(/\n\s*\n/)
    .filter(Boolean)
    .map((block) => {
      const match = block.match(
        /^(?:\d+\n)?(\d{2,}:\d{2}:\d{2}[,.]\d{3}) --> (\d{2,}:\d{2}:\d{2}[,.]\d{3})[^\n]*\n([\s\S]+)$/,
      );
      if (!match?.[1] || !match[2] || !match[3])
        throw new Error("invalid SRT cue");
      return { start: parse(match[1]), end: parse(match[2]), text: match[3] };
    });
}
function stamp(seconds: number): string {
  const millis = Math.round(seconds * 1000);
  return (
    [
      Math.floor(millis / 3600000),
      Math.floor(millis / 60000) % 60,
      Math.floor(millis / 1000) % 60,
    ]
      .map((unit) => String(unit).padStart(2, "0"))
      .join(":") +
    "," +
    String(millis % 1000).padStart(3, "0")
  );
}

export function retimeCues(
  cues: Cue[],
  start: number,
  length: number,
  offset: number,
): Cue[] {
  return cues.flatMap((cue) => {
    const from = Math.max(start, cue.start);
    const to = Math.min(start + length, cue.end);
    return to - from < 0.001
      ? []
      : [
          {
            start: offset + from - start,
            end: offset + to - start,
            text: cue.text,
          },
        ];
  });
}

export async function renderEdit(
  root: string,
  plan: EditPlan,
  dir: string,
  final = false,
) {
  const cutFiles: {
    id: string;
    file: string;
    start: number;
    duration: number;
  }[] = [];
  const cues: Cue[] = [];
  let outputFrames = 0;
  for (const [index, cut] of plan.cuts.entries()) {
    const file = `cut-${index + 1}.mov`;
    const frames = frameCount(cut, plan.fps);
    const start = outputFrames / plan.fps;
    const duration = frames / plan.fps;
    await renderCut(root, plan, cut, path.join(dir, file));
    const srt = cut.takes[cut.take]?.subtitles;
    if (srt)
      cues.push(
        ...retimeCues(
          parseSrt(await readFile(await projectFile(root, srt), "utf8")),
          cut.start,
          Math.min(duration, cut.end - cut.start),
          start,
        ),
      );
    cutFiles.push({ id: cut.id, file: path.join(dir, file), start, duration });
    outputFrames += frames;
  }
  const duration = outputFrames / plan.fps;
  if (plan.soundtrack?.subtitles)
    cues.push(
      ...retimeCues(
        parseSrt(
          await readFile(
            await projectFile(root, plan.soundtrack.subtitles),
            "utf8",
          ),
        ),
        0,
        duration,
        0,
      ),
    );
  await writeFile(
    path.join(dir, "concat.txt"),
    cutFiles
      .map(
        (cut, index) =>
          `file 'cut-${index + 1}.mov'\nduration ${seconds(cut.duration)}`,
      )
      .join("\n") + "\n",
  );
  const args = [
    "-v",
    "error",
    "-f",
    "concat",
    "-safe",
    "1",
    "-i",
    "concat.txt",
  ];
  let nextInput = 1;
  let audioMap = "0:a";
  const audioFilters: string[] = [];
  if (plan.soundtrack) {
    args.push("-i", await projectFile(root, plan.soundtrack.file));
    audioFilters.push(
      `[${nextInput++}:a]aresample=48000,aformat=channel_layouts=stereo,apad,atrim=duration=${seconds(duration)}[soundtrack]`,
    );
    audioMap = "[soundtrack]";
  }
  if (plan.music) {
    args.push(
      "-stream_loop",
      "-1",
      "-i",
      await projectFile(root, plan.music.file),
    );
    audioFilters.push(
      `[${nextInput++}:a]aresample=48000,volume=${plan.music.gain}[music]`,
    );
    audioFilters.push(
      `${audioMap === "0:a" ? "[0:a]" : audioMap}[music]amix=inputs=2:duration=first:normalize=0,alimiter=latency=1[a]`,
    );
    audioMap = "[a]";
  }
  if (audioFilters.length) args.push("-filter_complex", audioFilters.join(";"));
  if (cues.length) {
    await writeFile(
      path.join(dir, "captions.srt"),
      cues
        .map(
          (cue, i) =>
            `${i + 1}\n${stamp(cue.start)} --> ${stamp(cue.end)}\n${cue.text}\n`,
        )
        .join("\n"),
    );
    args.push("-i", "captions.srt");
  }
  const name = final ? "final.mp4" : "preview.mp4";
  args.push(
    "-map",
    "0:v",
    "-map",
    audioMap,
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
  );
  if (cues.length) args.push("-map", `${nextInput}:s:0`, "-c:s", "mov_text");
  await ffmpeg(
    [...args, "-t", seconds(duration), "-movflags", "+faststart", name],
    dir,
  );
  const output = path.join(dir, name);
  const probe = await probeVideo(output);
  if (
    probe.width !== plan.width ||
    probe.height !== plan.height ||
    !Number.isFinite(probe.duration) ||
    Math.abs(probe.duration - duration) > 2 / plan.fps
  )
    throw new Error(`invalid render geometry or duration: ${output}`);
  const black = await detectBlackFrames(output);
  return { output, cuts: cutFiles, duration, probe, black };
}
