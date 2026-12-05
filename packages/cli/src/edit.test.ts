import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { loadEditPlan, readFinding, reviseCut } from "./edit-plan.js";
import { extractFrame, ffmpeg, parseSrt, renderEdit } from "./edit-render.js";

test("edit retains protected action, retimes captions, and renders picture inserts with sound", async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "video-edit-test-")),
  );
  try {
    await ffmpeg([
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=red:s=160x90:r=24:d=2",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      path.join(root, "base.mp4"),
    ]);
    await ffmpeg([
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=blue:s=160x90:r=24:d=1",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      path.join(root, "broll.mp4"),
    ]);
    await writeFile(
      path.join(root, "base.srt"),
      "1\n00:00:00,500 --> 00:00:01,000\nHello\n",
    );
    await mkdir(path.join(root, "storyboard"));
    await mkdir(path.join(root, "assets/video"), { recursive: true });
    await copyFile(
      path.join(root, "base.mp4"),
      path.join(root, "assets/video/scene_1.mp4"),
    );
    await writeFile(
      path.join(root, "storyboard/storyboard.yaml"),
      "project: {width: 160, height: 90, fps: 24}\nscenes: [{id: scene-01, duration: 1.5}]\n",
    );
    const seeded = await loadEditPlan(root, "edit/plan.json");
    expect(seeded.cuts[0]).toMatchObject({
      id: "scene-01",
      start: 0,
      end: 1.5,
    });
    await writeFile(
      path.join(root, "plan.json"),
      JSON.stringify({
        version: 1,
        width: 160,
        height: 90,
        fps: 24,
        music: { file: "base.mp4", gain: 0.1 },
        cuts: [
          {
            id: "opening",
            brief: "Hold the shot.",
            takes: [
              {
                file: "base.mp4",
                subtitles: "base.srt",
                keep: { start: 0.5, end: 1.5 },
              },
            ],
            start: 0.25,
            end: 1.75,
            broll: { file: "broll.mp4", at: 0.5, duration: 0.5 },
          },
          {
            id: "end",
            brief: "Finish on red.",
            takes: ["base.mp4"],
            start: 0,
            end: 0.5,
            color: { saturation: 0.9 },
          },
        ],
      }),
    );
    const plan = await loadEditPlan(root, "plan.json");
    const cut = plan.cuts[0]!;
    const finding = readFinding(
      {
        status: "revise",
        at: 0.75,
        observation: "Tighten.",
        change: { take: 0, start: 0.75, end: 1.25 },
      },
      cut,
      24,
    );
    expect(reviseCut(cut, finding)).toBe(cut);
    const { broll: _broll, ...clean } = cut;
    expect(reviseCut(clean, finding)).toMatchObject({ start: 0.5, end: 1.5 });
    const output = path.join(root, "revision");
    await mkdir(output);
    const rendered = await renderEdit(root, plan, output);
    expect(rendered.probe).toMatchObject({
      duration: 2,
      width: 160,
      height: 90,
      hasAudio: true,
    });
    expect(rendered.black).toEqual([]);
    expect(
      parseSrt(await readFile(path.join(output, "captions.srt"), "utf8")),
    ).toEqual([{ start: 0.25, end: 0.75, text: "Hello" }]);
    const frame = path.join(output, "insert.jpg");
    await extractFrame(rendered.output, 0.75, frame);
    const log = await ffmpeg([
      "-v",
      "info",
      "-i",
      frame,
      "-vf",
      "signalstats,metadata=print:key=lavfi.signalstats.UAVG",
      "-f",
      "null",
      "-",
    ]);
    expect(
      Number(log.match(/lavfi\.signalstats\.UAVG=([\d.]+)/)?.[1]),
    ).toBeGreaterThan(200);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}, 30_000);
