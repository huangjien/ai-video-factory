import { describe, expect, it } from "vitest";
import { parseArticleWithRecovery } from "@video/draft";
import { planOverridesMigration } from "./overrides-migration.js";

/**
 * PR 08 (production acceptance): the overrides document was keyed by the
 * storyboard's positional id. The plan asks for a migration that
 * previews the new keys and applies them — the legacy key is resolved
 * by CONTENT, because only the storyboard still says which scene the
 * author meant.
 */

const ARTICLE = `---
project: migrate
language: zh-CN
duration_target_sec: 12
voice: zh-CN-YunjianNeural
---

# 标题

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 5
    caption: 一
    visual: 一只茶壶放在木桌上
    narration: 第一句。
  - id: scene_2
    duration: 5
    caption: 二
    visual: 一杯茶冒着热气
    narration: 第二句。
\`\`\`
`;

const STORYBOARD = `scenes:
  - id: scene-01
    narration:
      text: 第一句。
  - id: scene-02
    narration:
      text: 第二句。
`;

describe("planOverridesMigration — legacy keys follow their scene", () => {
  it("maps a legacy positional key to the article's scene id", () => {
    const article = parseArticleWithRecovery(ARTICLE).article;
    const plan = planOverridesMigration({
      article,
      existing: {
        schema: "storyboard-overrides/1",
        scenes: {
          "scene-01": { duration: 13.28 },
          "scene-02": { duration: 7 },
        },
      },
      previousStoryboardText: STORYBOARD,
      currentStoryboardText: STORYBOARD,
    });
    expect(plan.mapping).toEqual([
      { from: "scene-01", to: "scene_1", fields: ["duration"], verified: true },
      { from: "scene-02", to: "scene_2", fields: ["duration"], verified: true },
    ]);
    expect(plan.unresolved).toEqual([]);
    expect(plan.doc.scenes["scene_1"]).toEqual({ duration: 13.28 });
    // The reader that only has the storyboard finds the right entry.
    expect(plan.doc.sceneIds?.["scene-01"]).toBe("scene_1");
  });

  it("resolves the legacy key by content, not by position", () => {
    const article = parseArticleWithRecovery(ARTICLE).article;
    // The author swapped the two scenes: the first position now holds
    // the scene whose narration is 第二句。
    const swapped = `scenes:
  - id: scene-01
    narration:
      text: 第二句。
  - id: scene-02
    narration:
      text: 第一句。
`;
    const plan = planOverridesMigration({
      article,
      existing: {
        schema: "storyboard-overrides/1",
        scenes: { "scene-01": { duration: 13.28 } },
      },
      previousStoryboardText: STORYBOARD,
      currentStoryboardText: swapped,
    });
    expect(plan.mapping[0]?.to).toBe("scene_1");
    expect(plan.unresolved).toEqual([]);
  });

  it("a key whose scene cannot be identified is migrated by position and flagged", () => {
    const article = parseArticleWithRecovery(ARTICLE).article;
    const plan = planOverridesMigration({
      article,
      existing: {
        schema: "storyboard-overrides/1",
        scenes: { "scene-01": { duration: 13.28 } },
      },
      previousStoryboardText: null,
      currentStoryboardText: null,
    });
    // No storyboard to match by content: the position is the only
    // evidence — the key moves, but it is flagged for a human check.
    expect(plan.mapping).toEqual([
      {
        from: "scene-01",
        to: "scene_1",
        fields: ["duration"],
        verified: false,
      },
    ]);
    expect(plan.unresolved).toEqual(["scene-01"]);
    expect(plan.doc.scenes["scene_1"]).toEqual({ duration: 13.28 });
  });

  it("a key with no scene to move onto keeps its legacy key", () => {
    const article = parseArticleWithRecovery(ARTICLE).article;
    const plan = planOverridesMigration({
      article,
      existing: {
        schema: "storyboard-overrides/1",
        scenes: { "scene-09": { duration: 13.28 } },
      },
      previousStoryboardText: null,
      currentStoryboardText: null,
    });
    expect(plan.mapping).toEqual([]);
    expect(plan.unresolved).toEqual(["scene-09"]);
    // The legacy key stays: the old read path still applies it.
    expect(plan.doc.scenes["scene-09"]).toEqual({ duration: 13.28 });
  });

  it("a document that is already keyed by scene needs no migration", () => {
    const article = parseArticleWithRecovery(ARTICLE).article;
    const plan = planOverridesMigration({
      article,
      existing: {
        schema: "storyboard-overrides/2",
        scenes: { scene_1: { duration: 13.28 } },
      },
      previousStoryboardText: STORYBOARD,
      currentStoryboardText: STORYBOARD,
    });
    expect(plan.mapping).toEqual([]);
    expect(plan.unresolved).toEqual([]);
    expect(plan.doc.scenes["scene_1"]).toEqual({ duration: 13.28 });
  });
});
