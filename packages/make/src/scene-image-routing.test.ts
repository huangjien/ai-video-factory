import { describe, expect, it } from "vitest";
import { parseArticle } from "@video/draft";
import {
  groupRoutesByProvider,
  planSceneImageProviders,
  providerHonorsStyle,
  sceneCharacterCount,
  sceneProviderOverride,
} from "./scene-image-routing.js";

/**
 * The hybrid scene-image route (2026-12-20): one rule set, three
 * readers — the generation step, the dry-run impact table and the
 * review sheet. These tests pin the rules.
 */

const article = (frontmatter: string, scenes: string) =>
  parseArticle(`---
project: hybrid
language: zh-CN
duration_target_sec: 30
voice: zh-CN-YunjianNeural
${frontmatter}---

## Scenes

\`\`\`yaml
scenes:
${scenes}
\`\`\`
`);

const SCENES = `  - id: scene_1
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
  - id: scene_3
    duration: 5
    caption: 三
    visual: 空席
    narration: 第三句。`;

const POLICY = { base: "minimax", key: "openai" } as const;

describe("planSceneImageProviders", () => {
  it("gives every scene the same model when the film names one provider", () => {
    const routes = planSceneImageProviders({
      article: article("", SCENES),
      provider: "minimax",
    });
    expect(routes.map((r) => r.provider)).toEqual([
      "minimax",
      "minimax",
      "minimax",
    ]);
    expect(routes.every((r) => r.reason === "single")).toBe(true);
  });

  it("sends a two-character scene to the key model and leaves the rest on base", () => {
    const routes = planSceneImageProviders({
      article: article("", SCENES),
      provider: "hybrid",
      policy: POLICY,
    });
    expect(routes.map((r) => [r.provider, r.reason])).toEqual([
      ["minimax", "base"],
      ["openai", "multi-character"],
      ["minimax", "base"],
    ]);
  });

  it("counts a character-bible scene with two characters as multi-character", () => {
    const scenes = `  - id: scene_1
    duration: 5
    caption: 一
    visual: 两人
    characters:
      - id: che
      - id: guest
    narration: 第一句。`;
    const routes = planSceneImageProviders({
      article: article("", scenes),
      provider: "hybrid",
      policy: POLICY,
    });
    expect(routes[0]!.reason).toBe("multi-character");
    expect(routes[0]!.provider).toBe("openai");
  });

  it("honours a key shot the author marked", () => {
    const scenes = `  - id: scene_1
    duration: 5
    caption: 一
    visual: 关键镜头
    key_shot: true
    narration: 第一句。`;
    const routes = planSceneImageProviders({
      article: article("", scenes),
      provider: "hybrid",
      policy: POLICY,
    });
    expect(routes[0]!.reason).toBe("key-shot");
    expect(routes[0]!.provider).toBe("openai");
  });

  it("honours a provider the author pinned on one scene", () => {
    const scenes = `  - id: scene_1
    duration: 5
    caption: 一
    visual: 指定镜头
    image_provider: openai
    narration: 第一句。`;
    const routes = planSceneImageProviders({
      article: article("", scenes),
      provider: "minimax",
    });
    expect(routes[0]!.provider).toBe("openai");
    expect(routes[0]!.reason).toBe("override");
  });

  it("escalates a rejected shot to the key model through the project's pin", () => {
    const routes = planSceneImageProviders({
      article: article("", SCENES),
      provider: "hybrid",
      policy: POLICY,
      overrides: new Map([[3, "openai"]]),
    });
    expect(routes[2]!.provider).toBe("openai");
    expect(routes[2]!.reason).toBe("override");
  });

  it("refuses a provider name it does not know — a typo must not cost the wrong money", () => {
    const scenes = `  - id: scene_1
    duration: 5
    caption: 一
    visual: 镜头
    image_provider: minmax
    narration: 第一句。`;
    expect(() =>
      planSceneImageProviders({
        article: article("", scenes),
        provider: "minimax",
      }),
    ).toThrow(/unknown image_provider/);
  });

  it("refuses 'hybrid' as a per-scene provider — it is a mode, not a model", () => {
    const scenes = `  - id: scene_1
    duration: 5
    caption: 一
    visual: 镜头
    image_provider: hybrid
    narration: 第一句。`;
    expect(() =>
      planSceneImageProviders({
        article: article("", scenes),
        provider: "hybrid",
        policy: POLICY,
      }),
    ).toThrow(/routing mode/);
  });

  it("groups the scenes by model for the review sheet and the impact table", () => {
    const routes = planSceneImageProviders({
      article: article("", SCENES),
      provider: "hybrid",
      policy: POLICY,
    });
    expect(groupRoutesByProvider(routes)).toEqual([
      { provider: "minimax", scenes: [1, 3] },
      { provider: "openai", scenes: [2] },
    ]);
  });
});

describe("the base model must hold the film's style", () => {
  it("image-01 only holds flat media; the h3 and OpenAI models hold every preset", () => {
    expect(providerHonorsStyle("minimax", "flat-vector")).toBe(true);
    expect(providerHonorsStyle("minimax", "sketch")).toBe(false);
    expect(providerHonorsStyle("minimax", "gongbi")).toBe(false);
    expect(providerHonorsStyle("minimax-h3", "sketch")).toBe(true);
    expect(providerHonorsStyle("openai", "sketch")).toBe(true);
  });

  it("a style the base cannot draw sends the WHOLE film to the key model", () => {
    const routes = planSceneImageProviders({
      article: article("", SCENES),
      provider: "hybrid",
      policy: POLICY,
      style: "sketch",
    });
    expect(routes.map((r) => r.provider)).toEqual([
      "openai",
      "openai",
      "openai",
    ]);
    expect(routes.every((r) => r.reason === "style-lock")).toBe(true);
  });

  it("a style the base CAN draw keeps the split", () => {
    const routes = planSceneImageProviders({
      article: article("", SCENES),
      provider: "hybrid",
      policy: POLICY,
      style: "flat-vector",
    });
    expect(routes.map((r) => r.provider)).toEqual([
      "minimax",
      "openai",
      "minimax",
    ]);
  });

  it("a pinned scene keeps its own model even under the style lock", () => {
    const routes = planSceneImageProviders({
      article: article("", SCENES),
      provider: "hybrid",
      policy: POLICY,
      style: "sketch",
      overrides: new Map([[1, "minimax"]]),
    });
    expect(routes[0]!.provider).toBe("minimax");
    expect(routes[0]!.reason).toBe("override");
    expect(routes[1]!.provider).toBe("openai");
  });
});

describe("scene helpers", () => {
  it("counts characters from on_screen and from the character bible", () => {
    expect(sceneCharacterCount({ on_screen: ["a", "b"] })).toBe(2);
    expect(sceneCharacterCount({ characters: [{ id: "a" }] })).toBe(1);
    expect(sceneCharacterCount({})).toBe(0);
  });

  it("reads no override when the scene names none", () => {
    expect(sceneProviderOverride({})).toBeUndefined();
    expect(sceneProviderOverride({ image_provider: "" })).toBeUndefined();
    expect(sceneProviderOverride({ image_provider: "openai" })).toBe("openai");
  });
});
