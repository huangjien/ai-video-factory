import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArticleWithRecovery } from "@video/draft";
import { clearAllCooldowns } from "@video/llm";
import { writeSceneSource, sceneSourcePath } from "@video/image-sources";
import { baseImagesDirOf, generateSceneVisuals } from "./index.js";
import {
  readImageCacheSidecar,
  writeImageCacheSidecar,
} from "./visual-cache.js";

/**
 * The reuse path for a l10n edition: the base edition's stills are
 * language-free, so the translated make adopts them under THIS edition's
 * cache keys — no provider call, the serving model carries over, and a
 * borrowed-archive attribution travels with the pixels. A scene the base
 * edition never drew still generates.
 */

/** 1x1 red JPEG, base64 — the known-good constant the image tests use. */
const TINY_JPEG_B64 =
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwcJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPDs0NDX/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/APn+v//Z";

const ARTICLE = `---
project: reuse-visuals
language: en-US
duration_target_sec: 15
voice: en-US-AvaNeural
image_provider: minimax
image_style: flat-vector
historical_images: 'off'
video_sources: 'off'
---

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 5
    caption: snow window
    visual: sitting alone by a snowy window
    on_screen: []
    speakers: []
    narration: It snows.
  - id: scene_2
    duration: 5
    caption: tea
    visual: two friends drinking tea
    on_screen: []
    speakers: []
    narration: They drank a lot.
  - id: scene_3
    duration: 5
    caption: road
    visual: an empty road under lanterns
    on_screen: []
    speakers: []
    narration: The road was empty.
\`\`\`
`;

beforeEach(() => {
  clearAllCooldowns();
  vi.stubEnv("MINIMAX_API_KEY", "test-key");
});

afterEach(() => {
  clearAllCooldowns();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("generateSceneVisuals — reuseImagesFrom (the l10n adopt path)", () => {
  it("adopts the base frames without a provider call and writes this edition's keys", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "reuse-visuals-"));
    const baseImages = path.join(root, "base", "assets", "images");
    const edition = path.join(root, "projects", "x", "l10n", "en-US");
    await mkdir(baseImages, { recursive: true });
    await mkdir(edition, { recursive: true });
    await writeFile(path.join(edition, "article.md"), ARTICLE, "utf8");
    // The base edition drew scene_1 (minimax) with a borrowed archive
    // picture, and never drew scene_2/3.
    const baseScene1 = path.join(baseImages, "scene_1.jpg");
    await writeFile(baseScene1, Buffer.from(TINY_JPEG_B64, "base64"));
    writeImageCacheSidecar(baseScene1, "sha256:base-key", "minimax");
    writeSceneSource(baseImages, 1, {
      schema: "scene-source/1",
      mode: "direct",
      source: "commons",
      title: "An old photograph",
      author: "unknown",
      license: "CC0",
      licenseUrl: "https://commons.wikimedia.org/wiki/Template:CC0",
      pageUrl: "https://commons.wikimedia.org/wiki/File:Old_photograph.jpg",
      fileUrl: "",
      localPath: null,
      digest: "sha256:src",
      sha256: "sha256:bytes",
      retrievedAt: "2026-12-28T00:00:00Z",
    });
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        calls.push(String(input));
        return Response.json({
          data: { image_base64: [TINY_JPEG_B64] },
          metadata: { success_count: 1, failed_count: 0 },
        });
      }),
    );
    const outputs = await generateSceneVisuals(
      edition,
      parseArticleWithRecovery(ARTICLE).article,
      {
        provider: "minimax",
        reuseImagesFrom: baseImages,
      },
    );

    // scene_1 was adopted: no provider call for it, the pixels and the
    // attribution arrived, and the sidecar carries BOTH this edition's
    // key (so a later make of the edition reads cached) and the model
    // that actually drew it.
    const editionImages = path.join(edition, "assets", "images");
    const editionImage1 = path.join(editionImages, "scene_1.jpg");
    expect(existsSync(editionImage1)).toBe(true);
    expect(existsSync(sceneSourcePath(editionImages, 1))).toBe(true);
    const sidecar = readImageCacheSidecar(editionImage1);
    expect(sidecar?.servedBy).toBe("minimax");
    expect(sidecar?.cacheKey).not.toBe("sha256:base-key");
    expect(outputs.join("\n")).toContain("reused base-edition image");
    expect(outputs.join("\n")).toContain("attribution carried over");
    // scene_2 and scene_3 had no base frame — they were drawn.
    expect(calls.filter((u) => u.includes("/v1/image_generation")).length).toBe(
      2,
    );
    expect(
      readImageCacheSidecar(path.join(editionImages, "scene_2.jpg"))?.servedBy,
    ).toBe("minimax");
    // A second run adopts nothing new and re-draws nothing: the copied
    // frames must read as cached under the edition's own keys.
    calls.length = 0;
    const again = await generateSceneVisuals(
      edition,
      parseArticleWithRecovery(ARTICLE).article,
      { provider: "minimax", reuseImagesFrom: baseImages },
    );
    expect(calls.length).toBe(0);
    expect(again.join("\n")).not.toContain("reused base-edition image");
  });

  it("does not adopt when no base edition is given", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "reuse-visuals-off-"));
    const edition = path.join(root, "projects", "x", "l10n", "en-US");
    await mkdir(edition, { recursive: true });
    await writeFile(path.join(edition, "article.md"), ARTICLE, "utf8");
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        calls.push(String(input));
        return Response.json({
          data: { image_base64: [TINY_JPEG_B64] },
          metadata: { success_count: 1, failed_count: 0 },
        });
      }),
    );
    await generateSceneVisuals(
      edition,
      parseArticleWithRecovery(ARTICLE).article,
      {
        provider: "minimax",
      },
    );
    expect(calls.filter((u) => u.includes("/v1/image_generation")).length).toBe(
      3,
    );
  });

  it("baseImagesDirOf walks a l10n root to the base edition's images", () => {
    const root = path.join("/repo", "projects", "x", "l10n", "en-US");
    expect(baseImagesDirOf(root)).toBe(
      path.join("/repo", "projects", "x", "assets", "images"),
    );
    expect(baseImagesDirOf(path.join("/repo", "projects", "x"))).toBe(
      undefined,
    );
  });
});
