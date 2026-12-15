import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  assertUniformImageServing,
  sceneImageChainNames,
} from "./index.js";
import {
  imageCacheKey,
  judgeImageSceneCache,
  readImageCacheSidecar,
  writeImageCacheSidecar,
  type ImageCacheSidecar,
} from "./visual-cache.js";
import { IMAGE_PROMPT_REVISION } from "@video/draft";
import { mediaRouting } from "@video/llm";

/**
 * 2026-12-15 马车夫的座位: one film's frames came back from TWO image
 * models (minimax-h3 AND cloudflare-minimax-h3 served different scenes
 * through the routing fallback) and adjacent scenes stopped looking like
 * one film. The guard has three deterministic parts: a locked run gets
 * chain-of-one, the sidecar records which model served each frame, and
 * a mixed-serving run fails with the scene table.
 */

describe("sceneImageChainNames — the lock makes the chain chain-of-one", () => {
  const route = mediaRouting("scene_image");

  it("locked: only the chosen provider, no cross-model fallback", () => {
    expect(sceneImageChainNames(route, "cloudflare-minimax-h3", true)).toEqual([
      "cloudflare-minimax-h3",
    ]);
    expect(sceneImageChainNames(route, "minimax-h3", true, true)).toEqual([
      "minimax-h3",
    ]);
  });

  it("unlocked: the routing fallback chain survives (availability mode)", () => {
    const names = sceneImageChainNames(route, "minimax-h3", false);
    expect(names[0]).toBe("minimax-h3");
    expect(names.length).toBeGreaterThan(1);
  });
});

describe("assertUniformImageServing — the style-drift gate", () => {
  it("one model across scenes passes", () => {
    expect(
      assertUniformImageServing([
        { scene: 1, servedBy: "minimax-h3" },
        { scene: 2, servedBy: "minimax-h3" },
      ]),
    ).toBeUndefined();
  });

  it("empty / unknown-only records pass (legacy sidecars, borrows)", () => {
    expect(assertUniformImageServing([])).toBeUndefined();
    expect(
      assertUniformImageServing([
        { scene: 1, servedBy: "" },
        { scene: 2, servedBy: "" },
      ]),
    ).toBeUndefined();
  });

  it("mixed models fail with the scene table", () => {
    expect(() =>
      assertUniformImageServing([
        { scene: 16, servedBy: "minimax-h3" },
        { scene: 18, servedBy: "cloudflare-minimax-h3" },
        { scene: 19, servedBy: "cloudflare-minimax-h3" },
      ]),
    ).toThrow(/image style drift[\s\S]*scene\(s\) 16[\s\S]*cloudflare-minimax-h3/);
  });
});

describe("the sidecar records which model served the frame", () => {
  it("writeImageCacheSidecar round-trips servedBy", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "servedby-"));
    const jpg = path.join(dir, "scene_7.jpg");
    writeFileSync(jpg, "jpeg-bytes");
    writeImageCacheSidecar(jpg, "sha256:abc", "cloudflare-minimax-h3");
    const sidecar: ImageCacheSidecar | null = readImageCacheSidecar(jpg);
    expect(sidecar?.servedBy).toBe("cloudflare-minimax-h3");
  });

  it("a sidecar without servedBy still reads (legacy) and judges as unknown", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "servedby-"));
    const jpg = path.join(dir, "scene_8.jpg");
    writeFileSync(jpg, "jpeg-bytes");
    const key = imageCacheKey({
      sceneNumber: 8,
      visual: "a stone bridge at night",
      imageStyle: "art-nouveau",
      provider: "minimax-h3",
      learnedDigest: "",
      promptRevision: IMAGE_PROMPT_REVISION,
      bakeDigest: "",
      sourceDigest: "",
      width: 1920,
      height: 1080,
    });
    writeImageCacheSidecar(jpg, key);
    expect(readImageCacheSidecar(jpg)?.servedBy).toBeUndefined();

    const judgment = judgeImageSceneCache({
      sceneNumber: 8,
      visual: "a stone bridge at night",
      imageStyle: "art-nouveau",
      provider: "minimax-h3",
      learnedDigest: "",
      bakeDigest: "",
      sourceDigest: "",
      width: 1920,
      height: 1080,
      imageDir: dir,
    });
    expect(judgment.verdict).toBe("cached");
    expect(judgment.servedBy).toBeUndefined();
  });

  it("judgeImageSceneCache exposes servedBy on a cache hit", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "servedby-"));
    const jpg = path.join(dir, "scene_9.jpg");
    writeFileSync(jpg, "jpeg-bytes");
    const key = imageCacheKey({
      sceneNumber: 9,
      visual: "a stone bridge at night",
      imageStyle: "art-nouveau",
      provider: "minimax-h3",
      learnedDigest: "",
      promptRevision: IMAGE_PROMPT_REVISION,
      bakeDigest: "",
      sourceDigest: "",
      width: 1920,
      height: 1080,
    });
    writeImageCacheSidecar(jpg, key, "minimax-h3");
    const judgment = judgeImageSceneCache({
      sceneNumber: 9,
      visual: "a stone bridge at night",
      imageStyle: "art-nouveau",
      provider: "minimax-h3",
      learnedDigest: "",
      bakeDigest: "",
      sourceDigest: "",
      width: 1920,
      height: 1080,
      imageDir: dir,
    });
    expect(judgment.verdict).toBe("cached");
    expect(judgment.servedBy).toBe("minimax-h3");
  });

  it("a provider flip changes the key, so pinned re-runs regenerate foreign-model frames", () => {
    const base = {
      sceneNumber: 10,
      visual: "a stone bridge at night",
      imageStyle: "art-nouveau",
      learnedDigest: "",
      promptRevision: IMAGE_PROMPT_REVISION,
      bakeDigest: "",
      sourceDigest: "",
      width: 1920,
      height: 1080,
    };
    const underA = imageCacheKey({ ...base, provider: "minimax-h3" });
    const underB = imageCacheKey({
      ...base,
      provider: "cloudflare-minimax-h3",
    });
    expect(underA).not.toBe(underB);
  });
});
