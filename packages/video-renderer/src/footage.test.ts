import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { inspectFootage } from "./footage.js";

it("reports missing, unreadable, and short video streams by scene", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vf-footage-"));
  try {
    const video = path.join(root, "assets", "video");
    const generated = path.join(root, "assets", "ai-video");
    await mkdir(video, { recursive: true });
    await mkdir(generated, { recursive: true });
    const good = path.join(generated, "scene_4.mp4");
    const short = path.join(video, "scene_3.mp4");
    await writeFile(path.join(video, "scene_2.mp4"), "not a clip");
    // Its audio lasts longer than the video. Only the video stream counts.
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=64x64:d=1",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=d=2",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      short,
    ]);
    await copyFile(short, good);

    const coverage = await inspectFootage(root, [
      { id: "scene-01", duration: 1 },
      { id: "scene-02", duration: 1 },
      { id: "scene-03", duration: 2 },
      { id: "scene-04", duration: 1 },
    ]);
    expect(coverage.clips).toEqual([good]);
    expect(coverage.lines).toEqual([
      "scene-04: assets/ai-video/scene_4.mp4 (1.000s)",
    ]);
    expect(coverage.errors).toEqual([
      "scene-01: missing clip in assets/video or assets/ai-video",
      "scene-02: assets/video/scene_2.mp4 is not a readable video",
      "scene-03: assets/video/scene_3.mp4 is too short (1.000s for a 2.000s scene)",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
