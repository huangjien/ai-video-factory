import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { execFile } from "node:child_process";
import {
  mkdtemp,
  rm,
  readdir,
  readFile,
  writeFile,
  mkdir,
  copyFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Provider } from "@video/llm";
import { generateSceneClips } from "./clip-beats.js";
import type { ParsedArticle } from "@video/draft";

const run = promisify(execFile);

/** A real 1s mp4 — the concat step shells out to ffmpeg, so the fake
 *  provider must return playable bytes. */
let tinyMp4: Buffer;

function fakeVideoProvider(bytes: Buffer) {
  return {
    name: "fake-video",
    async generate(): Promise<{ bytes: Uint8Array; contentType: "video/mp4" }> {
      return { bytes, contentType: "video/mp4" };
    },
  };
}

function fakeBeatProvider(): Provider {
  return {
    name: "fake",
    async chat() {
      return {
        content:
          "Animate ONLY: the man lifts his gaze; everything else stays still.\n" +
          "Animate ONLY: his hand slides coins; everything else stays still.\n" +
          "Animate ONLY: dust drifts; both hold still.",
        usage: { input: 1, output: 1 },
      };
    },
  };
}

const ARTICLE: ParsedArticle = {
  title: "test",
  frontmatter: {},
  scenes: [
    { id: "scene_1", visual: "the man at the counter", narration: "n1" },
    { id: "scene_2", visual: "", narration: "n2" },
    { id: "scene_3", visual: "the woman at the shelf", narration: "n3" },
  ],
} as unknown as ParsedArticle;

describe("generateSceneClips", () => {
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "vf-scene-clips-"));
    // Real playable bytes for the concat step.
    const src = path.join(root, "src.mp4");
    await run("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=duration=1:size=256x256:rate=10",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      src,
    ]);
    tinyMp4 = await readFile(src);
    const imageDir = path.join(root, "assets", "images");
    const footageDir = path.join(root, "assets", "video");
    await mkdir(imageDir, { recursive: true });
    await mkdir(footageDir, { recursive: true });
    // Keyframes for scenes 1 and 3 only.
    await copyFile(src, path.join(imageDir, "scene_1.jpg"));
    await copyFile(src, path.join(imageDir, "scene_3.jpg"));
    // Brief sidecars.
    for (const n of [1, 3]) {
      await writeFile(
        path.join(imageDir, `scene_${n}.prompt.txt`),
        `Subject: the scene ${n} subject.\nStyle: watercolor.`,
        "utf8",
      );
    }
    // scene_2 has supplied footage — must be skipped.
    await copyFile(src, path.join(footageDir, "scene_2.mp4"));
    // Scene durations — the beat count derives from them (16s → 3 beats).
    const sbDir = path.join(root, "storyboard");
    await mkdir(sbDir, { recursive: true });
    await writeFile(
      path.join(sbDir, "storyboard.yaml"),
      // scene-01 is 2s: a 1s injected clip under-covers it (regeneration
      // test) while the 3-beat concat covers it (idempotence test).
      "video:\n  duration: 49\nscenes:\n" +
        "  - id: scene-01\n    duration: 2\n" +
        "  - id: scene-02\n    duration: 1\n" +
        "  - id: scene-03\n    duration: 1\n",
      "utf8",
    );
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  it("generates+concats beats per scene, writes the sidecar, skips covered scenes", async () => {
    const lines = await generateSceneClips({
      projectRoot: root,
      article: ARTICLE,
      beatProvider: fakeBeatProvider(),
      videoProvider: fakeVideoProvider(tinyMp4),
    });
    // scene_2 skipped (supplied footage), scenes 1+3 generated.
    expect(lines.some((l) => l.includes("scene_2: supplied footage"))).toBe(
      true,
    );
    expect(lines.some((l) => l.startsWith("assets/ai-video/scene_1.mp4"))).toBe(
      true,
    );
    expect(lines.some((l) => l.startsWith("assets/ai-video/scene_3.mp4"))).toBe(
      true,
    );
    for (const n of [1, 3]) {
      const mp4 = path.join(root, "assets", "ai-video", `scene_${n}.mp4`);
      expect(existsSync(mp4)).toBe(true);
      const sidecar = JSON.parse(
        await readFile(
          path.join(root, "assets", "ai-video", `scene_${n}.source.json`),
          "utf8",
        ),
      );
      expect(sidecar.schema).toBe("scene-ai-video/1");
      expect(sidecar.model).toBe("MiniMax-H3");
      expect(sidecar.beats).toBe(3);
      expect(sidecar.reference_image).toBe(`assets/images/scene_${n}.jpg`);
    }
    // No work dirs left behind.
    expect(existsSync(path.join(root, ".clip-work"))).toBe(false);
  }, 30000);

  it("regenerates an existing clip that under-covers its scene", async () => {
    // Overwrite scene_1's concat (3s) with a 1s clip: 1s < 2s scene, so
    // the duration-aware skip must delete it and regenerate — a 402
    // interruption must never leave a short clip blocking the scene.
    await copyFile(
      path.join(root, "src.mp4"),
      path.join(root, "assets", "ai-video", "scene_1.mp4"),
    );
    const lines = await generateSceneClips({
      projectRoot: root,
      article: ARTICLE,
      beatProvider: fakeBeatProvider(),
      videoProvider: fakeVideoProvider(tinyMp4),
    });
    expect(lines.some((l) => l.includes("existing clip too short"))).toBe(true);
    expect(
      existsSync(path.join(root, "assets", "ai-video", "scene_1.mp4")),
    ).toBe(true);
  });

  it("is idempotent — a scene whose clip covers its scene is skipped", async () => {
    const lines = await generateSceneClips({
      projectRoot: root,
      article: ARTICLE,
      beatProvider: fakeBeatProvider(),
      videoProvider: fakeVideoProvider(tinyMp4),
    });
    expect(
      lines.filter((l) => l.includes("clip already on disk")),
    ).toHaveLength(2);
    const mp4s = (await readdir(path.join(root, "assets", "ai-video"))).filter(
      (f) => f.endsWith(".mp4"),
    );
    expect(mp4s).toHaveLength(2);
  });
});
