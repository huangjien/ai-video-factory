import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

const output = resolve(process.argv[2]);
await mkdir(output, { recursive: true });
const { closeSharedBrowser } = await import(
  pathToFileURL(resolve("packages/video-renderer/dist/browser.js")).href
);
const { renderPlanToVideo } = await import(
  pathToFileURL(resolve("packages/video-renderer/dist/render.js")).href
);

const width = 320;
const height = 180;
const fps = 12;
const frames = 24;
const remoteClip = "clip with ü.mp4";
const missingClip = "missing clip.mp4";

function ffmpeg(...args) {
  return execFileSync(
    "ffmpeg",
    ["-hide_banner", "-loglevel", "error", ...args],
    {
      maxBuffer: 8 * 1024 * 1024,
      timeout: 30_000,
    },
  );
}

ffmpeg(
  "-y",
  "-f",
  "lavfi",
  "-i",
  `color=blue:s=${width}x${height}:r=${fps}:d=2`,
  "-c:v",
  "libx264",
  "-pix_fmt",
  "yuv420p",
  join(output, remoteClip),
);
ffmpeg(
  "-y",
  "-f",
  "lavfi",
  "-i",
  `color=yellow:s=${width}x${height}`,
  "-frames:v",
  "1",
  "-threads",
  "1",
  join(output, "marker.png"),
);

const scene = (
  videoSrc,
  index,
  captions = null,
  textOverlaySrc = undefined,
) => ({
  id: `scene-0${index + 1}`,
  index,
  startFrame: index * frames,
  durationInFrames: frames,
  component: "VideoBackground",
  renderer: "remotion",
  props: { videoSrc, ...(textOverlaySrc ? { textOverlaySrc } : {}) },
  animation: { entrance: "none", emphasis: "none", exit: "none" },
  animations: [],
  transition: null,
  captions,
  audio: null,
});
const plan = (...scenes) => ({
  project: { id: "render-probe", language: "en-US", fps, width, height },
  projectRoot: output,
  style: { theme: "dark-tech" },
  totalFrames: scenes.length * frames,
  scenes,
});

const caption = {
  cues: [{ startSec: 0.25, endSec: 1.75, lines: ["Missing source"] }],
};
const absent = plan(scene(missingClip, 0, caption));
const available = plan(scene(remoteClip, 0));
const mixed = plan(
  scene(remoteClip, 0),
  scene(missingClip, 1, caption, "marker.png"),
);
const results = {
  metadata: false,
  fallback: false,
  banner: false,
  strict: false,
  valid: false,
  mixed: false,
  caption: false,
};
const errors = {};
const facts = {};

function getFrame(file, seconds) {
  return ffmpeg(
    "-ss",
    String(seconds),
    "-i",
    file,
    "-frames:v",
    "1",
    "-threads",
    "1",
    "-pix_fmt",
    "rgb24",
    "-f",
    "rawvideo",
    "-",
  );
}
function pixel(raw, x, y) {
  const offset = (y * width + x) * 3;
  return [...raw.subarray(offset, offset + 3)];
}
function isBlue([r, g, b]) {
  return r < 40 && g < 40 && b > 170;
}
function isYellow([r, g, b]) {
  return r > 165 && g > 165 && b < 60;
}
function isTheme(sample) {
  return (
    sample.length === 3 &&
    sample.every((v, i) => Math.abs(v - [11, 18, 32][i]) < 13)
  );
}
function hasCaption(raw) {
  let brightPixels = 0;
  for (let y = Math.floor(height * 0.75); y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (pixel(raw, x, y).every((channel) => channel > 170)) brightPixels++;
    }
  }
  facts.captionBrightPixels = brightPixels;
  return brightPixels >= 10;
}
function geometry(file, duration) {
  const result = execFileSync("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=codec_name,width,height,r_frame_rate,duration",
    "-of",
    "json",
    file,
  ]);
  const [stream] = JSON.parse(result).streams;
  facts[duration === 2 ? "fallbackStream" : "mixedStream"] = stream;
  return (
    stream.codec_name === "h264" &&
    stream.width === width &&
    stream.height === height &&
    stream.r_frame_rate === `${fps}/1` &&
    Math.abs(Number(stream.duration) - duration) < 1 / fps
  );
}

try {
  await renderPlanToVideo(absent, join(output, "strict.mp4"), {
    requireFootage: true,
  });
} catch (error) {
  const message = String(error);
  results.strict =
    message.includes("scene-01") && message.includes(missingClip);
  errors.strict = message;
}
for (const [name, fixture] of Object.entries({ absent, available, mixed })) {
  const file = join(output, `${name}.mp4`);
  try {
    await renderPlanToVideo(fixture, file);
    const raw = getFrame(file, 0.9);
    const sample = pixel(raw, 30, 45);
    facts[`${name}Sample`] = sample;
    ffmpeg(
      "-y",
      "-ss",
      "0.9",
      "-i",
      file,
      "-frames:v",
      "1",
      "-threads",
      "1",
      join(output, `${name}.png`),
    );
    if (name === "absent") {
      results.metadata = geometry(file, 2);
      results.fallback = isTheme(sample);
      results.caption = hasCaption(raw);
    } else if (name === "available") {
      results.valid = isBlue(sample);
    } else {
      const second = pixel(getFrame(file, 2.9), 30, 45);
      facts.mixedSecondSample = second;
      results.banner = isYellow(second);
      results.mixed = geometry(file, 4) && isBlue(sample) && isYellow(second);
      ffmpeg(
        "-y",
        "-ss",
        "2.9",
        "-i",
        file,
        "-frames:v",
        "1",
        "-threads",
        "1",
        join(output, "banner.png"),
      );
    }
  } catch (error) {
    errors[name] = String(error);
  }
}
await writeFile(
  join(output, "observations.json"),
  JSON.stringify({ results, facts, errors }, null, 2),
);
console.log(JSON.stringify(results));
await closeSharedBrowser();
