import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import type { RenderPlan } from "@video/vdsl";
import {
  buildRenderReport,
  checkCaptions,
  checkSceneAudioSync,
  checkSceneBoundaries,
  checkStaleSceneRenders,
  parseSrt,
} from "./index.js";

const execFileAsync = promisify(execFile);

/** Fixture: 2s test pattern + 1s true black, hard cut at 2.0s — the
 * "injected defect" video for §28/T6.1 acceptance. */
async function makeFixtureVideo(outPath: string): Promise<void> {
  await execFileAsync("ffmpeg", [
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc=size=320x180:rate=30:duration=2",
    "-f",
    "lavfi",
    "-i",
    "color=black:size=320x180:rate=30:duration=1",
    "-filter_complex",
    "[0:v][1:v]concat=n=2:v=1:a=0[out]",
    "-map",
    "[out]",
    "-pix_fmt",
    "yuv420p",
    outPath,
  ]);
}

function plan(
  scenes: Partial<RenderPlan["scenes"][number]>[] = [],
): RenderPlan {
  return {
    project: { id: "qa", language: "zh-CN", fps: 30, width: 320, height: 180 },
    style: { theme: "dark-tech" },
    totalFrames: 90,
    scenes:
      scenes.length > 0
        ? (scenes.map((s, i) => ({
            id: `scene-0${i + 1}`,
            index: i,
            startFrame: i * 90,
            durationInFrames: 90,
            component: "Title",
            renderer: "remotion",
            props: {},
            animation: { entrance: "none", emphasis: "none", exit: "none" },
            animations: [],
            transition: null,
            captions: null,
            audio: null,
            ...s,
          })) as RenderPlan["scenes"])
        : [
            {
              id: "scene-01",
              index: 0,
              startFrame: 0,
              durationInFrames: 90,
              component: "Title",
              renderer: "remotion",
              props: {},
              animation: { entrance: "none", emphasis: "none", exit: "none" },
              animations: [],
              transition: null,
              captions: null,
              audio: null,
            },
          ],
  };
}

describe("T6.1 extended QA checks — injected defects are caught with fixes", () => {
  let dir: string;
  let video: string;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "video-qa-checks-"));
    video = path.join(dir, "fixture.mp4");
    await makeFixtureVideo(video);
  }, 60_000);

  it("parses SRT cues", () => {
    const cues = parseSrt(
      "1\n00:00:00,000 --> 00:00:02,000\nhello\n\n2\n00:00:02,000 --> 00:00:03,500\nworld\n",
    );
    expect(cues).toHaveLength(2);
    expect(cues[1]!.endSec).toBeCloseTo(3.5);
  });

  it("keeps numeric dialogue after the SRT timing line", () => {
    expect(parseSrt("7\n00:00:00,000 --> 00:00:02,000\nYear\n1984")).toEqual([
      { index: 1, startSec: 0, endSec: 2, text: "Year 1984" },
    ]);
  });

  it("splits unindexed SRT cues on whitespace and skips invalid timings", () => {
    const cues = parseSrt(
      "00:00:00,000 --> 00:00:01,000\r\n1984\r\n  \r\n" +
        "bad --> 00:00:02,000\r\nskip\r\n\t\r\n" +
        "00:00:02,000 --> 00:00:03,000\r\nend",
    );
    expect(cues).toEqual([
      { index: 1, startSec: 0, endSec: 1, text: "1984" },
      { index: 2, startSec: 2, endSec: 3, text: "end" },
    ]);
  });

  it("DEFECT 1 — narration longer than its scene is an error with a fix", async () => {
    // 3s narration WAV vs a 1s scene (30 frames @30fps).
    const wav = path.join(dir, "long.wav");
    await execFileAsync("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=3",
      wav,
    ]);
    mkdirSync(path.join(dir, "assets", "audio"), { recursive: true });
    const rel = path.join("assets", "audio", "long.wav");
    writeFileSync(path.join(dir, rel), readFileSync(wav));
    const p = plan([{ audio: rel, durationInFrames: 30 }]);
    const { findings } = await checkSceneAudioSync(p, dir);
    const hit = findings.find((f) => f.check === "sceneAudioSync");
    expect(hit?.level).toBe("error");
    expect(hit?.fix).toMatch(/video make/);
  });

  it("DEFECT 2 — non-monotonic captions are an error with a fix", async () => {
    mkdirSync(path.join(dir, "captions"), { recursive: true });
    writeFileSync(
      path.join(dir, "captions", "zh-CN.srt"),
      "1\n00:00:02,000 --> 00:00:02,500\nlater\n\n2\n00:00:00,500 --> 00:00:01,000\nearlier\n",
    );
    const p = plan([
      { captions: { cues: [{ lines: ["x"], startSec: 0, endSec: 1 }] } },
    ]);
    const { findings } = await checkCaptions(p, dir, 3);
    const hit = findings.find((f) => f.message.includes("non-monotonic"));
    expect(hit?.level).toBe("error");
    expect(hit?.fix).toContain("video make");
  });

  it("DEFECT 3 — captions ending past the video are a warn with a fix", async () => {
    writeFileSync(
      path.join(dir, "captions", "zh-CN.srt"),
      "1\n00:00:00,000 --> 00:00:09,900\nway past the 3s video\n",
    );
    const p = plan([
      { captions: { cues: [{ lines: ["x"], startSec: 0, endSec: 1 }] } },
    ]);
    const { findings } = await checkCaptions(p, dir, 3);
    const hit = findings.find(
      (f) =>
        f.message.includes("past the video") || f.message.includes("ends at"),
    );
    expect(hit?.level).toBe("warn");
    expect(hit?.fix).toContain("video make");
  });

  it("DEFECT 4 — captions overflowing the safe area are an error", async () => {
    const p = plan([
      {
        captions: {
          cues: [
            {
              lines: ["line1", "line2", "line3", "line4"],
              startSec: 0,
              endSec: 1,
            },
          ],
        },
      },
    ]);
    const { findings } = await checkCaptions(p, dir, 3);
    const hit = findings.find((f) => f.check === "captionFit");
    expect(hit?.level).toBe("error");
    expect(hit?.fix).toMatch(/Shorten|split/);
  });

  it("DEFECT 5 — missing referenced assets error with a fix (full report)", async () => {
    const p = plan([{ audio: "assets/audio/ghost.wav" }]);
    const report = await buildRenderReport(p, video);
    const hit = report.findings.find((f) => f.check === "assets");
    expect(hit?.level).toBe("error");
    expect(hit?.fix).toContain("video make");
    // black segment from the fixture is a warn with contact-sheet pointer
    const black = report.findings.find((f) => f.check === "blackFrames");
    expect(black).toBeDefined();
    expect(report.checks.blackFrames.length).toBeGreaterThanOrEqual(1);
  });

  it("scene-boundary detection finds the hard cut at 2.0s", async () => {
    const p = plan([{}, { startFrame: 60, durationInFrames: 30 }]);
    p.totalFrames = 90;
    const { checks } = await checkSceneBoundaries(p, video);
    expect(checks.expectedStartsSec).toEqual([2]);
    expect(checks.detectedCutsSec.some((d) => Math.abs(d - 2) <= 0.5)).toBe(
      true,
    );
    expect(checks.ok).toBe(true);
  });

  it("DEFECT 6 — a scene mp4 older than its regenerated image is a stale-render warn", async () => {
    const imgDir = path.join(dir, "assets", "images");
    const scenesDir = path.join(dir, "scenes");
    mkdirSync(imgDir, { recursive: true });
    mkdirSync(scenesDir, { recursive: true });
    const img = path.join(imgDir, "scene_1.jpg");
    writeFileSync(img, "jpg");
    const imgStatMtime = statSync(img).mtimeMs;
    const mp4 = path.join(scenesDir, "01-scene-01.mp4");
    writeFileSync(mp4, "mp4");
    // mp4 rendered BEFORE the image was last regenerated → stale
    const old = new Date(Date.now() - 60_000);
    utimesSync(mp4, old, old);
    const p = plan([
      {
        component: "ImageBackground",
        renderer: "remotion",
        props: { src: img },
      },
    ]);
    const { findings, checks } = await checkStaleSceneRenders(p, dir);
    expect(checks.checked).toBe(1);
    expect(checks.ok).toBe(false);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ level: "warn", check: "stale-render" });

    // A fresh render (mp4 newer than the image) passes clean.
    //
    // The mtimes are set EXPLICITLY, a full second apart. Setting the
    // mp4 to "now" is a coin flip: the image was written in the same
    // millisecond, and filesystem timestamp resolution is coarse enough
    // that "now" can land BEFORE the image — which reads as stale and
    // fails the assertion at random. The check compares mtimes, so the
    // test must control them exactly.
    const freshMp4Time = new Date(imgStatMtime + 1000);
    utimesSync(mp4, freshMp4Time, freshMp4Time);
    const fresh = await checkStaleSceneRenders(p, dir);
    expect(fresh.checks.ok).toBe(true);
    expect(fresh.findings).toHaveLength(0);
  });

  it("DEFECT 7 — a low-contrast illustration cut is detected (threshold 0.02, was 0.4)", async () => {
    // two same-palette frames differing only in a 40x40 corner — the
    // illustration-cut regime that scores ~0.01-0.04 on the scene metric
    const lowContrast = path.join(dir, "low-contrast.mp4");
    await execFileAsync("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x202020:size=320x180:rate=30:duration=1",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x202020:size=320x180:rate=30:duration=1,drawbox=x=280:y=140:w=40:h=40:color=white:t=fill",
      "-filter_complex",
      "[0:v][1:v]concat=n=2:v=1:a=0[out]",
      "-map",
      "[out]",
      lowContrast,
    ]);
    // sanity: the cut genuinely scores below the OLD 0.4 calibration
    const probe = await execFileAsync("ffmpeg", [
      "-i",
      lowContrast,
      "-vf",
      "select='gte(scene,0.4)',showinfo",
      "-f",
      "null",
      "-",
    ]);
    expect(probe.stderr.match(/pts_time:[\d.]+/g)).toBeNull();

    const p = plan([{}, { startFrame: 30, durationInFrames: 60 }]);
    p.totalFrames = 90;
    const { checks } = await checkSceneBoundaries(p, lowContrast);
    expect(checks.detectedCutsSec.some((d) => Math.abs(d - 1) <= 0.5)).toBe(
      true,
    );
  });
});
