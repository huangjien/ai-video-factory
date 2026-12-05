import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArticleWithRecovery } from "@video/draft";
import type {
  HistoricalCandidate,
  PictureSource,
  SceneSourcePlan,
} from "@video/image-sources";
import { generateSceneVisuals } from "./index.js";

/**
 * The credit file (assets/images/ATTRIBUTION.md) must say which borrowed
 * pictures are on screen NOW. A run that takes the last picture away
 * (the feature turned off, or the scene regenerated without it) has to
 * rewrite it: left alone, it went on crediting pictures that were no
 * longer in the film.
 */

const ARTICLE = `---
project: attribution-refresh
language: zh-CN
duration_target_sec: 12
voice: zh-CN-YunjianNeural
---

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
\`\`\`
`;

/** Bytes that pass the JPEG sniff — a JPEG is used as it is, no re-encode. */
const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00,
]);

/** A source that answers with one picture that lives on disk. */
function sourceWith(picture: string): PictureSource {
  return {
    name: "commons",
    offline: true,
    async search() {
      return [
        {
          source: "commons",
          title: "A Borrowed Picture.jpg",
          pageUrl:
            "https://commons.wikimedia.org/wiki/File:A_Borrowed_Picture.jpg",
          fileUrl: "",
          localPath: picture,
          author: "A Painter",
          license: "PD",
          licenseUrl: "https://creativecommons.org/publicdomain/mark/1.0/",
          width: 640,
          height: 480,
          digestKey: picture,
          query: "a gate",
          owned: false,
          directEligible: true,
        } satisfies HistoricalCandidate,
      ];
    },
  };
}

const PLAN: SceneSourcePlan[] = [
  {
    scene: 1,
    historical: true,
    subject: "阎罗王",
    query: "a gate",
    mode: "direct",
    reason: "a historical subject",
  },
];

describe("the credit file follows the pictures on screen", () => {
  it("stops crediting a picture once the scene is generated without it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "attribution-refresh-"));
    try {
      const imageDir = path.join(dir, "assets", "images");
      await mkdir(imageDir, { recursive: true });
      const picture = path.join(dir, "picture.jpg");
      await writeFile(picture, JPEG_BYTES);
      const article = parseArticleWithRecovery(ARTICLE).article;

      // Run 1: the scene borrows the picture — it IS the frame.
      await generateSceneVisuals(dir, article, {
        provider: "mock",
        sourcePlan: PLAN,
        pictureSources: [sourceWith(picture)],
      });
      const attribution = path.join(imageDir, "ATTRIBUTION.md");
      const sidecar = path.join(imageDir, "scene_1.source.json");
      expect(await readFile(attribution, "utf8")).toContain(
        "A Borrowed Picture.jpg",
      );
      expect(JSON.parse(await readFile(sidecar, "utf8"))).toMatchObject({
        title: "A Borrowed Picture.jpg",
      });

      // Run 2: the feature is off — the frame is generated again, so the
      // picture is no longer in the film.
      const lines = await generateSceneVisuals(dir, article, {
        provider: "mock",
        sources: "off",
      });
      expect(lines.join("\n")).toContain("(0 borrowed picture(s) credited)");
      const after = await readFile(attribution, "utf8");
      expect(after).toContain("_No external pictures were used._");
      expect(after).not.toContain("A Borrowed Picture.jpg");
      // The sidecar must not outlive its picture either.
      expect(await readFile(sidecar, "utf8")).toBe("");
      expect(
        (await readFile(path.join(imageDir, "scene_1.jpg"))).equals(JPEG_BYTES),
      ).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
