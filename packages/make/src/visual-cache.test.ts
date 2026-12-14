import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { generateSceneVisuals } from "./index.js";
import {
  fileSha256,
  imageCacheKey,
  visualsGateState,
  writeVisualsCheckpoint,
} from "./visual-cache.js";
import { parseArticleWithRecovery } from "@video/draft";
import { GLMProvider, MiniMaxProvider } from "@video/llm";
import { MiniMaxImageProvider } from "@video/media-generators";

/**
 * v0.8 visual-guardrails regression tests (plan G1).
 *
 * G1's reason to exist: before v0.8 the image cache keyed on file
 * EXISTENCE — an edited `visual:` line never regenerated its image.
 */

function articleMd(visual2: string, extraFrontmatter = ""): string {
  return `---
project: visual-cache
language: zh-CN
duration_target_sec: 12
voice: zh-CN-YunjianNeural
${extraFrontmatter}---

# 标题

## 1. 第一节

正文。

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 5
    caption: 一
    visual: 列表要点甲
    narration: 第一句。
  - id: scene_2
    duration: 5
    caption: 二
    visual: ${visual2}
    narration: 第二句。
\`\`\`
`;
}

async function mkProject(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "visual-cache-"));
  await mkdir(path.join(dir, "assets", "images"), { recursive: true });
  return dir;
}

const OPTS = {
  provider: "mock" as const,
};

it("routes image brief expansion through roles.visual with its configured fallback", async () => {
  const dir = await mkProject();
  try {
    const config = path.join(dir, "llm.yaml");
    await writeFile(
      config,
      "roles: { visual: { primary: glm, fallback: minimax } }\n",
    );
    vi.stubEnv("LL_CONFIG", config);
    const requests: string[] = [];
    vi.spyOn(GLMProvider.prototype, "chat").mockImplementation(
      async ({ messages }) => {
        if (
          messages.some(({ content }) => content.includes("Scene ID: scene_2"))
        ) {
          requests.push("scene_2:glm");
          throw Object.assign(new Error("quota exhausted"), { status: 402 });
        }
        requests.push("scene_1:glm");
        return {
          content: "Subject: GLM brief",
          usage: { input: 1, output: 1 },
        };
      },
    );
    vi.spyOn(MiniMaxProvider.prototype, "chat").mockImplementation(
      async ({ messages }) => {
        if (
          messages[0]?.content.startsWith(
            "You turn one line of visual direction",
          )
        ) {
          requests.push("scene_2:minimax");
        }
        return {
          content: "Subject: MiniMax brief",
          usage: { input: 1, output: 1 },
        };
      },
    );
    const image = vi
      .spyOn(MiniMaxImageProvider.prototype, "generate")
      .mockResolvedValue({
        bytes: new Uint8Array([0xff, 0xd8]),
        contentType: "image/jpeg",
      });
    await generateSceneVisuals(
      dir,
      parseArticleWithRecovery(articleMd("对比要点乙")).article,
      { provider: "minimax", sources: "off" },
    );
    expect(requests).toEqual(
      expect.arrayContaining(["scene_1:glm", "scene_2:glm", "scene_2:minimax"]),
    );
    expect(requests).toHaveLength(3);
    expect(requests.indexOf("scene_2:glm")).toBeLessThan(
      requests.indexOf("scene_2:minimax"),
    );
    expect(image.mock.calls.map(([request]) => request.prompt)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("GLM brief"),
        expect.stringContaining("MiniMax brief"),
      ]),
    );
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

/** Labels of generations that actually STARTED (progress events are the
 * strongest regeneration signal — mock output is prompt-deterministic, so
 * a style/ref flip fires invalidation but can yield identical bytes). */
async function generatedLabels(
  dir: string,
  article: ReturnType<typeof parseArticleWithRecovery>["article"],
): Promise<string[]> {
  const labels: string[] = [];
  await generateSceneVisuals(dir, article, {
    ...OPTS,
    onEvent: (e) => {
      if (e.kind === "start") labels.push(e.label);
    },
  });
  return labels;
}

describe("G1: content-keyed image cache", () => {
  it("regenerates ONLY the scene whose visual changed (regression: today it never regenerates)", async () => {
    const dir = await mkProject();
    try {
      const gen1 = await generateSceneVisuals(
        dir,
        parseArticleWithRecovery(articleMd("对比要点乙")).article,
        OPTS,
      );
      expect(gen1.join("\n")).toContain("scene_1.jpg");
      const jpg1 = await readFile(path.join(dir, "assets/images/scene_1.jpg"));
      const jpg2 = await readFile(path.join(dir, "assets/images/scene_2.jpg"));

      // Edit scene 2's visual direction only.
      await generateSceneVisuals(
        dir,
        parseArticleWithRecovery(articleMd("对比要点丙（已改）")).article,
        OPTS,
      );

      const jpg1b = await readFile(path.join(dir, "assets/images/scene_1.jpg"));
      const jpg2b = await readFile(path.join(dir, "assets/images/scene_2.jpg"));
      expect(jpg1b.equals(jpg1)).toBe(true); // untouched scene: cached
      expect(jpg2b.equals(jpg2)).toBe(false); // edited scene: regenerated
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("adopts legacy images without sidecars (no re-spend on upgrade)", async () => {
    const dir = await mkProject();
    try {
      // Pre-v0.8 state: image exists, no .cache.json sidecar.
      const legacy = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
      await writeFile(path.join(dir, "assets/images/scene_1.jpg"), legacy);
      await generateSceneVisuals(
        dir,
        parseArticleWithRecovery(articleMd("对比要点乙")).article,
        OPTS,
      );
      const kept = await readFile(path.join(dir, "assets/images/scene_1.jpg"));
      expect(kept.equals(legacy)).toBe(true); // adopted, NOT regenerated
      const sidecar = JSON.parse(
        await readFile(
          path.join(dir, "assets/images/scene_1.cache.json"),
          "utf8",
        ),
      ) as { cacheKey: string };
      expect(sidecar.cacheKey).toMatch(/^sha256:/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("image_style flip invalidates EVERY image (style is a global input)", async () => {
    const dir = await mkProject();
    try {
      await generateSceneVisuals(
        dir,
        parseArticleWithRecovery(
          articleMd("对比要点乙", "image_style: flat-vector\n"),
        ).article,
        OPTS,
      );
      // Style participates in every scene's cache key — a flip re-seeds
      // the whole look, so every image regenerates. (Mock output is
      // prompt-deterministic; observe via generation events.)
      const labels = await generatedLabels(
        dir,
        parseArticleWithRecovery(
          articleMd("对比要点乙", "image_style: editorial\n"),
        ).article,
      );
      expect(labels).toContain("image scene_1");
      expect(labels).toContain("image scene_2");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("image cache keys the expander revision", () => {
  it("a reworded brief expander invalidates every image, like a style flip", () => {
    const base = {
      sceneNumber: 1,
      visual: "对比要点乙",
      imageStyle: "flat-vector",
      provider: "mock",
      learnedDigest: "",
      bakeDigest: "",
      sourceDigest: "",
      width: 1920,
      height: 1080,
    };
    const key = imageCacheKey({ ...base, promptRevision: "2" });
    // The brief an image was generated from is an input like any other:
    // reword the expander and every existing image is stale, because it
    // no longer corresponds to the prompt that would be sent today.
    expect(imageCacheKey({ ...base, promptRevision: "1" })).not.toBe(key);
    // Unrelated inputs stay independent.
    expect(imageCacheKey({ ...base, promptRevision: "2" })).toBe(key);
    expect(
      imageCacheKey({ ...base, visual: "对比要点丙", promptRevision: "2" }),
    ).not.toBe(key);
  });

  it("keys on the bake spec — baked text lives inside the jpg (v0.10.5)", () => {
    const base = {
      sceneNumber: 1,
      visual: "v",
      imageStyle: "editorial",
      provider: "minimax",
      learnedDigest: "",
      bakeDigest: "sha256:aaa",
      sourceDigest: "",
      width: 1920,
      height: 1080,
      promptRevision: "6",
    };
    const key = imageCacheKey(base);
    // An edited title must invalidate the cached image: the old typography
    // is baked into the pixels, not composited at render time.
    expect(imageCacheKey({ ...base, bakeDigest: "sha256:bbb" })).not.toBe(key);
    expect(imageCacheKey({ ...base, bakeDigest: "sha256:aaa" })).toBe(key);
  });

  it("keys on the borrowed picture — a different picture is a different image", () => {
    const base = {
      sceneNumber: 1,
      visual: "v",
      imageStyle: "editorial",
      provider: "minimax",
      learnedDigest: "",
      bakeDigest: "",
      width: 1920,
      height: 1080,
      promptRevision: "6",
    };
    const key = imageCacheKey({ ...base, sourceDigest: "direct:aaa" });
    // A historical picture is an image INPUT: swapping it changes the
    // image, so the cached one is stale.
    expect(imageCacheKey({ ...base, sourceDigest: "direct:bbb" })).not.toBe(
      key,
    );
    expect(imageCacheKey({ ...base, sourceDigest: "direct:aaa" })).toBe(key);
    // A scene with no borrowed picture keeps its own key.
    expect(imageCacheKey({ ...base, sourceDigest: "" })).not.toBe(key);
  });

  it("leaves the key of a picture-less scene exactly as it was", () => {
    // The feature must not re-buy every image a project already has: a
    // scene with no borrowed picture keeps the pre-feature key.
    const base = {
      sceneNumber: 1,
      visual: "v",
      imageStyle: "editorial",
      provider: "minimax",
      learnedDigest: "",
      bakeDigest: "",
      width: 1920,
      height: 1080,
      promptRevision: "6",
    };
    const legacy =
      "sha256:" +
      createHash("sha256")
        .update(
          JSON.stringify([
            1,
            "v",
            "editorial",
            "minimax",
            "",
            "6",
            "",
            1920,
            1080,
          ]),
        )
        .digest("hex");
    expect(imageCacheKey({ ...base, sourceDigest: "" })).toBe(legacy);
  });
});

describe("the title card is an image component", () => {
  it("generates the title scene's art and keeps the card's own component", async () => {
    // The card draws the scene's picture behind its type, so it
    // consumes a generated image like the other image components — and
    // it must NOT be swapped to ImageBackground (that would drop the
    // title's type).
    const dir = await mkProject();
    try {
      await mkdir(path.join(dir, "storyboard"), { recursive: true });
      await writeFile(
        path.join(dir, "storyboard", "storyboard.yaml"),
        `project:\n  id: visual-cache\n  language: zh-CN\nscenes:\n  - id: scene-01\n    visual:\n      component: Title\n      props:\n        text: 一\n`,
        "utf8",
      );
      const gen = await generateSceneVisuals(
        dir,
        parseArticleWithRecovery(articleMd("对比要点乙")).article,
        OPTS,
      );
      expect(gen.join("\n")).toContain("scene_1.jpg");
      const sb = await readFile(
        path.join(dir, "storyboard", "storyboard.yaml"),
        "utf8",
      );
      expect(sb).toContain("component: Title");
      expect(sb).toContain("text: 一");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// PR 05 — the ONE image cache judgment: verdict mapping, then the
// equivalence harness proving the dry-run table predicts the next run.
import { judgeImageSceneCache } from "./visual-cache.js";
import { computeMakeImpact } from "./index.js";

const IMG_ARTICLE = `---
project: img-judge
language: zh-CN
duration_target_sec: 12
voice: zh-CN-YunjianNeural
image_provider: mock
---

# 标题

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 5
    caption: 一
    visual: 列表要点甲
    narration: 第一句。
  - id: scene_2
    duration: 5
    caption: 二
    visual: 列表要点乙
    narration: 第二句。
\`\`\`
`;

describe("judgeImageSceneCache — verdict mapping and table equivalence", () => {
  let dir: string;
  let project: string;
  const imageDirOf = () => path.join(project, "assets", "images");
  const judgeScene1 = () =>
    judgeImageSceneCache({
      sceneNumber: 1,
      visual: "列表要点甲",
      imageStyle: "flat-vector",
      provider: "mock",
      learnedDigest: "",
      bakeDigest: "",
      sourceDigest: "",
      width: 64,
      height: 36,
      imageDir: imageDirOf(),
    });

  beforeAll(async () => {
    dir = await mkProject();
    project = dir;
    await writeFile(path.join(project, "article.md"), IMG_ARTICLE, "utf8");
    await writeFile(
      path.join(project, "audio-config.yaml"),
      "voice: zh-CN-YunjianNeural\nbgm: calm\n",
      "utf8",
    );
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it("generate → cached, then regenerate on a visual edit", async () => {
    const impact = await computeMakeImpact(project, { imageProvider: "mock" });
    expect(impact.imageGenerate).toEqual([1, 2]);

    await generateSceneVisuals(
      project,
      parseArticleWithRecovery(IMG_ARTICLE).article,
      {
        provider: "mock",
      },
    );
    // Mock writes real sidecars: the judge now says cached.
    expect(judgeScene1().verdict).toBe("cached");
    const after = await computeMakeImpact(project, { imageProvider: "mock" });
    expect(after.imageCached).toEqual([1, 2]);
    expect(after.imageGenerate).toEqual([]);

    // A visual edit: the table predicts regeneration and the run regenerates.
    const edited = IMG_ARTICLE.replace("列表要点乙", "列表要点改");
    await writeFile(path.join(project, "article.md"), edited, "utf8");
    const editedImpact = await computeMakeImpact(project, {
      imageProvider: "mock",
    });
    expect(editedImpact.imageRegenerate).toEqual([2]);
    expect(editedImpact.imageCached).toEqual([1]);
    await generateSceneVisuals(
      project,
      parseArticleWithRecovery(edited).article,
      { provider: "mock" },
    );
    const repaired = await computeMakeImpact(project, {
      imageProvider: "mock",
    });
    expect(repaired.imageCached).toEqual([1, 2]);
  });

  it("a sidecar-less legacy jpg is adopted only when the scene bakes no text", async () => {
    // Delete scene_1's sidecar: legacy jpg, no bake → adopt.
    await rm(path.join(imageDirOf(), "scene_1.cache.json"), { force: true });
    expect(judgeScene1().verdict).toBe("adopt");

    // With baked text on the scene, the same legacy jpg is NOT adoptable —
    // its on-disk typography predates baking. (The old table missed this
    // guard; the run regenerated while the table said adopt.)
    const baked = judgeImageSceneCache({
      sceneNumber: 1,
      visual: "列表要点甲",
      imageStyle: "flat-vector",
      provider: "mock",
      learnedDigest: "",
      bakeDigest: "abc123",
      sourceDigest: "",
      width: 64,
      height: 36,
      imageDir: imageDirOf(),
    });
    expect(baked.verdict).toBe("regenerate");
    expect(baked.reason).toContain("no sidecar");
  });

  it("a missing jpg reports generate", async () => {
    await rm(path.join(imageDirOf(), "scene_1.jpg"), { force: true });
    expect(judgeScene1().verdict).toBe("generate");
  });
});

// PR 05 (production acceptance): the gate was judged on the files on
// disk. A picture the run was ABOUT to replace still matched the
// approved receipt, so the run replaced an approved picture behind the
// gate's back and only the NEXT dry-run reported the receipt stale.
describe("the visuals gate judges the picture set the run WILL have", () => {
  it("a picture the run will replace makes the approval stale", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "gate-pending-"));
    try {
      const imageDir = path.join(dir, "assets", "images");
      await mkdir(imageDir, { recursive: true });
      await writeFile(path.join(imageDir, "scene_1.jpg"), "art-v1");
      // The receipt covers the picture that is on disk.
      writeVisualsCheckpoint(dir);
      // The files on disk still match the receipt.
      expect(visualsGateState(dir).state).toBe("ok");
      // The run will replace scene 1's picture → the approval no longer
      // describes what the film will show.
      const gate = visualsGateState(dir, { pending: [1] });
      expect(gate.state).toBe("stale");
      expect(gate.staleScenes).toEqual([1]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
