import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

export function qaSettings() {
  const retries = Number(process.env.VIDEO_MOTION_RETRIES ?? 1);
  if (!Number.isInteger(retries) || retries < 0 || retries > 3)
    throw Error("VIDEO_MOTION_RETRIES must be 0–3");
  return {
    retries,
    reviewer: process.env.VIDEO_MOTION_REVIEWER || "",
    revision: 1,
  };
}

function pixels(file: string) {
  return execFileSync(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      "-xerror",
      "-i",
      file,
      "-an",
      "-vf",
      "fps=5,scale=32:32,format=rgb24",
      "-frames:v",
      "51",
      "-f",
      "rawvideo",
      "-",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
}
function mean(frame: Buffer) {
  const sums = [0, 0, 0];
  for (const [i, v] of frame.entries()) sums[i % 3] = sums[i % 3]! + v / 1024;
  return sums;
}
function distance(a: number[], b: number[]) {
  return Math.max(...a.map((v, i) => Math.abs(v - b[i]!)));
}

export function inspectClip(
  file: string,
  reference: string,
  seconds: number,
  width: number,
  height: number,
  options: { checkPalette?: boolean } = {},
) {
  const issues = new Set<string>();
  let data: Buffer, meta;
  try {
    meta = JSON.parse(
      execFileSync(
        "ffprobe",
        [
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-show_entries",
          "stream=width,height,duration",
          "-of",
          "json",
          file,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      ),
    ).streams[0];
    data = pixels(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code) throw error;
    return { issues: ["undecodable video"] };
  }
  if (
    !meta ||
    !(Number(meta.duration) >= seconds - 0.04) ||
    Number(meta.duration) > seconds + 0.5 ||
    data.length < Math.floor(seconds * 5) * 3072
  )
    issues.add("incorrect duration");
  if (
    !meta ||
    Math.min(meta.width, meta.height) < 360 ||
    Math.abs(meta.width / meta.height / (width / height) - 1) > 0.1
  )
    issues.add("incorrect resolution or aspect ratio");
  const base = mean(
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-i",
      reference,
      "-frames:v",
      "1",
      "-vf",
      "scale=32:32,format=rgb24",
      "-f",
      "rawvideo",
      "-",
    ]),
  );
  let still = 0,
    longest = 0,
    flashes = 0,
    drift = 0,
    previous: Buffer | undefined,
    last: number[] | undefined,
    before: number[] | undefined;
  for (let i = 0; i < data.length; i += 3072) {
    const frame = data.subarray(i, i + 3072),
      rgb = mean(frame);
    if (
      Math.max(...frame) - Math.min(...frame) < 10 ||
      Math.max(...rgb) < 4 ||
      Math.min(...rgb) > 251
    )
      issues.add("blank frames");
    if (previous) {
      const prior = previous;
      const delta =
        frame.reduce((sum, v, j) => sum + Math.abs(v - prior[j]!), 0) /
        frame.length;
      still = delta < 0.18 ? still + 1 : 0;
      longest = Math.max(longest, still);
    }
    if (
      last &&
      before &&
      distance(last, rgb) > 35 &&
      distance(before, last) > 35 &&
      distance(before, rgb) < 18
    )
      flashes++;
    if (distance(base, rgb) > 65) drift++;
    before = last;
    last = rgb;
    previous = frame;
  }
  if (longest >= 10) issues.add("frozen motion");
  if (flashes >= 2) issues.add("brightness flicker");
  if (options.checkPalette !== false && drift > (data.length / 3072) * 0.5)
    issues.add("palette drift from keyframe");
  return {
    issues: [...issues],
    samples: data.length / 3072,
    frozenSeconds: longest / 5,
    flashes,
    drift,
  };
}

export function reviewClip(
  command: string,
  file: string,
  reference: string,
  prompt: string,
) {
  const output = execFileSync(command, [file, reference], {
    input: prompt,
    encoding: "utf8",
    timeout: 120000,
  });
  const result = JSON.parse(output);
  if (
    !Array.isArray(result.issues) ||
    !result.issues.every((v: unknown) => typeof v === "string" && v.trim())
  )
    throw Error("Invalid motion reviewer response");
  return result.issues as string[];
}

export type MotionSettings = ReturnType<typeof qaSettings>;
export function recordAttempt(
  report: string,
  events: unknown[],
  event: unknown,
) {
  events.push(event);
  writeFileSync(report, JSON.stringify(events, null, 2));
}
