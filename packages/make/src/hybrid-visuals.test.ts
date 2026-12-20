import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArticleWithRecovery } from "@video/draft";
import { clearAllCooldowns } from "@video/llm";
import { generateSceneVisuals } from "./index.js";
import { readImageCacheSidecar } from "./visual-cache.js";

/**
 * The hybrid route, end to end: a two-character scene goes to the key
 * model, an ordinary scene stays on the base model, and each frame
 * records the model that drew it.
 */

/** 1x1 red JPEG, base64 — the known-good constant the h3 tests use. */
const TINY_JPEG_B64 =
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwcJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPDs0NDX/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/APn+v//Z";

const ARTICLE = `---
project: hybrid-visuals
language: zh-CN
duration_target_sec: 20
voice: zh-CN-YunjianNeural
image_provider: hybrid
image_style: gongbi
historical_images: 'off'
video_sources: 'off'
story:
  art: 工笔淡彩，冷青夜色
  roles:
    che:
      look: 书生，黑布巾
    guest:
      look: 狐客，赭红袍
---

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 5
    caption: 雪窗
    visual: 雪窗前的独坐
    on_screen: [che]
    speakers: []
    narration: 下雪了。
  - id: scene_2
    duration: 5
    caption: 对饮
    visual: 两人对饮
    on_screen: [che, guest]
    speakers: []
    narration: 他们喝了很多。
\`\`\`
`;

describe("generateSceneVisuals — the hybrid route", () => {
  beforeEach(() => {
    clearAllCooldowns();
    vi.stubEnv("MINIMAX_API_KEY", "test-key");
    vi.stubEnv("OPENAI_API_KEY", "test-key");
  });

  afterEach(() => {
    clearAllCooldowns();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("draws the ordinary scene with the base model and the two-character scene with the key model", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.includes("/v1/image_generation"))
          return Response.json({
            data: { image_base64: [TINY_JPEG_B64] },
            metadata: { success_count: 1, failed_count: 0 },
          });
        if (url.includes("/images/generations"))
          return Response.json({ data: [{ b64_json: TINY_JPEG_B64 }] });
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const dir = await mkdtemp(path.join(tmpdir(), "hybrid-visuals-"));
    await mkdir(path.join(dir, "assets", "images"), { recursive: true });
    await writeFile(path.join(dir, "article.md"), ARTICLE, "utf8");
    const article = parseArticleWithRecovery(ARTICLE).article;

    const outputs = await generateSceneVisuals(dir, article, {
      provider: "hybrid",
      providerLocked: true,
    });

    expect(calls.some((u) => u.includes("/v1/image_generation"))).toBe(true);
    expect(calls.some((u) => u.includes("/images/generations"))).toBe(true);
    // The base model drew one scene, the key model one scene.
    expect(calls.filter((u) => u.includes("/v1/image_generation")).length).toBe(
      1,
    );
    expect(calls.filter((u) => u.includes("/images/generations")).length).toBe(
      1,
    );
    // Each frame records the model that drew it.
    expect(
      readImageCacheSidecar(path.join(dir, "assets", "images", "scene_1.jpg"))
        ?.servedBy,
    ).toBe("minimax");
    expect(
      readImageCacheSidecar(path.join(dir, "assets", "images", "scene_2.jpg"))
        ?.servedBy,
    ).toBe("openai");
    expect(outputs.join("\n")).toContain("scene_2");
  });
});
