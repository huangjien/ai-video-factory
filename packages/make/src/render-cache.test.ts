import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  listFiles,
  readTailCache,
  tailCacheHit,
  renderTailCacheSpec,
  tailCacheKey,
  writeTailCache,
} from "./render-cache.js";

describe("tail cache", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "vf-tail-cache-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  async function write(file: string, body: string): Promise<string> {
    const full = path.join(root, file);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, body, "utf8");
    return full;
  }

  it("gives the same key for the same inputs", async () => {
    const storyboard = await write(
      "storyboard/storyboard.yaml",
      "scenes: []\n",
    );
    const a = await tailCacheKey({ content: [storyboard], stamps: [] });
    const b = await tailCacheKey({ content: [storyboard], stamps: [] });
    expect(a).toBe(b);
  });

  it("changes the key when a content input changes", async () => {
    const storyboard = await write(
      "storyboard/storyboard.yaml",
      "scenes: []\n",
    );
    const before = await tailCacheKey({ content: [storyboard], stamps: [] });
    await writeFile(storyboard, "scenes: [a]\n", "utf8");
    const after = await tailCacheKey({ content: [storyboard], stamps: [] });
    expect(after).not.toBe(before);
  });

  it("changes the key when a stamped input is touched", async () => {
    const image = await write("assets/images/scene_1.jpg", "binary");
    const before = await tailCacheKey({ content: [], stamps: [image] });
    await writeFile(image, "different", "utf8");
    const after = await tailCacheKey({ content: [], stamps: [image] });
    expect(after).not.toBe(before);
  });

  it("hits only when the output exists and the key matches", async () => {
    const output = path.join(root, "output", "preview.mp4");
    const key = "k1";
    expect(await tailCacheHit(output, [], key)).toBe(false);
    await write("output/preview.mp4", "video");
    expect(await tailCacheHit(output, [], key)).toBe(false);
    await writeTailCache(output, key);
    expect(await tailCacheHit(output, [], key)).toBe(true);
    expect(await tailCacheHit(output, [], "k2")).toBe(false);
    expect(await readTailCache(output)).toBe("k1");
  });

  it("misses when a required output is gone", async () => {
    const output = path.join(root, "output", "preview.mp4");
    await write("output/preview.mp4", "video");
    await write("output/preview-faststart.mp4", "video");
    await writeTailCache(output, "k1");
    expect(
      await tailCacheHit(
        output,
        [path.join(root, "output", "preview-faststart.mp4")],
        "k1",
      ),
    ).toBe(true);
    await rm(path.join(root, "output", "preview-faststart.mp4"), {
      force: true,
    });
    expect(
      await tailCacheHit(
        output,
        [path.join(root, "output", "preview-faststart.mp4")],
        "k1",
      ),
    ).toBe(false);
  });

  it("misses when the output was overwritten after the cache was written", async () => {
    const output = path.join(root, "output", "final-mixed.mp4");
    await write("output/final-mixed.mp4", "video");
    await writeTailCache(output, "k1");
    expect(await tailCacheHit(output, [], "k1")).toBe(true);
    // Another command re-rendered the file → the cached work is gone.
    await write("output/final-mixed.mp4", "newer video");
    expect(await tailCacheHit(output, [], "k1")).toBe(false);
  });

  it("lists files recursively and tolerates a missing directory", async () => {
    await write("assets/images/scene_1.jpg", "x");
    await write("assets/images/scene_2.jpg", "x");
    const files = await listFiles(path.join(root, "assets", "images"));
    expect(files).toHaveLength(2);
    expect(await listFiles(path.join(root, "nope"))).toEqual([]);
  });
});

// PR 06 — footage clips are render inputs: replacing a clip must change
// the render tail-cache key even though storyboard and captions are
// untouched (otherwise the step skips runRenderPreview and the scene
// cache that would catch the clip change never runs).
describe("renderTailCacheSpec — clip content identity", () => {
  it("the key changes when a footage clip file changes", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "render-cache-clip-"));
    try {
      await mkdir(path.join(dir, "storyboard"), { recursive: true });
      await mkdir(path.join(dir, "captions"), { recursive: true });
      await mkdir(path.join(dir, "assets", "video"), { recursive: true });
      await writeFile(
        path.join(dir, "storyboard", "storyboard.yaml"),
        "scenes: []\n",
        "utf8",
      );
      await writeFile(
        path.join(dir, "captions", "zh-CN.srt"),
        "1\n00:00:00,000 --> 00:00:01,000\nx\n",
        "utf8",
      );
      await writeFile(
        path.join(dir, "assets", "video", "scene_1.mp4"),
        Buffer.from("clip-v1"),
        "utf8",
      );
      const spec = renderTailCacheSpec(dir);
      const before = await tailCacheKey(await spec.inputs());
      await writeFile(
        path.join(dir, "assets", "video", "scene_1.mp4"),
        Buffer.from("clip-v2 entirely different bytes"),
        "utf8",
      );
      const after = await tailCacheKey(await spec.inputs());
      expect(after).not.toBe(before);
      // An absent clip dir contributes nothing rather than throwing.
      await rm(path.join(dir, "assets", "video"), {
        recursive: true,
        force: true,
      });
      const withoutDir = await tailCacheKey(await spec.inputs());
      expect(typeof withoutDir).toBe("string");
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
