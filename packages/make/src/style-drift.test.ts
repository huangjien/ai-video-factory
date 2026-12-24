import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertUniformImageServing } from "./index.js";
import {
  imageCacheKey,
  judgeImageSceneCache,
  readImageCacheSidecar,
  writeImageCacheSidecar,
  type ImageCacheSidecar,
} from "./visual-cache.js";
import { IMAGE_PROMPT_REVISION } from "@video/draft";

/**
 * The style-drift guard has three deterministic parts: a pinned run
 * serves every scene with the pin (generateWithChain `pinned` — only a
 * rate-limit/quota refusal may pass it), the sidecar records which model
 * served each frame, and a mixed-serving run fails with the scene table.
 */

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

  it("mixed gateways of the same model family pass (h3 direct + CF gateway)", () => {
    expect(
      assertUniformImageServing([
        { scene: 16, servedBy: "minimax-h3" },
        { scene: 27, servedBy: "cloudflare-minimax-h3" },
      ]),
    ).toBeUndefined();
  });

  it("mixed model families still fail with the scene table", () => {
    expect(() =>
      assertUniformImageServing([
        { scene: 16, servedBy: "minimax-h3" },
        { scene: 18, servedBy: "minimax" },
        { scene: 19, servedBy: "minimax" },
      ]),
    ).toThrow(
      /image style drift[\s\S]*scene\(s\) 16[\s\S]*minimax:|image style drift[\s\S]*minimax-h3/,
    );
  });

  it("a declared hybrid pair passes — the route named both models", () => {
    expect(
      assertUniformImageServing(
        [
          { scene: 1, servedBy: "minimax" },
          { scene: 2, servedBy: "openai" },
        ],
        { allowed: ["minimax", "minimax-h3", "openai"] },
      ),
    ).toBeUndefined();
  });

  it("a THIRD model still trips the gate under a declared hybrid", () => {
    expect(() =>
      assertUniformImageServing(
        [
          { scene: 1, servedBy: "minimax" },
          { scene: 2, servedBy: "openai" },
          { scene: 3, servedBy: "gemini-image" },
        ],
        { allowed: ["minimax", "minimax-h3", "openai"] },
      ),
    ).toThrow(/image style drift/);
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
