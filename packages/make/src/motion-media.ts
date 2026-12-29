import {
  inspectClip,
  reviewClip,
  recordAttempt,
  type MotionSettings,
} from "./motion-qa.js";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { VideoProvider } from "@video/media-generators";
import type { planMotion } from "./motion-plan.js";

export function ff(...args: string[]) {
  return execFileSync(
    "ffmpeg",
    ["-v", "error", "-xerror", "-nostdin", "-y", ...args],
    { maxBuffer: 16 * 1024 * 1024 },
  );
}
export function checkFrame(file: string, width: number, height: number) {
  const [w, h] = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height",
      "-of",
      "csv=p=0",
      file,
    ],
    { encoding: "utf8" },
  )
    .toString()
    .trim()
    .split(",")
    .map(Number);
  if (
    !w ||
    !h ||
    Math.min(w, h) < 360 ||
    Math.abs(w / h / (width / height) - 1) > 0.1
  )
    throw Error("Keyframe resolution or aspect ratio: " + file);
  const pixels = ff(
    "-i",
    file,
    "-frames:v",
    "1",
    "-vf",
    "scale=64:64,format=gray",
    "-f",
    "rawvideo",
    "-",
  );
  if (pixels.length !== 4096 || Math.max(...pixels) - Math.min(...pixels) < 12)
    throw Error("Blank keyframe: " + file);
}
export async function animate(
  dir: string,
  frame: Buffer,
  plan: ReturnType<typeof planMotion>,
  provider: VideoProvider,
  width: number,
  height: number,
  settings: MotionSettings,
  report: string,
) {
  const events: unknown[] = [];
  const files = [];
  for (const prompt of plan.prompts) {
    const file = path.join(dir, files.length + ".mp4");
    const reference = path.join(dir, "reference.jpg");
    writeFileSync(reference, frame);
    let feedback = "";
    for (let attempt = 0; attempt <= settings.retries; attempt++) {
      const { bytes } = await provider.generate({
        width,
        height,
        durationSec: plan.durationSec,
        prompt: prompt + feedback,
        firstFrameImageUrl:
          "data:image/jpeg;base64," + frame.toString("base64"),
      });
      writeFileSync(file, bytes);
      const metrics = inspectClip(
        file,
        reference,
        plan.durationSec,
        width,
        height,
        { checkPalette: provider.acceptsInlineReferences !== false },
      );
      const issues = metrics.issues;
      if (!issues.length && settings.reviewer)
        issues.push(...reviewClip(settings.reviewer, file, reference, prompt));
      recordAttempt(report, events, {
        segment: files.length + 1,
        attempt: attempt + 1,
        ...metrics,
      });
      if (!issues.length) break;
      if (attempt === settings.retries)
        throw Error(
          "Motion QA failed: " + issues.join(", ") + " (" + report + ")",
        );
      feedback =
        "\nRegenerate with smooth continuous motion. Correct these defects: " +
        issues.join(", ").slice(0, 400);
    }
    files.push("file '" + path.basename(file) + "'");
    frame = ff(
      "-sseof",
      "-0.5",
      "-i",
      file,
      "-vf",
      "reverse,scale=out_range=full,format=yuvj420p",
      "-frames:v",
      "1",
      "-c:v",
      "mjpeg",
      "-f",
      "image2pipe",
      "pipe:1",
    );
    if (!frame.length) throw Error("Empty clip");
  }
  const list = path.join(dir, "clips.txt");
  writeFileSync(list, files.join("\n") + "\n");
  const output = path.join(dir, "result.mp4");
  ff("-f", "concat", "-i", list, "-an", "-c:v", "copy", output);
  const duration = Number(
    execFileSync("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=duration",
      "-of",
      "csv=p=0",
      output,
    ]),
  );
  ff("-i", output, "-map", "0:v:0", "-f", "null", "-");
  if (!(duration >= plan.durationSec * files.length - 0.04))
    throw Error("Joined video is too short");
  return output;
}
