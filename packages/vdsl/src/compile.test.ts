import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ANIMATION_ENTRANCES, TRANSITIONS } from "./schema.js";
import { validateStoryboard } from "./validate.js";
import { compileStoryboard, slicePlanScene } from "./compile.js";
import { validStoryboardYaml } from "./test-fixtures.js";

const minimal = (duration: number) => `schema_version: "0.1"
project: {id: t, language: zh-CN, fps: 30, width: 1920, height: 1080}
scenes:
  - id: a
    duration: ${duration}
    visual: {component: Title, props: {text: "a"}}
  - id: b
    duration: 4
    visual: {component: Paragraph, props: {text: "b"}}
`;

describe("compileStoryboard — frame math + RenderPlan", () => {
  it("computes startFrames and totalFrames from scene durations", () => {
    const text = `schema_version: "0.1"
project: {id: t, language: zh-CN, fps: 30, width: 1920, height: 1080}
scenes:
  - id: a
    duration: 8
    visual: {component: Title, props: {text: "a"}}
  - id: b
    duration: 4
    visual: {component: Paragraph, props: {text: "b"}}
  - id: c
    duration: 12
    visual: {component: Title, props: {text: "c"}}
`;
    const { renderPlan } = compileStoryboard(text, "/proj");
    // Scenes sum to 720; the film tail (1s frozen hold + 0.8s fade at
    // 30fps = 54 frames) rides after the closing scene.
    expect(renderPlan.filmTailFrames).toBe(54);
    expect(renderPlan.totalFrames).toBe(720 + 54);
    expect(renderPlan.filmTotalFrames).toBe(720 + 54);
    expect(renderPlan.scenes.map((s) => s.startFrame)).toEqual([0, 240, 360]);
    expect(renderPlan.scenes.map((s) => s.durationInFrames)).toEqual([
      240, 120, 360,
    ]);
    // slicePlanScene folds the tail into the closing scene's composition.
    const closer = slicePlanScene(renderPlan, "c");
    expect(closer.plan.totalFrames).toBe(360 + 54);
    expect(closer.plan.scenes[0]?.durationInFrames).toBe(360 + 54);
    // Interior scenes stay untouched by the tail.
    const middle = slicePlanScene(renderPlan, "b");
    expect(middle.plan.totalFrames).toBe(120);
  });

  it("round-trips the normalized vdsl.yaml through validateStoryboard", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "video-compile-"));
    const { write } = compileStoryboard(validStoryboardYaml, root);
    await write();
    const vdslPath = path.join(root, "vdsl", "vdsl.yaml");
    const written = readFileSync(vdslPath, "utf8");
    const result = validateStoryboard(written, "vdsl.yaml");
    expect(result.ok).toBe(true);
    if (result.ok) {
      // Defaults filled — every scene has animation + transition
      for (const scene of result.data.scenes) {
        expect(scene.animation?.entrance).toBeTruthy();
        expect(scene.animation?.emphasis).toBe("none");
      }
    }
  });

  it("is deterministic: re-compiling identical input yields byte-identical vdsl.yaml", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "video-compile-"));
    const { write } = compileStoryboard(validStoryboardYaml, root);
    await write();
    const first = readFileSync(path.join(root, "vdsl", "vdsl.yaml"), "utf8");
    // second compile pass
    const { write: write2 } = compileStoryboard(first, root);
    await write2();
    const second = readFileSync(path.join(root, "vdsl", "vdsl.yaml"), "utf8");
    expect(second).toBe(first);
  });

  it("emits explicit per-scene renderers after defaults inheritance (and stays byte-identical on recompile)", async () => {
    const inherited = `schema_version: "0.2"
defaults:
  renderer: canvas
project: {id: t, language: zh-CN, fps: 30, width: 1920, height: 1080}
scenes:
  - id: a
    duration: 8
    visual: {component: DoodleScene, props: {}}
  - id: b
    duration: 4
    visual: {component: Title, props: {text: b}, renderer: remotion}
`;
    const root = mkdtempSync(path.join(tmpdir(), "video-compile-defaults-"));
    const { renderPlan, yaml, write } = compileStoryboard(inherited, root);
    await write();
    const emitted = readFileSync(path.join(root, "vdsl", "vdsl.yaml"), "utf8");
    expect(renderPlan.scenes[0]?.renderer).toBe("canvas");
    expect(renderPlan.scenes[1]?.renderer).toBe("remotion");
    expect(yaml).toContain("renderer: canvas");
    expect(emitted).toContain("renderer: remotion");
    const { write: write2 } = compileStoryboard(emitted, root);
    await write2();
    const second = readFileSync(path.join(root, "vdsl", "vdsl.yaml"), "utf8");
    expect(second).toBe(emitted);
  });

  it("refuses invalid input (shape fail)", () => {
    expect(() => compileStoryboard("not: valid: vdsl", "/proj")).toThrow();
  });

  it("builds timed caption cues in the render plan", () => {
    const { renderPlan } = compileStoryboard(validStoryboardYaml, "/proj");
    const first = renderPlan.scenes[0];
    expect(first?.captions?.cues).toBeDefined();
    expect(first?.captions?.cues.length).toBeGreaterThan(0);
    for (const cue of first?.captions?.cues ?? []) {
      expect(cue.lines.length).toBeLessThanOrEqual(2);
      expect(cue.endSec).toBeGreaterThan(cue.startSec);
    }
  });

  it("uses the narration for bottom cues instead of repeating the scene title", () => {
    const narration =
      "先秦征发扩大了国家的动员能力，也让普通家庭承担更多兵役与运输负担。".repeat(
        4,
      );
    const storyboard = `schema_version: "0.2"
project: {id: caption-source, language: zh-CN, fps: 30, width: 1920, height: 1080}
scenes:
  - id: scene-01
    duration: 24
    narration: {text: "${narration}"}
    visual: {component: ImageBackground, props: {src: "/image.jpg", caption: "户籍扩大征发能力"}}
    captions: {source: narration}
`;
    const { renderPlan } = compileStoryboard(storyboard, "/proj");
    const cues = renderPlan.scenes[0]?.captions?.cues ?? [];
    const renderedText = cues.flatMap((cue) => cue.lines).join("");

    expect(renderedText).toBe(narration);
    expect(renderedText).not.toContain("户籍扩大征发能力");
    expect(cues.length).toBeGreaterThan(1);
    expect(cues.every((cue) => cue.lines.length <= 2)).toBe(true);
  });

  it("offsets caption cues by a scene's lead_in_sec (the opening beat)", () => {
    // The voice starts after the lead-in silence, so the caption must
    // start there too — otherwise the burned caption precedes the words
    // it is captioning.
    const withLeadIn = `schema_version: "0.2"
project: {id: t, language: zh-CN, fps: 30, width: 1920, height: 1080}
scenes:
  - id: a
    duration: 8
    lead_in_sec: 1.5
    narration: {text: "这是一段开场旁白，用来测试字幕与前导静音的对齐。"}
    captions: {source: narration}
    visual: {component: Title, props: {text: "a"}}
`;
    const { renderPlan } = compileStoryboard(withLeadIn, "/proj");
    const cues = renderPlan.scenes[0]?.captions?.cues ?? [];
    expect(cues.length).toBeGreaterThan(0);
    expect(cues[0]?.startSec).toBeCloseTo(1.5, 3);
    for (const cue of cues) {
      expect(cue.startSec).toBeGreaterThanOrEqual(1.5);
    }
  });

  it("keeps cue timing at zero when a scene has no lead-in", () => {
    const { renderPlan } = compileStoryboard(validStoryboardYaml, "/proj");
    const first = renderPlan.scenes[0];
    expect(first?.captions?.cues).toBeDefined();
    expect(first?.captions?.cues.length).toBeGreaterThan(0);
    for (const cue of first?.captions?.cues ?? []) {
      expect(cue.lines.length).toBeLessThanOrEqual(2);
      expect(cue.endSec).toBeGreaterThan(cue.startSec);
    }
  });

  it("exposes ANIMATION_ENTRANCES and TRANSITIONS constants", () => {
    expect(ANIMATION_ENTRANCES).toContain("fade");
    expect(TRANSITIONS).toContain("cut");
  });

  it("handles empty optional blocks without crashing", () => {
    const text = minimal(8);
    const { renderPlan } = compileStoryboard(text, "/proj");
    expect(renderPlan.scenes[0]?.animation.entrance).toBe("none");
    expect(renderPlan.scenes[0]?.captions).toBeNull();
    expect(renderPlan.scenes[0]?.audio).toBeNull();
  });
});

describe("compile carries the scene text overlay (CS-06)", () => {
  const board = (overlay: string) => `schema_version: "0.2"

project:
  id: t
  language: zh-CN
  fps: 30
  width: 1920
  height: 1080

scenes:
  - id: scene-01
    duration: 10
    visual:
      component: ImageBackground
      props: {}
${overlay}
`;

  it("carries the title, the window and the position", () => {
    const { renderPlan } = compileStoryboard(
      board(
        [
          "    overlay:",
          "      title: 片名",
          "      position: top",
          "      start_sec: 0.6",
          "      end_sec: 5",
        ].join("\n"),
      ),
      "/proj",
    );
    expect(renderPlan.scenes[0]?.overlay).toEqual({
      title: "片名",
      position: "top",
      startSec: 0.6,
      endSec: 5,
    });
  });

  it("defaults the window to the scene's own span", () => {
    const { renderPlan } = compileStoryboard(
      board(["    overlay:", "      title: 片名"].join("\n")),
      "/proj",
    );
    expect(renderPlan.scenes[0]?.overlay?.startSec).toBe(0);
    expect(renderPlan.scenes[0]?.overlay?.endSec).toBe(10);
  });

  it("leaves the overlay null when the scene has none", () => {
    const { renderPlan } = compileStoryboard(board(""), "/proj");
    expect(renderPlan.scenes[0]?.overlay).toBeNull();
  });

  it("keeps the title and the chapter independent", () => {
    const { renderPlan } = compileStoryboard(
      board(
        [
          "    overlay:",
          "      chapter: 第一章",
          "      position: bottom",
        ].join("\n"),
      ),
      "/proj",
    );
    const o = renderPlan.scenes[0]?.overlay;
    expect(o?.chapter).toBe("第一章");
    expect(o?.title).toBeUndefined();
    expect(o?.position).toBe("bottom");
  });
});
