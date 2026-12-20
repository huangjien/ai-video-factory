import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArticleWithRecovery } from "@video/draft";
import { planImageScenes } from "./image-plan.js";
import { planSceneImageProviders } from "./scene-image-routing.js";
import { writeImageCacheSidecar } from "./visual-cache.js";

/**
 * The hybrid route's cache contract: the model that will draw a scene is
 * part of the picture's identity, so moving a scene to the key model
 * invalidates exactly that scene's picture — and only that one.
 */

const ARTICLE = `---
project: hybrid-plan
language: zh-CN
duration_target_sec: 20
voice: zh-CN-YunjianNeural
image_provider: hybrid
---

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 5
    caption: 一
    visual: 雪窗
    narration: 第一句。
  - id: scene_2
    duration: 5
    caption: 二
    visual: 两人对饮
    on_screen: [che, guest]
    narration: 第二句。
\`\`\`
`;

async function mkProject(article = ARTICLE): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "hybrid-plan-"));
  await mkdir(path.join(dir, "assets", "images"), { recursive: true });
  await writeFile(path.join(dir, "article.md"), article, "utf8");
  return dir;
}

describe("planImageScenes — the hybrid route's picture plan", () => {
  it("names the model each scene will be drawn with", async () => {
    const dir = await mkProject();
    const article = parseArticleWithRecovery(ARTICLE).article;
    const plan = planImageScenes({
      projectRoot: dir,
      article,
      provider: "hybrid",
    });
    expect(plan.map((e) => [e.sceneNumber, e.provider])).toEqual([
      [1, "minimax"],
      [2, "openai"],
    ]);
  });

  it("a scene that moves to the key model is no longer cached", async () => {
    const dir = await mkProject();
    const article = parseArticleWithRecovery(ARTICLE).article;
    // Draw scene 1 with the base model, then cache it under that key.
    const first = planImageScenes({
      projectRoot: dir,
      article,
      provider: "minimax",
    });
    const scene1 = first.find((e) => e.sceneNumber === 1)!;
    await writeFile(path.join(dir, "assets", "images", "scene_1.jpg"), "jpeg");
    writeImageCacheSidecar(
      path.join(dir, "assets", "images", "scene_1.jpg"),
      scene1.cacheKey,
      "minimax",
    );
    const single = planImageScenes({
      projectRoot: dir,
      article,
      provider: "minimax",
    });
    expect(single.find((e) => e.sceneNumber === 1)!.verdict).toBe("cached");
    // The same film under the hybrid route: scene 1 stays on the base
    // model, so its picture is still fresh.
    const hybrid = planImageScenes({
      projectRoot: dir,
      article,
      provider: "hybrid",
    });
    expect(hybrid.find((e) => e.sceneNumber === 1)!.verdict).toBe("cached");
    expect(hybrid.find((e) => e.sceneNumber === 2)!.verdict).toBe("generate");
  });

  it("the plan and the route agree — one rule set, two readers", async () => {
    const dir = await mkProject();
    const article = parseArticleWithRecovery(ARTICLE).article;
    const routes = planSceneImageProviders({
      article,
      provider: "hybrid",
      policy: { base: "minimax", key: "openai" },
    });
    const plan = planImageScenes({
      projectRoot: dir,
      article,
      provider: "hybrid",
    });
    expect(plan.map((e) => e.provider)).toEqual(routes.map((r) => r.provider));
  });
});
